//! Where the bundled pieces live on disk — inside a packaged .app as well as
//! under `tauri dev`, where nothing has been copied into a bundle yet.

use std::{
    env,
    path::PathBuf,
};
use tauri::{AppHandle, Manager};

/// Override for [`app_root`], handy while developing the shell.
pub const APP_DIR_ENV: &str = "INSTBYTE_DESKTOP_APP_DIR";
/// Override for [`node_binary`].
pub const NODE_ENV: &str = "INSTBYTE_DESKTOP_NODE";

/// Directory holding `sidecar.js`, `server/`, `client/` and `node_modules/`.
pub fn app_root(app: &AppHandle) -> Result<PathBuf, String> {
    let mut candidates = Vec::new();
    if let Some(dir) = env::var_os(APP_DIR_ENV) {
        candidates.push(PathBuf::from(dir));
    }
    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join("app"));
    }
    if let Some(bin_dir) = env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.to_path_buf())) {
        // Contents/MacOS/../Resources in a packaged app
        candidates.push(bin_dir.join("../Resources/app"));
        candidates.push(bin_dir.join("app"));
    }
    if cfg!(debug_assertions) {
        // `tauri dev`: read straight from the staged output.
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../desktop-runtime/app"));
    }

    for dir in candidates {
        if dir.join("sidecar.js").is_file() {
            return Ok(std::fs::canonicalize(&dir).unwrap_or(dir));
        }
    }
    Err("找不到应用负载（server/ 与 client/）。请先运行 `npm run desktop:prepare`。".into())
}

/// The Node runtime the app ships with, named `instbyte-server` so process
/// lists and the macOS firewall prompt say what it is.
pub fn node_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let staged = format!("instbyte-server-{}", env!("TARGET_TRIPLE"));
    let mut candidates = Vec::new();

    if let Some(path) = env::var_os(NODE_ENV) {
        candidates.push(PathBuf::from(path));
    }
    if let Ok(resources) = app.path().resource_dir() {
        candidates.push(resources.join("instbyte-server"));
        candidates.push(resources.join(&staged));
    }
    if let Some(bin_dir) = env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.to_path_buf())) {
        candidates.push(bin_dir.join("instbyte-server"));
        candidates.push(bin_dir.join(&staged));
    }
    if cfg!(debug_assertions) {
        candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries").join(&staged));
    }

    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| format!("找不到内置的 Node 运行时（{staged}）。请先运行 `npm run desktop:prepare`。"))
}