use crate::{
    config::{self, Config, Paths},
    daemon::{self, Endpoint, Match},
    jobs::{self, Tracker},
    port,
    quit::{self, Decision},
};
use serde::Serialize;
use serde_json::json;
use std::{
    io,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        mpsc, RwLock,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Debug, Serialize)]
pub struct Failure {
    code: &'static str,
    message: String,
}

impl Failure {
    fn new(code: &'static str, message: impl ToString) -> Self {
        Self {
            code,
            message: message.to_string(),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: &'static str,
    phase: Option<&'static str>,
    pub owned: bool,
    pub port: Option<u16>,
    pub workspace: Option<PathBuf>,
    url: Option<String>,
    restarted: bool,
    log_path: PathBuf,
    error: Option<Failure>,
}

impl Status {
    fn ready(&mut self, endpoint: &Endpoint, child_pid: Option<u32>, restarted: bool) {
        self.state = "ready";
        self.phase = None;
        self.url = Some(endpoint.url());
        self.owned = child_pid == Some(endpoint.pid);
        self.restarted = restarted;
        self.error = None;
    }

    fn failed(&mut self, failure: Failure, owned: bool) {
        self.state = "failed";
        self.error = Some(failure);
        self.owned = owned;
    }
}

pub enum Action {
    Retry(bool),
    Quit,
    Open,
    EditorMounted,
    EditorNavigated,
}

pub struct Shell {
    pub paths: Paths,
    pub status: RwLock<Status>,
    pub endpoint: RwLock<Option<Endpoint>>,
    pub remote_port: AtomicU16,
    pub page_loaded: AtomicBool,
    pub dirty: AtomicBool,
    pub exiting: AtomicBool,
    dialog_pending: AtomicBool,
    tx: mpsc::Sender<Action>,
}

impl Shell {
    pub fn new(paths: Paths) -> (Self, mpsc::Receiver<Action>) {
        let (tx, rx) = mpsc::channel();
        let status = Status {
            state: "starting",
            phase: Some("config"),
            owned: false,
            port: None,
            workspace: None,
            url: None,
            restarted: false,
            log_path: paths.log.clone(),
            error: None,
        };
        (
            Self {
                paths,
                status: RwLock::new(status),
                endpoint: RwLock::new(None),
                remote_port: 0.into(),
                page_loaded: false.into(),
                dirty: false.into(),
                exiting: false.into(),
                dialog_pending: false.into(),
                tx,
            },
            rx,
        )
    }

    pub fn send(&self, action: Action) -> Result<(), String> {
        if matches!(action, Action::Quit | Action::Open)
            && self.dialog_pending.swap(true, Ordering::SeqCst)
        {
            return Ok(());
        }
        self.tx
            .send(action)
            .map_err(|_| "服务管理线程已退出".into())
    }
}

fn status(app: &AppHandle, update: impl FnOnce(&mut Status)) {
    let shell = app.state::<Shell>();
    let snapshot = {
        let mut state = shell.status.write().unwrap();
        update(&mut state);
        state.clone()
    };
    let _ = app.emit_to("main", "desktop:service", snapshot);
}

pub fn launcher(app: &AppHandle) -> Option<PathBuf> {
    let file = app
        .path()
        .resource_dir()
        .ok()?
        .join("runtime/bin/chromascript");
    if file.is_file() {
        return Some(file);
    }
    if cfg!(debug_assertions) {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.venv/bin/chromascript");
        return dev.canonicalize().ok();
    }
    None
}

fn workspace_root(workspace: &Path) -> Result<PathBuf, Failure> {
    config::private_dir(workspace)
        .and_then(|()| workspace.canonicalize())
        .map_err(|e| Failure::new("workspace_unavailable", e))
}

enum Takeover {
    Spawn,
    Adopt(Endpoint),
    Incompatible(Endpoint, Failure),
}

fn probe_service(root: &Path, client: &ureq::Agent) -> Takeover {
    let Some(ep) = Endpoint::read(root) else {
        return Takeover::Spawn;
    };
    match ep.check(client) {
        Match::Ready => Takeover::Adopt(ep),
        Match::Foreign => Takeover::Spawn,
        // A manual retry needs the recorded endpoint to verify the process before stopping it.
        Match::NoEditor => Takeover::Incompatible(
            ep,
            Failure::new("editor_unavailable", "当前服务没有可用的桌面编辑器。"),
        ),
        Match::Legacy => Takeover::Incompatible(
            ep,
            Failure::new(
                "incompatible_service",
                "已有旧版服务。停止旧服务并重试即可打开此工作区。",
            ),
        ),
    }
}

fn select_port(
    cfg: &mut Config,
    paths: &Paths,
    existing: Option<&Endpoint>,
    fixed_port: Option<u16>,
    mut available: impl FnMut(u16) -> bool,
) -> Result<u16, Failure> {
    let selected = if let Some(ep) = existing {
        if fixed_port.is_some_and(|p| p != ep.port) {
            return Err(Failure::new(
                "port_unavailable",
                "本工作区的服务已更换端口。请先保留草稿，再重新打开工作区。",
            ));
        }
        Some(ep.port)
    } else if let Some(port) = fixed_port {
        available(port).then_some(port)
    } else {
        port::choose(cfg.port, available)
    }
    .ok_or_else(|| Failure::new("port_unavailable", "工作区没有可用的本地端口"))?;
    if cfg.port != Some(selected) {
        cfg.port = Some(selected);
        cfg.write(paths)
            .map_err(|e| Failure::new("config_invalid", e))?;
    }
    Ok(selected)
}

#[derive(Default)]
struct Recovery {
    restarted: bool,
    missed: u8,
}

impl Recovery {
    // A ready probe clears the streak. Only manual retry restores a spent restart.
    fn needs_recovery(&mut self, health: Match) -> bool {
        self.missed = if health == Match::Ready {
            0
        } else {
            self.missed + 1
        };
        self.missed >= 3
    }

    fn begin_restart(&mut self) -> Result<(), Failure> {
        if self.restarted {
            return Err(Failure::new("crashed", "服务再次中断，请手动重试"));
        }
        self.restarted = true;
        Ok(())
    }

    fn manual_retry(&mut self) {
        self.restarted = false;
    }
}

struct Worker {
    app: AppHandle,
    client: ureq::Agent,
    child: Option<Child>,
    current: Option<Endpoint>,
    recovery: Recovery,
    tracker: Tracker,
    feed: Option<jobs::Feed>,
    next_health: Instant,
    next_jobs: Instant,
    editor_deadline: Option<Instant>,
}

impl Worker {
    fn phase(&self, phase: &'static str) {
        status(&self.app, |s| {
            s.state = if self.recovery.restarted {
                "restarting"
            } else {
                "starting"
            };
            s.phase = Some(phase);
            s.restarted = self.recovery.restarted;
            s.error = None;
        });
    }

    fn fail(&mut self, failure: Failure) {
        self.editor_deadline = None;
        let shell = self.app.state::<Shell>();
        shell
            .paths
            .log(&format!("{}: {}", failure.code, failure.message));
        status(&self.app, |s| s.failed(failure, self.child.is_some()));
        // A partial navigation or an error document cannot display the failure
        // actions. A mounted editor owns its drafts and shows its service strip.
        if !shell.page_loaded.load(Ordering::Acquire) {
            if let Some(window) = self.app.get_webview_window("main") {
                let launch_page = tauri::Url::parse("tauri://localhost/shell.html").unwrap();
                if window.url().ok().as_ref() != Some(&launch_page) {
                    if let Err(e) = window.navigate(launch_page) {
                        shell.paths.log(&format!("无法显示启动页：{e}"));
                    }
                }
            }
        }
        Tracker::progress(&self.app, None);
    }

    fn bind_origin(&self, port: u16) -> Result<bool, Failure> {
        let shell = self.app.state::<Shell>();
        match shell.remote_port.load(Ordering::Acquire) {
            0 => {
                crate::ipc::remote_capability(&self.app, port)
                    .map_err(|e| Failure::new("config_invalid", e))?;
                shell.remote_port.store(port, Ordering::Release);
            }
            p if p != port => {
                // add_capability is additive. A fresh shell discards every grant for the old port.
                shell.exiting.store(true, Ordering::Release);
                self.app.request_restart();
                return Ok(false);
            }
            _ => {}
        }
        Ok(true)
    }

    fn connect(&mut self, stop_existing: bool, fixed_port: Option<u16>) -> Result<(), Failure> {
        self.phase("config");
        let paths = self.app.state::<Shell>().paths.clone();
        let mut cfg = Config::read(&paths).map_err(|e| Failure::new("config_invalid", e))?;
        let root = workspace_root(&cfg.workspace)?;
        status(&self.app, |s| {
            s.workspace = Some(root.clone());
            s.port = cfg.port;
            s.url = None;
        });
        self.phase("takeover");
        let existing = match probe_service(&root, &self.client) {
            Takeover::Spawn => None,
            Takeover::Adopt(ep) => Some(ep),
            Takeover::Incompatible(ep, failure) => {
                self.current = Some(ep.clone());
                status(&self.app, |s| {
                    s.port = Some(ep.port);
                    s.url = Some(ep.url());
                });
                if !stop_existing {
                    return Err(failure);
                }
                stop_adopted(&ep, &self.client).map_err(|e| Failure::new(failure.code, e))?;
                self.current = None;
                None
            }
        };
        let selected = select_port(&mut cfg, &paths, existing.as_ref(), fixed_port, port::free)?;
        status(&self.app, |s| s.port = Some(selected));
        if !self.bind_origin(selected)? {
            return Ok(());
        }
        let endpoint = match existing {
            Some(ep) => ep,
            None => self.spawn(&root, selected, &paths)?,
        };
        self.attach(endpoint)
    }

    fn attach(&mut self, endpoint: Endpoint) -> Result<(), Failure> {
        self.editor_deadline = None;
        // A replacement started by CLI/MCP owns its own lifetime. Reap our
        // previous child when it finishes without transferring ownership to it.
        if let Some(mut old) = self.child.take_if(|child| child.id() != endpoint.pid) {
            thread::spawn(move || old.wait());
        }
        self.recovery.missed = 0;
        self.current = Some(endpoint.clone());
        let shell = self.app.state::<Shell>();
        *shell.endpoint.write().unwrap() = Some(endpoint.clone());
        self.phase("session");
        // A loaded editor renews its cookie in place, keeping its unsaved document alive.
        self.next_health = Instant::now() + Duration::from_secs(2);
        self.next_jobs = Instant::now();
        self.feed = None;
        if shell.page_loaded.load(Ordering::Acquire) {
            self.ready(&endpoint, true);
        } else {
            let path = endpoint
                .launch_path(&self.client)
                .map_err(|e| Failure::new("health_timeout", e))?;
            let url = format!("{}{path}", endpoint.url())
                .parse()
                .map_err(|e| Failure::new("config_invalid", e))?;
            self.app
                .get_webview_window("main")
                .ok_or_else(|| Failure::new("spawn_failed", "主窗口尚未建立"))?
                .navigate(url)
                .map_err(|e| Failure::new("spawn_failed", e))?;
            self.editor_deadline = Some(Instant::now() + Duration::from_secs(15));
        }
        Ok(())
    }

    fn ready(&self, endpoint: &Endpoint, reconnect: bool) {
        status(&self.app, |s| {
            s.ready(endpoint, self.child.as_ref().map(Child::id), reconnect);
        });
    }

    fn spawn(&mut self, root: &Path, selected: u16, paths: &Paths) -> Result<Endpoint, Failure> {
        self.phase("spawn");
        let executable = launcher(&self.app)
            .ok_or_else(|| Failure::new("runtime_missing", "找不到内置 chromascript 运行时"))?;
        let log = paths
            .open_log(true)
            .map_err(|e| Failure::new("spawn_failed", e))?;
        let mut cmd = Command::new(executable);
        cmd.current_dir(root)
            .args(["--workspace"])
            .arg(root)
            .args(["serve", "--port", &selected.to_string()])
            .stdin(Stdio::null())
            .stderr(
                log.try_clone()
                    .map_err(|e| Failure::new("spawn_failed", e))?,
            )
            .stdout(log);
        // The detached daemon must survive App exit when the user keeps rendering.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
        self.child = Some(cmd.spawn().map_err(|e| Failure::new("spawn_failed", e))?);
        status(&self.app, |s| s.owned = true);
        self.phase("health");
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let child = self.child.as_mut().unwrap();
            if let Some(exit) = child.try_wait().map_err(|e| Failure::new("crashed", e))? {
                self.child = None;
                return Err(Failure::new("crashed", format!("服务已退出（{exit}）")));
            }
            if let Some(ep) = Endpoint::read(root) {
                if ep.pid == child.id() && ep.port == selected {
                    match ep.check(&self.client) {
                        Match::Ready => return Ok(ep),
                        Match::NoEditor => {
                            self.stop_child()
                                .map_err(|e| Failure::new("spawn_failed", e))?;
                            return Err(Failure::new(
                                "runtime_missing",
                                "内置服务缺少编辑器网页资源。",
                            ));
                        }
                        _ => {}
                    }
                }
            }
            if Instant::now() >= deadline {
                self.stop_child()
                    .map_err(|e| Failure::new("health_timeout", e))?;
                return Err(Failure::new(
                    "health_timeout",
                    "服务在 30 秒内未就绪，请查看日志",
                ));
            }
            thread::sleep(Duration::from_millis(150));
        }
    }

    fn stop_child(&mut self) -> Result<(), String> {
        if let Some(child) = self.child.as_mut() {
            if child.try_wait().map_err(|e| e.to_string())?.is_none() {
                signal(child.id(), libc::SIGTERM)?;
                let deadline = Instant::now() + Duration::from_secs(10);
                while child.try_wait().map_err(|e| e.to_string())?.is_none() {
                    if Instant::now() >= deadline {
                        child.kill().map_err(|e| e.to_string())?;
                        child.wait().map_err(|e| e.to_string())?;
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }
        self.child = None;
        Ok(())
    }

    fn recover(&mut self, port: u16, automatic: bool) -> Result<(), Failure> {
        self.editor_deadline = None;
        *self.app.state::<Shell>().endpoint.write().unwrap() = None;
        self.phase("health");
        let target = match &self.current {
            Some(previous) => recovery_target(previous, &self.client)?,
            None => RecoveryTarget::Vacant,
        };
        if let RecoveryTarget::Healthy(ep) = target {
            return self.attach(ep);
        }
        if automatic {
            self.recovery.begin_restart()?;
        }
        if let RecoveryTarget::Unresponsive(ep) = target {
            if self.child.is_none() {
                terminate_listener(&ep).map_err(|e| Failure::new("crashed", e))?;
            }
        }
        self.stop_child().map_err(|e| Failure::new("crashed", e))?;
        self.current = None;
        self.connect(false, Some(port))
    }

    fn tick(&mut self) -> Result<(), Failure> {
        let Some(ep) = self.current.clone() else {
            return Ok(());
        };
        let now = Instant::now();
        if let Some(deadline) = self.editor_deadline {
            if now >= deadline {
                return Err(Failure::new(
                    "editor_load_failed",
                    "编辑器未能完成加载，请查看服务日志后重试。",
                ));
            }
        } else if self.app.state::<Shell>().status.read().unwrap().state != "ready" {
            return Ok(());
        }
        let exited = self
            .child
            .as_mut()
            .is_some_and(|c| c.try_wait().is_ok_and(|s| s.is_some()));
        if exited {
            self.child = None;
            return self.recover(ep.port, true);
        }
        if now >= self.next_health {
            self.next_health = now + Duration::from_secs(2);
            if self.recovery.needs_recovery(ep.check(&self.client)) {
                return self.recover(ep.port, true);
            }
        }
        if self.editor_deadline.is_none() && now >= self.next_jobs {
            let ids = if ep.job_summaries {
                let feed = self
                    .feed
                    .get_or_insert_with(|| jobs::Feed::subscribe(ep.clone()));
                match feed.changes() {
                    Ok(None) => return Ok(()),
                    Ok(Some(ids)) => ids,
                    Err(_) => {
                        self.feed = None;
                        self.next_jobs = now + Duration::from_secs(2);
                        return Ok(());
                    }
                }
            } else {
                // Older protocol-1 daemons have no compact status query.
                Vec::new()
            };
            match jobs::list(&ep, &self.client, false, &ids) {
                Ok(jobs) => {
                    self.tracker.update(&self.app, &jobs, ids.is_empty());
                    if ep.job_summaries {
                        jobs::notify_editor(&self.app, &jobs, ids.is_empty());
                    }
                    self.next_jobs = now
                        + if ep.job_summaries {
                            Duration::from_millis(300)
                        } else if jobs::any_active(&jobs) {
                            Duration::from_secs(1)
                        } else {
                            Duration::from_secs(5)
                        };
                }
                Err(_) => {
                    // Re-subscription requests reconciliation even if no further jobs change.
                    self.feed = None;
                    self.next_jobs = now + Duration::from_secs(2);
                }
            }
        }
        Ok(())
    }

    fn leave(&mut self, switch: bool) -> Result<bool, String> {
        let owned = self.child.is_some();
        if quit::decide(
            self.app.state::<Shell>().dirty.load(Ordering::Acquire),
            false,
            owned,
            switch,
            None,
        ) == Decision::ConfirmDirty
            && !quit::confirm(
                &self.app,
                "有未保存的修改，退出后会丢失（本地草稿除外）",
                if switch { "切换工作区" } else { "退出" },
            )
        {
            return Ok(false);
        }
        let items = match &self.current {
            Some(ep) => match jobs::list(ep, &self.client, true, &[]) {
                Ok(items) => items,
                Err(_) => {
                    // If the daemon cannot report its queue, preserve it instead of guessing it is idle.
                    return Ok(quit::confirm(
                        &self.app,
                        "目前无法读取任务，是否保留服务并继续？",
                        "后台继续",
                    ));
                }
            },
            None => vec![],
        };
        let active = jobs::any_active(&items);
        let choice = if active {
            Some(quit::job_choice(&self.app, switch))
        } else {
            None
        };
        if let Decision::Leave { cancel, stop } = quit::decide(false, active, owned, switch, choice)
        {
            if cancel {
                if let Some(ep) = &self.current {
                    for job in items.iter().filter(|j| j.active()) {
                        ep.operation::<serde_json::Value>(
                            &self.client,
                            "cancel_job",
                            json!({"job_id":job.id}),
                        )?;
                    }
                    // A CLI/MCP client can submit or resume work during the
                    // confirmation dialog. Do not stop or silently cancel it.
                    if jobs::any_active(&jobs::list(ep, &self.client, true, &[])?) {
                        return Err("仍有排队或运行中的任务，已保留服务。请检查队列后重试。".into());
                    }
                }
            }
            if stop {
                if owned {
                    self.stop_child()?;
                } else if let Some(ep) = &self.current {
                    stop_adopted(ep, &self.client)?;
                }
            }
            return Ok(true);
        }
        Ok(false)
    }

    fn open_workspace(&mut self) -> Result<(), String> {
        let file = self
            .app
            .dialog()
            .file()
            .set_title("打开工作区")
            .blocking_pick_folder();
        let Some(file) = file else { return Ok(()) };
        let path = file.into_path().map_err(|e| e.to_string())?;
        let root = match path.canonicalize() {
            Ok(root) => root,
            Err(e) if e.kind() == io::ErrorKind::NotFound => path,
            Err(e) => return Err(e.to_string()),
        };
        let paths = self.app.state::<Shell>().paths.clone();
        let mut cfg = Config::read(&paths).map_err(|e| e.to_string())?;
        if cfg.workspace.canonicalize().ok() == Some(root.clone()) {
            return Ok(());
        }
        // The daemon owns both supported SQLite layouts. Use its read-only
        // inspection before stopping the current service or changing config.
        let inspection = Command::new(launcher(&self.app).ok_or("找不到内置运行时")?)
            .arg("--workspace")
            .arg(&root)
            .arg("inspect-workspace")
            .output()
            .map_err(|e| e.to_string())?;
        if !inspection.status.success() {
            return Err(String::from_utf8_lossy(&inspection.stderr)
                .trim()
                .to_owned());
        }
        match inspection.stdout.trim_ascii() {
            b"existing" => {}
            b"new" => {
                let message = format!("在 {} 中创建新的 ChromaScript 工作区？", root.display());
                if !quit::confirm(&self.app, &message, "创建新工作区") {
                    return Ok(());
                }
            }
            _ => return Err("无法识别工作区检查结果".into()),
        }
        let root = workspace_root(&root).map_err(|e| e.message)?;
        if !self.leave(true)? {
            return Ok(());
        }
        cfg.workspace = root;
        cfg.write(&paths).map_err(|e| e.to_string())?;
        // A clean authority also prevents the old document racing a new workspace on the same port.
        self.app
            .state::<Shell>()
            .exiting
            .store(true, Ordering::Release);
        self.app.request_restart();
        Ok(())
    }
}

fn signal(pid: u32, sig: i32) -> Result<(), String> {
    let res = unsafe { libc::kill(pid as i32, sig) };
    if res == 0 || io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        Ok(())
    } else {
        Err(io::Error::last_os_error().to_string())
    }
}

enum RecoveryTarget {
    Healthy(Endpoint),
    Unresponsive(Endpoint),
    Vacant,
}

fn recovery_target(previous: &Endpoint, client: &ureq::Agent) -> Result<RecoveryTarget, Failure> {
    // Re-read discovery before considering a signal. A daemon can recover or
    // be replaced on the pinned port between the monitor's failed probes.
    if let Some(live) = Endpoint::read(&previous.workspace) {
        if let Some(health) = live.health(client) {
            match live.classify(&health) {
                Match::Ready if live.port == previous.port => {
                    return Ok(RecoveryTarget::Healthy(live))
                }
                Match::Ready => {
                    return Err(Failure::new(
                        "port_unavailable",
                        "工作区服务端口已更换，请保留草稿后重新打开。",
                    ))
                }
                Match::Legacy => {
                    return Err(Failure::new(
                        "incompatible_service",
                        "工作区服务版本不兼容。",
                    ))
                }
                Match::NoEditor => {
                    return Err(Failure::new(
                        "editor_unavailable",
                        "工作区服务缺少编辑器网页资源。",
                    ))
                }
                Match::Foreign => {}
            }
        } else if live.same_process(previous) && owns_listener(&live) {
            return Ok(RecoveryTarget::Unresponsive(live));
        }
    }
    if port::free(previous.port) {
        return Ok(RecoveryTarget::Vacant);
    }
    Err(Failure::new(
        "port_unavailable",
        "当前端口的监听进程不属于已确认的工作区服务。",
    ))
}

fn owns_listener(ep: &Endpoint) -> bool {
    let pid = ep.pid.to_string();
    Command::new("/usr/sbin/lsof")
        .args([
            "-nP",
            "-a",
            "-p",
            &pid,
            &format!("-iTCP@127.0.0.1:{}", ep.port),
            "-sTCP:LISTEN",
            "-t",
        ])
        .output()
        .is_ok_and(|out| {
            out.status.success()
                && String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .any(|line| line == pid)
        })
}

fn stop_adopted(ep: &Endpoint, client: &ureq::Agent) -> Result<(), String> {
    let valid = Endpoint::read(&ep.workspace).is_some_and(|live| ep.same_process(&live));
    // Explicit stop/switch: a legacy health response lacks a PID.
    let verified = match ep.health(client).map(|h| ep.classify(&h)) {
        Some(Match::Ready | Match::NoEditor) => true,
        Some(Match::Legacy) => owns_listener(ep),
        _ => false,
    };
    if !valid || !verified {
        return Err("无法核实原服务的工作区与进程".into());
    }
    terminate_listener(ep)
}

fn terminate_listener(ep: &Endpoint) -> Result<(), String> {
    signal(ep.pid, libc::SIGTERM)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    // A replacement can acquire this port before our next poll. Wait only
    // for the verified old listener, then let normal discovery identify its successor.
    while !port::free(ep.port) && owns_listener(ep) {
        if Instant::now() >= deadline {
            return Err("原服务仍在关闭，请稍后重试".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
    Ok(())
}

pub fn supervise(app: AppHandle, rx: mpsc::Receiver<Action>) {
    let mut worker = Worker {
        app: app.clone(),
        client: daemon::client(),
        child: None,
        current: None,
        recovery: Recovery::default(),
        tracker: Tracker::default(),
        feed: None,
        next_health: Instant::now(),
        next_jobs: Instant::now(),
        editor_deadline: None,
    };
    if let Err(failure) = worker.connect(false, None) {
        if failure.code == "crashed" {
            let port = app.state::<Shell>().status.read().unwrap().port;
            if let Some(port) = port {
                if let Err(e) = worker.recover(port, true) {
                    worker.fail(e);
                }
            } else {
                worker.fail(failure);
            }
        } else {
            worker.fail(failure);
        }
    }
    loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(Action::Retry(stop)) => {
                worker.recovery.manual_retry();
                let shell = app.state::<Shell>();
                // A manual recovery also keeps a loaded editor's origin. Switching ports here
                // would invalidate its cookie and force an unconfirmed loss of the live draft.
                let fixed = shell
                    .page_loaded
                    .load(Ordering::Acquire)
                    .then(|| shell.remote_port.load(Ordering::Acquire));
                let result = match (&worker.current, stop) {
                    (Some(ep), false) => worker.recover(ep.port, false),
                    _ => worker.connect(stop, fixed),
                };
                if let Err(e) = result {
                    worker.fail(e);
                }
            }
            Ok(Action::EditorMounted) => {
                // The supervisor serializes admission with launch timeouts. A
                // delayed report from a discarded page cannot revive that page.
                if worker.editor_deadline.take().is_some() {
                    if let Some(ep) = &worker.current {
                        let shell = app.state::<Shell>();
                        shell.page_loaded.store(true, Ordering::Release);
                        shell.paths.log("工作区编辑器已就绪");
                        worker.ready(ep, false);
                    }
                }
            }
            Ok(Action::EditorNavigated) => {
                worker.phase("session");
                worker.editor_deadline = Some(Instant::now() + Duration::from_secs(15));
            }
            Ok(action) => {
                let result = match action {
                    Action::Open => worker.open_workspace(),
                    Action::Quit => worker.leave(false).map(|exit| {
                        if exit {
                            app.state::<Shell>().exiting.store(true, Ordering::Release);
                            app.exit(0);
                        }
                    }),
                    Action::Retry(_) | Action::EditorMounted | Action::EditorNavigated => {
                        unreachable!()
                    }
                };
                if let Err(e) = result {
                    crate::notice(&app, true, &e);
                }
                app.state::<Shell>()
                    .dialog_pending
                    .store(false, Ordering::Release);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Err(e) = worker.tick() {
                    worker.fail(e);
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if app.state::<Shell>().exiting.load(Ordering::Acquire) {
            break;
        }
    }
}

#[cfg(test)]
mod tests;
