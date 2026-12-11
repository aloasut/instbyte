//! Commands the app's local pages call over IPC.
//!
//! Every command first checks that its caller is one of those pages. The web
//! UI in the main window is served over HTTP by the sidecar; it is the same
//! trusted code, but a page loaded from the network never gets to drive the
//! shell.

use std::{
    fs,
    path::{Path, PathBuf},
};

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::{
    data,
    server::{self, Status},
    settings::{self, AppSettings},
    windows,
};

/// Hosts the settings window may open in the browser.
const LINK_HOSTS: [&str; 3] = ["github.com", "nodejs.org", "www.npmjs.com"];

fn local_ui(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|err| format!("无法确认调用页面：{err}"))?;
    if !windows::is_app_origin(&url) {
        return Err("这个操作只能从 Instbyte 自带的界面执行。".into());
    }
    Ok(())
}

/// Everything the settings window shows, in one round trip.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppState {
    /// No data directory chosen yet — the window shows the welcome flow.
    first_run: bool,
    settings: AppSettings,
    status: Status,
    /// `instbyte.config.json` as written, unknown keys included.
    config: serde_json::Value,
    /// Set when the config file exists but cannot be read or parsed.
    config_error: Option<String>,
    /// The file's text when it could not be parsed, for the raw editor.
    config_raw: Option<String>,
    config_path: Option<String>,
    log_path: String,
    app_version: String,
    node_version: String,
    /// Offered on first run: `~/Documents/Instbyte`.
    suggested_data_dir: Option<String>,
}

/// Offered on first run: `~/Documents/Instbyte`.
fn suggested_data_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Documents").join("Instbyte"))
}

fn snapshot(app: &AppHandle) -> AppState {
    let mut settings = settings::load(app);
    let first_run = settings.data_dir.is_none();

    // The login item is the source of truth; the setting only mirrors it.
    settings.open_on_login = app.autolaunch().is_enabled().unwrap_or(settings.open_on_login);

    let (config, config_error, config_path, config_raw) = match settings.data_path() {
        Ok(dir) => {
            let (config, config_error) = data::read_config(&dir).unwrap_or_else(|_| (data::empty(), None));
            let path = data::config_path(&dir);
            let shown = config_error.is_none() || path.exists();
            // The text behind a file that could not be parsed, for the raw editor.
            let raw = config_error.as_ref().and_then(|_| fs::read_to_string(&path).ok());
            (config, config_error, shown.then(|| path.display().to_string()), raw)
        }
        Err(_) => (data::empty(), None, None, None),
    };

    AppState {
        first_run,
        settings,
        status: server::status(app),
        config,
        config_error,
        config_raw,
        config_path,
        log_path: server::log_path(app).display().to_string(),
        app_version: app.package_info().version.to_string(),
        node_version: server::node_version(app).to_string(),
        suggested_data_dir: suggested_data_dir().map(|dir| dir.display().to_string()),
    }
}

/* ========================
   STATE
============================ */

#[tauri::command]
pub async fn get_state(window: WebviewWindow) -> Result<AppState, String> {
    local_ui(&window)?;
    Ok(snapshot(window.app_handle()))
}

#[tauri::command]
pub async fn get_server_status(window: WebviewWindow) -> Result<Status, String> {
    local_ui(&window)?;
    Ok(server::status(window.app_handle()))
}

/* ========================
   APP SETTINGS
============================ */

#[tauri::command]
pub async fn save_settings(window: WebviewWindow, settings: AppSettings) -> Result<AppState, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();

    if settings.port == 0 {
        return Err("端口必须在 1 到 65535 之间。".into());
    }
    // The data directory has its own command: it stops the server and moves data.
    let mut settings = settings;
    settings.data_dir = settings::load(&app).data_dir;
    settings::save(&app, &settings)?;
    sync_login_item(&app, settings.open_on_login)?;

    Ok(snapshot(&app))
}

fn sync_login_item(app: &AppHandle, wanted: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    let current = manager.is_enabled().map_err(|err| format!("无法读取登录项状态：{err}"))?;
    if current == wanted {
        return Ok(());
    }
    let change = if wanted { manager.enable() } else { manager.disable() };
    change.map_err(|err| {
        if wanted {
            format!("无法设置开机启动：{err}")
        } else {
            format!("无法取消开机启动：{err}")
        }
    })
}

#[tauri::command]
pub async fn pick_folder(window: WebviewWindow, start: Option<String>) -> Result<Option<String>, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();

    let mut dialog = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("选择数据目录")
        .set_can_create_directories(true);
    if let Some(start) = start.filter(|start| Path::new(start).is_dir()) {
        dialog = dialog.set_directory(start);
    }
    Ok(dialog.blocking_pick_folder().map(|folder| folder.to_string()))
}

/// Point the app at another data directory. With `migrate`, the existing
/// content is copied over first; the old folder is left untouched as a backup.
#[tauri::command]
pub async fn change_data_dir(window: WebviewWindow, new_dir: String, migrate: bool) -> Result<AppState, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();

    let target = PathBuf::from(new_dir.trim());
    if target.as_os_str().is_empty() {
        return Err("请选择一个目录。".into());
    }
    let source = settings::load(&app).data_path().ok();

    // Check what can be checked before anything is stopped.
    data::prepare(&target)?;
    if migrate {
        let Some(source) = source.as_deref() else {
            return Err("当前没有数据目录，无法迁移。".into());
        };
        if same_folder(Path::new(source), &target) {
            return Err("新目录与当前目录相同。".into());
        }
    }

    // The database must not be written to while it is copied.
    let was_up = !matches!(server::status(&app), Status::Stopped);
    server::stop(&app);
    server::wait_for_stop(&app);

    let outcome: Result<(), String> = (|| {
        if let Some(source) = source.as_deref().filter(|_| migrate) {
            data::copy_content(Path::new(source), &target)?;
        }
        settings::update(&app, |settings| settings.data_dir = Some(target.display().to_string()));
        Ok(())
    })();

    // A server that was up — or trying to come up — is brought back; one that
    // was stopped stays stopped, so first run can save its port before starting.
    if was_up {
        server::start(&app);
    }
    outcome?;
    Ok(snapshot(&app))
}

fn same_folder(a: &Path, b: &Path) -> bool {
    let canonical = |path: &Path| fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical(a) == canonical(b)
}

/* ========================
   SERVER CONFIGURATION (instbyte.config.json)
============================ */

#[tauri::command]
pub async fn save_config(window: WebviewWindow, config: serde_json::Value) -> Result<AppState, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    let dir = settings::load(&app).data_path()?;

    data::validate_config(&config)?;
    data::write_config(&dir, &config)?;

    Ok(snapshot(&app))
}

/// What choosing a logo produced.
#[derive(Serialize)]
pub struct LogoPick {
    /// Value for `branding.logoPath`, relative to the data directory.
    rel_path: String,
    /// The image as a data URL, for previewing before the server restarts.
    preview: Option<String>,
}

/// Copy a logo the user picked into the data directory, next to the config
/// that points at it, so the folder stays self-contained.
#[tauri::command]
pub async fn choose_logo(window: WebviewWindow) -> Result<Option<LogoPick>, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    let dir = settings::load(&app).data_path()?;

    let picked = app
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("选择 Logo")
        .add_filter("图片", &["png", "jpg", "jpeg", "gif", "webp", "svg"])
        .blocking_pick_file();
    let Some(picked) = picked else { return Ok(None) };
    let picked = picked.into_path().map_err(|err| format!("无法读取所选图片：{err}"))?;

    let extension = picked
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .filter(|ext| matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg"))
        .unwrap_or_else(|| "png".to_string());

    let branding = dir.join(data::BRANDING_DIR);
    fs::create_dir_all(&branding).map_err(|err| format!("无法创建 {}：{err}", branding.display()))?;
    // Drop an earlier logo of a different type, so only one is in the folder.
    if let Ok(entries) = fs::read_dir(&branding) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with("logo.") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let target = branding.join(format!("logo.{extension}"));
    fs::copy(&picked, &target).map_err(|err| format!("无法复制 Logo：{err}"))?;

    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "image/svg+xml",
    };
    let preview = fs::read(&target).ok().filter(|bytes| bytes.len() <= 4 * 1024 * 1024).map(|bytes| {
        format!("data:{mime};base64,{}", crate::util::base64(&bytes))
    });

    Ok(Some(LogoPick {
        rel_path: format!("./{}/logo.{extension}", data::BRANDING_DIR),
        preview,
    }))
}

/* ========================
   SERVER CONTROL
============================ */

#[tauri::command]
pub async fn start_server(window: WebviewWindow) -> Result<Status, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    server::start(&app);
    Ok(server::status(&app))
}

#[tauri::command]
pub async fn stop_server(window: WebviewWindow) -> Result<Status, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    server::stop(&app);
    Ok(server::status(&app))
}

#[tauri::command]
pub async fn restart_server(window: WebviewWindow) -> Result<Status, String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    server::restart(&app);
    Ok(server::status(&app))
}

#[tauri::command]
pub async fn open_in_browser(window: WebviewWindow) -> Result<(), String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    let url = server::address(&app).ok_or_else(|| "服务还没有启动。".to_string())?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|err| format!("无法打开浏览器：{err}"))
}

/* ========================
   AROUND THE APP
============================ */

/// The welcome flow is done: open the main window and start serving.
#[tauri::command]
pub async fn finish_setup(window: WebviewWindow) -> Result<(), String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    if settings::load(&app).data_dir.is_none() {
        return Err("请先选择数据目录。".into());
    }
    windows::close_settings(&app);
    windows::show_main(&app);
    server::start(&app);
    Ok(())
}

#[tauri::command]
pub async fn open_main_window(window: WebviewWindow) -> Result<(), String> {
    local_ui(&window)?;
    windows::show_main(window.app_handle());
    Ok(())
}

#[tauri::command]
pub async fn open_settings(window: WebviewWindow, tab: Option<String>) -> Result<(), String> {
    local_ui(&window)?;
    windows::open_settings(window.app_handle(), tab.as_deref().unwrap_or_default());
    Ok(())
}

/// Show a folder in Finder, or a file selected in its folder.
#[tauri::command]
pub async fn reveal(window: WebviewWindow, target: String) -> Result<(), String> {
    local_ui(&window)?;
    let app = window.app_handle().clone();
    let dir = settings::load(&app).data_path()?;
    let opener = app.opener();

    match target.as_str() {
        "data" => {
            fs::create_dir_all(&dir).map_err(|err| format!("无法打开 {}：{err}", dir.display()))?;
            opener.open_path(dir.display().to_string(), None::<&str>).map_err(|err| format!("无法打开数据目录：{err}"))
        }
        "uploads" => {
            let path = dir.join(data::UPLOADS_DIR);
            fs::create_dir_all(&path).map_err(|err| format!("无法打开 {}：{err}", path.display()))?;
            opener.open_path(path.display().to_string(), None::<&str>).map_err(|err| format!("无法打开 uploads 目录：{err}"))
        }
        "config" => {
            let path = data::config_path(&dir);
            if !path.exists() {
                data::write_config(&dir, &data::empty())?;
            }
            opener
                .reveal_item_in_dir(&path)
                .map_err(|err| format!("无法显示 {}：{err}", path.display()))
        }
        "logs" => {
            server::touch_log(&app)?;
            let path = server::log_path(&app);
            opener
                .reveal_item_in_dir(&path)
                .map_err(|err| format!("无法显示 {}：{err}", path.display()))
        }
        _ => Err("未知的打开目标。".into()),
    }
}

#[tauri::command]
pub async fn read_log(window: WebviewWindow, lines: Option<usize>) -> Result<Vec<String>, String> {
    local_ui(&window)?;
    Ok(server::log_lines(window.app_handle(), lines.unwrap_or(200)))
}

#[tauri::command]
pub async fn copy_text(window: WebviewWindow, text: String) -> Result<(), String> {
    local_ui(&window)?;
    window
        .app_handle()
        .clipboard()
        .write_text(text)
        .map_err(|err| format!("无法写入剪贴板：{err}"))
}

/// Open one of the project links in the default browser.
#[tauri::command]
pub async fn open_link(window: WebviewWindow, url: String) -> Result<(), String> {
    local_ui(&window)?;
    let parsed = url::Url::parse(&url).map_err(|_| "链接无效。".to_string())?;
    let allowed = parsed.scheme() == "https"
        && parsed.host_str().map(|host| LINK_HOSTS.contains(&host)).unwrap_or(false);
    if !allowed {
        return Err("只允许打开 Instbyte 项目相关的链接。".into());
    }
    window
        .app_handle()
        .opener()
        .open_url(parsed.to_string(), None::<&str>)
        .map_err(|err| format!("无法打开浏览器：{err}"))
}

/// Test hook: quit the app the way ⌘Q does, including stopping the server.
/// Only available while `npm run desktop:test` is driving the app.
#[tauri::command]
pub async fn test_exit(window: WebviewWindow) -> Result<(), String> {
    local_ui(&window)?;
    if !crate::test_hook::enabled() {
        return Err("test hook is off".into());
    }
    window.app_handle().exit(0);
    Ok(())
}
