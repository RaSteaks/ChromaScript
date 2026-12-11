use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tempfile::NamedTempFile;

#[derive(Clone)]
pub struct Paths {
    pub config: PathBuf,
    pub log: PathBuf,
    default_workspace: PathBuf,
}

impl Paths {
    pub fn discover() -> Self {
        Self::resolve(|key| std::env::var_os(key).map(PathBuf::from))
    }

    fn resolve(get: impl Fn(&str) -> Option<PathBuf>) -> Self {
        let home = get("HOME").expect("macOS home directory");
        let support = home.join("Library/Application Support/ChromaScript");
        let config = get("CHROMASCRIPT_CONFIG").unwrap_or_else(|| support.join("config.json"));
        let log = get("CHROMASCRIPT_LOG_DIR")
            .unwrap_or_else(|| home.join("Library/Logs/ChromaScript"))
            .join("server.log");
        Self {
            config,
            log,
            default_workspace: support.join("workspace"),
        }
    }

    #[cfg(test)]
    pub fn isolated(dir: &Path) -> Self {
        Self::resolve(|key| match key {
            "CHROMASCRIPT_CONFIG" => Some(dir.join("settings/config.json")),
            "CHROMASCRIPT_LOG_DIR" => Some(dir.join("logs")),
            "HOME" => Some(dir.to_owned()),
            _ => None,
        })
    }

    pub fn open_log(&self, rotate: bool) -> io::Result<File> {
        private_dir(self.log.parent().unwrap())?;
        if rotate && fs::metadata(&self.log).is_ok_and(|meta| meta.len() > 10 * 1024 * 1024) {
            fs::rename(&self.log, self.log.with_file_name("server.log.1"))?;
        }
        OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.log)
    }

    pub fn log(&self, message: &str) {
        if let Ok(mut file) = self.open_log(false) {
            let _ = writeln!(file, "[desktop] {message}");
        }
    }
}

pub fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[derive(Deserialize, Serialize)]
pub struct Config {
    pub version: u32,
    pub workspace: PathBuf,
    pub port: Option<u16>,
    // The shell owns v1 fields; preferences added by later clients survive a port change.
    #[serde(flatten)]
    extra: Map<String, Value>,
}

impl Config {
    pub fn read(paths: &Paths) -> io::Result<Self> {
        if !paths.config.is_absolute() {
            return Err(io::Error::other("CHROMASCRIPT_CONFIG 必须使用绝对路径"));
        }
        match fs::read(&paths.config) {
            Ok(bytes) => {
                if let Ok(config) = serde_json::from_slice::<Self>(&bytes) {
                    if config.version == 1
                        && config.workspace.is_absolute()
                        && config.port.is_none_or(|p| p >= 1024)
                    {
                        return Ok(config);
                    }
                }
                let time = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                let name = paths.config.file_name().unwrap().to_string_lossy();
                let backup = (time..)
                    .map(|n| paths.config.with_file_name(format!("{name}.invalid-{n}")))
                    .find(|p| !p.exists())
                    .unwrap();
                fs::rename(&paths.config, &backup)?;
                paths.log(&format!("配置损坏，原件保存在 {}", backup.display()));
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
        let config = Self {
            version: 1,
            workspace: paths.default_workspace.clone(),
            port: None,
            extra: Map::new(),
        };
        config.write(paths)?;
        Ok(config)
    }

    pub fn write(&self, paths: &Paths) -> io::Result<()> {
        let parent = paths.config.parent().unwrap();
        private_dir(parent)?;
        // Never expose a partial config to concurrent CLI/MCP readers.
        let mut file = NamedTempFile::new_in(parent)?;
        serde_json::to_writer_pretty(file.as_file_mut(), self)?;
        writeln!(file)?;
        file.as_file().sync_all()?;
        file.persist(&paths.config)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    #[test]
    fn missing_config_uses_overrides_and_persists_v1_defaults() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("custom settings/desktop.json");
        let logs = tmp.path().join("custom logs");
        let paths = Paths::resolve(|key| match key {
            "HOME" => Some(tmp.path().to_owned()),
            "CHROMASCRIPT_CONFIG" => Some(config.clone()),
            "CHROMASCRIPT_LOG_DIR" => Some(logs.clone()),
            _ => None,
        });
        let support = tmp.path().join("Library/Application Support/ChromaScript");
        assert_eq!(paths.config, config);
        assert_eq!(paths.log, logs.join("server.log"));
        assert!(!paths.config.exists());

        let cfg = Config::read(&paths).unwrap();
        assert_eq!(cfg.version, 1);
        assert_eq!(cfg.workspace, support.join("workspace"));
        assert_eq!(cfg.port, None);
        let disk: Value = serde_json::from_reader(File::open(&paths.config).unwrap()).unwrap();
        assert_eq!(
            disk,
            json!({"version": 1, "workspace": cfg.workspace, "port": null})
        );
        paths.log("isolated log");
        assert!(fs::read_to_string(&paths.log)
            .unwrap()
            .contains("isolated log"));
        assert!(!support.join("config.json").exists());
        assert!(!tmp
            .path()
            .join("Library/Logs/ChromaScript/server.log")
            .exists());
    }

    #[test]
    fn round_trip_preserves_unknown_fields_and_private_modes() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(tmp.path());
        let workspace = tmp.path().join("my workspace");
        let future = json!({"value": [2, null, {"flag": true}]});
        let record = json!({"version": 1, "workspace": workspace, "port": 1024, "future": future});
        private_dir(paths.config.parent().unwrap()).unwrap();
        fs::write(&paths.config, record.to_string()).unwrap();
        let mut cfg = Config::read(&paths).unwrap();
        assert_eq!(cfg.port, Some(1024));
        cfg.port = Some(u16::MAX);
        cfg.write(&paths).unwrap();
        let new = Config::read(&paths).unwrap();
        assert_eq!(new.version, 1);
        assert_eq!(new.workspace, workspace);
        assert_eq!(new.port, Some(u16::MAX));
        assert_eq!(new.extra["future"], future);
        assert_eq!(
            fs::metadata(&paths.config).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(paths.config.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }

    #[test]
    fn atomic_write_replaces_the_file_and_keeps_open_readers_on_the_old_version() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(tmp.path());
        let mut cfg = Config::read(&paths).unwrap();
        let old = File::open(&paths.config).unwrap();
        cfg.port = Some(12000);
        cfg.write(&paths).unwrap();
        let new = File::open(&paths.config).unwrap();
        // Holding the old descriptor prevents inode reuse. An in-place truncate/write
        // would also change the bytes seen by that existing CLI reader.
        assert_ne!(old.metadata().unwrap().ino(), new.metadata().unwrap().ino());
        assert_eq!(
            serde_json::from_reader::<_, Value>(old).unwrap(),
            json!({"version": 1, "workspace": cfg.workspace, "port": null})
        );
        assert_eq!(
            serde_json::from_reader::<_, Value>(new).unwrap(),
            json!({"version": 1, "workspace": cfg.workspace, "port": 12000})
        );
        let files: Vec<_> = fs::read_dir(paths.config.parent().unwrap())
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(files, [paths.config]);
    }

    #[test]
    fn failed_write_preserves_config_and_removes_temporary_file() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = Paths::isolated(tmp.path());
        let mut cfg = Config::read(&paths).unwrap();
        let original = fs::read(&paths.config).unwrap();
        // JSON cannot encode this Unix path. Serialization fails after the temporary file opens.
        cfg.workspace.push(OsStr::from_bytes(b"\xff"));
        assert!(cfg.write(&paths).is_err());
        assert_eq!(fs::read(&paths.config).unwrap(), original);
        let entries = fs::read_dir(paths.config.parent().unwrap()).unwrap();
        assert_eq!(entries.count(), 1);
    }

    #[test]
    fn invalid_json_path_version_and_port_preserve_original_and_recover() {
        for value in [
            "{",
            r#"{"version":1,"workspace":"relative","port":null}"#,
            r#"{"version":2,"workspace":"/x","port":8765}"#,
            r#"{"version":1,"workspace":"/x","port":-1}"#,
            r#"{"version":1,"workspace":"/x","port":0}"#,
            r#"{"version":1,"workspace":"/x","port":1023}"#,
            r#"{"version":1,"workspace":"/x","port":65536}"#,
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let paths = Paths::isolated(tmp.path());
            private_dir(paths.config.parent().unwrap()).unwrap();
            fs::write(&paths.config, value).unwrap();
            let before = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            let cfg = Config::read(&paths).unwrap();
            let after = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_secs();
            assert_eq!(cfg.workspace, paths.default_workspace);
            assert_eq!(cfg.port, None);
            let rebuilt: Value =
                serde_json::from_reader(File::open(&paths.config).unwrap()).unwrap();
            assert_eq!(
                rebuilt,
                json!({"version": 1, "workspace": paths.default_workspace, "port": null})
            );
            let backup = fs::read_dir(paths.config.parent().unwrap())
                .unwrap()
                .map(Result::unwrap)
                .find(|e| {
                    e.file_name()
                        .to_string_lossy()
                        .starts_with("config.json.invalid-")
                })
                .unwrap();
            let name = backup.file_name().into_string().unwrap();
            let stamp: u64 = name
                .strip_prefix("config.json.invalid-")
                .unwrap()
                .parse()
                .unwrap();
            assert!((before..=after).contains(&stamp), "{name}");
            assert_eq!(fs::read_to_string(backup.path()).unwrap(), value);
            let log = fs::read_to_string(&paths.log).unwrap();
            assert!(log.contains("配置损坏") && log.contains(name.as_str()));
        }
    }
}
