use crate::service::{Action, Shell};
use std::{
    collections::HashMap,
    ffi::{c_char, c_void, CStr, CString},
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Mutex, OnceLock},
};
use tauri::{AppHandle, Emitter, Manager, Url};

static APP: OnceLock<AppHandle> = OnceLock::new();
#[derive(Default)]
pub struct Downloads(Mutex<HashMap<usize, PathBuf>>);

extern "C" {
    fn cs_install(webview: *mut c_void);
    pub fn cs_edited(window: *mut c_void, value: bool);
    fn cs_directory(
        title: *const c_char,
        path: *const c_char,
        button: *const c_char,
    ) -> *mut c_char;
}

pub fn install(app: &AppHandle, webview: *mut c_void) {
    let _ = APP.set(app.clone());
    // Tauri supplies the live WKWebView and runs this callback on the AppKit main thread.
    unsafe {
        cs_install(webview);
    }
}

// Values shared with the WK navigation/UI delegates in macos.m.
#[derive(Debug, PartialEq)]
#[repr(i32)]
enum Navigation {
    Cancel,
    Delegate,
    AllowPreview,
    OpenInMain,
    OpenExternal,
}

fn navigation_policy(
    url: &Url,
    internal: bool,
    source_main: bool,
    target_main: Option<bool>,
    editor_link: bool,
) -> Navigation {
    if target_main == Some(false) && matches!(url.as_str(), "about:blank" | "about:srcdoc") {
        return Navigation::AllowPreview;
    }
    if !source_main || target_main == Some(false) {
        return Navigation::Cancel;
    }
    if internal && target_main == Some(true) {
        return Navigation::Delegate;
    }
    if editor_link && internal {
        return Navigation::OpenInMain;
    }
    if editor_link && matches!(url.scheme(), "http" | "https") {
        return Navigation::OpenExternal;
    }
    Navigation::Cancel
}

#[no_mangle]
unsafe extern "C" fn cs_navigation(
    destination: *const c_char,
    source: *const c_char,
    source_main: bool,
    has_target: bool,
    target_main: bool,
    link_activated: bool,
) -> i32 {
    let Some(app) = APP.get() else {
        return Navigation::Cancel as i32;
    };
    let Ok(url) = Url::parse(&CStr::from_ptr(destination).to_string_lossy()) else {
        return Navigation::Cancel as i32;
    };
    let editor_link = link_activated
        && source_main
        && app.state::<Shell>().page_loaded.load(Ordering::Acquire)
        && Url::parse(&CStr::from_ptr(source).to_string_lossy())
            .is_ok_and(|origin| origin.path() == "/" && crate::is_remote(app, &origin));
    let decision = navigation_policy(
        &url,
        crate::allowed(app, &url),
        source_main,
        has_target.then_some(target_main),
        editor_link,
    );
    if decision == Navigation::OpenExternal {
        crate::external(app, &url);
    }
    decision as i32
}

pub fn directory(
    title: &str,
    path: Option<&str>,
    button: Option<&str>,
) -> Result<Option<String>, String> {
    let strings = [title, path.unwrap_or(""), button.unwrap_or("")].map(CString::new);
    let [title, path, button] = strings;
    let (title, path, button) = (
        title.map_err(|e| e.to_string())?,
        path.map_err(|e| e.to_string())?,
        button.map_err(|e| e.to_string())?,
    );
    let ptr = unsafe { cs_directory(title.as_ptr(), path.as_ptr(), button.as_ptr()) };
    if ptr.is_null() {
        return Ok(None);
    }
    let value = unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() };
    unsafe {
        libc::free(ptr.cast());
    }
    Ok(Some(value))
}

#[no_mangle]
extern "C" fn cs_request_quit() -> bool {
    let Some(app) = APP.get() else { return false };
    let shell = app.state::<Shell>();
    if shell.exiting.load(Ordering::Acquire) {
        return false;
    }
    let _ = shell.send(Action::Quit);
    true
}

#[no_mangle]
unsafe extern "C" fn cs_drag(kind: i32, paths: *const c_char, x: f64, y: f64) {
    let Some(app) = APP.get() else { return };
    if !app.state::<Shell>().page_loaded.load(Ordering::Acquire) {
        return;
    }
    let paths: Vec<String> =
        serde_json::from_slice(CStr::from_ptr(paths).to_bytes()).unwrap_or_default();
    let (event, data) = match kind {
        0..=2 => (
            "desktop:drag",
            serde_json::json!({"kind":(["enter","over","leave"][kind as usize]),"paths":paths,"x":x,"y":y}),
        ),
        3 => (
            "desktop:drop",
            serde_json::json!({"paths":paths,"x":x,"y":y}),
        ),
        _ => return,
    };
    let _ = app.emit_to("main", event, data);
}

fn destination(dir: &Path, name: &str, taken: impl Fn(&Path) -> bool) -> Option<PathBuf> {
    let safe = Path::new(name).file_name()?;
    let path = dir.join(safe);
    if !taken(&path) {
        return Some(path);
    }
    let stem = path.file_stem()?.to_string_lossy();
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !taken(p))
}

#[no_mangle]
unsafe extern "C" fn cs_download_begin(
    key: usize,
    url: *const c_char,
    suggested: *const c_char,
) -> *mut c_char {
    let Some(app) = APP.get() else {
        return std::ptr::null_mut();
    };
    let url = CStr::from_ptr(url).to_string_lossy();
    if !Url::parse(&url).is_ok_and(|u| crate::is_remote(app, &u)) {
        return std::ptr::null_mut();
    }
    let Ok(dir) = app.path().download_dir() else {
        return std::ptr::null_mut();
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return std::ptr::null_mut();
    }
    let downloads = app.state::<Downloads>();
    let mut pending = downloads.0.lock().unwrap();
    let Some(path) = destination(&dir, &CStr::from_ptr(suggested).to_string_lossy(), |p| {
        p.symlink_metadata().is_ok() || pending.values().any(|v| v == p)
    }) else {
        return std::ptr::null_mut();
    };
    let result = CString::new(path.as_os_str().as_encoded_bytes())
        .unwrap()
        .into_raw();
    pending.insert(key, path);
    result
}
#[no_mangle]
unsafe extern "C" fn cs_free_path(ptr: *mut c_char) {
    drop(CString::from_raw(ptr));
}

#[no_mangle]
extern "C" fn cs_download_end(key: usize, success: bool) {
    let Some(app) = APP.get() else { return };
    if let Some(path) = app.state::<Downloads>().0.lock().unwrap().remove(&key) {
        let outcome = if success {
            "下载完成"
        } else {
            "下载失败"
        };
        let message = format!("{outcome}：{}", path.display());
        crate::notice(app, !success, &message);
        crate::notify_background(app, &message);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn navigation_keeps_previews_inert_and_opens_only_editor_links() {
        use Navigation::*;
        for (url, internal, from_main, to_main, link, result) in [
            (
                "about:srcdoc",
                false,
                true,
                Some(false),
                false,
                AllowPreview,
            ),
            (
                "about:blank",
                false,
                false,
                Some(false),
                false,
                AllowPreview,
            ),
            (
                "http://127.0.0.1:8877/launch",
                true,
                true,
                Some(true),
                false,
                Delegate,
            ),
            (
                "http://127.0.0.1:8877/",
                true,
                false,
                Some(true),
                false,
                Cancel,
            ),
            (
                "https://example.invalid/",
                false,
                false,
                Some(false),
                false,
                Cancel,
            ),
            ("https://example.invalid/", false, false, None, true, Cancel),
            (
                "https://example.invalid/",
                false,
                true,
                Some(true),
                false,
                Cancel,
            ),
            (
                "https://example.invalid/",
                false,
                true,
                Some(true),
                true,
                OpenExternal,
            ),
            (
                "https://example.invalid/",
                false,
                true,
                None,
                true,
                OpenExternal,
            ),
            ("file:///fixture", false, true, None, true, Cancel),
            ("http://127.0.0.1:8877/", true, true, None, true, OpenInMain),
        ] {
            assert_eq!(
                navigation_policy(
                    &Url::parse(url).unwrap(),
                    internal,
                    from_main,
                    to_main,
                    link
                ),
                result
            );
        }
    }
    #[test]
    fn names_skip_existing_and_active_downloads_and_strip_directories() {
        let dir = Path::new("/Downloads");
        let path = destination(dir, "../../my.video.mov", |p| {
            p != dir.join("my.video (3).mov")
        })
        .unwrap();
        assert_eq!(path, dir.join("my.video (3).mov"));
        assert!(destination(dir, "..", |_| false).is_none());
    }
}
