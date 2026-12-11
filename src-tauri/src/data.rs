//! The data directory: one folder the user chose, holding everything the
//! server persists. The same layout `npx instbyte` uses for `instbyte-data/`.
//!
//!   <data>/db.sqlite               index of every shared item
//!   <data>/uploads/YYYY/MM/…       uploaded files and text mirrors
//!   <data>/instbyte.config.json    server configuration (auth, retention, branding…)
//!   <data>/branding/               a custom logo, when one was chosen
//!   <data>/.runtime.json           address of the running server, written by it

use std::{
    fs,
    path::{Path, PathBuf},
};
use serde_json::Value;

pub const DB_FILE: &str = "db.sqlite";
pub const UPLOADS_DIR: &str = "uploads";
pub const CONFIG_FILE: &str = "instbyte.config.json";
pub const RUNTIME_FILE: &str = ".runtime.json";
pub const BRANDING_DIR: &str = "branding";

/// Everything that belongs to a data directory and moves with it.
const CONTENT: [&str; 4] = [DB_FILE, UPLOADS_DIR, CONFIG_FILE, BRANDING_DIR];

/// Create the directory when missing and make sure it is actually writable.
pub fn prepare(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|err| format!("无法创建目录 {}：{err}", dir.display()))?;
    fs::create_dir_all(dir.join(UPLOADS_DIR)).map_err(|err| format!("无法创建 {}：{err}", dir.join(UPLOADS_DIR).display()))?;

    let probe = dir.join(".instbyte-write-test");
    fs::write(&probe, b"ok").map_err(|err| format!("无法写入目录 {}：{err}", dir.display()))?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

pub fn config_path(dir: &Path) -> PathBuf {
    dir.join(CONFIG_FILE)
}

/// The server configuration as the user wrote it. Unknown keys are kept as
/// they are, so a hand-edited file survives a round trip through the UI.
/// The second element is a message when the file exists but cannot be used.
pub fn read_config(dir: &Path) -> Result<(Value, Option<String>), String> {
    let path = config_path(dir);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok((empty(), None)),
        Err(err) => return Err(format!("无法读取 {}：{err}", path.display())),
    };

    match serde_json::from_str::<Value>(&raw) {
        Ok(value) if value.is_object() => Ok((value, None)),
        Ok(_) => Ok((empty(), Some(format!("{CONFIG_FILE} 的顶层必须是一个 JSON 对象。")))),
        Err(err) => Ok((empty(), Some(format!("{CONFIG_FILE} 不是合法的 JSON：{err}")))),
    }
}

pub fn write_config(dir: &Path, config: &Value) -> Result<(), String> {
    let path = config_path(dir);
    let mut json = serde_json::to_string_pretty(config).map_err(|err| err.to_string())?;
    json.push('\n');
    crate::util::atomic_write(&path, json.as_bytes())
}

pub fn empty() -> Value {
    Value::Object(Default::default())
}

fn field<'a>(config: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let mut current = config;
    for key in keys {
        current = current.get(key)?;
    }
    Some(current)
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_digit())
}

fn is_size(text: &str) -> bool {
    let text = text.trim();
    let split = text.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(text.len());
    let (number, unit) = (text[..split].trim(), text[split..].trim_end().to_ascii_uppercase());
    let number = number.strip_suffix('.').unwrap_or(number);
    let ok_number = is_digits(number) || number.split_once('.').map(|(a, b)| is_digits(a) && is_digits(b)).unwrap_or(false);
    ok_number && matches!(unit.as_str(), "KB" | "MB" | "GB")
}

fn is_retention(text: &str) -> bool {
    let text = text.trim();
    if text.eq_ignore_ascii_case("never") {
        return true;
    }
    let unit = text.chars().last().filter(|c| c.is_ascii_alphabetic());
    text.strip_suffix(|c: char| c.is_ascii_alphabetic()).map(is_digits).unwrap_or(false)
        && matches!(unit.map(|c| c.to_ascii_uppercase()), Some('H') | Some('D'))
}

/// Reject values the server would silently ignore or misread, so a typo in
/// the settings window is an error there instead of a surprise later.
pub fn validate_config(config: &Value) -> Result<(), String> {
    if !config.is_object() {
        return Err("配置的顶层必须是一个 JSON 对象。".into());
    }

    for (keys, label) in [
        (&["auth", "passphrase"][..], "访问密码"),
        (&["branding", "appName"][..], "应用名称"),
        (&["branding", "logoPath"][..], "Logo 路径"),
        (&["branding", "faviconPath"][..], "网站图标路径"),
    ] {
        match field(config, keys) {
            Some(Value::String(_)) | None => {}
            Some(_) => return Err(format!("{label}必须是字符串。")),
        }
    }

    if let Some(value) = field(config, &["branding", "primaryColor"]) {
        match value {
            Value::String(color) if color.len() == 7 && color.starts_with('#') && color[1..].chars().all(|c| c.is_ascii_hexdigit()) => {}
            _ => return Err("主色必须是 #RRGGBB 格式，例如 #7c3aed。".into()),
        }
    }

    match field(config, &["storage", "maxFileSize"]) {
        Some(Value::String(size)) if !is_size(size) => return Err("单文件大小上限的格式应形如 500MB、2GB。".into()),
        Some(Value::String(_)) | Some(Value::Number(_)) | None => {}
        Some(_) => return Err("单文件大小上限必须写成带单位的字符串，例如 2GB。".into()),
    }

    match field(config, &["storage", "retention"]) {
        Some(Value::String(window)) if !is_retention(window) => return Err("保留时长请写小时数或天数（如 24h、7d），或 never。".into()),
        Some(Value::String(_)) | Some(Value::Number(_)) | None => {}
        Some(_) => return Err("保留时长必须是字符串，例如 24h 或 never。".into()),
    }

    if let Some(Value::Array(servers)) = field(config, &["broadcast", "iceServers"]) {
        for server in servers {
            let urls = match server.get("urls") {
                Some(Value::String(_)) | Some(Value::Array(_)) => true,
                _ => false,
            };
            if !server.is_object() || !urls {
                return Err("ICE 服务器的每一项都必须是带 urls 字段的对象，例如 {\"urls\":\"stun:host:3478\"}。".into());
            }
        }
    } else if field(config, &["broadcast", "iceServers"]).is_some() {
        return Err("ICE 服务器必须是一个数组；写成 [] 表示纯局域网。".into());
    }

    Ok(())
}

/// Move or copy the content of one data directory into another.
pub fn copy_content(source: &Path, target: &Path) -> Result<(), String> {
    if target.join(DB_FILE).exists() {
        return Err("所选目录里已经有 Instbyte 的数据（db.sqlite）。请换一个空目录，或选择不迁移。".into());
    }
    for name in CONTENT {
        let from = source.join(name);
        if from.exists() {
            crate::util::copy_tree(&from, &target.join(name))?;
        }
    }
    Ok(())
}