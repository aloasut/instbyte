//! Test hook — debug builds only.
//!
//! `npm run desktop:test` starts a small HTTP controller and launches the app
//! with `INSTBYTE_DESKTOP_TEST_CONTROLLER=<its address>`. Every page the app
//! then shows receives `desktop/test/bootstrap.js`, which runs JavaScript on
//! request and reports the result back. An app-level channel alongside it
//! opens windows, asks for status and quits. That is how the tests drive the
//! real WebKit views — menus, dialogs and window buttons cannot be reached
//! from a script any other way.
//!
//! In a release build every function here is a no-op.

use tauri::{AppHandle, Context, RunEvent, WebviewWindow, Wry};

#[cfg(not(debug_assertions))]
pub fn enabled() -> bool {
    false
}

#[cfg(not(debug_assertions))]
pub fn relax_csp(_context: &mut Context<Wry>) {}

#[cfg(not(debug_assertions))]
pub fn inject(_window: &WebviewWindow) {}

#[cfg(not(debug_assertions))]
pub fn trace(_event: &RunEvent) {}

#[cfg(not(debug_assertions))]
pub fn page_load(_window: &WebviewWindow, _event: tauri::webview::PageLoadEvent) {}

#[cfg(not(debug_assertions))]
pub fn keep_in_front(_window: &WebviewWindow) {}

#[cfg(not(debug_assertions))]
pub fn start_app_link(_app: AppHandle) {}

#[cfg(not(debug_assertions))]
pub fn open_in_browser(_app: &AppHandle, _url: &str) -> bool {
    false
}

#[cfg(debug_assertions)]
pub use active::*;

#[cfg(debug_assertions)]
mod active {
    use super::*;
    use block2::RcBlock;
    use tauri::WindowEvent;
    use objc2::{msg_send, runtime::AnyObject, sel};
    use objc2_app_kit::NSApp;
    use objc2_foundation::MainThreadMarker;
    use serde_json::{Value, json};
    use tauri::Manager;
    use std::{
        env,
        ffi::c_void,
        io::{Read, Write},
        net::TcpStream,
        ptr,
        sync::{Mutex, mpsc},
        thread,
        time::{Duration, SystemTime, UNIX_EPOCH},
    };

    /// Address of the test controller, e.g. `http://127.0.0.1:47001`.
    const CONTROLLER_ENV: &str = "INSTBYTE_DESKTOP_TEST_CONTROLLER";

    /// What every page shown under the hook runs first.
    const BOOTSTRAP: &str = include_str!("../../desktop/test/bootstrap.js");

    /// What the web UI asked the shell to open in a browser. Under the hook
    /// the request is kept here for the round to read, and nothing is opened:
    /// a browser tab on this desktop is not the test's to leave behind.
    #[derive(Default)]
    pub struct BrowserRequests(Mutex<Vec<String>>);

    /// The page asked for itself in the default browser. True when the hook
    /// took the request, false when the browser is really to be opened.
    pub fn open_in_browser(app: &AppHandle, url: &str) -> bool {
        let Some(state) = app.try_state::<BrowserRequests>() else {
            return false;
        };
        if let Ok(mut urls) = state.0.lock() {
            urls.push(url.to_string());
        }
        true
    }

    fn controller() -> Option<String> {
        env::var(CONTROLLER_ENV).ok().filter(|value| value.starts_with("http://"))
    }

    pub fn enabled() -> bool {
        controller().is_some()
    }

    /// The app's own pages only talk to Tauri's IPC. Let them also reach the
    /// controller: its origin is appended to the policy's last directive.
    pub fn relax_csp(context: &mut Context<Wry>) {
        let Some(controller) = controller() else { return };
        let policy = context.config().app.security.csp.as_ref().map(ToString::to_string).unwrap_or_default();
        // 'unsafe-eval' is what lets the tests run JavaScript at all.
        let policy = policy.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'");
        let relaxed = format!("{policy} {}", controller.trim_end_matches('/'));
        context.config_mut().app.security.csp = Some(tauri::utils::config::Csp::Policy(relaxed));
    }

    pub fn inject(window: &WebviewWindow) {
        let Some(controller) = controller() else { return };
        let literal = json!(controller).to_string();
        let _ = window.eval(BOOTSTRAP.replace("__CONTROLLER__", &literal));
    }

    /// The window under test stays above the others on screen. A window that
    /// is covered — somebody is working on this desktop — is a hidden page to
    /// WebKit, which then starves its timers: timings taken in it measure what
    /// happened to be in front, not the app.
    pub fn keep_in_front(window: &WebviewWindow) {
        if !enabled() {
            return;
        }
        let _ = window.set_always_on_top(true);
    }

    /// Under the same switch: every page load, as the webview reports it.
    pub fn page_load(window: &WebviewWindow, event: tauri::webview::PageLoadEvent) {
        if !enabled() || env::var_os("INSTBYTE_DESKTOP_TEST_TRACE").is_none() {
            return;
        }
        let url = window.url().map(|url| url.to_string()).unwrap_or_default();
        crate::log_line!("[event] page load {event:?} · {} · {url}", window.label());
    }

    /// Why the event loop did what it did, in the app's stderr.
    pub fn trace(event: &RunEvent) {
        if !enabled() {
            return;
        }
        // With INSTBYTE_DESKTOP_TEST_TRACE set, the short trace below grows
        // into every event there is — for when a window misbehaves and the
        // short one does not say why.
        if env::var_os("INSTBYTE_DESKTOP_TEST_TRACE").is_some() && !matches!(event, RunEvent::MainEventsCleared) {
            let whole = format!("{event:?}").replace(['\n', '\r'], " ");
            crate::log_line!("[event] {}", whole.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(220).collect::<String>());
        }
        match event {
            RunEvent::ExitRequested { code, .. } => crate::log_line!("[test-hook] ExitRequested code={code:?}"),
            RunEvent::Exit => crate::log_line!("[test-hook] Exit"),
            RunEvent::Reopen { .. } => crate::log_line!("[test-hook] Reopen"),
            RunEvent::WindowEvent { label, event, .. } => match event {
                WindowEvent::CloseRequested { .. } => crate::log_line!("[test-hook] {label}: CloseRequested"),
                WindowEvent::Destroyed => {
                    crate::log_line!("[test-hook] {label}: Destroyed");
                    // So the controller drops the page it had for this label:
                    // the next load under it is a new page, not a navigation.
                    if let Some(address) = controller() {
                        let label = label.clone();
                        thread::spawn(move || {
                            let sent = SystemTime::now().duration_since(UNIX_EPOCH).map(|since| since.as_millis() as u64).unwrap_or(0);
                            let _ = post(&address, "/window", &json!({ "label": label, "at": sent }));
                        });
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    /// Serve app-level commands from the controller until it shuts down.
    pub fn start_app_link(app: AppHandle) {
        app.manage(BrowserRequests::default());
        let Some(address) = controller() else { return };
        thread::spawn(move || {
            loop {
                match fetch(&address, "/app-next", Duration::from_secs(35)) {
                    // 204: nothing queued yet, ask again. 410: the run is over.
                    Ok(None) => thread::sleep(Duration::from_millis(100)),
                    Err(gone) if gone.contains("HTTP 410") => return,
                    Ok(Some(step)) => {
                        let id = step.get("id").cloned().unwrap_or(Value::Null);
                        let (command, args) = (
                            step.get("cmd").and_then(Value::as_str).unwrap_or_default().to_string(),
                            step.get("args").cloned().unwrap_or_else(|| json!({})),
                        );
                        let outcome = handle(&app, &command, &args);
                        let payload = match outcome {
                            Ok(result) => json!({ "id": id, "result": result }),
                            Err(error) => json!({ "id": id, "error": error }),
                        };
                        if let Err(err) = post(&address, "/app-result", &payload) {
                            crate::log_line!("[test-hook] could not deliver result for {command}: {err}");
                        }
                    }
                    Err(err) => {
                        crate::log_line!("[test-hook] app link: {err}");
                        thread::sleep(Duration::from_millis(300));
                    }
                }
            }
        });
    }

    fn handle(app: &AppHandle, command: &str, args: &Value) -> Result<Value, String> {
        match command {
            "open_settings" => {
                let tab = args.get("tab").and_then(Value::as_str).unwrap_or_default().to_string();
                unit(on_main(app, move |app| crate::windows::open_settings(app, &tab)))
            }
            "show_main" => unit(on_main(app, |app| crate::windows::show_main(app))),
            "close_settings" => unit(on_main(app, |app| crate::windows::close_settings(app))),
            "close_main" => unit(
                on_main(app, |app| {
                    app.get_webview_window(crate::windows::MAIN)
                        .map_or(Ok(()), |window| window.close().map_err(|err| err.to_string()))
                })
                .and_then(|result| result),
            ),
            "start_server" => {
                crate::server::start(app);
                Ok(Value::Null)
            }
            "stop_server" => {
                crate::server::stop(app);
                Ok(Value::Null)
            }
            "status" => serde_json::to_value(crate::server::status(app)).map_err(|err| err.to_string()),
            // The addresses the web UI asked to have opened in a browser, in order.
            "browser_requests" => Ok(app
                .try_state::<BrowserRequests>()
                .and_then(|state| state.0.lock().ok().map(|urls| json!(urls.clone())))
                .unwrap_or_else(|| json!([]))),
            "windows" => on_main(app, |app| {
                let application = NSApp(MainThreadMarker::new().expect("the event loop is the main thread"));
                app.webview_windows()
                    .into_iter()
                    .map(|(label, window)| {
                        json!({
                            "label": label,
                            "url": window.url().map(|url| url.to_string()).unwrap_or_default(),
                            "visible": window.is_visible().unwrap_or(false),
                            "minimized": window.is_minimized().unwrap_or(false),
                            "focused": window.is_focused().unwrap_or(false),
                            "app_active": application.isActive(),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .map(Value::Array),
            "exit" => {
                app.exit(0);
                Ok(Value::Null)
            }
            "terminate" => {
                // ⌘Q and the application menu: `terminate:` on the application
                // object, from a later pass of the run loop. (From inside an
                // event's own handling it would only deadlock.)
                unit(on_main(app, |_| {
                    let application = NSApp(MainThreadMarker::new().expect("the event loop is the main thread"));
                    unsafe {
                        let _: () = msg_send![&application, performSelector: sel!(terminate:), withObject: Option::<&AnyObject>::None, afterDelay: 0.0_f64];
                    }
                }))
            }
            "apple_event" => {
                // The click on the Dock icon: the `rapp` Apple Event, handed
                // over by the system on the main thread.
                match args.get("name").and_then(Value::as_str) {
                    Some("rapp") => unit(dock_icon_clicked()),
                    Some(other) => Err(format!("unknown Apple Event {other:?}: rapp is what there is")),
                    None => Err("apple_event wants a name: rapp".into()),
                }
            }
            other => Err(format!("unknown app command: {other}")),
        }
    }
    /// The Apple Event record: a type plus an opaque handle. Sixteen bytes.
    #[repr(C)]
    struct Aedesc {
        descriptor_type: u32,
        data_handle: *mut c_void,
    }

    // The Apple Event manager itself, in ApplicationServices. Nothing here
    // asks for a permission: an event aimed at the app's own process is the
    // app's own business.
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AECreateDesc(descriptor_type: u32, data: *const c_void, size: i32, descriptor: *mut Aedesc) -> i32;
        fn AECreateAppleEvent(
            event_class: u32,
            event_id: u32,
            target: *const Aedesc,
            return_id: i16,
            transaction_id: i32,
            event: *mut Aedesc,
        ) -> i32;
        fn AESendMessage(event: *const Aedesc, reply: *mut Aedesc, send_mode: u32, timeout: i32) -> i32;
        fn AEDisposeDesc(descriptor: *mut Aedesc) -> i32;
    }

    // Four-character constants, as the headers spell them.
    const PROCESS_ID: u32 = u32::from_be_bytes(*b"kpid"); // typeKernelProcessID
    const CORE_CLASS: u32 = u32::from_be_bytes(*b"aevt"); // kCoreEventClass
    const RAPP: u32 = u32::from_be_bytes(*b"rapp"); // kAEReopenApplication
    const OWN_RETURN_ID: i16 = -1; // kAutoGenerateReturnID
    const NO_REPLY: u32 = 0x01 | 0x10; // kAENoReply | kAENeverInteract
    const DEFAULT_TIMEOUT: i32 = -1; // kAEDefaultTimeout

    // The main run loop: a block handed to it runs on a pass of its own,
    // between the system's events, not inside one of them.
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFRunLoopDefaultMode: *const c_void;
        fn CFRunLoopGetMain() -> *mut c_void;
        fn CFRunLoopPerformBlock(run_loop: *mut c_void, mode: *const c_void, block: *const c_void);
        fn CFRunLoopWakeUp(run_loop: *mut c_void);
    }

    fn send_reopen() {
        if let Err(err) = apple_event(RAPP) {
            crate::log_line!("[test-hook] the Dock icon's Apple Event could not be sent: {err}");
        }
    }

    /// The click on the Dock icon. An Apple Event this process sends to itself
    /// is handed to the app right there, on the sending thread, by the Apple
    /// Event manager — so it is sent from the main thread, on a pass of the run
    /// loop of its own: that is where and when the system delivers the Dock's.
    /// (From any other thread AppKit's own handling of it stops the process.)
    fn dock_icon_clicked() -> Result<(), String> {
        unsafe {
            let run_loop = CFRunLoopGetMain();
            // The run loop takes its own copy of the block; this one may go.
            let work = RcBlock::new(send_reopen);
            CFRunLoopPerformBlock(run_loop, kCFRunLoopDefaultMode, ptr::from_ref(&*work).cast());
            CFRunLoopWakeUp(run_loop);
        }
        Ok(())
    }

    /// Send a core Apple Event to this very process, and let the system hand
    /// it to the app. For `rapp` — the click on the Dock icon — that is the
    /// real thing, handler and all. (A `quit` sent this way is not: AppKit
    /// declines it. The Dock's Quit is tried by `desktop/test/quittool.m`,
    /// from outside.)
    fn apple_event(event_id: u32) -> Result<(), String> {
        let ok = |status: i32, step: &str| {
            (status == 0).then_some(()).ok_or_else(|| format!("{step}: OSStatus {status}"))
        };
        let empty = || Aedesc { descriptor_type: 0, data_handle: ptr::null_mut() };
        unsafe {
            let pid = libc::getpid();
            let mut target = empty();
            let mut event = empty();
            let mut reply = empty();
            let result = ok(AECreateDesc(PROCESS_ID, (&pid as *const i32).cast(), 4, &mut target), "address the app")
                .and_then(|()| ok(AECreateAppleEvent(CORE_CLASS, event_id, &target, OWN_RETURN_ID, 0, &mut event), "build the event"));
            AEDisposeDesc(&mut target);
            if result.is_ok() {
                ok(AESendMessage(&event, &mut reply, NO_REPLY, DEFAULT_TIMEOUT), "send the event")
            } else {
                result
            }
        }
    }
    fn unit(result: Result<(), String>) -> Result<Value, String> {
        result.map(|()| Value::Null)
    }

    /// Undo HTTP/1.1 chunked transfer encoding: "<hex length>\r\n<data>\r\n"… then a zero length.
    fn dechunk(body: &str) -> String {
        let mut out = Vec::new();
        let mut rest = body;
        loop {
            let Some((length, after)) = rest.split_once("\r\n") else { break };
            let Ok(length) = usize::from_str_radix(length.trim(), 16) else { break };
            if length == 0 {
                break;
            }
            if after.len() < length {
                break;
            }
            out.extend_from_slice(after[..length].as_bytes());
            rest = after[length..].strip_prefix("\r\n").unwrap_or(&after[length..]);
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    /// Run on the event loop and wait for the result.
    fn on_main<R: Send + 'static>(
        app: &AppHandle,
        work: impl FnOnce(&AppHandle) -> R + Send + 'static,
    ) -> Result<R, String> {
        let (send, receive) = mpsc::channel();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let _ = send.send(work(&handle));
        })
        .map_err(|err| err.to_string())?;
        receive.recv_timeout(Duration::from_secs(10)).map_err(|_| "no answer from the event loop".to_string())
    }

    /// GET a JSON body; `Ok(None)` for 204.
    fn fetch(address: &str, path: &str, timeout: Duration) -> Result<Option<Value>, String> {
        let (status, body) = request(address, "GET", path, None, timeout)?;
        match status {
            200 => serde_json::from_str(&body).map(Some).map_err(|err| err.to_string()),
            204 => Ok(None),
            other => Err(format!("GET {path}: HTTP {other}")),
        }
    }

    fn post(address: &str, path: &str, body: &Value) -> Result<(), String> {
        let (status, _) = request(address, "POST", path, Some(&body.to_string()), Duration::from_secs(10))?;
        (200..300).contains(&status).then_some(()).ok_or_else(|| format!("POST {path}: HTTP {status}"))
    }

    fn request(
        address: &str,
        method: &str,
        path: &str,
        body: Option<&str>,
        timeout: Duration,
    ) -> Result<(u16, String), String> {
        let authority = address.trim_start_matches("http://");
        let mut stream = TcpStream::connect(authority).map_err(|err| err.to_string())?;
        stream.set_read_timeout(Some(timeout)).map_err(|err| err.to_string())?;
        stream.set_write_timeout(Some(Duration::from_secs(10))).map_err(|err| err.to_string())?;

        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
            body.map(str::len).unwrap_or(0)
        );
        stream.write_all(head.as_bytes()).map_err(|err| err.to_string())?;
        if let Some(body) = body {
            stream.write_all(body.as_bytes()).map_err(|err| err.to_string())?;
        }

        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).map_err(|err| err.to_string())?;
        let text = String::from_utf8_lossy(&raw);
        let (headers, body) = text.split_once("\r\n\r\n").ok_or_else(|| "malformed response".to_string())?;
        let status = headers
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse().ok())
            .ok_or_else(|| "malformed status line".to_string())?;

        let chunked = headers
            .lines()
            .any(|line| line.to_ascii_lowercase().starts_with("transfer-encoding: chunked"));
        let body = if chunked { dechunk(body) } else { body.to_string() };
        Ok((status, body))
    }
}