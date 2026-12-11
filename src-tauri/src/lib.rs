//! Instbyte for macOS: a thin native shell around the Instbyte server.
//!
//! The main window is the ordinary web UI, served on localhost by a Node
//! sidecar that this process starts and watches. Everything configurable lives
//! in the settings window; other devices reach the server over the LAN exactly
//! as they do with `npx instbyte`.

use tauri::Manager;

mod commands;
mod data;
mod menu;
mod paths;
mod server;
mod settings;
mod test_hook;
mod util;
mod windows;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The login item starts the app with this flag: serve, but stay off screen.
    let launched_at_login = std::env::args().any(|arg| arg == "--autostart");

    tauri::Builder::default()
        // First, so a second launch reaches the running instance instead of
        // starting a second server.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            util::guard("a second launch", || windows::show_main(app))
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::Builder::new().arg("--autostart").build())
        .manage(server::ServerManager::default())
        .invoke_handler(util::guarded(tauri::generate_handler![
            commands::get_state,
            commands::get_server_status,
            commands::save_settings,
            commands::pick_folder,
            commands::change_data_dir,
            commands::save_config,
            commands::choose_logo,
            commands::start_server,
            commands::stop_server,
            commands::restart_server,
            commands::open_in_browser,
            commands::finish_setup,
            commands::open_main_window,
            commands::open_settings,
            commands::reveal,
            commands::read_log,
            commands::copy_text,
            commands::open_link,
            commands::test_exit,
        ]))
        .setup(move |app| {
            menu::install(app)?;

            let handle = app.handle().clone();
            if settings::load(&handle).data_dir.is_some() {
                if launched_at_login {
                    server::hide_at_launch(&handle);
                }
                if settings::load(&handle).open_browser_on_start {
                    server::open_browser_after_start(&handle);
                }
                windows::create_main(&handle)?;
                server::start(&handle);
            } else {
                // First run: nothing to serve yet — start with the settings.
                windows::open_settings(&handle, "");
            }
            test_hook::start_app_link(handle.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != windows::MAIN {
                return;
            }
            let tauri::WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            api.prevent_close();

            let app = window.app_handle().clone();
            util::guard("the window's close", move || {
                if settings::load(&app).keep_running_after_close {
                    // The macOS way for an app that serves others: the window goes
                    // away, the server keeps running from the menu bar.
                    let _ = window.hide();
                } else {
                    app.exit(0);
                }
            });
        })
        .build(context())
        .expect("error while building Instbyte")
        .run(|app, event| {
            test_hook::trace(&event);
            // This callback is made from inside the system — an Apple event, a
            // window — where nobody catches a Rust panic: the process would
            // abort, the server with it. Whatever goes wrong is written down
            // instead, and the app lives on.
            util::guard("an app event", || match event {
                // Dock icon clicked.
                tauri::RunEvent::Reopen { .. } => windows::show_main(app),
                tauri::RunEvent::ExitRequested { code, api, .. } => {
                    // Losing its last window is not quitting for an app that lives
                    // in the menu bar. An exit that is meant — ⌘Q, the menu, the
                    // second instance — carries a code.
                    if code.is_none() {
                        api.prevent_exit();
                    }
                }
                tauri::RunEvent::Exit => server::shutdown(app),
                _ => {}
            });
        });
}

/// The context, with the test hook's CSP relaxation applied when active.
fn context() -> tauri::Context<tauri::Wry> {
    let mut context = tauri::generate_context!();
    test_hook::relax_csp(&mut context);
    context
}
