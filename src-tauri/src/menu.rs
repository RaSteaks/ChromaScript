use crate::service::{Action, Shell};
use serde::Deserialize;
use std::{collections::HashMap, sync::Mutex};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem as SystemItem, Submenu},
    App, AppHandle, Emitter, Manager, Wry,
};

#[derive(Clone, Deserialize)]
pub struct CommandState {
    enabled: bool,
    #[serde(default)]
    checked: bool,
}
struct WebItems(
    Vec<(&'static str, CheckMenuItem<Wry>)>,
    Mutex<HashMap<String, CommandState>>,
);

pub fn install(app: &App) -> tauri::Result<()> {
    let main = Menu::new(app)?;
    let mut web = Vec::new();
    let mut command =
        |menu: &Submenu<Wry>, id, label: &str, key: Option<&str>| -> tauri::Result<()> {
            let item = CheckMenuItem::with_id(app, id, label, false, false, key)?;
            menu.append(&item)?;
            web.push((id, item));
            Ok(())
        };
    let shell = |menu: &Submenu<Wry>, id: &str, label: &str, key: Option<&str>| {
        menu.append(&MenuItem::with_id(app, id, label, true, key)?)
    };
    let group = |title: &str| -> tauri::Result<Submenu<Wry>> {
        let menu = Submenu::new(app, title, true)?;
        main.append(&menu)?;
        Ok(menu)
    };
    let sep = |menu: &Submenu<Wry>| menu.append(&SystemItem::separator(app)?);
    let product = group("ChromaScript")?;
    product.append(&SystemItem::about(app, Some("关于 ChromaScript"), None)?)?;
    sep(&product)?;
    product.append(&SystemItem::services(app, Some("服务"))?)?;
    sep(&product)?;
    product.append(&SystemItem::hide(app, Some("隐藏 ChromaScript"))?)?;
    product.append(&SystemItem::hide_others(app, Some("隐藏其他"))?)?;
    product.append(&SystemItem::show_all(app, Some("全部显示"))?)?;
    sep(&product)?;
    shell(&product, "shell.quit", "退出 ChromaScript", Some("Cmd+Q"))?;
    let file = group("文件")?;
    shell(&file, "shell.open", "打开工作区…", Some("Cmd+Shift+O"))?;
    shell(&file, "shell.reveal", "在 Finder 中显示工作区", None)?;
    sep(&file)?;
    command(&file, "file.save", "保存", Some("Cmd+S"))?;
    sep(&file)?;
    command(&file, "file.importAudio", "导入音频…", None)?;
    command(&file, "file.importGltf", "导入 glTF 模型…", None)?;
    sep(&file)?;
    shell(&file, "shell.hide", "关闭窗口", Some("Cmd+W"))?;
    let edit = group("编辑")?;
    command(&edit, "edit.undo", "撤销", Some("Cmd+Z"))?;
    command(&edit, "edit.redo", "重做", Some("Cmd+Shift+Z"))?;
    sep(&edit)?;
    // System responder-chain actions keep marked Chinese input and clipboard editing native.
    edit.append(&SystemItem::cut(app, Some("剪切"))?)?;
    edit.append(&SystemItem::copy(app, Some("拷贝"))?)?;
    edit.append(&SystemItem::paste(app, Some("粘贴"))?)?;
    edit.append(&SystemItem::select_all(app, Some("全选"))?)?;
    sep(&edit)?;
    command(
        &edit,
        "timeline.splitAtPlayhead",
        "在播放头切割",
        Some("Cmd+K"),
    )?;
    let view = group("显示")?;
    for (id, label, key) in [
        ("view.page.works", "作品", "Cmd+1"),
        ("view.page.edit", "剪辑", "Cmd+2"),
        ("view.page.code", "代码", "Cmd+3"),
        ("view.page.sound", "声音", "Cmd+4"),
        ("view.page.delivery", "交付", "Cmd+5"),
        ("view.page.jobs", "任务", "Cmd+6"),
    ] {
        command(&view, id, label, Some(key))?;
    }
    sep(&view)?;
    command(&view, "timeline.zoomIn", "放大时间线", Some("Cmd+Equal"))?;
    command(&view, "timeline.zoomOut", "缩小时间线", Some("Cmd+Minus"))?;
    command(&view, "timeline.fit", "适配全部", None)?;
    sep(&view)?;
    command(&view, "view.expandMonitor", "大屏查看", None)?;
    view.append(&SystemItem::fullscreen(app, Some("进入全屏"))?)?;
    let window = group("窗口")?;
    window.append(&SystemItem::minimize(app, Some("最小化"))?)?;
    window.append(&SystemItem::maximize(app, Some("缩放"))?)?;
    sep(&window)?;
    window.append(&SystemItem::bring_all_to_front(app, Some("前置全部窗口"))?)?;
    let help = group("帮助")?;
    command(&help, "help.shortcuts", "快捷键", None)?;
    command(&help, "help.mcp", "MCP 接口", None)?;
    sep(&help)?;
    shell(&help, "shell.install", "安装命令行工具…", None)?;
    shell(&help, "shell.mcp", "拷贝 MCP 配置", None)?;
    shell(&help, "shell.logs", "显示服务日志", None)?;
    app.set_menu(main)?;
    window.set_as_windows_menu_for_nsapp()?;
    help.set_as_help_menu_for_nsapp()?;
    app.manage(WebItems(web, Mutex::new(HashMap::new())));
    Ok(())
}

pub fn update(app: &AppHandle, commands: HashMap<String, CommandState>) -> tauri::Result<()> {
    let items = app.state::<WebItems>();
    for (id, item) in &items.0 {
        let report = commands.get(*id);
        item.set_enabled(report.is_some_and(|s| s.enabled))?;
        item.set_checked(report.is_some_and(|s| s.checked))?;
    }
    *items.1.lock().unwrap() = commands;
    Ok(())
}

pub fn handle(app: &AppHandle, id: &str) {
    let shell = app.state::<Shell>();
    match id {
        "shell.quit" => {
            let _ = shell.send(Action::Quit);
        }
        "shell.open" => {
            let _ = shell.send(Action::Open);
        }
        "shell.hide" => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        "shell.reveal" | "shell.install" | "shell.mcp" | "shell.logs" => {
            let app = app.clone();
            let id = id.to_owned();
            std::thread::spawn(move || {
                if let Err(e) = crate::help::action(&app, &id) {
                    crate::notice(&app, true, &e)
                }
            });
        }
        _ => {
            let items = app.state::<WebItems>();
            if let Some((_, item)) = items.0.iter().find(|(key, _)| *key == id) {
                let selected = items.1.lock().unwrap().get(id).cloned();
                // AppKit toggles check items on selection. The editor owns the actual state.
                let _ = item.set_checked(selected.as_ref().is_some_and(|s| s.checked));
                if selected.is_some_and(|s| s.enabled) {
                    let _ = app.emit_to("main", "desktop:menu", serde_json::json!({"id":id}));
                }
            }
        }
    }
}
