//! Input-stamp catalog cache (Orca pattern) and atomic disk startup status
//! cache (T3 Code pattern).
//!
//! - Input-stamp hashes file metadata (`mtime_ns`, `len`) of host CLI configs
//!   (`~/.codex/config.toml`, `~/.claude/settings.json`, `~/.config/opencode/opencode.json`,
//!   `<data_dir>/api_profiles.json`, custom `config_home` paths) plus canonical
//!   instance metadata. If the stamp matches, cached model catalogs return in
//!   microseconds without spawning CLIs; if any file changes externally, the
//!   cache invalidates immediately.
//! - Disk startup status cache persists `<data_dir>/provider_status_cache.json`
//!   atomically so GUI restarts can hydrate provider availability immediately.

use crate::providers::{ModelCatalogResult, ProviderInfo};
use chrono::Utc;
use rover_crypto::atomic;
use rover_platform::cli_env::{expand_tilde, home_dir};
use rover_protocol::{ApiProfile, ProviderInstance};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{OnceLock, RwLock};
use std::time::UNIX_EPOCH;

const STATUS_CACHE_FILE: &str = "provider_status_cache.json";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiskProviderStatusCache {
    pub stamp: String,
    pub saved_at: String,
    #[serde(default)]
    pub providers: Vec<ProviderInfo>,
    #[serde(default)]
    pub catalogs: HashMap<String, ModelCatalogResult>,
}

#[derive(Debug, Clone)]
struct StampedEntry {
    fetched: std::time::Instant,
    stamp: String,
    catalog: ModelCatalogResult,
}

static STAMPED_CATALOGS: OnceLock<RwLock<HashMap<String, StampedEntry>>> = OnceLock::new();

fn stamped_cache_lock() -> &'static RwLock<HashMap<String, StampedEntry>> {
    STAMPED_CATALOGS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn feed_path_meta(hasher: &mut Sha256, path: &Path) {
    hasher.update(path.to_string_lossy().as_bytes());
    hasher.update(b"=");
    match std::fs::metadata(path) {
        Ok(meta) => {
            let len = meta.len();
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            hasher.update(format!("{len}:{mtime_ns}").as_bytes());
        }
        Err(_) => {
            hasher.update(b"missing");
        }
    }
    hasher.update(b"\n");
}

/// Computes a deterministic input stamp across host CLI config files, API
/// profile file metadata, and configured `ProviderInstance` entries.
pub fn compute_input_stamp(
    data_dir: Option<&Path>,
    instances: &[ProviderInstance],
    profiles: &[ApiProfile],
    extra_paths: &[PathBuf],
) -> String {
    let mut hasher = Sha256::new();
    let home = home_dir();

    // Standard CLI config locations
    if let Some(ref h) = home {
        let codex_home = std::env::var_os("CODEX_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| h.join(".codex"));
        feed_path_meta(&mut hasher, &codex_home.join("config.toml"));
        feed_path_meta(&mut hasher, &codex_home.join("auth.json"));

        let claude_dir = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| h.join(".claude"));
        feed_path_meta(&mut hasher, &claude_dir.join("settings.json"));
        feed_path_meta(&mut hasher, &claude_dir.join("settings.local.json"));
        feed_path_meta(&mut hasher, &h.join(".claude.json"));

        feed_path_meta(
            &mut hasher,
            &h.join(".config").join("opencode").join("opencode.json"),
        );
        feed_path_meta(
            &mut hasher,
            &h.join(".config").join("opencode").join("opencode.jsonc"),
        );
        let pi = std::env::var_os("PI_CODING_AGENT_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| h.join(".pi/agent"));
        feed_path_meta(&mut hasher, &pi.join("models.json"));
        feed_path_meta(&mut hasher, &h.join(".opencode/opencode.json"));
        if let Some(home) = std::env::var_os("OPENCODE_CONFIG_DIR") {
            for name in ["opencode.json", "opencode.jsonc"] {
                feed_path_meta(&mut hasher, &Path::new(&home).join(name));
            }
        }
        if let Some(file) = std::env::var_os("OPENCODE_CONFIG") {
            feed_path_meta(&mut hasher, Path::new(&file));
        }
    }

    if let Some(dir) = data_dir {
        feed_path_meta(&mut hasher, &dir.join("api_profiles.json"));
    }

    for p in extra_paths {
        feed_path_meta(&mut hasher, p);
    }

    // Custom instance config homes & metadata
    for inst in instances {
        if !inst.config_home.trim().is_empty() {
            let expanded = expand_tilde(&inst.config_home, home.as_deref());
            feed_path_meta(&mut hasher, &expanded.join("config.toml"));
            for name in [
                "settings.json",
                "settings.local.json",
                "opencode.json",
                "opencode.jsonc",
                "models.json",
            ] {
                feed_path_meta(&mut hasher, &expanded.join(name));
            }
        }
        hasher.update(inst.updated_at.as_bytes());
        hasher.update(b"|");
        hasher.update(inst.id.as_bytes());
        hasher.update(b"|");
        hasher.update(inst.driver.as_bytes());
        hasher.update(b"|");
        hasher.update(inst.name.as_bytes());
        hasher.update(b"|");
        hasher.update(inst.default_model.as_bytes());
        hasher.update(b"|");
        hasher.update(inst.binary_override.as_bytes());
        hasher.update(b"|");
        hasher.update(if inst.enabled { b"1" } else { b"0" });
        for cm in &inst.custom_models {
            hasher.update(b",");
            hasher.update(cm.as_bytes());
        }
        hasher.update(b"\n");
    }

    for p in profiles {
        hasher.update(p.id.as_bytes());
        hasher.update(b"|");
        hasher.update(p.name.as_bytes());
        hasher.update(b"|");
        hasher.update(p.model.as_bytes());
        hasher.update(b"|");
        hasher.update(p.updated_at.as_bytes());
        hasher.update(b"\n");
    }

    hex::encode(hasher.finalize())
}

pub fn get_stamped_catalog(key: &str, stamp: &str) -> Option<ModelCatalogResult> {
    stamped_since(key, stamp, None)
}

pub(crate) fn stamped_since(
    key: &str,
    stamp: &str,
    since: Option<std::time::Instant>,
) -> Option<ModelCatalogResult> {
    let guard = stamped_cache_lock().read().ok()?;
    let entry = guard.get(key)?;
    if entry.stamp == stamp
        && entry.fetched.elapsed().as_secs() < 60
        && since.is_none_or(|t| entry.fetched >= t)
    {
        Some(entry.catalog.clone())
    } else {
        None
    }
}

pub fn put_stamped_catalog(key: &str, stamp: &str, catalog: ModelCatalogResult) {
    if let Ok(mut guard) = stamped_cache_lock().write() {
        if guard.len() >= 128 && !guard.contains_key(key) {
            if let Some(key) = guard
                .iter()
                .min_by_key(|(_, v)| v.fetched)
                .map(|(k, _)| k.clone())
            {
                guard.remove(&key);
            }
        }
        guard.insert(
            key.to_string(),
            StampedEntry {
                fetched: std::time::Instant::now(),
                stamp: stamp.to_string(),
                catalog,
            },
        );
    }
}

pub fn invalidate_stamped_cache() {
    if let Ok(mut guard) = stamped_cache_lock().write() {
        guard.clear();
    }
}

pub fn load_disk_status_cache(data_dir: &Path) -> Option<DiskProviderStatusCache> {
    if data_dir.as_os_str().is_empty() {
        return None;
    }
    let path = data_dir.join(STATUS_CACHE_FILE);
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn save_disk_status_cache(
    data_dir: &Path,
    stamp: &str,
    providers: Vec<ProviderInfo>,
    catalogs: HashMap<String, ModelCatalogResult>,
) -> Result<(), String> {
    if data_dir.as_os_str().is_empty() {
        return Ok(());
    }
    let payload = DiskProviderStatusCache {
        stamp: stamp.to_string(),
        saved_at: Utc::now().to_rfc3339(),
        providers,
        catalogs,
    };
    let encoded = serde_json::to_vec_pretty(&payload).map_err(|e| e.to_string())?;
    atomic::replace_private(&data_dir.join(STATUS_CACHE_FILE), &encoded).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::ModelInfo;

    #[test]
    fn input_stamp_invalidates_immediately_when_config_file_changes() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("codex_config.toml");
        std::fs::write(&cfg, "model = \"gpt-5.2-codex\"\n").unwrap();

        let stamp1 = compute_input_stamp(Some(dir.path()), &[], &[], std::slice::from_ref(&cfg));
        put_stamped_catalog(
            "test_stamp_key",
            &stamp1,
            ModelCatalogResult {
                models: vec![ModelInfo {
                    id: "gpt-5.2-codex".into(),
                    name: "gpt-5.2-codex".into(),
                    provider: "codex".into(),
                    profile_id: String::new(),
                    profile_name: String::new(),
                    instance_id: String::new(),
                    instance_name: String::new(),
                    protocol: "cli".into(),
                    reasoning_efforts: vec![],
                    is_default: true,
                }],
                current_model: "gpt-5.2-codex".into(),
                current_reasoning_effort: String::new(),
                source: "config".into(),
            },
        );
        assert!(get_stamped_catalog("test_stamp_key", &stamp1).is_some());

        // Mutate the config file -> size changes -> stamp must differ and invalidate cache hit.
        std::fs::write(
            &cfg,
            "model = \"gpt-5.3-codex\"\nmodel_reasoning_effort = \"high\"\n",
        )
        .unwrap();
        let stamp2 = compute_input_stamp(Some(dir.path()), &[], &[], &[cfg]);
        assert_ne!(stamp1, stamp2);
        assert!(get_stamped_catalog("test_stamp_key", &stamp2).is_none());
    }

    #[test]
    fn disk_status_cache_saves_and_reloads_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let mut catalogs = HashMap::new();
        catalogs.insert(
            "codex".into(),
            ModelCatalogResult {
                models: vec![],
                current_model: "gpt-5.3-codex".into(),
                current_reasoning_effort: "high".into(),
                source: "config".into(),
            },
        );
        save_disk_status_cache(dir.path(), "abc123", vec![], catalogs).unwrap();
        let loaded = load_disk_status_cache(dir.path()).unwrap();
        assert_eq!(loaded.stamp, "abc123");
        assert_eq!(
            loaded.catalogs.get("codex").unwrap().current_model,
            "gpt-5.3-codex"
        );
    }
}
