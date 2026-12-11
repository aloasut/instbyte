//! The menu bar and the menu-bar icon. Both are thin front ends over the same
//! handful of actions.

use std::sync::Mutex;

use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuEvent, MenuItem, SubmenuBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    App, AppHandle, Manager, Wry,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_opener::OpenerExt;

use crate::{server, windows};

const TRAY_ID: &str = "instbyte";
const PROJECT_URL: &str = "https://github.com/mohitgauniyal/instbyte";

/// Menu-bar icon as raw RGBA pixels, 44×44 (2x of 22pt). The tray scales it to
/// the menu bar's height, so the 2x bitmap stays sharp on Retina displays.
/// Black with alpha — macOS re-colours it for dark and light menu bars.
/// Drawn by `python3 scripts/make-icons.py`.
const TRAY_SIZE: u32 = 44;
const TRAY_RGBA: &[u8] = include_bytes!("../icons/tray-template.rgba");

/// The item that starts or stops the server; its label follows the status.
struct ToggleItem(Mutex<Option<MenuItem<Wry>>>);

pub fn install(app: &mut App) -> tauri::Result<()> {
    let toggle = build_menu(app)?;
    build_tray(app, &toggle)?;
    app.manage(ToggleItem(Mutex::new(Some(toggle))));
    app.on_menu_event(handle_event);
    Ok(())
}

/// Build the app-wide menu. Returns the start/stop item so the tray can share it.
fn build_menu(app: &App) -> tauri::Result<MenuItem<Wry>> {
    let item = |id: &str, text: &str, accelerator: Option<&str>| {
        MenuItem::<Wry>::with_id(app, id, text, true, accelerator)
    };

    let about = item("about", "关于 Instbyte", None)?;
    let settings = item("settings", "设置…", Some("CmdOrCtrl+,"))?;
    let restart = item("restart-server", "重启服务", None)?;
    let toggle = item("toggle-server", "停止服务", None)?;
    let browser = item("open-browser", "在浏览器中打开", None)?;
    let homepage = item("homepage", "Instbyte 项目主页", None)?;
    let reload = item("reload", "重新加载", Some("CmdOrCtrl+R"))?;

    // The Edit menu is not decoration: on macOS ⌘C, ⌘V and ⌘A only reach a
    // web view through menu items that carry those key equivalents.
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;

    let app_menu = SubmenuBuilder::new(app, "Instbyte")
        .item(&about)
        .separator()
        .item(&settings)
        .separator()
        .item(&restart)
        .item(&toggle)
        .item(&browser)
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text("隐藏 Instbyte")
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("全部显示")
        .separator()
        .quit_with_text("退出 Instbyte")
        .build()?;

    let view = SubmenuBuilder::new(app, "显示")
        .item(&reload)
        .separator()
        .fullscreen_with_text("进入全屏幕")
        .build()?;

    let window = SubmenuBuilder::new(app, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;

    let help = SubmenuBuilder::new(app, "帮助").item(&homepage).build()?;

    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&edit)
        .item(&view)
        .item(&window)
        .item(&help)
        .build()?;

    app.set_menu(menu)?;
    Ok(toggle)
}

fn build_tray(app: &App, toggle: &MenuItem<Wry>) -> tauri::Result<()> {
    let item = |id: &str, text: &str| MenuItem::<Wry>::with_id(app, id, text, true, None::<&str>);
    let menu = MenuBuilder::new(app)
        .item(&item("tray-show", "显示主窗口")?)
        .item(&item("tray-settings", "设置…")?)
        .item(&item("tray-browser", "在浏览器中打开")?)
        .item(&item("tray-copy", "复制访问地址")?)
        .separator()
        .item(toggle)
        .separator()
        .item(&item("quit", "退出 Instbyte")?)
        .build()?;

    let icon = Image::new_owned(TRAY_RGBA.to_vec(), TRAY_SIZE, TRAY_SIZE);
    TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .icon_templated(icon)
        // A left click shows the window; the menu is for the right click.
        .show_menu_on_left_click(false)
        .tooltip("Instbyte")
        .on_menu_event(|app, event| handle_event(app, event))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                windows::show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn handle_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        "about" => windows::open_settings(app, "about"),
        "settings" | "tray-settings" => windows::open_settings(app, ""),
        "restart-server" => server::restart(app),
        "toggle-server" => {
            if server::is_running(app) {
                server::stop(app);
            } else {
                server::start(app);
            }
        }
        "open-browser" | "tray-browser" => {
            if let Some(url) = server::address(app) {
                let _ = app.opener().open_url(url, None::<&str>);
            }
        }
        "tray-copy" => {
            if let Some(url) = server::address(app) {
                let _ = app.clipboard().write_text(url);
            }
        }
        "reload" => windows::reload_main(app),
        "homepage" => {
            let _ = app.opener().open_url(PROJECT_URL, None::<&str>);
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

/// Reflect the server status where the user glances: the tooltip under the
/// mouse and the label of the start/stop item.
pub fn status_changed(app: &AppHandle, status: &server::Status) {
    let text = match status {
        server::Status::Running { lan_url: Some(url), .. } | server::Status::Running { url, .. } => {
            format!("Instbyte · {url}")
        }
        _ => "Instbyte · 服务未运行".to_string(),
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(&text));
    }

    let Some(state) = app.try_state::<ToggleItem>() else { return };
    let Ok(guard) = state.0.lock() else { return };
    let Some(item) = guard.as_ref() else { return };
    let _ = item.set_text(if server::is_running(app) { "停止服务" } else { "启动服务" });
}

