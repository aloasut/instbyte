//! The shell's own settings — where the data directory is, which port to
//! prefer, and how the app should behave. Everything the *server* can be
//! configured with lives in `instbyte.config.json` inside the data directory
//! instead (see [`crate::data`]).

use std::{
    fs,
    path::PathBuf,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const DEFAULT_PORT: u16 = 3000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    /// `None` until the first run has chosen a folder.
    pub data_dir: Option<String>,
    /// Preferred port. The next free one is used when this is taken.
    pub port: u16,
    pub open_on_login: bool,
    /// Closing the main window hides it and keeps serving from the menu bar.
    pub keep_running_after_close: bool,
    pub open_browser_on_start: bool,
    /// Show a finished download in Finder, in place of a browser's download bar.
    pub reveal_downloads: bool,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            data_dir: None,
            port: DEFAULT_PORT,
            open_on_login: false,
            keep_running_after_close: true,
            open_browser_on_start: false,
            reveal_downloads: true,
        }
    }
}

impl AppSettings {
    pub fn data_path(&self) -> Result<PathBuf, String> {
        self.data_dir
            .as_deref()
            .map(PathBuf::from)
            .ok_or_else(|| "尚未选择数据目录。".to_string())
    }
}

fn file_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("settings.json"))
        .map_err(|err| format!("无法定位设置目录：{err}"))
}

pub fn load(app: &AppHandle) -> AppSettings {
    let path = match file_path(app) {
        Ok(path) => path,
        Err(_) => return AppSettings::default(),
    };
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(_) => return AppSettings::default(),
    };

    match serde_json::from_str(&raw) {
        Ok(settings) => settings,
        Err(err) => {
            // Keep the unreadable file: it is the only record of the data directory.
            crate::log_line!("settings.json could not be read ({err}); starting from defaults");
            let _ = fs::rename(&path, path.with_extension("json.broken"));
            AppSettings::default()
        }
    }
}

pub fn save(app: &AppHandle, settings: &AppSettings) -> Result<(), String> {
    let path = file_path(app)?;
    let mut json = serde_json::to_string_pretty(settings).map_err(|err| err.to_string())?;
    json.push('\n');
    crate::util::atomic_write(&path, json.as_bytes())
}

/// Change one or more fields and persist.
pub fn update(app: &AppHandle, change: impl FnOnce(&mut AppSettings)) {
    let mut settings = load(app);
    change(&mut settings);
    if let Err(err) = save(app, &settings) {
        crate::log_line!("could not save settings: {err}");
    }
}