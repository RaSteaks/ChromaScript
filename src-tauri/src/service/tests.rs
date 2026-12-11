use super::*;
use crate::daemon::test_http::exchange;
use serde_json::Value;
use std::fs;
use std::net::{Ipv4Addr, TcpListener};
use std::os::unix::fs::{symlink, MetadataExt};
use tauri::ipc::IpcResponse;
use tempfile::TempDir;

const PID: u32 = 1234;

struct Workspace {
    dir: TempDir,
    paths: Paths,
    cfg: Config,
    root: PathBuf,
}

impl Workspace {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(dir.path());
        let cfg = Config::read(&paths).unwrap();
        let root = workspace_root(&cfg.workspace).unwrap();
        Self {
            dir,
            paths,
            cfg,
            root,
        }
    }

    fn probe(&self, recorded_workspace: &Path, health: Option<Value>) -> Takeover {
        let body = health.map(|value| value.to_string());
        let root = workspace_root(&self.cfg.workspace).unwrap();
        let (decision, request) = exchange(body.as_deref().map(|body| (200, body)), |port| {
            let record = json!({
                "url": format!("http://127.0.0.1:{port}"),
                "workspace": recorded_workspace, "pid": PID, "token": "fixture",
                "desktop_protocol": 1,
            });
            fs::write(self.root.join("server.json"), record.to_string()).unwrap();
            probe_service(&root, &daemon::client())
        });
        assert!(request[0].starts_with("GET /health "));
        decision
    }
}

#[test]
fn missing_or_corrupt_server_file_selects_spawn() {
    let ws = Workspace::new();
    let record = ws.root.join("server.json");
    assert!(!record.exists());
    assert!(matches!(
        probe_service(&ws.root, &daemon::client()),
        Takeover::Spawn
    ));
    for damaged in ["{", r#"{"url":false}"#] {
        fs::write(&record, damaged).unwrap();
        assert!(matches!(
            probe_service(&ws.root, &daemon::client()),
            Takeover::Spawn
        ));
    }
}

#[test]
fn server_file_for_another_workspace_is_ignored_before_health() {
    let ws = Workspace::new();
    let foreign = ws.dir.path().join("different-workspace");
    fs::create_dir(&foreign).unwrap();
    let alias = ws.dir.path().join("different-link");
    symlink(&foreign, &alias).unwrap();
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let record = json!({
        "url":format!("http://{}", listener.local_addr().unwrap()),
        "workspace":alias.join(""), "pid":PID, "token":"fixture",
    });
    fs::write(ws.root.join("server.json"), record.to_string()).unwrap();
    assert!(matches!(
        probe_service(&ws.root, &daemon::client()),
        Takeover::Spawn
    ));
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
}

#[test]
fn health_timeout_selects_spawn() {
    let ws = Workspace::new();
    assert_eq!(
        daemon::client().config().timeouts().global,
        Some(Duration::from_millis(800))
    );
    assert!(matches!(ws.probe(&ws.root, None), Takeover::Spawn));
}

#[test]
fn recovery_adopts_a_healthy_listener_before_spending_a_restart_or_signalling() {
    let ws = Workspace::new();
    for (pid, token) in [(PID, "previous"), (PID + 1, "replacement")] {
        let body = json!({"workspace":ws.root,"pid":pid,"desktop_protocol":1,"desktop_ui":true})
            .to_string();
        let (result, request) = exchange(Some((200, &body)), |port| {
            let record = ws.root.join("server.json");
            let info = |pid, token| json!({"url":format!("http://127.0.0.1:{port}"),"workspace":ws.root,"pid":pid,"token":token});
            fs::write(&record, info(PID, "previous").to_string()).unwrap();
            let previous = Endpoint::read(&ws.root).unwrap();
            fs::write(&record, info(pid, token).to_string()).unwrap();
            recovery_target(&previous, &daemon::client())
        });
        assert!(request[0].starts_with("GET /health "));
        let RecoveryTarget::Healthy(live) = result.unwrap() else {
            panic!("healthy service must be adopted")
        };
        assert_eq!(live.pid, pid);
        assert!(live.same_process(&Endpoint::read(&ws.root).unwrap()));
    }
}

#[test]
fn headless_service_requires_explicit_replacement() {
    let ws = Workspace::new();
    let health = json!({"workspace":ws.root,"pid":PID,"desktop_protocol":1,"desktop_ui":false});
    let Takeover::Incompatible(_, error) = ws.probe(&ws.root, Some(health)) else {
        panic!("headless daemon adopted")
    };
    assert_eq!(error.code, "editor_unavailable");
}

#[test]
fn foreign_workspace_or_pid_is_never_adopted() {
    let ws = Workspace::new();
    let other = ws.dir.path().join("other");
    fs::create_dir(&other).unwrap();
    let alias = ws.dir.path().join("other-link");
    symlink(&other, &alias).unwrap();
    for health in [
        json!({"workspace":alias.join(""),"pid":PID,"desktop_protocol":1}),
        json!({"workspace":ws.root,"pid":PID + 1,"desktop_protocol":1}),
        json!({"workspace":ws.root,"desktop_protocol":1}),
    ] {
        assert!(matches!(ws.probe(&ws.root, Some(health)), Takeover::Spawn));
    }
}

#[test]
fn missing_or_zero_health_protocol_reports_incompatible_service() {
    let ws = Workspace::new();
    for health in [
        json!({"workspace":ws.root,"pid":PID}),
        json!({"workspace":ws.root,"desktop_protocol":0}),
    ] {
        let Takeover::Incompatible(ep, failure) = ws.probe(&ws.root, Some(health)) else {
            panic!("expected the legacy service to require explicit confirmation");
        };
        assert_eq!((ep.workspace, ep.pid), (ws.root.clone(), PID));
        let (shell, _) = Shell::new(ws.paths.clone());
        let mut status = shell.status.write().unwrap();
        status.failed(failure, false);
        let payload: Value = status.clone().body().unwrap().deserialize().unwrap();
        assert_eq!(payload["state"], "failed");
        assert_eq!(payload["error"]["code"], "incompatible_service");
        assert_eq!(Config::read(&ws.paths).unwrap().port, None);
    }
}

#[test]
fn matching_protocol_adopts_canonical_workspace_and_persists_live_port() {
    let mut ws = Workspace::new();
    let alias = ws.dir.path().join("workspace-link");
    symlink(&ws.root, &alias).unwrap();
    ws.cfg.workspace = alias.join("");
    let previous = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    for protocol in [1, 2] {
        ws.cfg.port = Some(previous.local_addr().unwrap().port());
        ws.cfg.write(&ws.paths).unwrap();
        let health = json!({"workspace":alias.join(""),"pid":PID,"desktop_protocol":protocol});
        let Takeover::Adopt(ep) = ws.probe(&alias, Some(health)) else {
            panic!("expected adoption for protocol {protocol}");
        };
        assert_eq!(ep.workspace, ws.root);
        assert_ne!(ws.cfg.port, Some(ep.port));
        let selected = select_port(&mut ws.cfg, &ws.paths, Some(&ep), None, |_| {
            panic!("an adopted service already owns its port")
        })
        .unwrap();
        assert_eq!(selected, ep.port);
        assert_eq!(Config::read(&ws.paths).unwrap().port, Some(ep.port));

        let (shell, _) = Shell::new(ws.paths.clone());
        let mut status = shell.status.write().unwrap();
        status.ready(&ep, Some(PID), true);
        assert!(status.owned && status.restarted);
        status.ready(&ep, Some(PID + 1), false);
        assert!(!status.owned);
        status.ready(&ep, None, false);
        assert_eq!(status.state, "ready");
        assert_eq!(status.url, Some(ep.url()));
        assert!(!status.owned && !status.restarted);

        // An identical saved port must not replace the config on each reconnection.
        let saved = fs::File::open(&ws.paths.config).unwrap();
        select_port(&mut ws.cfg, &ws.paths, Some(&ep), Some(ep.port), |_| {
            panic!("the fixed origin already matches the adopted service")
        })
        .unwrap();
        assert_eq!(
            saved.metadata().unwrap().ino(),
            fs::metadata(&ws.paths.config).unwrap().ino()
        );
    }
}

#[test]
fn fallback_port_is_persisted_for_null_or_occupied_preference() {
    let mut ws = Workspace::new();
    for preferred in [None, Some(12000)] {
        ws.cfg.port = preferred;
        ws.cfg.write(&ws.paths).unwrap();
        let selected = select_port(&mut ws.cfg, &ws.paths, None, None, |port| {
            (8768..=8799).contains(&port)
        })
        .unwrap();
        assert_eq!(selected, 8768);
        assert_eq!(Config::read(&ws.paths).unwrap().port, Some(8768));
    }
}

#[test]
fn unavailable_range_or_pinned_origin_preserves_config() {
    let mut ws = Workspace::new();
    let saved = fs::File::open(&ws.paths.config).unwrap();
    let error = select_port(&mut ws.cfg, &ws.paths, None, None, |_| false).unwrap_err();
    assert_eq!(error.code, "port_unavailable");
    let mut checked = Vec::new();
    let error = select_port(&mut ws.cfg, &ws.paths, None, Some(12000), |port| {
        checked.push(port);
        false
    })
    .unwrap_err();
    assert_eq!(error.code, "port_unavailable");
    assert_eq!(checked, [12000]);

    let health = json!({"workspace":ws.root,"pid":PID,"desktop_protocol":1});
    let Takeover::Adopt(ep) = ws.probe(&ws.root, Some(health)) else {
        panic!("expected adoption")
    };
    let other = if ep.port == 1024 { 1025 } else { 1024 };
    let error = select_port(&mut ws.cfg, &ws.paths, Some(&ep), Some(other), |_| {
        panic!("an editor with a pinned origin cannot switch ports")
    })
    .unwrap_err();
    assert_eq!(error.code, "port_unavailable");
    assert_eq!(Config::read(&ws.paths).unwrap().port, None);
    assert_eq!(
        saved.metadata().unwrap().ino(),
        fs::metadata(&ws.paths.config).unwrap().ino()
    );
}

#[test]
fn service_status_ipc_starts_with_isolated_log_and_no_endpoint() {
    let ws = Workspace::new();
    let (shell, _) = Shell::new(ws.paths.clone());
    let payload = shell.status.read().unwrap().clone().body().unwrap();
    assert_eq!(
        payload.deserialize::<Value>().unwrap(),
        json!({
            "state":"starting", "phase":"config", "owned":false, "port":null,
            "workspace":null, "url":null, "restarted":false, "logPath":ws.paths.log, "error":null,
        })
    );
}

#[test]
fn pending_quit_coalesces_dialogs_and_forwards_both_retry_modes() {
    let dir = tempfile::tempdir().unwrap();
    let (shell, actions) = Shell::new(Paths::isolated(dir.path()));
    shell.send(Action::Quit).unwrap();
    shell.send(Action::Quit).unwrap();
    shell.send(Action::Retry(false)).unwrap();
    shell.send(Action::Retry(true)).unwrap();
    assert!(matches!(actions.try_recv(), Ok(Action::Quit)));
    assert!(matches!(actions.try_recv(), Ok(Action::Retry(false))));
    assert!(matches!(actions.try_recv(), Ok(Action::Retry(true))));
    assert!(matches!(actions.try_recv(), Err(mpsc::TryRecvError::Empty)));
}

#[test]
fn auto_restart_is_spent_once_until_manual_retry() {
    let mut recovery = Recovery::default();
    assert!(!recovery.restarted);
    recovery.begin_restart().unwrap();
    assert!(recovery.restarted);
    // A healthy replacement does not grant another automatic restart.
    assert!(!recovery.needs_recovery(Match::Ready));
    assert_eq!(recovery.begin_restart().unwrap_err().code, "crashed");
    recovery.manual_retry();
    assert!(!recovery.restarted);
    recovery.begin_restart().unwrap();
    assert_eq!(recovery.begin_restart().unwrap_err().code, "crashed");
}

#[test]
fn recovery_requires_three_consecutive_failed_health_checks() {
    let mut recovery = Recovery::default();
    assert!(!recovery.needs_recovery(Match::Foreign));
    assert!(!recovery.needs_recovery(Match::Foreign));
    assert!(!recovery.needs_recovery(Match::Ready));
    assert!(!recovery.needs_recovery(Match::Foreign));
    assert!(!recovery.needs_recovery(Match::Legacy));
    assert!(recovery.needs_recovery(Match::Foreign));
}
