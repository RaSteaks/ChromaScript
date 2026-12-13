use crate::daemon::Endpoint;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, BufReader},
    path::Path,
    sync::{
        mpsc::{self, Receiver, TryRecvError},
        Arc, Weak,
    },
    thread,
    time::Duration,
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

pub fn active(endpoint: &Endpoint, client: &ureq::Agent) -> Result<Vec<Job>, String> {
    // Exit always reads authoritative state, independent of background updates.
    list(endpoint, client, true, &[], || true)
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
struct Changed {
    job_id: String,
    #[serde(default)]
    project_id: String,
}

fn list(
    endpoint: &Endpoint,
    client: &ureq::Agent,
    active_only: bool,
    changes: &[Changed],
    current: impl Fn() -> bool,
) -> Result<Vec<Job>, String> {
    #[derive(Deserialize)]
    struct Page {
        items: Vec<Job>,
        total: usize,
    }
    let mut jobs = Vec::new();
    if endpoint.job_cursor && changes.is_empty() {
        #[derive(Deserialize)]
        struct Scan {
            items: Vec<Job>,
            next_cursor: Option<(String, String)>,
        }
        let mut cursor = None;
        while current() {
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
        return Err("工作区已切换".into());
    }
    // Legacy services only support offsets. Page the unfiltered history so
    // jobs finishing mid-scan do not move later active entries past the offset.
    while current() {
        let mut args = json!({"limit":200,"offset":jobs.len()});
        if endpoint.job_summaries {
            args["summary"] = json!(true);
            if let Some(first) = changes.first() {
                args["job_ids"] = json!(changes.iter().map(|c| &c.job_id).collect::<Vec<_>>());
                // Tile updates normally belong to one project. A mixed batch
                // or a legacy signal still uses the workspace-wide lookup.
                if !first.project_id.is_empty()
                    && changes.iter().all(|c| c.project_id == first.project_id)
                {
                    args["project_id"] = json!(first.project_id);
                }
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
    Err("工作区已切换".into())
}

pub struct Update {
    pub jobs: Vec<Job>,
    pub full: bool,
}

/// The supervisor only receives finished reads. Scanning a large workspace
/// must never hold up health checks, window actions or service recovery.
pub struct Feed {
    updates: Receiver<Update>,
    _lifetime: Arc<()>,
}

fn stream_changes(endpoint: Endpoint, live: Weak<()>) -> Receiver<Option<Changed>> {
    let (sender, receiver) = mpsc::sync_channel(128);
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
            if sender.send(event).is_err() {
                break;
            }
        }
    });
    receiver
}

impl Feed {
    pub fn subscribe(endpoint: Endpoint) -> Self {
        let lifetime = Arc::new(());
        let live = Arc::downgrade(&lifetime);
        let (tx, updates) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let client = crate::daemon::client();
            let changes = endpoint
                .job_summaries
                .then(|| stream_changes(endpoint.clone(), live.clone()));
            while live.upgrade().is_some() {
                let batch = if let Some(rx) = &changes {
                    // Block without polling when idle. The initial null or a
                    // queue overflow supersedes all earlier invalidations.
                    let Ok(first) = rx.recv() else { break };
                    let mut unique = HashSet::new();
                    for item in std::iter::once(first).chain(rx.try_iter().take(127)) {
                        let Some(event) = item else {
                            unique.clear();
                            break;
                        };
                        unique.insert(event);
                    }
                    unique.into_iter().collect::<Vec<_>>()
                } else {
                    Vec::new()
                };
                let Ok(jobs) = list(&endpoint, &client, false, &batch, || live.upgrade().is_some())
                else {
                    break;
                };
                let interval = if changes.is_some() {
                    Duration::from_millis(200)
                } else if any_active(&jobs) {
                    Duration::from_secs(1)
                } else {
                    Duration::from_secs(5)
                };
                let full = batch.is_empty();
                if tx.send(Update { jobs, full }).is_err() {
                    break;
                }
                thread::sleep(interval);
            }
        });
        Self {
            updates,
            _lifetime: lifetime,
        }
    }

    pub fn read(&self) -> Result<Update, TryRecvError> {
        self.updates.try_recv()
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
    displayed: Option<u64>,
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
        let progress = (!self.running.is_empty()).then(|| {
            (100. * self.running.values().sum::<f64>() / self.running.len() as f64).round() as u64
        });
        self.progress(app, progress);
    }

    pub fn progress(&mut self, app: &AppHandle, progress: Option<u64>) {
        // Frequent tile updates can round to the same Dock percentage.
        if self.displayed == progress {
            return;
        }
        if let Some(window) = app.get_webview_window("main") {
            let state = ProgressBarState {
                status: Some(if progress.is_some() {
                    ProgressBarStatus::Normal
                } else {
                    ProgressBarStatus::None
                }),
                progress,
            };
            if window.set_progress_bar(state).is_ok() {
                self.displayed = progress;
            }
        }
    }
}
