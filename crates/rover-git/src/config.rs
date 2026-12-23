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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
}

impl Default for PolicyConfig {
    fn default() -> Self {
        Self {
            allow_commands: Vec::new(),
            deny_commands: Vec::new(),
            protected_paths: Vec::new(),
            secret_scan: true,
            computer_use_enabled: false,
        }
    }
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

pub fn load_daemon_config(
    config_dir_override: Option<&Path>,
    product_id: &str,
) -> Result<DaemonConfig, String> {
    let dir = match config_dir_override {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => config_dir(product_id)?,
    };
    let mut cfg = DaemonConfig::default_for_product(product_id)?;
    let path = dir.join(GLOBAL_CONFIG_FILE);
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            let parsed: DaemonConfig =
                serde_yaml_ng::from_str(&raw).map_err(|e| format!("parse {}: {e}", path.display()))?;
            cfg = parsed;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            save_daemon_config(&dir, &cfg)?;
            return Ok(cfg);
        }
        Err(e) => return Err(format!("read {}: {e}", path.display())),
    }

    if cfg.node_id.is_empty() {
        cfg.node_id = format!("node_{}", rand_hex(8));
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
    if cfg.auth_token.is_empty() && !cfg.auth_disabled {
        cfg.auth_token = rand_hex(24);
    }
    Ok(cfg)
}

pub fn save_daemon_config(dir: &Path, cfg: &DaemonConfig) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("create config dir: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let yaml = serde_yaml_ng::to_string(cfg).map_err(|e| format!("marshal config: {e}"))?;
    atomic::replace_private(&dir.join(GLOBAL_CONFIG_FILE), yaml.as_bytes())
        .map_err(|e| format!("write config: {e}"))
}

/// Parses `<repo_root>/prover.yaml` if present; returns `Ok(None)` when absent.
pub fn load_project_config(repo_root: &Path) -> Result<Option<ProverProjectConfig>, String> {
    Ok(project_snapshot(repo_root)?.map(|(config, _)| config))
}

/// Bind the previewed commands and their trust key to one read.
pub(crate) fn project_snapshot(repo_root: &Path) -> Result<Option<(ProverProjectConfig, String)>, String> {
    use sha2::{Digest, Sha256};
    let path = repo_root.join(PROJECT_CONFIG_FILE);
    match std::fs::read_to_string(&path) {
        Ok(raw) => {
            let pc: ProverProjectConfig = serde_yaml_ng::from_str(&raw)
                .map_err(|e| format!("parse {}: {e}", path.display()))?;
            Ok(Some((pc, hex::encode(Sha256::digest(raw.as_bytes())))))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("read {}: {e}", path.display())),
    }
}

/// Computes the hex SHA-256 hash of `<repo_root>/prover.yaml` for setupCommands trust pinning.
pub fn prover_yaml_sha256(repo_root: &Path) -> Option<String> {
    let bytes = std::fs::read(repo_root.join(PROJECT_CONFIG_FILE)).ok()?;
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
