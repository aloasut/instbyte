//! Small helpers shared across the app.

use std::{fs, path::Path};

/// A line on stderr, for whoever launched the app. Unlike `eprintln!`, a stderr
/// that cannot be written to — a pipe whose reader is gone, as for an app that
/// outlives the terminal it was started from — is no reason to die: `eprintln!`
/// panics on a failed write, and from inside one of the system's callbacks a
/// panic aborts the whole process.
#[macro_export]
macro_rules! log_line {
    ($($arg:tt)*) => {{
        let line = format!("{}\n", format_args!($($arg)*));
        let _ = ::std::io::Write::write_all(&mut ::std::io::stderr(), line.as_bytes());
    }};
}

/// Run `work`; a panic inside it is written down instead of unwinding into the
/// system's code. The callbacks of the app — an Apple event, a window's, a page's
/// command — are made from inside AppKit and WebKit, where nobody catches a
/// Rust panic: the process aborts, and the server with it.
pub fn guard(what: &str, work: impl FnOnce()) {
    if let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
        log_line!("cannot handle {what}: {}", described(&panic));
    }
}

/// The command handler, inside such a guard: a panicking command answers the
/// page with an error instead of leaving it waiting — or taking the app down.
pub fn guarded<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let resolver = invoke.resolver.clone();
        let command = invoke.message.command().to_string();
        match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handler(invoke))) {
            Ok(handled) => handled,
            Err(panic) => {
                log_line!("cannot run the command {command}: {}", described(&panic));
                resolver.reject("Instbyte 内部出了错，请重试".to_string());
                true
            }
        }
    }
}

fn described(panic: &(dyn std::any::Any + Send)) -> &str {
    if let Some(text) = panic.downcast_ref::<String>() {
        return text;
    }
    panic.downcast_ref::<&str>().copied().unwrap_or("原因不明")
}

/// Write a file whole: the content lands in a sibling temp file first and is
/// renamed into place, so a crash mid-write can never leave a half-written
/// settings or config file behind.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| format!("{}：没有上级目录", path.display()))?;
    fs::create_dir_all(parent).map_err(|err| format!("无法创建目录 {}：{err}", parent.display()))?;

    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(".tmp");
    let temp = parent.join(name);

    fs::write(&temp, bytes).map_err(|err| format!("无法写入 {}：{err}", temp.display()))?;
    if let Err(err) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(format!("无法写入 {}：{err}", path.display()));
    }
    Ok(())
}

/// Copy a file or a whole directory tree into `target`, which must not exist yet.
pub fn copy_tree(source: &Path, target: &Path) -> Result<(), String> {
    if source.is_dir() {
        fs::create_dir_all(target).map_err(|err| format!("无法创建 {}：{err}", target.display()))?;
        for entry in fs::read_dir(source).map_err(|err| format!("无法读取 {}：{err}", source.display()))? {
            let entry = entry.map_err(|err| err.to_string())?;
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else if source.is_file() {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|err| format!("无法创建 {}：{err}", parent.display()))?;
        }
        fs::copy(source, target).map_err(|err| format!("无法复制 {}：{err}", source.display()))?;
    }
    Ok(())
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard base64 with padding — enough for a data URL, with no dependency.
pub fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(BASE64[(n >> 18) as usize & 63] as char);
        out.push(BASE64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { BASE64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { BASE64[n as usize & 63] as char } else { '=' });
    }
    out
}