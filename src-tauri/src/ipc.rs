use crate::{
    daemon, help,
    menu::{self, CommandState},
    service::{Action, Shell, Status},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::atomic::Ordering};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

pub fn remote_capability(app: &AppHandle, port: u16) -> tauri::Result<()> {
    let mut cap: Value = serde_json::from_str(include_str!("../capabilities/local.json")).unwrap();
    cap["identifier"] = "chromascript-remote".into();
    cap["description"] = "已核实工作区的桌面编辑窗口".into();
    cap["local"] = false.into();
    cap["remote"] = json!({"urls":[format!("http://127.0.0.1:{port}/*")]});
    cap["permissions"].as_array_mut().unwrap().extend(
        [
            "allow-desktop-relaunch-session",
            "allow-desktop-set-menu-state",
            "allow-desktop-pick-directory",
            "allow-desktop-pick-files",
        ]
        .into_iter()
        .map(Value::from),
    );
    app.add_capability(cap.to_string())
}

pub fn window_state(window: &WebviewWindow) -> Value {
    json!({"fullscreen":window.is_fullscreen().unwrap_or(false),"focused":window.is_focused().unwrap_or(false)})
}

#[tauri::command]
pub fn desktop_info(app: AppHandle, window: WebviewWindow, state: State<Shell>) -> Value {
    let feed = state
        .endpoint
        .read()
        .unwrap()
        .as_ref()
        .is_some_and(|ep| ep.job_summaries);
    let s = state.status.read().unwrap();
    json!({"version":app.package_info().version.to_string(),"platform":"macos","arch":std::env::consts::ARCH,
        "nativeJobEvents":feed,
        "port":s.port,"workspace":s.workspace,"dev":cfg!(debug_assertions),"window":window_state(&window)})
}
#[tauri::command]
pub fn desktop_service_status(state: State<Shell>) -> Status {
    state.status.read().unwrap().clone()
}
#[tauri::command]
pub fn desktop_retry_service(
    state: State<Shell>,
    stop_existing: Option<bool>,
) -> Result<(), String> {
    state.send(Action::Retry(stop_existing.unwrap_or(false)))
}
#[tauri::command]
pub async fn desktop_relaunch_session(app: AppHandle) -> Result<Value, String> {
    let endpoint = app
        .state::<Shell>()
        .endpoint
        .read()
        .unwrap()
        .clone()
        .ok_or("服务尚未就绪")?;
    tauri::async_runtime::spawn_blocking(move || {
        endpoint
            .launch_path(&daemon::client())
            .map(|path| json!({"launchPath":path}))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn desktop_open_logs(app: AppHandle) -> Result<(), String> {
    help::action(&app, "shell.logs")
}
#[tauri::command]
pub fn desktop_quit(state: State<Shell>) -> Result<(), String> {
    state.send(Action::Quit)
}
#[tauri::command]
pub fn desktop_set_menu_state(
    app: AppHandle,
    commands: HashMap<String, CommandState>,
    dirty: bool,
) -> Result<(), String> {
    app.state::<Shell>().dirty.store(dirty, Ordering::Release);
    menu::update(&app, commands).map_err(|e| e.to_string())?;
    let window = app.get_webview_window("main").ok_or("找不到主窗口")?;
    // Only the remote editor publishes its command registrations after React
    // mounts. A successful navigation can also be a JSON fallback or an error page.
    let shell = app.state::<Shell>();
    if !shell.page_loaded.load(Ordering::Acquire) {
        let url = window.url().map_err(|e| e.to_string())?;
        if url.path() == "/" && crate::is_remote(&app, &url) {
            shell.send(Action::EditorMounted)?;
        }
    }
    let view = window.clone();
    window
        .run_on_main_thread(move || {
            if let Ok(ptr) = view.ns_window() {
                unsafe {
                    crate::native::cs_edited(ptr, dirty);
                }
            }
        })
        .map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn desktop_pick_directory(
    app: AppHandle,
    title: String,
    default_path: Option<String>,
    button_label: Option<String>,
) -> Result<Option<String>, String> {
    // NSOpenPanel exposes the caller's button label. The dialog plugin currently omits it.
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(crate::native::directory(
            &title,
            default_path.as_deref(),
            button_label.as_deref(),
        ));
    })
    .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|e| e.to_string())?)
        .await
        .map_err(|e| e.to_string())?
}
#[derive(Deserialize)]
pub struct Filter {
    name: String,
    extensions: Vec<String>,
}
#[tauri::command]
pub async fn desktop_pick_files(
    app: AppHandle,
    title: String,
    filters: Vec<Filter>,
    multiple: bool,
    default_path: Option<String>,
) -> Result<Option<Vec<PathBuf>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_title(title);
        if let Some(w) = app.get_webview_window("main") {
            dialog = dialog.set_parent(&w);
        }
        if let Some(dir) = default_path {
            dialog = dialog.set_directory(dir);
        }
        for filter in &filters {
            dialog = dialog.add_filter(
                &filter.name,
                &filter
                    .extensions
                    .iter()
                    .map(String::as_str)
                    .collect::<Vec<_>>(),
            );
        }
        let files = if multiple {
            dialog.blocking_pick_files()
        } else {
            dialog.blocking_pick_file().map(|f| vec![f])
        };
        files
            .map(|v| {
                v.into_iter()
                    .map(|f| f.into_path().map_err(|e| e.to_string()))
                    .collect()
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
