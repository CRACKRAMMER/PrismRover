//! Global `~/.config/<productId>/config.yaml` and per-repo `<repoRoot>/prover.yaml` config.

use rand::RngCore;
use rover_crypto::atomic;
use rover_protocol::{ProverProjectConfig, DEFAULT_DAEMON_PORT, DEFAULT_PTY_BUFFER_BYTES};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const GLOBAL_CONFIG_FILE: &str = "config.yaml";
pub const PROJECT_CONFIG_FILE: &str = "prover.yaml";
pub const RUNTIME_INFO_FILE: &str = "daemon.json";
pub const DEFAULT_DB_FILE_NAME: &str = "proverd.db";
pub const DEFAULT_LISTEN_HOST: &str = "127.0.0.1";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoordConfig {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub url: String,
    #[serde(default)]
    pub direct_only: bool,
    /// `"local"` | `"auto"` | `"lan"` | `"tailscale"` | `"zerotier"`
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub bind_mode: String,
    #[serde(default)]
    pub enable_tls: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UtilityModelTarget {
    /// `"local"` | `"api"` | `"cli"`
    #[serde(default = "default_utility_mode")]
    pub mode: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
}

fn default_utility_mode() -> String {
    "local".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UtilityModelConfig {
    /// `"local"` | `"api"` | `"cli"`
    #[serde(default = "default_utility_mode")]
    pub mode: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub model: String,
    #[serde(default = "default_true")]
    pub auto_title_enabled: bool,
    #[serde(default = "default_true")]
    pub prompt_prediction_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title_override: Option<UtilityModelTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prediction_override: Option<UtilityModelTarget>,
}

impl Default for UtilityModelConfig {
    fn default() -> Self {
        Self {
            mode: default_utility_mode(),
            provider: String::new(),
            profile_id: String::new(),
            model: String::new(),
            auto_title_enabled: true,
            prompt_prediction_enabled: true,
            title_override: None,
            prediction_override: None,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryBudgetConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_budget_usd: Option<f64>,
    #[serde(default)]
    pub pause_on_budget_exceeded: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub compaction_profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub judge_profile_id: String,
    #[serde(default)]
    pub utility_model: UtilityModelConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyConfig {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deny_commands: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub protected_paths: Vec<String>,
    #[serde(default = "default_true")]
    pub secret_scan: bool,
    #[serde(default)]
    pub computer_use_enabled: bool,
    #[serde(default="default_fix_rounds")]
    pub max_auto_fix_retries: u8,
}

impl Default for PolicyConfig {
    fn default() -> Self {
        Self {
            allow_commands: Vec::new(),
            deny_commands: Vec::new(),
            protected_paths: Vec::new(),
            secret_scan: true,
            computer_use_enabled: false,
            max_auto_fix_retries: default_fix_rounds(),
        }
    }
}

fn default_fix_rounds() -> u8 {
    2
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonConfig {
    #[serde(default)]
    pub node_id: String,
    #[serde(default)]
    pub node_name: String,
    #[serde(default)]
    pub listen_addr: String,
    #[serde(default)]
    pub data_dir: String,
    #[serde(default)]
    pub auth_token: String,
    #[serde(default)]
    pub auth_disabled: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_shell: String,
    #[serde(default)]
    pub pty_buffer_bytes: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_origins: Vec<String>,
    #[serde(default)]
    pub coord: CoordConfig,
    #[serde(default)]
    pub telemetry: TelemetryBudgetConfig,
    #[serde(default)]
    pub policy: PolicyConfig,
}

impl DaemonConfig {
    pub fn default_for_product(product_id: &str) -> Result<Self, String> {
        let hostname = hostname_fallback();
        let data_dir = default_data_dir(product_id)?;
        Ok(Self {
            node_id: format!("node_{}", rand_hex(8)),
            node_name: hostname,
            listen_addr: format!("{DEFAULT_LISTEN_HOST}:{DEFAULT_DAEMON_PORT}"),
            data_dir: data_dir.to_string_lossy().into_owned(),
            auth_token: rand_hex(24),
            auth_disabled: false,
            default_shell: String::new(),
            pty_buffer_bytes: DEFAULT_PTY_BUFFER_BYTES,
            allowed_origins: Vec::new(),
            coord: CoordConfig::default(),
            telemetry: TelemetryBudgetConfig::default(),
            policy: PolicyConfig {
                secret_scan: true,
                ..Default::default()
            },
        })
    }

    pub fn db_path(&self) -> PathBuf {
        PathBuf::from(&self.data_dir).join(DEFAULT_DB_FILE_NAME)
    }

    pub fn runtime_info_path(&self) -> PathBuf {
        PathBuf::from(&self.data_dir).join(RUNTIME_INFO_FILE)
    }
}

fn env_prefix(product_id: &str) -> String {
    let id = if product_id.is_empty() {
        "prism-rover"
    } else {
        product_id
    };
    id.to_ascii_uppercase().replace('-', "_")
}

pub fn config_dir(product_id: &str) -> Result<PathBuf, String> {
    let app = if product_id.is_empty() {
        "prism-rover"
    } else {
        product_id
    };
    let prefix = env_prefix(app);
    if let Ok(ov) = std::env::var(format!("{prefix}_CONFIG_DIR")) {
        if !ov.trim().is_empty() {
            return Ok(PathBuf::from(ov));
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return Ok(PathBuf::from(xdg).join(app));
        }
    }
    let home = home_dir().ok_or_else(|| "resolve home directory".to_string())?;
    Ok(home.join(".config").join(app))
}

pub fn default_data_dir(product_id: &str) -> Result<PathBuf, String> {
    let app = if product_id.is_empty() {
        "prism-rover"
    } else {
        product_id
    };
    let prefix = env_prefix(app);
    if let Ok(ov) = std::env::var(format!("{prefix}_DATA_DIR")) {
        if !ov.trim().is_empty() {
            return Ok(PathBuf::from(ov));
        }
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return Ok(PathBuf::from(xdg).join(app));
        }
    }
    let home = home_dir().ok_or_else(|| "resolve home directory".to_string())?;
    Ok(home.join(".local").join("share").join(app))
}

const CONFIG_LIMIT: u64 = 4 * 1024 * 1024;

fn config_lock(dir: &Path) -> Result<std::fs::File, String> {
    atomic::prepare_private_dir(dir).map_err(|e| format!("prepare configuration directory: {e}"))?;
    let lock = atomic::open_private_lock(&dir.join(".config.lock"))
        .map_err(|e| format!("open configuration lock: {e}"))?;
    lock.lock().map_err(|e| format!("lock host configuration: {e}"))?;
    Ok(lock)
}

fn write_config(dir: &Path, config: &impl Serialize) -> Result<(), String> {
    let path = dir.join(GLOBAL_CONFIG_FILE);
    atomic::private_entry_exists(&path).map_err(|e| format!("check host configuration: {e}"))?;
    let yaml = serde_yaml_ng::to_string(config).map_err(|_| "cannot serialize configuration")?;
    if yaml.len() as u64 > CONFIG_LIMIT {
        return Err("Host configuration exceeds 4 MiB.".into());
    }
    atomic::replace_private(&path, yaml.as_bytes()).map_err(|e| format!("write config: {e}"))
}

fn parse_config<T: serde::de::DeserializeOwned>(raw: &str) -> Result<T, String> {
    serde_yaml_ng::from_str(raw).map_err(|e| {
        format!("Invalid host configuration at line {}.", e.location().map_or(0, |l| l.line()))
    })
}

pub fn load_daemon_config(
    config_dir_override: Option<&Path>,
    product_id: &str,
) -> Result<DaemonConfig, String> {
    let dir = match config_dir_override {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => config_dir(product_id)?,
    };
    // The data directory (and thus the engine lock) is not known until we
    // read config.yaml. Serialize first launches and settings edits here.
    let _lock = config_lock(&dir)?;
    let raw = match atomic::read_private(dir.join(GLOBAL_CONFIG_FILE), CONFIG_LIMIT) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let cfg = DaemonConfig::default_for_product(product_id)?;
            write_config(&dir, &cfg)?;
            return Ok(cfg);
        }
        Err(e) => return Err(format!("read host configuration: {e}")),
    };
    let mut cfg: DaemonConfig = parse_config(&raw)?;
    if cfg.node_id.trim().is_empty() || (cfg.auth_token.trim().is_empty() && !cfg.auth_disabled) {
        // Preserve fields from other versions. Persist only newly generated
        // identity fields, never runtime defaults or command-line overrides.
        let mut doc: serde_yaml_ng::Mapping = parse_config(&raw)?;
        if cfg.node_id.trim().is_empty() {
            cfg.node_id = format!("node_{}", rand_hex(8));
            doc.insert("nodeId".into(), cfg.node_id.clone().into());
        }
        if cfg.auth_token.trim().is_empty() && !cfg.auth_disabled {
            cfg.auth_token = rand_hex(24);
            doc.insert("authToken".into(), cfg.auth_token.clone().into());
        }
        write_config(&dir, &doc)?;
    }
    if cfg.node_name.is_empty() {
        cfg.node_name = hostname_fallback();
    }
    if cfg.listen_addr.is_empty() {
        cfg.listen_addr = format!("{DEFAULT_LISTEN_HOST}:{DEFAULT_DAEMON_PORT}");
    }
    if cfg.data_dir.is_empty() {
        cfg.data_dir = default_data_dir(product_id)?.to_string_lossy().into_owned();
    }
    if cfg.pty_buffer_bytes == 0 {
        cfg.pty_buffer_bytes = DEFAULT_PTY_BUFFER_BYTES;
    }
    Ok(cfg)
}

pub fn save_daemon_config(dir: &Path, cfg: &DaemonConfig) -> Result<(), String> {
    let _lock = config_lock(dir)?;
    write_config(dir, cfg)
}

fn update_setting(doc: &mut serde_yaml_ng::Value, old: &serde_yaml_ng::Value, next: &serde_yaml_ng::Value) {
    if old == next {
        return;
    }
    if let (Some(map), Some(before), Some(after)) =
        (doc.as_mapping_mut(), old.as_mapping(), next.as_mapping())
    {
        // Preserve unrecognized keys even within a known section.
        for key in before.keys() {
            if !after.contains_key(key) {
                map.remove(key);
            }
        }
        for (key, value) in after {
            if let (Some(original), Some(current)) = (before.get(key), map.get_mut(key)) {
                update_setting(current, original, value);
            } else {
                map.insert(key.clone(), value.clone());
            }
        }
    } else {
        *doc = next.clone();
    }
}

/// Persist only the owner settings. Never initialize a new daemon identity
/// while editing settings, or copy command-line overrides into the file.
pub fn save_settings(dir: &Path, current: &DaemonConfig, next: &DaemonConfig) -> Result<(), String> {
    let _lock = config_lock(dir)?;
    let raw = atomic::read_private(dir.join(GLOBAL_CONFIG_FILE), CONFIG_LIMIT)
        .map_err(|_| "Unable to read the host configuration. Settings were not saved.")?;
    let disk: DaemonConfig = parse_config(&raw)?;
    if disk.telemetry != current.telemetry || disk.policy != current.policy {
        return Err("Host settings changed on disk. Reload the host before saving.".into());
    }
    let mut doc: serde_yaml_ng::Mapping = parse_config(&raw)?;
    let encode = |config: &DaemonConfig| serde_yaml_ng::to_value(config)
        .map_err(|_| "Unable to encode host settings.");
    let old = encode(&disk)?;
    let updated = encode(next)?;
    for section in ["policy", "telemetry"] {
        if old[section] != updated[section] {
            let key = serde_yaml_ng::Value::String(section.into());
            let entry = doc.entry(key).or_insert(serde_yaml_ng::Value::Null);
            update_setting(entry, &old[section], &updated[section]);
        }
    }
    write_config(dir, &doc)
        .map_err(|_| "Unable to save host settings. Check the configuration directory.".into())
}

/// Parses `<repo_root>/prover.yaml` if present; returns `Ok(None)` when absent.
pub fn load_project_config(repo_root: &Path) -> Result<Option<ProverProjectConfig>, String> {
    Ok(project_snapshot(repo_root)?.map(|(config, _)| config))
}

/// Bind the previewed commands and their trust key to one read.
pub(crate) fn project_snapshot(repo_root: &Path) -> Result<Option<(ProverProjectConfig, String)>, String> {
    use sha2::{Digest, Sha256};
    // A tracked symlink/FIFO must never source commands or policy outside
    // this checkout. A broken or oversized file is not an empty config.
    match crate::confined::read(repo_root,PROJECT_CONFIG_FILE,1024*1024) {
        Ok(raw) => {
            let pc: ProverProjectConfig = serde_yaml_ng::from_slice(&raw)
                .map_err(|e| format!("parse prover.yaml: invalid project settings at line {}",
                    e.location().map_or(0, |l| l.line())))?;
            Ok(Some((pc, hex::encode(Sha256::digest(&raw)))))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && repo_root.is_dir() => Ok(None),
        Err(_) => Err("Cannot read prover.yaml. Use a regular file up to 1 MiB in this workspace.".into()),
    }
}

/// Preserve access to projects written by older versions. Consumers
/// deciding what to exclude from a snapshot or deletion must validate.
pub(crate) fn protected_directory(name:&str)->Result<String,String>{
    let path=name.trim().replace('\\',"/");
    let path=path.trim_end_matches('/').trim_start_matches("./");
    if !crate::confined::literal(path) || path.contains(':') || path.contains("//")
        || path.split('/').any(|part|part.ends_with('.') || part.trim()!=part) {
        return Err("invalid shared directory in prover.yaml".into());
    }
    Ok(path.to_owned())
}

/// Computes the hex SHA-256 hash of `<repo_root>/prover.yaml` for setupCommands trust pinning.
pub fn prover_yaml_sha256(repo_root: &Path) -> Option<String> {
    let bytes = crate::confined::read(repo_root,PROJECT_CONFIG_FILE,1024*1024).ok()?;
    use sha2::{Digest, Sha256};
    Some(hex::encode(Sha256::digest(&bytes)))
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return Some(PathBuf::from(h));
        }
    }
    #[cfg(windows)]
    if let Ok(h) = std::env::var("USERPROFILE") {
        if !h.is_empty() {
            return Some(PathBuf::from(h));
        }
    }
    None
}

fn hostname_fallback() -> String {
    if let Ok(h) = std::env::var("HOSTNAME") {
        if !h.trim().is_empty() {
            return h.trim().to_string();
        }
    }
    if let Ok(h) = std::fs::read_to_string("/etc/hostname") {
        let trimmed = h.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    "prism-node".to_string()
}

pub(crate) fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod project_settings_tests {
    use super::*;
    #[test]
    fn only_missing_project_rules_can_use_defaults() {
        let root=tempfile::tempdir().unwrap();
        let config=root.path().join(PROJECT_CONFIG_FILE);
        assert!(load_project_config(root.path()).unwrap().is_none());
        for path in ["../escape",".git","/system","sub/./dir"] {
            assert!(protected_directory(path).is_err());
        }
        for body in ["secret: [", &" ".repeat(1024*1024+1)] {
            std::fs::write(&config,body).unwrap();
            let error=load_project_config(root.path()).unwrap_err();
            assert!(!error.contains("secret"));
        }
        std::fs::remove_file(&config).unwrap();
        #[cfg(unix)]
        {
            let external=root.path().join("outside.yaml");
            std::fs::write(&external,"worktree: {}").unwrap();
            std::os::unix::fs::symlink(external,&config).unwrap();
            assert!(load_project_config(root.path()).is_err());
            assert!(prover_yaml_sha256(root.path()).is_none());
        }
    }
}

#[cfg(test)]
mod credential_config_tests {
    use super::*;

    #[test]
    fn concurrent_first_launches_observe_one_host_identity() {
        let dir = tempfile::tempdir().unwrap();
        let gate = std::sync::Barrier::new(12);
        std::thread::scope(|scope| {
            let joins: Vec<_> = (0..12).map(|_| scope.spawn(|| {
                gate.wait();
                load_daemon_config(Some(dir.path()), "prism-rover").unwrap()
            })).collect();
            let configs: Vec<_> = joins.into_iter().map(|h| h.join().unwrap()).collect();
            let host = load_daemon_config(Some(dir.path()), "prism-rover").unwrap();
            assert!(!host.auth_token.is_empty() && !host.node_id.is_empty());
            assert!(configs.iter().all(|c| c.node_id == host.node_id && c.auth_token == host.auth_token));
        });
    }

    #[test]
    fn generated_identity_and_settings_keep_unrelated_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GLOBAL_CONFIG_FILE);
        std::fs::write(&path, "nodeName: Test\npolicy:\n  futurePolicy: available\nfutureField:\n  version: 4\n").unwrap();
        let current = load_daemon_config(Some(dir.path()), "prism-rover").unwrap();
        let mut next = current.clone();
        next.policy.secret_scan = !current.policy.secret_scan;
        save_settings(dir.path(), &current, &next).unwrap();
        let reopened = load_daemon_config(Some(dir.path()), "prism-rover").unwrap();
        assert!(current.node_id == reopened.node_id && current.auth_token == reopened.auth_token);
        assert_eq!(next.policy, reopened.policy);
        let file: serde_yaml_ng::Value = serde_yaml_ng::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(file["policy"]["futurePolicy"].as_str(), Some("available"));
        assert_eq!(file["futureField"]["version"].as_u64(), Some(4));
        assert!(save_settings(dir.path(), &current, &next).is_err());
    }

    #[test]
    fn invalid_settings_errors_do_not_echo_values_or_ignore_oversize_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(GLOBAL_CONFIG_FILE);
        std::fs::write(&path, "authDisabled: sensitive-placeholder\n").unwrap();
        let e = load_daemon_config(Some(dir.path()), "prism-rover").unwrap_err();
        assert!(!e.contains("sensitive-placeholder"));
        std::fs::write(&path, format!("nodeName: Test\n#{}", "x".repeat(4 * 1024 * 1024))).unwrap();
        assert!(load_daemon_config(Some(dir.path()), "prism-rover").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn config_does_not_repermission_existing_directories_or_read_links() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("config");
        std::fs::create_dir(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o750)).unwrap();
        load_daemon_config(Some(&root), "prism-rover").unwrap();
        assert_eq!(std::fs::metadata(&root).unwrap().permissions().mode() & 0o777, 0o750);
        let target = dir.path().join("other");
        std::fs::rename(root.join(GLOBAL_CONFIG_FILE), &target).unwrap();
        symlink(&target, root.join(GLOBAL_CONFIG_FILE)).unwrap();
        assert!(load_daemon_config(Some(&root), "prism-rover").is_err());
        std::fs::remove_file(root.join(GLOBAL_CONFIG_FILE)).unwrap();
        std::fs::hard_link(target, root.join(GLOBAL_CONFIG_FILE)).unwrap();
        assert!(load_daemon_config(Some(&root), "prism-rover").is_err());
    }
}
