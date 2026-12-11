mod config;
mod daemon;
mod help;
mod ipc;
mod jobs;
mod menu;
mod native;
mod port;
mod quit;
mod service;

use serde_json::json;
use service::{Action, Shell};
use std::{
    process::{Command, Stdio},
    sync::atomic::Ordering,
    thread,
};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Emitter, Manager, RunEvent, Url, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_window_state::StateFlags;

fn is_remote(app: &AppHandle, url: &Url) -> bool {
    daemon::local_port(url)
        .is_some_and(|p| p == app.state::<Shell>().remote_port.load(Ordering::Acquire))
}
fn allowed(app: &AppHandle, url: &Url) -> bool {
    is_remote(app, url)
        || (url.scheme() == "tauri"
            && url.host_str() == Some("localhost")
            && url.port().is_none()
            && url.username().is_empty()
            && url.password().is_none())
}
fn external(app: &AppHandle, url: &Url) {
    if matches!(url.scheme(), "http" | "https") {
        if let Err(e) = Command::new("/usr/bin/open")
            .arg(url.as_str())
            .stdin(Stdio::null())
            .spawn()
        {
            notice(app, true, &e.to_string());
        }
    }
}

fn activate(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = app.show();
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
pub fn notice(app: &AppHandle, error: bool, message: &str) {
    let _ = app.emit_to(
        "main",
        "desktop:notice",
        json!({"kind":if error{"error"}else{"status"},"message":message}),
    );
}
fn notify_background(app: &AppHandle, message: &str) {
    if app
        .get_webview_window("main")
        .is_some_and(|w| !w.is_visible().unwrap_or(false) || !w.is_focused().unwrap_or(false))
    {
        if let Err(e) = app
            .notification()
            .builder()
            .title("ChromaScript")
            .body(message)
            .show()
        {
            app.state::<Shell>()
                .paths
                .log(&format!("无法发送系统通知：{e}"));
        }
    }
}

fn main() {
    let paths = config::Paths::discover();
    let geometry = paths.config.with_file_name("window-state.json");
    let (shell, rx) = Shell::new(paths);
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            activate(app)
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .with_filename(geometry.to_string_lossy())
                .build(),
        )
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(shell)
        .manage(native::Downloads::default())
        .invoke_handler(tauri::generate_handler![
            ipc::desktop_info,
            ipc::desktop_service_status,
            ipc::desktop_retry_service,
            ipc::desktop_relaunch_session,
            ipc::desktop_open_logs,
            ipc::desktop_quit,
            ipc::desktop_set_menu_state,
            ipc::desktop_pick_directory,
            ipc::desktop_pick_files
        ])
        .on_menu_event(|app, event| menu::handle(app, event.id().as_ref()))
        .setup(move |app| {
            menu::install(app)?;
            let nav = app.handle().clone();
            let window = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .incognito(std::env::var_os("CHROMASCRIPT_EPHEMERAL_WEBVIEW").is_some())
                // Wry's URL-only callbacks lack frame and gesture information. The
                // WK delegates handle explicit editor links, including new-window links.
                .on_navigation(move |url| allowed(&nav, url))
                .on_new_window(|_, _| NewWindowResponse::Deny)
                // Enables WebKit download policy. The native delegate receives the original
                // suggested name and tracks simultaneous WKDownloads through completion.
                .on_download(|_, _| true)
                .on_page_load(|window, payload| {
                    // A new top-level document must register its own editor.
                    // An in-place cookie renewal never navigates the WebView.
                    if payload.event() == PageLoadEvent::Started
                        && is_remote(window.app_handle(), payload.url())
                    {
                        let shell = window.state::<Shell>();
                        if shell.page_loaded.swap(false, Ordering::AcqRel) {
                            let _ = shell.send(Action::EditorNavigated);
                        }
                    }
                    if payload.event() != PageLoadEvent::Finished {
                        return;
                    }
                    // A restored fullscreen window may never resize after the page subscribes.
                    let _ = window.emit("desktop:window", ipc::window_state(&window));
                })
                .build()?;
            let app_handle = app.handle().clone();
            window.with_webview(move |view| native::install(&app_handle, view.inner()))?;
            let events = window.clone();
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = events.hide();
                }
                WindowEvent::Focused(_) | WindowEvent::Resized(_) => {
                    let _ = events.emit("desktop:window", ipc::window_state(&events));
                }
                _ => {}
            });
            let handle = app.handle().clone();
            thread::spawn(move || service::supervise(handle, rx));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("创建 ChromaScript 主窗口");
    app.run(|app, event| match event {
        RunEvent::Reopen { .. } => activate(app),
        RunEvent::ExitRequested { api, .. }
            if !app.state::<Shell>().exiting.load(Ordering::Acquire) =>
        {
            api.prevent_exit();
            let _ = app.state::<Shell>().send(Action::Quit);
        }
        _ => {}
    });
}
