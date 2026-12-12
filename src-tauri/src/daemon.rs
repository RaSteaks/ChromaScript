use serde::{de::DeserializeOwned, Deserialize};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::Url;

pub fn client() -> ureq::Agent {
    // Credentials stay on exactly one loopback origin, including when system proxies are set.
    ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .timeout_global(Some(Duration::from_millis(800)))
        .build()
        .into()
}

pub fn local_port(url: &Url) -> Option<u16> {
    (url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.username().is_empty()
        && url.password().is_none())
    .then(|| url.port())
    .flatten()
    .filter(|p| *p >= 1024)
}

#[derive(Deserialize)]
struct ServerFile {
    url: String,
    workspace: PathBuf,
    pid: u32,
    token: String,
    #[serde(default)]
    job_summaries: bool,
    #[serde(default)]
    job_cursor: bool,
}

#[derive(Clone)]
pub struct Endpoint {
    pub port: u16,
    pub workspace: PathBuf,
    pub pid: u32,
    token: String,
    pub job_summaries: bool,
    pub job_cursor: bool,
}

#[derive(Deserialize)]
pub struct Health {
    workspace: PathBuf,
    pid: Option<u32>,
    #[serde(default)]
    desktop_protocol: u32,
    desktop_ui: Option<bool>,
}

#[derive(PartialEq, Debug)]
pub enum Match {
    Ready,
    NoEditor,
    Legacy,
    Foreign,
}

impl Endpoint {
    pub fn read(workspace: &Path) -> Option<Self> {
        let raw: ServerFile =
            serde_json::from_slice(&fs::read(workspace.join("server.json")).ok()?).ok()?;
        let url = Url::parse(&raw.url).ok()?;
        let port = local_port(&url)?;
        let root = raw.workspace.canonicalize().ok()?;
        if workspace != root
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || !(2..=i32::MAX as u32).contains(&raw.pid)
            || raw.token.is_empty()
        {
            return None;
        }
        Some(Self {
            port,
            workspace: root,
            pid: raw.pid,
            token: raw.token,
            job_summaries: raw.job_summaries,
            job_cursor: raw.job_cursor,
        })
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn health(&self, client: &ureq::Agent) -> Option<Health> {
        client
            .get(format!("{}/health", self.url()))
            .call()
            .ok()?
            .body_mut()
            .read_json()
            .ok()
    }

    pub fn classify(&self, health: &Health) -> Match {
        if health.workspace.canonicalize().ok().as_ref() != Some(&self.workspace)
            || health.pid.is_some_and(|pid| pid != self.pid)
        {
            return Match::Foreign;
        }
        if health.desktop_protocol < 1 {
            return Match::Legacy;
        }
        if health.pid != Some(self.pid) {
            return Match::Foreign;
        }
        // Older protocol-1 daemons omit this field. The mounted-editor
        // handshake still verifies their actual UI before reporting ready.
        if health.desktop_ui == Some(false) {
            Match::NoEditor
        } else {
            Match::Ready
        }
    }

    pub fn check(&self, client: &ureq::Agent) -> Match {
        self.health(client)
            .map_or(Match::Foreign, |health| self.classify(&health))
    }

    pub fn launch_path(&self, client: &ureq::Agent) -> Result<String, String> {
        #[derive(Deserialize)]
        struct Launch {
            code: String,
            expires_in: u32,
        }
        let mut response = client
            .post(format!("{}/api/launch-codes", self.url()))
            .header("Authorization", format!("Bearer {}", self.token))
            .send_empty()
            .map_err(|e| e.to_string())?;
        if response.status() != 201 {
            return Err("启动码服务未返回 201".into());
        }
        let data: Launch = response.body_mut().read_json().map_err(|e| e.to_string())?;
        // Only the short-lived path crosses IPC. The long-lived CLI bearer stays native.
        if data.expires_in != 60
            || data.code.len() != 43
            || !data
                .code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err("无效的启动码响应".into());
        }
        // Every accepted base64url byte is URI-unreserved, so its encoded form is identical.
        Ok(format!("/launch?code={}", data.code))
    }

    pub fn job_events(&self) -> Result<ureq::Body, ureq::Error> {
        // The stream idles between 15-second heartbeats. A total request
        // deadline here would force a full history reconciliation each time.
        let response = client()
            .get(format!("{}/api/job-events", self.url()))
            .header("Authorization", format!("Bearer {}", self.token))
            .config()
            .timeout_global(None)
            .timeout_connect(Some(Duration::from_secs(2)))
            .timeout_recv_response(Some(Duration::from_secs(5)))
            .timeout_per_read(Some(Duration::from_secs(35)))
            .build()
            .call()?;
        Ok(response.into_body())
    }

    pub fn operation<T: DeserializeOwned>(
        &self,
        client: &ureq::Agent,
        name: &str,
        input: serde_json::Value,
    ) -> Result<T, String> {
        client
            .post(format!("{}/api/operations/{name}", self.url()))
            .header("Authorization", format!("Bearer {}", self.token))
            // Health checks must be quick; reading a full queue or cancelling a worker
            // can legitimately take longer than the 800 ms discovery deadline.
            .config()
            .timeout_global(Some(Duration::from_secs(5)))
            .build()
            .send_json(input)
            .and_then(|mut r| r.body_mut().read_json())
            .map_err(|e| e.to_string())
    }

    pub fn same_process(&self, other: &Self) -> bool {
        self.port == other.port
            && self.workspace == other.workspace
            && self.pid == other.pid
            && self.token == other.token
    }
}

#[cfg(test)]
pub(crate) mod test_http;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Paths};
    use serde_json::json;

    #[test]
    fn discovery_requires_matching_workspace_loopback_and_live_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(tmp.path());
        let root = paths.config.parent().unwrap();
        fs::create_dir(root).unwrap();
        let root = root.canonicalize().unwrap();
        for (url, valid) in [
            ("http://127.0.0.1:8878", true),
            ("http://localhost:8878", false),
            ("http://example.org:8878", false),
            ("http://user@127.0.0.1:8878", false),
            ("http://127.0.0.1:8878/path", false),
        ] {
            fs::write(
                root.join("server.json"),
                serde_json::json!({"url":url,"workspace":root,"token":"test","pid":100})
                    .to_string(),
            )
            .unwrap();
            assert_eq!(Endpoint::read(&root).is_some(), valid);
        }
        let ep = Endpoint {
            port: 8878,
            workspace: root.clone(),
            pid: 100,
            token: "test".into(),
            job_summaries: false,
            job_cursor: false,
        };
        for (workspace, pid, protocol, decision) in [
            (&root, Some(100), 1, Match::Ready),
            (&root, Some(100), 2, Match::Ready),
            (&root, None, 0, Match::Legacy),
            (&root, Some(999), 1, Match::Foreign),
            (&root, None, 1, Match::Foreign),
            (&tmp.path().to_owned(), Some(100), 1, Match::Foreign),
        ] {
            assert_eq!(
                ep.classify(&Health {
                    workspace: workspace.to_owned(),
                    pid,
                    desktop_protocol: protocol,
                    desktop_ui: None,
                }),
                decision
            );
        }
    }

    fn launch(reply: Option<(u16, &str)>) -> (Result<String, String>, Vec<String>) {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(tmp.path());
        let workspace = Config::read(&paths).unwrap().workspace;
        test_http::exchange(reply, |port| {
            Endpoint {
                port,
                workspace,
                pid: 100,
                token: "unit-token".into(),
                job_summaries: false,
                job_cursor: false,
            }
            .launch_path(&client())
        })
    }

    #[test]
    fn launch_uses_native_bearer_and_returns_only_valid_single_use_path() {
        let code = format!("{}-_A", "a".repeat(40));
        let body = json!({"code":code,"expires_in":60}).to_string();
        let (path, request) = launch(Some((201, &body)));
        assert!(request[0].starts_with("POST /api/launch-codes "));
        let headers: Vec<_> = request[1..]
            .iter()
            .map(|line| line.split_once(':').unwrap())
            .collect();
        assert!(!headers
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("origin")));
        let bearer: Vec<_> = headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.trim())
            .collect();
        assert_eq!(bearer, ["Bearer unit-token"]);

        let mut encoded = Url::parse("http://127.0.0.1/launch").unwrap();
        encoded.query_pairs_mut().append_pair("code", &code);
        assert_eq!(
            path.unwrap(),
            format!("/launch?{}", encoded.query().unwrap())
        );
    }

    #[test]
    fn launch_rejects_unauthorized_and_non_created_responses() {
        let body = json!({"code":"a".repeat(43),"expires_in":60}).to_string();
        let unauthorized = launch(Some((401, &body))).0.unwrap_err();
        assert!(unauthorized.contains("401"), "{unauthorized}");
        assert!(launch(Some((200, &body))).0.is_err());
    }

    #[test]
    fn launch_rejects_malformed_json_and_invalid_fields() {
        for body in [
            "{".to_owned(),
            json!({"expires_in":60}).to_string(),
            json!({"code":123,"expires_in":60}).to_string(),
            json!({"code":"a".repeat(43)}).to_string(),
            json!({"code":"a".repeat(43),"expires_in":59}).to_string(),
            json!({"code":"a".repeat(42),"expires_in":60}).to_string(),
            json!({"code":"a".repeat(44),"expires_in":60}).to_string(),
        ] {
            assert!(launch(Some((201, &body))).0.is_err(), "{body}");
        }
    }

    #[test]
    fn launch_rejects_reserved_characters_even_at_the_expected_length() {
        for delimiter in ['&', '=', '?', '#', '/', '+', '%'] {
            let code = format!("{}{delimiter}", "a".repeat(42));
            let body = json!({"code":code,"expires_in":60}).to_string();
            assert!(launch(Some((201, &body))).0.is_err(), "{delimiter}");
        }
    }

    #[test]
    fn launch_times_out_while_the_connection_is_still_open() {
        let (result, request) = launch(None);
        assert!(request[0].starts_with("POST /api/launch-codes "));
        let error = result.unwrap_err();
        assert!(error.to_ascii_lowercase().contains("timeout"), "{error}");
    }
}
