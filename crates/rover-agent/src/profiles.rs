//! Host-local named API Profiles (`api_profiles.json` metadata + `DeviceVault` AES-256-GCM secrets).
//! Keys are masked in all RPC responses, encrypted at rest in `DeviceVault` when attached,
//! and never leave the host daemon.

use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_crypto::DeviceVault;
mod credentials;
use rover_protocol::ApiProfile;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};

pub const API_PROTOCOL_OPENAI_COMPAT: &str = "openai_compat";
pub const API_PROTOCOL_ANTHROPIC: &str = "anthropic";
pub const API_PROTOCOL_GEMINI: &str = "gemini";

const API_PROFILES_FILE: &str = "api_profiles.json";

static ENV_VAR_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$").expect("static env regex"));

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredApiProfile {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub api_key: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub key_in_vault: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub secret_slot: String,
    pub model: String,
    #[serde(default)]
    pub max_tokens: i32,
    #[serde(default)]
    pub context_window: i32,
    #[serde(default)]
    pub cli_passthrough: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_price_per_mtok: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_multiplier: Option<f64>,
    pub created_at: String,
    pub updated_at: String,
}

impl StoredApiProfile {
    pub fn to_public(&self) -> ApiProfile {
        ApiProfile {
            id: self.id.clone(),
            name: self.name.clone(),
            protocol: self.protocol.clone(),
            base_url: self.base_url.clone(),
            api_key_masked: mask_api_key(&self.api_key),
            has_api_key: !self.api_key.trim().is_empty(),
            model: self.model.clone(),
            max_tokens: self.max_tokens,
            context_window: self.context_window,
            cli_passthrough: self.cli_passthrough,
            input_price_per_mtok: self.input_price_per_mtok,
            cached_input_price_per_mtok: self.cached_input_price_per_mtok,
            output_price_per_mtok: self.output_price_per_mtok,
            price_multiplier: self.price_multiplier,
            created_at: self.created_at.clone(),
            updated_at: self.updated_at.clone(),
        }
    }

    pub fn resolved_api_key(&self) -> String {
        resolve_api_key(&self.api_key)
    }

    pub fn cli_env_overrides(&self) -> HashMap<String, String> {
        let mut env = HashMap::new();
        if !self.cli_passthrough {
            return env;
        }
        let key = self.resolved_api_key();
        match self.protocol.as_str() {
            API_PROTOCOL_ANTHROPIC => {
                if !key.is_empty() {
                    env.insert("ANTHROPIC_API_KEY".into(), key);
                }
                if !self.base_url.is_empty() {
                    env.insert("ANTHROPIC_BASE_URL".into(), self.base_url.clone());
                }
            }
            API_PROTOCOL_GEMINI => {
                if !key.is_empty() {
                    env.insert("GEMINI_API_KEY".into(), key);
                }
            }
            _ => {
                if !key.is_empty() {
                    env.insert("OPENAI_API_KEY".into(), key);
                }
                if !self.base_url.is_empty() {
                    env.insert("OPENAI_BASE_URL".into(), self.base_url.clone());
                }
            }
        }
        env
    }
}

fn deserialize_optional_nullable_f64<'de, D>(
    deserializer: D,
) -> Result<Option<Option<f64>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<f64>::deserialize(deserializer)?))
}

fn resolve_optional_price(input: Option<Option<f64>>, prev: Option<f64>) -> Option<f64> {
    match input {
        None => prev,
        Some(None) => None,
        Some(Some(v)) if v.is_finite() && v > 0.0 => Some(v),
        Some(Some(_)) => None,
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProfileInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub expected_updated_at: Option<String>,
    #[serde(default)]
    pub clear_api_key: bool,
    pub name: String,
    pub protocol: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub max_tokens: i32,
    #[serde(default)]
    pub context_window: i32,
    #[serde(default)]
    pub cli_passthrough: bool,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_f64")]
    pub input_price_per_mtok: Option<Option<f64>>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_f64")]
    pub cached_input_price_per_mtok: Option<Option<f64>>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_f64")]
    pub output_price_per_mtok: Option<Option<f64>>,
    #[serde(default, deserialize_with = "deserialize_optional_nullable_f64")]
    pub price_multiplier: Option<Option<f64>>,
}

pub fn mask_api_key(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if ENV_VAR_REF_RE.is_match(s) {
        return s.to_string();
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••{tail}")
}

pub fn resolve_api_key(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Some(cap) = ENV_VAR_REF_RE.captures(s) {
        return std::env::var(&cap[1])
            .unwrap_or_default()
            .trim()
            .to_string();
    }
    s.to_string()
}

pub(crate) fn validate_endpoint(raw: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(raw).map_err(|_| "invalid provider URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.query().is_some()
    {
        return Err(
            "use an HTTP(S) provider base URL without credentials, queries or fragments".into(),
        );
    }
    Ok(())
}

/// Stored credentials are bound to the endpoint (including its path prefix)
/// and protocol. Editing a draft must not send the old key to a new gateway.
pub(crate) fn bound_api_key(
    stored: Option<&StoredApiProfile>,
    protocol: &str,
    base_url: &str,
    supplied: &str,
) -> Result<String, String> {
    validate_endpoint(base_url)?;
    if !supplied.trim().is_empty() {
        return Ok(supplied.trim().to_string());
    }
    let Some(profile) = stored.filter(|p| !p.api_key.is_empty()) else {
        return Ok(String::new());
    };
    if protocol != profile.protocol
        || base_url.trim_end_matches('/') != profile.base_url.trim_end_matches('/')
    {
        return Err("provider endpoint or protocol changed; enter its API key again".into());
    }
    Ok(profile.api_key.clone())
}

pub fn default_base_url(protocol: &str) -> &'static str {
    match protocol {
        API_PROTOCOL_ANTHROPIC => "https://api.anthropic.com",
        API_PROTOCOL_GEMINI => "https://generativelanguage.googleapis.com",
        _ => "https://api.openai.com/v1",
    }
}

fn is_false(v: &bool) -> bool {
    !*v
}

fn vault_secret_key(profile_id: &str) -> String {
    format!("api_profile_key:{profile_id}")
}

fn is_env_var_ref(raw: &str) -> bool {
    ENV_VAR_REF_RE.is_match(raw.trim())
}

pub struct ProfileStore {
    file_path: Option<PathBuf>,
    vault: Option<Arc<DeviceVault>>,
    profiles: RwLock<HashMap<String, StoredApiProfile>>,
    locked: bool,
    revision: std::sync::Mutex<credentials::Revision>,
}

impl ProfileStore {
    pub fn open(dir: Option<&Path>) -> Result<Self, String> {
        Self::open_with_vault(dir, None)
    }

    pub fn open_with_vault(
        dir: Option<&Path>,
        vault: Option<Arc<DeviceVault>>,
    ) -> Result<Self, String> {
        let mut map = HashMap::new();
        let file_path = dir
            .filter(|d| !d.as_os_str().is_empty())
            .map(|d| d.join(API_PROFILES_FILE));
        let (mut rows, revision) = match file_path.as_deref() {
            Some(path) => credentials::read(path)?,
            None => (vec![], None),
        };
        for row in &mut rows {
            if row.key_in_vault {
                row.load_key(vault.as_deref().ok_or(credentials::LOCKED)?)?;
            }
        }

        let mut staged = Vec::new();
        let mut retired = Vec::new();
        let store = Self {
            file_path,
            vault,
            profiles: RwLock::new(HashMap::new()),
            locked: false,
            revision: std::sync::Mutex::new(revision),
        };
        let migration = (|| -> Result<(), String> {
            for mut row in rows {
                if row.secret_slot.is_empty()
                    && !row.api_key.trim().is_empty()
                    && !is_env_var_ref(&row.api_key)
                {
                    if row.key_in_vault {
                        retired.push(row.vault_key());
                    }
                    row.api_key = row.api_key.trim().to_owned();
                    row.stage_key(store.vault.as_deref(), true, None)?;
                    staged.push(row.vault_key());
                }
                map.insert(row.id.clone(), row);
            }
            if !staged.is_empty() {
                store.save_locked(&map)?;
            }
            Ok(())
        })();
        if let Some(v) = &store.vault {
            for slot in if migration.is_ok() { retired } else { staged } {
                let _ = v.secret_delete(&slot);
            }
        }
        migration?;
        *store.profiles.write().expect("profiles lock poisoned") = map;
        Ok(store)
    }

    /// Basic workspace and terminals stay usable when the keyring cannot open.
    /// Never retry the same metadata as a keyless, writable store.
    pub fn locked() -> Self {
        Self {
            file_path: None,
            vault: None,
            profiles: RwLock::new(HashMap::new()),
            revision: std::sync::Mutex::new(None),
            locked: true,
        }
    }

    pub fn is_locked(&self) -> bool {
        self.locked
    }

    pub fn list(&self) -> Vec<ApiProfile> {
        let guard = self.profiles.read().expect("profiles lock poisoned");
        let mut out: Vec<ApiProfile> = guard.values().map(StoredApiProfile::to_public).collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn get_raw(&self, id: &str) -> Option<StoredApiProfile> {
        self.profiles
            .read()
            .expect("profiles lock poisoned")
            .get(id)
            .filter(|p| !p.key_in_vault || !p.api_key.is_empty())
            .cloned()
    }

    pub fn upsert(&self, input: UpsertProfileInput) -> Result<ApiProfile, String> {
        if self.locked {
            return Err(credentials::LOCKED.into());
        }
        let proto = input.protocol.trim();
        if !matches!(
            proto,
            API_PROTOCOL_OPENAI_COMPAT | API_PROTOCOL_ANTHROPIC | API_PROTOCOL_GEMINI
        ) {
            return Err(format!("unsupported API protocol: {proto:?}"));
        }
        if input.name.trim().is_empty() {
            return Err("profile name is required".into());
        }

        let mut guard = self.profiles.write().expect("profiles lock poisoned");
        let now = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
        let id = if input.id.trim().is_empty() {
            format!("prof_{}", rand_hex(6))
        } else {
            input.id.trim().to_string()
        };
        let prev = guard.get(&id).cloned();
        if input.expected_updated_at.is_some()
            && prev.as_ref().map(|p| &p.updated_at) != input.expected_updated_at.as_ref()
        {
            return Err("API profile changed or was removed. Reload before saving.".into());
        }
        if input.clear_api_key && (input.expected_updated_at.is_none()
            || input.api_key.as_ref().is_some_and(|k| !k.trim().is_empty()))
        {
            return Err("Clearing a credential requires its version and no replacement key.".into());
        }
        let base_url = if input.base_url.trim().is_empty() {
            default_base_url(proto).to_string()
        } else {
            input.base_url.trim().trim_end_matches('/').to_string()
        };
        let api_key = bound_api_key(
            if input.clear_api_key { None } else { prev.as_ref() },
            proto,
            &base_url,
            input.api_key.as_deref().unwrap_or_default(),
        )?;
        if !input.clear_api_key && api_key.is_empty() && prev.as_ref().is_some_and(|p| p.key_in_vault) {
            return Err("This profile needs its key again. Enter it before saving.".into());
        }
        let mut stored = StoredApiProfile {
            id: id.clone(),
            name: input.name.trim().to_string(),
            protocol: proto.to_string(),
            base_url,
            api_key,
            key_in_vault: false,
            secret_slot: String::new(),
            model: input.model.trim().to_string(),
            max_tokens: if input.max_tokens <= 0 {
                8192
            } else {
                input.max_tokens
            },
            context_window: if input.context_window <= 0 {
                128_000
            } else {
                input.context_window
            },
            cli_passthrough: input.cli_passthrough,
            input_price_per_mtok: resolve_optional_price(
                input.input_price_per_mtok,
                prev.as_ref().and_then(|p| p.input_price_per_mtok),
            ),
            cached_input_price_per_mtok: resolve_optional_price(
                input.cached_input_price_per_mtok,
                prev.as_ref().and_then(|p| p.cached_input_price_per_mtok),
            ),
            output_price_per_mtok: resolve_optional_price(
                input.output_price_per_mtok,
                prev.as_ref().and_then(|p| p.output_price_per_mtok),
            ),
            price_multiplier: resolve_optional_price(
                input.price_multiplier,
                prev.as_ref().and_then(|p| p.price_multiplier),
            ),
            created_at: prev
                .as_ref()
                .map(|p| p.created_at.clone())
                .unwrap_or_else(|| now.clone()),
            updated_at: now,
        };
        stored.stage_key(
            self.vault.as_deref(),
            self.file_path.is_some(),
            prev.as_ref(),
        )?;
        let public = stored.to_public();
        let old_slot = prev
            .as_ref()
            .filter(|p| p.key_in_vault)
            .map(StoredApiProfile::vault_key);
        let next_slot = stored.key_in_vault.then(|| stored.vault_key());
        guard.insert(id.clone(), stored);
        let saved = self.save_locked(&guard);
        if saved.is_err() {
            guard.remove(&id);
            if let Some(previous) = prev {
                guard.insert(id, previous);
            }
        }
        if old_slot != next_slot {
            if let (Some(vault), Some(unused)) = (
                &self.vault,
                if saved.is_ok() { old_slot } else { next_slot },
            ) {
                let _ = vault.secret_delete(&unused);
            }
        }
        saved?;
        Ok(public)
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        self.delete_version(id, None)
    }

    pub fn delete_version(&self, id: &str, expected: Option<&str>) -> Result<bool, String> {
        if self.locked {
            return Err(credentials::LOCKED.into());
        }
        let mut guard = self.profiles.write().expect("profiles lock poisoned");
        if expected.is_some() && guard.get(id).map(|p| p.updated_at.as_str()) != expected {
            return Err("API profile changed or was removed. Reload before deleting.".into());
        }
        let Some(removed) = guard.remove(id) else {
            return Ok(false);
        };
        if let Err(err) = self.save_locked(&guard) {
            guard.insert(id.to_string(), removed);
            return Err(err);
        }
        if let Some(v) = self.vault.as_ref().filter(|_| removed.key_in_vault) {
            v.secret_delete(&removed.vault_key())
                .map_err(|_| "Profile removed, but its vault entry could not be deleted")?;
        }
        Ok(true)
    }

    fn save_locked(&self, map: &HashMap<String, StoredApiProfile>) -> Result<(), String> {
        let Some(ref path) = self.file_path else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create profiles dir: {e}"))?;
        }
        let mut list: Vec<StoredApiProfile> = map
            .values()
            .map(|p| {
                let mut sanitized = p.clone();
                if self.vault.is_some() && sanitized.key_in_vault {
                    sanitized.api_key.clear();
                }
                sanitized
            })
            .collect();
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        let raw = serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?;
        let mut version = self.revision.lock().map_err(|_| credentials::LOCKED)?;
        credentials::replace(path, &mut version, &raw)
    }
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(unix)]
    #[test]
    fn profile_writes_require_the_owner_and_reject_a_linked_lock() {
        let root = tempdir().unwrap();
        let profile = root.path().join(API_PROFILES_FILE);
        let lock = profile.with_extension("lock");
        let mut revision = None;
        let writer = crate::settings_lock::SettingsLock::acquire(&lock).unwrap();
        let duplicate = writer.duplicate_descriptor().unwrap();
        assert!(credentials::replace(&profile, &mut revision, b"[]").is_err());
        assert!(revision.is_none() && !profile.exists());
        drop(writer);
        credentials::replace(&profile, &mut revision, b"[]").unwrap();
        drop(duplicate);

        let saved = revision;
        let unrelated = root.path().join("unrelated");
        std::fs::write(&unrelated, b"unchanged").unwrap();
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(&unrelated, &lock).unwrap();
        assert!(credentials::replace(&profile, &mut revision, b"[]\n").is_err());
        assert_eq!(saved, revision);
        assert_eq!(std::fs::read(&profile).unwrap(), b"[]");
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"unchanged");
    }

    #[test]
    fn vault_backed_profiles_never_write_plaintext_and_migrate_legacy() {
        let dir = tempdir().unwrap();
        let vault =
            Arc::new(DeviceVault::open_host(dir.path().to_path_buf(), "test-host").unwrap());

        vault.set_external_kek([16; 32], rover_crypto::VaultSecurityBackend::SecretService);

        // 1. Seed a legacy plaintext api_profiles.json
        let legacy_json = r#"[{
            "id": "prof_legacy1",
            "name": "Legacy OpenAI",
            "protocol": "openai_compat",
            "baseUrl": "https://api.openai.com/v1",
            "apiKey": "sk-legacy-super-secret-value",
            "model": "gpt-4o",
            "maxTokens": 8192,
            "contextWindow": 128000,
            "cliPassthrough": false,
            "createdAt": "2026-01-01T00:00:00Z",
            "updatedAt": "2026-01-01T00:00:00Z"
        }]"#;
        std::fs::write(dir.path().join(API_PROFILES_FILE), legacy_json).unwrap();

        // 2. Open with DeviceVault -> plaintext migrates into encrypted vault & disk JSON is scrubbed
        let store = ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).unwrap();
        let raw = store.get_raw("prof_legacy1").unwrap();
        assert_eq!(raw.resolved_api_key(), "sk-legacy-super-secret-value");
        assert!(raw.key_in_vault);
        let disk_after_migrate =
            std::fs::read_to_string(dir.path().join(API_PROFILES_FILE)).unwrap();
        assert!(!disk_after_migrate.contains("sk-legacy-super-secret-value"));
        assert!(disk_after_migrate.contains("\"keyInVault\": true"));

        // 3. Upsert a new profile -> encrypted in DeviceVault, absent from api_profiles.json
        let created = store
            .upsert(UpsertProfileInput {
                id: String::new(),
                name: "Vaulted Anthropic".into(),
                protocol: API_PROTOCOL_ANTHROPIC.into(),
                base_url: String::new(),
                api_key: Some("sk-ant-very-secret-key-9999".into()),
                model: "claude-sonnet-4-5".into(),
                max_tokens: 4096,
                context_window: 200_000,
                cli_passthrough: true,
                ..Default::default()
            })
            .unwrap();
        assert!(created.has_api_key);
        let disk_after_upsert =
            std::fs::read_to_string(dir.path().join(API_PROFILES_FILE)).unwrap();
        assert!(!disk_after_upsert.contains("sk-ant-very-secret-key-9999"));

        // 4. Env var references stay as metadata without entering vault
        let env_prof = store
            .upsert(UpsertProfileInput {
                id: String::new(),
                name: "Env Ref".into(),
                protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
                base_url: String::new(),
                api_key: Some("${MY_CUSTOM_API_KEY}".into()),
                model: "gpt-4o-mini".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(env_prof.api_key_masked, "${MY_CUSTOM_API_KEY}");

        // 5. Re-open from disk + vault -> secrets hydrate intact
        let reopened =
            ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).unwrap();
        assert_eq!(
            reopened.get_raw(&created.id).unwrap().resolved_api_key(),
            "sk-ant-very-secret-key-9999"
        );
        assert_eq!(
            reopened.get_raw("prof_legacy1").unwrap().resolved_api_key(),
            "sk-legacy-super-secret-value"
        );

        // 6. Deleting removes the secret from DeviceVault too
        let slot = reopened.get_raw(&created.id).unwrap().vault_key();
        assert!(vault.secret_get(&slot).unwrap().is_some());
        assert!(reopened.delete(&created.id).unwrap());
        assert_eq!(vault.secret_get(&slot).unwrap(), None);
    }

    #[test]
    fn key_clear_requires_current_revision_and_cannot_recreate_a_removed_profile() {
        let dir = tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_path_buf(), "test-host").unwrap());
        vault.set_external_kek([4; 32], rover_crypto::VaultSecurityBackend::SecretService);
        let store = ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).unwrap();
        let original = UpsertProfileInput {
            name: "Local".into(),
            protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
            base_url: "http://127.0.0.1/v1".into(),
            api_key: Some("fixture".into()),
            ..Default::default()
        };
        let first = store.upsert(original.clone()).unwrap();
        let mut edit = UpsertProfileInput {
            id: first.id.clone(),
            api_key: None,
            clear_api_key: true,
            ..original
        };
        assert!(store.upsert(edit.clone()).is_err());
        edit.expected_updated_at = Some(first.updated_at.clone());
        edit.api_key = Some("replacement".into());
        assert!(store.upsert(edit.clone()).is_err());
        edit.api_key = None;
        edit.clear_api_key = false;
        let next = store.upsert(edit.clone()).unwrap();
        assert!(next.has_api_key);
        edit.clear_api_key = true;
        assert!(store.upsert(edit.clone()).is_err());
        assert!(store.delete_version(&first.id, Some(&first.updated_at)).is_err());
        assert!(store.get_raw(&first.id).unwrap().key_in_vault);
        edit.expected_updated_at = Some(next.updated_at);
        let cleared = store.upsert(edit.clone()).unwrap();
        assert!(!cleared.has_api_key);
        drop(store);
        let reopened = ProfileStore::open_with_vault(Some(dir.path()), Some(vault)).unwrap();
        assert!(reopened.get_raw(&first.id).unwrap().resolved_api_key().is_empty());
        assert!(reopened.delete_version(&first.id, Some(&cleared.updated_at)).unwrap());
        edit.expected_updated_at = Some(cleared.updated_at);
        assert!(reopened.upsert(edit).is_err());
        assert!(reopened.list().is_empty());
    }

    #[test]
    fn custom_pricing_persists_preserves_when_omitted_and_clears_on_null_or_zero() {
        let dir = tempdir().unwrap();
        let store = ProfileStore::open(Some(dir.path())).unwrap();

        let created = store
            .upsert(UpsertProfileInput {
                name: "Custom Priced".into(),
                protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
                base_url: "https://relay.example/v1".into(),
                model: "custom-model".into(),
                input_price_per_mtok: Some(Some(4.0)),
                cached_input_price_per_mtok: Some(Some(0.4)),
                output_price_per_mtok: Some(Some(12.0)),
                price_multiplier: Some(Some(1.5)),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(created.input_price_per_mtok, Some(4.0));
        assert_eq!(created.cached_input_price_per_mtok, Some(0.4));
        assert_eq!(created.output_price_per_mtok, Some(12.0));
        assert_eq!(created.price_multiplier, Some(1.5));

        // Omitting pricing fields on update preserves existing pricing.
        let omitted: UpsertProfileInput = serde_json::from_value(serde_json::json!({
            "id": created.id,
            "name": "Custom Priced Renamed",
            "protocol": "openai_compat",
            "baseUrl": "https://relay.example/v1",
            "model": "custom-model"
        }))
        .unwrap();
        let preserved = store.upsert(omitted).unwrap();
        assert_eq!(preserved.input_price_per_mtok, Some(4.0));
        assert_eq!(preserved.output_price_per_mtok, Some(12.0));
        assert_eq!(preserved.price_multiplier, Some(1.5));

        // Explicit JSON null and sentinel <= 0 clear custom pricing.
        let cleared_input: UpsertProfileInput = serde_json::from_value(serde_json::json!({
            "id": created.id,
            "name": "Custom Priced Cleared",
            "protocol": "openai_compat",
            "baseUrl": "https://relay.example/v1",
            "model": "custom-model",
            "inputPricePerMtok": null,
            "cachedInputPricePerMtok": 0.0,
            "outputPricePerMtok": -1.0,
            "priceMultiplier": null
        }))
        .unwrap();
        let cleared = store.upsert(cleared_input).unwrap();
        assert_eq!(cleared.input_price_per_mtok, None);
        assert_eq!(cleared.cached_input_price_per_mtok, None);
        assert_eq!(cleared.output_price_per_mtok, None);
        assert_eq!(cleared.price_multiplier, None);
    }
}
