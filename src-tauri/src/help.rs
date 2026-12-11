use crate::{
    quit,
    service::{self, Shell},
};
use std::{env, fs, io, os::unix::fs::symlink, path::Path, process::Command};
use tauri::{AppHandle, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

pub fn reveal(path: &Path, select: bool) -> Result<(), String> {
    let mut cmd = Command::new("/usr/bin/open");
    if select {
        cmd.arg("-R");
    }
    cmd.arg(path).spawn().map(|_| ()).map_err(|e| e.to_string())
}

pub fn action(app: &AppHandle, id: &str) -> Result<(), String> {
    let shell = app.state::<Shell>();
    if id == "shell.logs" {
        shell.paths.open_log(false).map_err(|e| e.to_string())?;
        return reveal(&shell.paths.log, true);
    }
    if id == "shell.reveal" {
        let workspace = shell
            .status
            .read()
            .unwrap()
            .workspace
            .clone()
            .ok_or("工作区尚未就绪")?;
        return reveal(&workspace, false);
    }
    let executable = service::launcher(app).ok_or("找不到命令行启动器")?;
    let bin = app
        .path()
        .home_dir()
        .map_err(|e| e.to_string())?
        .join(".local/bin");
    let cli = bin.join("chromascript");
    let ours = cli.is_symlink()
        && cli
            .canonicalize()
            .ok()
            .is_some_and(|p| Some(p) == executable.canonicalize().ok());
    if id == "shell.mcp" {
        let command = if ours { &cli } else { &executable };
        let config =
            serde_json::json!({"mcpServers":{"chromascript":{"command":command,"args":["mcp"]}}});
        app.clipboard()
            .write_text(config.to_string())
            .map_err(|e| e.to_string())?;
        crate::notice(app, false, "已拷贝 MCP 配置");
        return Ok(());
    }
    if !ours {
        match fs::symlink_metadata(&cli) {
            Ok(meta) if meta.is_dir() => {
                return Err(format!("{} 是目录，无法安装命令行工具", cli.display()))
            }
            Ok(_)
                if !quit::confirm(
                    app,
                    &format!("{} 已存在，要替换此命令吗？", cli.display()),
                    "替换",
                ) =>
            {
                return Ok(())
            }
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
        fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
        let tmp = tempfile::tempdir_in(&bin).map_err(|e| e.to_string())?;
        let next = tmp.path().join("chromascript");
        symlink(&executable, &next)
            .and_then(|_| fs::rename(next, &cli))
            .map_err(|e| e.to_string())?;
    }
    if !env::split_paths(&env::var_os("PATH").unwrap_or_default()).any(|p| p == bin) {
        app.dialog().message("已安装命令行工具。请将以下内容添加到 ~/.zprofile，然后重新打开终端。\n\nexport PATH=\"$HOME/.local/bin:$PATH\"")
            .title("ChromaScript").show(|_|{});
    }
    crate::notice(app, false, "已安装命令行工具");
    Ok(())
}
