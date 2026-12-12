//! The app's windows: the main window — the web UI, served by the sidecar —
//! and the settings window, which is one of the app's own local pages.

use std::{
    path::PathBuf,
    thread,
    time::Duration,
};

use percent_encoding::percent_decode_str;
use tauri::{
    webview::{DownloadEvent, NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::{server, settings};

pub const MAIN: &str = "main";
pub const SETTINGS: &str = "settings";

/// The app's own pages: `tauri://localhost` on macOS (`http://tauri.localhost`
/// on Windows, for the day the shell is ported).
pub fn is_app_origin(url: &Url) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
}

/// A page the sidecar serves on this machine.
pub fn is_service(url: &Url) -> bool {
    url.scheme() == "http" && matches!(url.host_str(), Some("localhost") | Some("127.0.0.1") | Some("[::1]"))
}

fn allowed(url: &Url) -> bool {
    is_app_origin(url) || is_service(url) || matches!(url.scheme(), "about" | "blob" | "data")
}

/// The scheme of the web UI's links to the shell. That page is served to the
/// whole network, so it gets no bridge into the app; a navigation it starts is
/// all it can do, and the two here are all that is answered. Anything else
/// under the scheme is dropped — it never reaches the system's handler.
pub const APP_SCHEME: &str = "instbyte";

/// What a link of the web UI asks of the shell.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PageRequest {
    /// The settings window.
    Settings,
    /// The web UI again, in the default browser — for what a webview cannot do.
    OpenInBrowser,
}

/// The request in a link such as `instbyte://settings`, or none.
pub fn page_request(url: &Url) -> Option<PageRequest> {
    if url.scheme() != APP_SCHEME {
        return None;
    }
    match url.host_str() {
        Some("settings") => Some(PageRequest::Settings),
        Some("open-in-browser") => Some(PageRequest::OpenInBrowser),
        _ => None,
    }
}

/// Do what the page asked. Called from inside the webview's own delegates,
/// where a panic would take the app down: the work runs behind `util::guard`.
fn answer(app: &AppHandle, request: PageRequest) {
    match request {
        PageRequest::Settings => crate::util::guard("the settings request of the page", || open_settings(app, "")),
        PageRequest::OpenInBrowser => crate::util::guard("the browser request of the page", || {
            // This Mac's address, not the one on the network: only there is the
            // page a secure context, and what needs a browser — a screen
            // broadcast — needs one.
            let Some(url) = server::local_url(app) else { return };
            if crate::test_hook::open_in_browser(app, &url) {
                return;
            }
            let _ = app.opener().open_url(url, None::<&str>);
        }),
    }
}

fn current_url(window: &WebviewWindow) -> Option<Url> {
    window.url().ok()
}

/// Open the main window, creating it on first use. It starts on the local
/// splash page, which hands over to the web UI once the server answers.
pub fn create_main(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(MAIN) {
        return Ok(window);
    }

    let shell = app.clone();
    let builder = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("Instbyte")
        .inner_size(1200.0, 800.0)
        .min_inner_size(760.0, 540.0)
        .center()
        .visible(false)
        // The web UI uploads by drag and drop — WKWebView has to see the drops itself.
        .disable_drag_drop_handler()
        // Said to the page before it is read: it is in the app, where its links
        // to the shell are answered. No other browser that is shown it is told.
        .initialization_script("window.__INSTBYTE_DESKTOP__ = true;")
        .on_navigation(move |url| {
            if let Some(request) = page_request(&url) {
                answer(&shell, request);
                return false;
            }
            if url.scheme() == APP_SCHEME {
                return false;
            }
            if allowed(url) {
                return true;
            }
            // Anything else — a link somebody shared, a redirect — belongs in the browser.
            let _ = shell.opener().open_url(url.to_string(), None::<&str>);
            false
        })
        .on_new_window({
            let external = app.clone();
            move |url, _features| {
                if url.scheme() == APP_SCHEME {
                    if let Some(request) = page_request(&url) {
                        answer(&external, request);
                    }
                    return NewWindowResponse::Deny;
                }
                if is_service(&url) {
                    // "Open in new tab" on a file: a webview has no tabs, so make it a download.
                    download(&external, &url);
                } else if !is_app_origin(&url) && matches!(url.scheme(), "http" | "https") {
                    let _ = external.opener().open_url(url.to_string(), None::<&str>);
                }
                NewWindowResponse::Deny
            }
        })
        .on_download(|webview, event| {
            let app = webview.app_handle().clone();
            handle_download(&app, event)
        })
        .on_document_title_changed(|webview, title| {
            // The web UI sets its title to the configured app name.
            let title = if title.trim().is_empty() { "Instbyte".to_string() } else { title };
            let _ = webview.set_title(&title);
        })
        .on_page_load(|window, payload| {
            crate::test_hook::page_load(&window, payload.event());
            if payload.event() == PageLoadEvent::Finished {
                crate::test_hook::inject(&window);
            }
        });
    #[cfg(debug_assertions)]
    let builder = builder.devtools(true);

    builder.build()
}
/// Ask the page to fetch the URL as a file. That runs it through the webview's
/// own download handling, with the session's cookies and auth.
fn download(app: &AppHandle, url: &Url) {
    let Some(window) = app.get_webview_window(MAIN) else { return };
    let target = serde_json::to_string(&url.to_string()).unwrap_or_else(|_| "\"\"".into());
    let script = format!(
        "(()=>{{const a=document.createElement('a');a.href={target};a.download='';document.body.appendChild(a);a.click();a.remove();}})()"
    );
    let _ = window.eval(&script);
}

/// Save downloads into the user's Downloads folder — a webview has no
/// download bar, so without this clicking a file would do nothing visible.
fn handle_download(app: &AppHandle, event: DownloadEvent<'_>) -> bool {
    match event {
        DownloadEvent::Requested { url, destination } => match download_target(app, &url) {
            Some(path) => {
                *destination = path;
                true
            }
            None => false,
        },
        DownloadEvent::Finished { path: Some(path), .. } => {
            // Feedback that the file arrived, the way a browser's download shelf would.
            if settings::load(app).reveal_downloads {
                let _ = app.opener().reveal_item_in_dir(&path);
            }
            true
        }
        _ => true,
    }
}

/// File name a download should get: the last segment of the URL, decoded.
fn file_name(url: &Url) -> String {
    let last = url.path_segments().and_then(|mut segments| segments.next_back()).unwrap_or_default();
    let decoded = percent_decode_str(last).decode_utf8_lossy().trim().to_string();
    if decoded.is_empty() { "download".to_string() } else { decoded }
}

/// `<Downloads>/<name>`, or `<name> 2`, `<name> 3`… when that is taken.
fn download_target(app: &AppHandle, url: &Url) -> Option<PathBuf> {
    let dir = app.path().download_dir().ok()?;
    let name = file_name(url);
    let first = dir.join(&name);
    if !first.exists() {
        return Some(first);
    }

    let dot = name.rfind('.').filter(|at| *at > 0);
    let (stem, extension) = match dot {
        Some(at) => (&name[..at], &name[at..]),
        None => (name.as_str(), ""),
    };
    (2..10_000)
        .map(|count| dir.join(format!("{stem} {count}{extension}")))
        .find(|candidate| !candidate.exists())
}

pub fn show_main(app: &AppHandle) {
    // Until a folder has been chosen there is nothing to show but the welcome.
    if settings::load(app).data_dir.is_none() {
        open_settings(app, "");
        return;
    }
    server::request_show(app);
    let window = match create_main(app) {
        Ok(window) => window,
        Err(err) => return crate::log_line!("cannot open the main window: {err}"),
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    crate::test_hook::keep_in_front(&window);
}

/// Replace the web UI with the local splash page. It shows what the server is
/// doing and navigates back to the UI when the server is ready again.
pub fn show_splash(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN) else { return };
    let on_service_page = current_url(&window).map(|url| is_service(&url)).unwrap_or(false);
    if on_service_page {
        let _ = window.eval("location.replace('tauri://localhost/index.html')");
    }
}

/// The server is up. `show` is false for a login-item launch: the window is
/// kept around unloaded on screen, ready for the menu bar to bring it up.
pub fn server_running(app: &AppHandle, show: bool, open_browser: bool) {
    if show {
        show_main(app);
    } else if let Err(err) = create_main(app) {
        crate::log_line!("cannot prepare the main window: {err}");
    }
    if open_browser {
        if let Some(url) = server::local_url(app) {
            let _ = app.opener().open_url(url, None::<&str>);
        }
    }
}

/// The server is not coming up. The message is on the splash page, so the
/// window has to be on screen for it to be seen — unless the app was launched
/// at login and is meant to stay out of the way; the menu bar says so then.
pub fn server_failed(app: &AppHandle) {
    if server::stays_hidden(app) {
        return;
    }
    show_main(app);
}

pub fn reload_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.eval("location.reload()");
    }
}

/// The settings window. `tab` picks the section to show; an existing window
/// switches to it instead of a second one opening.
pub fn open_settings(app: &AppHandle, tab: &str) {
    if let Some(window) = app.get_webview_window(SETTINGS) {
        if !tab.is_empty() {
            let tab = serde_json::to_string(tab).unwrap_or_else(|_| "\"\"".into());
            let _ = window.eval(&format!("window.location.hash = #{tab}"));
        }
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }

    let page = if tab.is_empty() { "settings.html".to_string() } else { format!("settings.html#{tab}") };
    let built = WebviewWindowBuilder::new(app, SETTINGS, WebviewUrl::App(page.into()))
        .title("Instbyte 设置")
        .inner_size(900.0, 680.0)
        .min_inner_size(740.0, 540.0)
        .center()
        .resizable(true)
        // Shown once the page has painted, so it never flashes blank.
        .visible(false)
        .on_page_load(|window, payload| {
            crate::test_hook::page_load(&window, payload.event());
            if payload.event() == PageLoadEvent::Finished {
                let _ = window.show();
                let _ = window.set_focus();
                crate::test_hook::inject(&window);
            }
        })
        .build();

    match built {
        Ok(window) => {
            // In case the load event never arrives.
            let fallback = window.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_secs(2));
                let _ = fallback.show();
            });
        }
        Err(err) => crate::log_line!("cannot open the settings window: {err}"),
    }
}

pub fn close_settings(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(SETTINGS) {
        let _ = window.close();
    }
}
