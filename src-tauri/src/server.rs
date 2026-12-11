//! The server behind the app: a Node sidecar running `server/server.js`.
//!
//! SQLite, the uploads folder and the HTTP listener all belong to that
//! process. The shell starts it, watches it, and tells the windows where it is.

use std::{
    collections::VecDeque,
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream},
    os::unix::process::ExitStatusExt,
    path::{Path, PathBuf},
    process::{Command, ExitStatus, Stdio},
    sync::{Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::Serialize;
use socket2::{Domain, Protocol, Socket, Type};
use tauri::{AppHandle, Emitter, Manager};

use crate::{data, paths, settings};

/// Event the windows listen on. The payload is the current [`Status`].
pub const STATUS_EVENT: &str = "server-status";

/// How long the sidecar gets to answer `/health` before its start is abandoned.
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// Graceful-shutdown window before a process is killed outright.
const STOP_GRACE: Duration = Duration::from_secs(4);
/// Crash-recovery starts before the shell gives up and waits for the user.
const MAX_ATTEMPTS: u32 = 5;
/// A run that stays up this long counts as healthy and resets the attempts.
const STABLE_AFTER: Duration = Duration::from_secs(30);
/// Ports tried after the preferred one turns out to be taken.
const PORT_RANGE: u16 = 200;
/// Ports given up on because another program answers for them on localhost.
const PORT_TRIES: u8 = 5;
/// Node moves to the next port by itself if it loses a race for this one; that
/// long into the start the file it writes is known to be fresh.
const PORT_ADOPT_AFTER: Duration = Duration::from_secs(4);

const LOG_RING: usize = 400;
const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Status {
    Stopped,
    Starting,
    Running {
        port: u16,
        /// Address that works on this Mac.
        url: String,
        /// Address other devices on the LAN use, once the server reported it.
        lan_url: Option<String>,
    },
    Failed {
        message: String,
        /// Another start is already scheduled.
        retrying: bool,
    },
}

impl Default for Status {
    fn default() -> Self {
        Self::Stopped
    }
}

/// The sidecar process of one run.
#[derive(Clone, Copy, PartialEq)]
struct Run {
    pid: u32,
    generation: u64,
    /// `false` once the run is being ended on purpose: a stop, a newer run
    /// taking over, a start given up. Its exit is expected then. It is still
    /// remembered until the exit has been seen, and only while it is can it
    /// be signalled: a pid is never hit on the strength of a number alone.
    wanted: bool,
}

#[derive(Default)]
struct Inner {
    status: Status,
    /// The sidecar, from spawn until its exit has been seen.
    run: Option<Run>,
    /// Bumped on every start and every stop; a thread whose generation is
    /// stale no longer speaks for the server and must not touch the state.
    generation: u64,
    attempts: u32,
    /// Set when launched at login — run, but do not put a window on screen.
    hidden_until_shown: bool,
    open_browser_once: bool,
    log: VecDeque<String>,
    log_file: Option<File>,
}

#[derive(Default)]
pub struct ServerManager {
    inner: Mutex<Inner>,
}

/// Run `change` against the shared state. The lock is never held across an
/// `emit`, a window call or a sleep — those need the main thread, which also
/// takes this lock.
fn with<R>(app: &AppHandle, change: impl FnOnce(&mut Inner) -> R) -> R {
    let state = app.state::<ServerManager>();
    let mut inner = state.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    change(&mut inner)
}

pub fn status(app: &AppHandle) -> Status {
    with(app, |inner| inner.status.clone())
}

pub fn is_running(app: &AppHandle) -> bool {
    matches!(status(app), Status::Running { .. })
}

fn notify(app: &AppHandle) {
    let status = status(app);
    let _ = app.emit(STATUS_EVENT, &status);
    crate::menu::status_changed(app, &status);
}

/* ========================
   PUBLIC CONTROL
============================ */

pub fn start(app: &AppHandle) {
    let generation = with(app, |inner| {
        if matches!(inner.status, Status::Starting | Status::Running { .. }) {
            return None;
        }
        inner.generation += 1;
        // Whatever is left of an earlier run is on its way out already, and
        // must not be taken for this one's.
        if let Some(run) = inner.run.as_mut() {
            run.wanted = false;
        }
        inner.status = Status::Starting;
        Some(inner.generation)
    });
    let Some(generation) = generation else { return };

    // The page stops answering the moment the server does; bring the window
    // back to the local splash so it can show progress and follow the new port.
    crate::windows::show_splash(app);
    notify(app);

    let task = app.clone();
    thread::spawn(move || supervise(task, generation));
}

pub fn stop(app: &AppHandle) {
    let pid = with(app, |inner| {
        // Nothing begun before this may speak for the server afterwards,
        // not even a start that is still on its way or a retry that was due.
        inner.generation += 1;
        inner.attempts = 0;
        let pid = inner.run.as_mut().map(|run| {
            run.wanted = false;
            run.pid
        });
        inner.status = Status::Stopped;
        pid
    });
    push_log(app, "停止服务");
    if let Some(pid) = pid {
        terminate(app, pid, false);
    }
    notify(app);
}

pub fn restart(app: &AppHandle) {
    stop(app);
    start(app);
}

/// Called once on app exit: stop the sidecar and wait for it to let go of its
/// port, so the next launch finds the port free.
pub fn shutdown(app: &AppHandle) {
    stop(app);
    let leaving = with(app, |inner| inner.run.filter(|run| !run.wanted));
    if let Some(run) = leaving {
        wait_until_gone(app, run.pid, Duration::from_secs(3));
    }
}

/// Block until a stopped sidecar has actually exited.
pub fn wait_for_stop(app: &AppHandle) {
    let leaving = with(app, |inner| inner.run.filter(|run| !run.wanted));
    if let Some(run) = leaving {
        wait_until_gone(app, run.pid, STOP_GRACE);
    }
}

/// Launched at login: keep the server running, but stay out of the way.
pub fn hide_at_launch(app: &AppHandle) {
    with(app, |inner| inner.hidden_until_shown = true);
}

pub fn request_show(app: &AppHandle) {
    with(app, |inner| inner.hidden_until_shown = false);
}

/// Launched at login and not called for yet: nothing may appear on screen.
pub fn stays_hidden(app: &AppHandle) -> bool {
    with(app, |inner| inner.hidden_until_shown)
}

pub fn open_browser_after_start(app: &AppHandle) {
    with(app, |inner| inner.open_browser_once = true);
}

/* ========================
   ADDRESSES & LOG
============================ */

pub fn local_url(app: &AppHandle) -> Option<String> {
    match status(app) {
        Status::Running { url, .. } => Some(url),
        _ => None,
    }
}

/// The address other devices should open: the LAN address when the server
/// reported one, otherwise the local one.
pub fn address(app: &AppHandle) -> Option<String> {
    match status(app) {
        Status::Running { lan_url: Some(lan), .. } => Some(lan),
        Status::Running { url, .. } => Some(url),
        _ => None,
    }
}

pub fn log_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_log_dir()
        .map(|dir| dir.join("server.log"))
        .unwrap_or_else(|_| std::env::temp_dir().join("instbyte-server.log"))
}

/// The last `count` log lines, oldest first.
pub fn log_lines(app: &AppHandle, count: usize) -> Vec<String> {
    with(app, |inner| inner.log.iter().skip(inner.log.len().saturating_sub(count)).cloned().collect())
}

/// Make sure the log file exists, so "show log" has something to reveal.
pub fn touch_log(app: &AppHandle) -> Result<(), String> {
    open_log(app).map(|_| ())
}

/// Version of the bundled Node runtime, asked of the runtime itself.
pub fn node_version(app: &AppHandle) -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| {
        paths::node_binary(app)
            .ok()
            .and_then(|binary| Command::new(binary).arg("--version").output().ok())
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().trim_start_matches('v').to_string())
            .unwrap_or_else(|| "unknown".to_string())
    })
}

/* ========================
   STARTUP & SUPERVISION
============================ */

fn startup_inputs(app: &AppHandle) -> Result<(PathBuf, u16), String> {
    let settings = settings::load(app);
    let dir = settings.data_path()?;
    data::prepare(&dir)?;
    Ok((dir, settings.port))
}

fn is_current(app: &AppHandle, generation: u64) -> bool {
    with(app, |inner| inner.generation == generation)
}

/// Record a start that could not be carried out. The message is shown as is.
fn fail(app: &AppHandle, generation: u64, message: String) {
    let changed = with(app, |inner| {
        if inner.generation != generation {
            return false;
        }
        inner.status = Status::Failed { message, retrying: false };
        true
    });
    if !changed {
        return;
    }
    push_log(app, "启动失败");
    notify(app);
    // The message is on the splash page; off screen it would reach nobody.
    crate::windows::server_failed(app);
}

/// Bring up one server run and own the state until a newer run takes over.
fn supervise(app: AppHandle, generation: u64) {
    // A restart has to let the previous process release its port first —
    // racing it would only push the new one onto the next port. That is
    // only ever a process of an earlier run, which has been asked to go;
    // one of a later run is not this thread's to touch.
    let previous = with(&app, |inner| inner.run.filter(|run| run.generation < generation));
    if let Some(run) = previous {
        terminate(&app, run.pid, false);
        wait_until_gone(&app, run.pid, STOP_GRACE);
        terminate(&app, run.pid, true);
        wait_until_gone(&app, run.pid, Duration::from_secs(3));
    }
    if !is_current(&app, generation) {
        return;
    }

    let (data_dir, preferred_port) = match startup_inputs(&app) {
        Ok(inputs) => inputs,
        Err(message) => return fail(&app, generation, message),
    };
    if !is_current(&app, generation) {
        return;
    }

    // A port can look free and still be unusable — another program holding
    // localhost on it, for instance. Each such port is skipped once.
    let mut port = preferred_port;
    let mut skipped = 0;
    let pid = loop {
        let Some(candidate) = free_port(port) else {
            return fail(
                &app,
                generation,
                format!("端口 {port} 到 {} 都被占用，请在设置里换一个端口。", port.saturating_add(PORT_RANGE)),
            );
        };
        match bring_up(&app, generation, &data_dir, candidate) {
            Up::Live { pid, port: actual } => {
                port = actual;
                break pid;
            }
            Up::PortTaken => {
                skipped += 1;
                if skipped >= PORT_TRIES {
                    return fail(
                        &app,
                        generation,
                        format!("{preferred_port} 起连续 {PORT_TRIES} 个端口都被本机其他程序占用，请在设置里换一个端口。"),
                    );
                }
                push_log(&app, format!("端口 {candidate} 被本机其他程序占用，换下一个"));
                port = candidate.saturating_add(1);
            }
            Up::Abandoned => return,
        }
    };

    let url = format!("http://localhost:{port}");
    let adopted = with(&app, |inner| {
        if inner.generation != generation {
            return false;
        }
        inner.status = Status::Running { port, url: url.clone(), lan_url: read_runtime_url(&data_dir) };
        true
    });
    if !adopted {
        terminate(&app, pid, false);
        return;
    }

    if port != preferred_port {
        // Stay on the port that worked, so the address does not drift again.
        push_log(&app, format!("端口 {preferred_port} 已被占用，改用 {port}"));
        settings::update(&app, |settings| settings.port = port);
    }
    push_log(&app, "服务已就绪");
    notify(&app);

    let (show, open_browser) = with(&app, |inner| {
        let open_browser = inner.open_browser_once;
        inner.open_browser_once = false;
        (!inner.hidden_until_shown, open_browser)
    });
    crate::windows::server_running(&app, show, open_browser);

    // Only a run that stayed up counts as recovered; a server that keeps dying
    // a second after starting must not reset its own retry budget.
    let guard = app.clone();
    thread::spawn(move || {
        thread::sleep(STABLE_AFTER);
        with(&guard, |inner| {
            if inner.generation == generation && matches!(inner.status, Status::Running { .. }) {
                inner.attempts = 0;
            }
        });
    });
}

enum Up {
    /// The server answers on this port.
    Live { pid: u32, port: u16 },
    /// It listens, but something else answers on localhost: this port is not ours.
    PortTaken,
    /// The run was given up, or a newer one took over. The state is already updated.
    Abandoned,
}

/// Start the sidecar on `port` and wait until it answers. The process is left
/// running on success, with its output and exit already being watched.
fn bring_up(app: &AppHandle, generation: u64, data_dir: &Path, port: u16) -> Up {
    let node = match paths::node_binary(app) {
        Ok(node) => node,
        Err(message) => {
            fail(app, generation, message);
            return Up::Abandoned;
        }
    };
    let script = match paths::app_root(app) {
        Ok(root) => root.join("sidecar.js"),
        Err(message) => {
            fail(app, generation, message);
            return Up::Abandoned;
        }
    };
    push_log(app, format!("启动服务 · 端口 {port} · 数据目录 {}", data_dir.display()));

    // The server writes where it listens as soon as it does; an old copy
    // would only be misleading.
    let _ = fs::remove_file(data_dir.join(data::RUNTIME_FILE));

    let spawned = Command::new(&node)
        .arg(&script)
        .current_dir(data_dir)
        .env("INSTBYTE_DATA", data_dir)
        .env("INSTBYTE_UPLOADS", data_dir.join(data::UPLOADS_DIR))
        .env("PORT", port.to_string())
        .env("INSTBYTE_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(err) => {
            fail(app, generation, format!("无法启动服务进程：{err}"));
            return Up::Abandoned;
        }
    };
    let pid = child.id();
    // A stop may have arrived between the check above and the spawn.
    let accepted = with(app, |inner| {
        if inner.generation != generation || !matches!(inner.status, Status::Starting) {
            return false;
        }
        inner.run = Some(Run { pid, generation, wanted: true });
        true
    });
    if !accepted {
        // This thread's own child, not yet known to anyone else: no pid is
        // involved, so there is nothing that could be mistaken for it.
        let _ = child.kill();
        let _ = child.wait();
        return Up::Abandoned;
    }

    if let Some(stdout) = child.stdout.take() {
        read_pipe(app.clone(), stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        read_pipe(app.clone(), stderr);
    }
    let waiter = app.clone();
    thread::spawn(move || {
        let status = child.wait().ok();
        on_exit(waiter, pid, generation, status);
    });

    // The waiter thread handles the process going away in the meantime; this
    // loop only follows a live one.
    let started = Instant::now();
    loop {
        if !is_current(app, generation) {
            // Stopped, or a newer run on its way: its exit is expected now.
            release(app, pid);
            terminate(app, pid, false);
            return Up::Abandoned;
        }
        if !alive(app, pid) {
            return Up::Abandoned;
        }
        if healthy(port) {
            return Up::Live { pid, port };
        }

        if started.elapsed() >= PORT_ADOPT_AFTER {
            // The server moved on by itself if it lost a race for the port.
            if let Some(runtime) = read_runtime_url(data_dir) {
                if let Some(actual) = port_of(&runtime) {
                    if actual != port && healthy(actual) {
                        return Up::Live { pid, port: actual };
                    }
                    // It listens on the LAN address, so it is up — but
                    // localhost is answered by someone else.
                    if let Some(lan) = host_of(&runtime).and_then(|host| host.parse::<IpAddr>().ok()) {
                        if lan.is_loopback() {
                            continue;
                        }
                        if healthy_at(lan, port) && !healthy(port) {
                            end_run(app, pid);
                            return Up::PortTaken;
                        }
                    }
                }
            }
        }

        if started.elapsed() >= START_TIMEOUT {
            end_run(app, pid);
            fail(app, generation, format!("服务在 {} 秒内没有响应，已终止。", START_TIMEOUT.as_secs()));
            return Up::Abandoned;
        }
        thread::sleep(Duration::from_millis(250));
    }
}

/// End a run that is being given up — it never answered, or it turned out
/// not to be ours — and keep its exit from counting as a crash.
fn end_run(app: &AppHandle, pid: u32) {
    release(app, pid);
    terminate(app, pid, true);
    wait_until_gone(app, pid, Duration::from_secs(3));
}

/// Mark a run as being ended on purpose, so that its exit is not a crash.
fn release(app: &AppHandle, pid: u32) {
    with(app, |inner| {
        if let Some(run) = inner.run.as_mut().filter(|run| run.pid == pid) {
            run.wanted = false;
        }
    });
}

/// The process is gone. That is a crash only while it was still wanted; a
/// run that was released — stopped, superseded, given up — was expected to
/// go. A run that was wanted is the current one by definition: a newer run
/// releases whatever was there before it.
fn on_exit(app: AppHandle, pid: u32, generation: u64, status: Option<ExitStatus>) {
    let wanted = with(&app, |inner| match inner.run {
        Some(run) if run.pid == pid && run.generation == generation => {
            inner.run = None;
            run.wanted
        }
        // Not remembered any more: there is nothing left to say about it.
        _ => false,
    });

    let reason = describe(status);
    if !wanted {
        push_log(&app, format!("服务已停止（{reason}）"));
        return;
    }
    push_log(&app, format!("服务意外退出（{reason}）"));

    let attempt = with(&app, |inner| {
        inner.attempts += 1;
        inner.attempts
    });
    if attempt > MAX_ATTEMPTS {
        with(&app, |inner| inner.status = Status::Failed {
            message: format!("服务反复意外退出（{reason}），已停止重试。请查看日志，或手动重新启动服务。"),
            retrying: false,
        });
        notify(&app);
        return;
    }

    let delay = Duration::from_secs(1u64 << (attempt - 1).min(4));
    with(&app, |inner| inner.status = Status::Failed {
        message: format!("服务意外退出（{reason}），{} 秒后自动重试（第 {attempt}/{MAX_ATTEMPTS} 次）…", delay.as_secs()),
        retrying: true,
    });
    notify(&app);

    thread::sleep(delay);
    let still_pending = with(&app, |inner| {
        inner.generation == generation && matches!(inner.status, Status::Failed { retrying: true, .. })
    });
    if still_pending {
        start(&app);
    }
}

/// Whether the process is still remembered: its exit has not been seen.
fn alive(app: &AppHandle, pid: u32) -> bool {
    with(app, |inner| inner.run.is_some_and(|run| run.pid == pid))
}

/// Wait until the process is no longer remembered, i.e. its exit has been
/// seen — and so its port is free.
fn wait_until_gone(app: &AppHandle, pid: u32, limit: Duration) {
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline && alive(app, pid) {
        thread::sleep(Duration::from_millis(50));
    }
}

/// Ask the sidecar to stop, then insist after the grace period. Only a
/// process still remembered under this pid is signalled: it is forgotten
/// as soon as its exit is seen, so a pid the system has handed to somebody
/// else is never hit.
fn terminate(app: &AppHandle, pid: u32, force: bool) {
    if !alive(app, pid) {
        return;
    }
    signal(pid, if force { libc::SIGKILL } else { libc::SIGTERM });
    if force {
        return;
    }
    let guard = app.clone();
    thread::spawn(move || {
        thread::sleep(STOP_GRACE);
        if alive(&guard, pid) {
            signal(pid, libc::SIGKILL);
        }
    });
}

fn signal(pid: u32, signal: i32) {
    // SAFETY: kill(2) only reads the pid and the signal number.
    unsafe {
        libc::kill(pid as libc::pid_t, signal);
    }
}

fn describe(status: Option<ExitStatus>) -> String {
    match status {
        Some(status) if status.signal().is_some() => format!("信号 {}", status.signal().unwrap_or(0)),
        Some(status) => format!("退出码 {}", status.code().unwrap_or(-1)),
        None => "状态未知".to_string(),
    }
}

/* ========================
   PORTS & HEALTH
============================ */

fn free_port(preferred: u16) -> Option<u16> {
    (preferred..=preferred.saturating_add(PORT_RANGE)).find(|port| port_is_free(*port))
}

fn port_is_free(port: u16) -> bool {
    // Bind the way the server does — the wildcard with SO_REUSEADDR — on both
    // families. macOS lets an IPv6 wildcard bind succeed right next to an IPv4
    // one, and the port is only ours if every connection to it reaches us.
    let v6: SocketAddr = (Ipv6Addr::UNSPECIFIED, port).into();
    let v4: SocketAddr = (Ipv4Addr::UNSPECIFIED, port).into();
    can_bind(v6, false) && can_bind(v4, true)
}

fn can_bind(address: SocketAddr, v6_only: bool) -> bool {
    let domain = if address.is_ipv4() { Domain::IPV4 } else { Domain::IPV6 };
    Socket::new(domain, Type::STREAM, Some(Protocol::TCP))
        .and_then(|socket| {
            if address.is_ipv6() {
                socket.set_only_v6(v6_only)?;
            }
            socket.set_reuse_address(true)?;
            socket.bind(&address.into())?;
            socket.listen(1)
        })
        .is_ok()
}

/// `true` once the server answers `/health` on the loopback port.
fn healthy(port: u16) -> bool {
    healthy_at(IpAddr::V4(Ipv4Addr::LOCALHOST), port)
}

/// `true` once something that is our server answers `/health` at `ip:port`.
fn healthy_at(ip: IpAddr, port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect((ip, port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
    let request = format!("GET /health HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = Vec::new();
    if stream.read_to_end(&mut response).is_err() {
        return false;
    }
    let response = String::from_utf8_lossy(&response);
    response.starts_with("HTTP/1.1 200") && response.contains("\"status\":\"ok\"")
}

/// The address the server wrote for other devices, once it has written one.
fn read_runtime_url(data_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(data_dir.join(data::RUNTIME_FILE)).ok()?;
    let runtime = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    runtime.get("url")?.as_str().map(str::to_string)
}

/// The port in an address the server wrote, as in `http://192.168.1.5:3000`.
fn port_of(url: &str) -> Option<u16> {
    url.rsplit(':').next()?.parse().ok()
}

/// The host in such an address.
fn host_of(url: &str) -> Option<&str> {
    url.split("//").nth(1)?.rsplit_once(':').map(|(host, _)| host)
}

/* ========================
   LOG
============================ */

fn read_pipe(app: AppHandle, pipe: impl Read + Send + 'static) {
    thread::spawn(move || {
        for line in BufReader::new(pipe).split(b'\n') {
            let Ok(line) = line else { break };
            if !line.is_empty() {
                push_log(&app, String::from_utf8_lossy(&line));
            }
        }
    });
}

fn push_log(app: &AppHandle, line: impl AsRef<str>) {
    let entry = format!("[{}] {}", local_clock(), line.as_ref().trim_end());

    let state = app.state::<ServerManager>();
    let mut inner = state.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    inner.log.push_back(entry.clone());
    while inner.log.len() > LOG_RING {
        inner.log.pop_front();
    }
    if inner.log_file.is_none() {
        inner.log_file = open_log(app).map_err(|err| crate::log_line!("cannot open the server log: {err}")).ok();
    }
    if let Some(file) = inner.log_file.as_mut() {
        let _ = writeln!(file, "{entry}");
    }
}

fn open_log(app: &AppHandle) -> Result<File, String> {
    let path = log_path(app);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("无法创建 {}：{err}", parent.display()))?;
    }
    if fs::metadata(&path).map(|meta| meta.len() > LOG_ROTATE_BYTES).unwrap_or(false) {
        let _ = fs::rename(&path, path.with_file_name("server.previous.log"));
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|err| format!("无法打开 {}：{err}", path.display()))
}

/// Local wall-clock time for log lines: HH:MM:SS.
fn local_clock() -> String {
    let seconds = SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_secs()).unwrap_or(0);
    // SAFETY: localtime_r writes into the zeroed struct we pass and touches nothing else.
    let time = unsafe {
        let mut broken: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&(seconds as libc::time_t), &mut broken).is_null() {
            return "--:--:--".to_string();
        }
        broken
    };
    format!("{:02}:{:02}:{:02}", time.tm_hour, time.tm_min, time.tm_sec)
}