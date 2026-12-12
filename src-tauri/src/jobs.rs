use crate::daemon::Endpoint;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader},
    path::Path,
    sync::{
        mpsc::{self, Receiver, TryRecvError},
        Arc,
    },
    thread,
};
use tauri::{
    window::{ProgressBarState, ProgressBarStatus},
    AppHandle, Emitter, Manager,
};

#[derive(Deserialize)]
pub struct Job {
    pub id: String,
    project_id: String,
    pub status: String,
    kind: String,
    progress: f64,
    name: Option<String>,
    export_path: Option<String>,
    #[serde(default)]
    outputs: Vec<Output>,
    scene_id: String,
}

#[derive(Deserialize)]
struct Output {
    name: String,
}

impl Job {
    pub fn active(&self) -> bool {
        matches!(self.status.as_str(), "queued" | "running")
    }
    fn label(&self) -> &str {
        self.name
            .as_deref()
            .or_else(|| {
                Path::new(self.export_path.as_deref()?)
                    .file_name()?
                    .to_str()
            })
            .or_else(|| self.outputs.first().map(|output| output.name.as_str()))
            .unwrap_or(&self.scene_id)
    }
}

pub(crate) fn any_active(jobs: &[Job]) -> bool {
    jobs.iter().any(Job::active)
}

pub fn list(
    endpoint: &Endpoint,
    client: &ureq::Agent,
    active_only: bool,
    ids: &[String],
) -> Result<Vec<Job>, String> {
    #[derive(Deserialize)]
    struct Page {
        items: Vec<Job>,
        total: usize,
    }
    let mut jobs = Vec::new();
    if endpoint.job_cursor && ids.is_empty() {
        #[derive(Deserialize)]
        struct Scan {
            items: Vec<Job>,
            next_cursor: Option<(String, String)>,
        }
        let mut cursor = None;
        loop {
            let page: Scan = endpoint.operation(
                client,
                "list_job_summaries",
                json!({"active_only":active_only,"cursor":cursor}),
            )?;
            jobs.extend(page.items);
            let Some(next) = page.next_cursor else {
                return Ok(jobs);
            };
            if cursor.as_ref().is_some_and(|last| next <= *last) {
                return Err("任务列表游标没有前进，请重新连接服务。".into());
            }
            cursor = Some(next);
        }
    }
    // Legacy services only support offsets. Page the unfiltered history so
    // jobs finishing mid-scan do not move later active entries past the offset.
    loop {
        let mut args = json!({"limit":200,"offset":jobs.len()});
        if endpoint.job_summaries {
            args["summary"] = json!(true);
            if !ids.is_empty() {
                args["job_ids"] = json!(ids);
            }
        }
        let page: Page = endpoint.operation(client, "list_jobs", args)?;
        let empty = page.items.is_empty();
        jobs.extend(page.items);
        if jobs.len() >= page.total || empty {
            if active_only {
                jobs.retain(Job::active);
            }
            return Ok(jobs);
        }
    }
}

/// A bounded inbox belongs to one verified endpoint. Dropping it on reconnect
/// isolates late notifications from the previous daemon or workspace.
pub struct Feed {
    messages: Receiver<Option<String>>,
    // The next heartbeat also closes an idle reader after a service change.
    _lifetime: Arc<()>,
}

impl Feed {
    pub fn subscribe(endpoint: Endpoint) -> Self {
        #[derive(Deserialize)]
        struct Changed {
            job_id: String,
        }
        let (tx, rx) = mpsc::sync_channel(128);
        let lifetime = Arc::new(());
        let live = Arc::downgrade(&lifetime);
        thread::spawn(move || {
            let Ok(body) = endpoint.job_events() else {
                return;
            };
            for line in BufReader::new(body.into_reader()).lines() {
                let Ok(line) = line else { break };
                if live.upgrade().is_none() {
                    break;
                }
                let Some(data) = line.strip_prefix("data: ") else {
                    continue;
                };
                let Ok(event) = serde_json::from_str::<Option<Changed>>(data) else {
                    break;
                };
                if tx.send(event.map(|e| e.job_id)).is_err() {
                    break;
                }
            }
        });
        Self {
            messages: rx,
            _lifetime: lifetime,
        }
    }

    // The daemon subscribes before sending null, both initially and on overflow.
    // Empty IDs mean reconcile the complete status set, including short jobs.
    pub fn changes(&self) -> Result<Option<Vec<String>>, TryRecvError> {
        let mut ids = HashSet::new();
        for _ in 0..128 {
            match self.messages.try_recv() {
                Ok(None) => return Ok(Some(Vec::new())),
                Ok(Some(id)) => {
                    ids.insert(id);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) if !ids.is_empty() => break,
                Err(e) => return Err(e),
            }
        }
        Ok((!ids.is_empty()).then(|| ids.into_iter().collect()))
    }
}

// Share the authenticated stream with the editor over IPC. Send invalidations
// only: the existing project and revision reads still own application state.
pub fn notify_editor(app: &AppHandle, jobs: &[Job], reconcile: bool) {
    let changes = (!reconcile).then(|| {
        jobs.iter()
            .map(|job| {
                json!({
                    "job_id": job.id, "project_id": job.project_id, "kind": job.kind,
                })
            })
            .collect::<Vec<_>>()
    });
    let _ = app.emit_to("main", "desktop:jobs", changes);
}

#[derive(Default)]
pub struct Tracker {
    previous: Option<HashMap<String, String>>,
    running: HashMap<String, f64>,
}

impl Tracker {
    pub fn update(&mut self, app: &AppHandle, jobs: &[Job], full: bool) {
        let initial = self.previous.is_none();
        let previous = self.previous.get_or_insert_with(HashMap::new);
        if full {
            self.running.clear();
            let current: HashSet<_> = jobs.iter().map(|job| &job.id).collect();
            previous.retain(|id, _| current.contains(id));
        }
        for job in jobs {
            if job.status == "running"
                && matches!(
                    job.kind.as_str(),
                    "sequence" | "delivery" | "motion" | "frame"
                )
            {
                self.running
                    .insert(job.id.clone(), job.progress.clamp(0., 1.));
            } else {
                self.running.remove(&job.id);
            }
            let changed =
                previous.insert(job.id.clone(), job.status.clone()).as_ref() != Some(&job.status);
            if !initial && changed {
                let outcome = match job.status.as_str() {
                    "completed" => "完成",
                    "failed" => "失败",
                    _ => continue,
                };
                crate::notify_background(app, &format!("交付{outcome}：{}", job.label()));
            }
        }
        Self::progress(
            app,
            (!self.running.is_empty()).then(|| {
                (100. * self.running.values().sum::<f64>() / self.running.len() as f64).round()
                    as u64
            }),
        );
    }

    pub fn progress(app: &AppHandle, progress: Option<u64>) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_progress_bar(ProgressBarState {
                status: Some(if progress.is_some() {
                    ProgressBarStatus::Normal
                } else {
                    ProgressBarStatus::None
                }),
                progress,
            });
        }
    }
}
