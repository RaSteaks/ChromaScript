use crate::daemon::Endpoint;
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, path::Path};
use tauri::{
    window::{ProgressBarState, ProgressBarStatus},
    AppHandle, Manager,
};

#[derive(Deserialize)]
pub struct Job {
    pub id: String,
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

pub fn list(endpoint: &Endpoint, client: &ureq::Agent) -> Result<Vec<Job>, String> {
    #[derive(Deserialize)]
    struct Page {
        items: Vec<Job>,
        total: usize,
    }
    let mut jobs = Vec::new();
    loop {
        let page: Page = endpoint.operation(
            client,
            "list_jobs",
            json!({"limit":200,"offset":jobs.len()}),
        )?;
        let empty = page.items.is_empty();
        jobs.extend(page.items);
        if jobs.len() >= page.total || empty {
            return Ok(jobs);
        }
    }
}

#[derive(Default)]
pub struct Tracker {
    previous: Option<HashMap<String, String>>,
}

impl Tracker {
    pub fn update(&mut self, app: &AppHandle, jobs: &[Job]) {
        let mut sum = 0.0;
        let mut count = 0;
        for job in jobs {
            if job.status == "running"
                && matches!(
                    job.kind.as_str(),
                    "sequence" | "delivery" | "motion" | "frame"
                )
            {
                sum += job.progress.clamp(0., 1.);
                count += 1;
            }
            if self
                .previous
                .as_ref()
                .is_some_and(|p| p.get(&job.id) != Some(&job.status))
            {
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
            (count > 0).then(|| (100. * sum / f64::from(count)).round() as u64),
        );
        self.previous = Some(
            jobs.iter()
                .map(|j| (j.id.clone(), j.status.clone()))
                .collect(),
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
