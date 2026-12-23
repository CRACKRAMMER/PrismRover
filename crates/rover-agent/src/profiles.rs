//! Host-local named API Profiles (`api_profiles.json` metadata + `DeviceVault` AES-256-GCM secrets).
//! Keys are masked in all RPC responses, encrypted at rest in `DeviceVault` when attached,
//! and never leave the host daemon.

use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_crypto::{atomic, DeviceVault};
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
    pub model: String,
    #[serde(default)]
    pub max_tokens: i32,
    #[serde(default)]
    pub context_window: i32,
    #[serde(default)]
    pub cli_passthrough: bool,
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

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertProfileInput {
    #[serde(default)]
    pub id: String,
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
        return std::env::var(&cap[1]).unwrap_or_default().trim().to_string();
    }
    s.to_string()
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
        let mut migrated = false;
        if let Some(ref p) = file_path {
            match std::fs::read_to_string(p) {
                Ok(raw) => {
                    let list: Vec<StoredApiProfile> = serde_json::from_str(&raw)
                        .map_err(|e| format!("parse {}: {e}", p.display()))?;
                    for mut item in list {
                        if item.id.is_empty() {
                            continue;
                        }
                        if let Some(ref v) = vault {
                            let trimmed = item.api_key.trim().to_string();
                            if !trimmed.is_empty() && !is_env_var_ref(&trimmed) {
                                // Transparently migrate legacy plaintext key into DeviceVault.
                                v.secret_set(&vault_secret_key(&item.id), &trimmed)?;
                                item.api_key = trimmed;
                                item.key_in_vault = true;
                                migrated = true;
                            } else if item.key_in_vault || trimmed.is_empty() {
                                if let Some(secret) = v.secret_get(&vault_secret_key(&item.id))? {
                                    if !secret.trim().is_empty() {
                                        item.api_key = secret;
                                        item.key_in_vault = true;
                                    }
                                }
                            }
                        }
                        map.insert(item.id.clone(), item);
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("read {}: {e}", p.display())),
            }
        }
        let store = Self {
            file_path,
            vault,
            profiles: RwLock::new(map),
        };
        if migrated {
            let guard = store.profiles.read().expect("profiles lock poisoned");
            store.save_locked(&guard)?;
        }
        Ok(store)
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
            .cloned()
    }

    pub fn upsert(&self, input: UpsertProfileInput) -> Result<ApiProfile, String> {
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

        let now = Utc::now().to_rfc3339();
        let mut guard = self.profiles.write().expect("profiles lock poisoned");
        let id = if input.id.trim().is_empty() {
            format!("prof_{}", rand_hex(6))
        } else {
            input.id.trim().to_string()
        };
        let prev = guard.get(&id).cloned();
        let api_key = match input.api_key {
            Some(k) if !k.trim().is_empty() => k.trim().to_string(),
            _ => prev.as_ref().map(|p| p.api_key.clone()).unwrap_or_default(),
        };
        let base_url = if input.base_url.trim().is_empty() {
            default_base_url(proto).to_string()
        } else {
            input.base_url.trim().trim_end_matches('/').to_string()
        };
        let key_in_vault = if let Some(ref v) = self.vault {
            if !api_key.is_empty() && !is_env_var_ref(&api_key) {
                v.secret_set(&vault_secret_key(&id), &api_key)?;
                true
            } else {
                let _ = v.secret_delete(&vault_secret_key(&id));
                false
            }
        } else {
            false
        };
        let stored = StoredApiProfile {
            id: id.clone(),
            name: input.name.trim().to_string(),
            protocol: proto.to_string(),
            base_url,
            api_key,
            key_in_vault,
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
            created_at: prev
                .as_ref()
                .map(|p| p.created_at.clone())
                .unwrap_or_else(|| now.clone()),
            updated_at: now,
        };
        let public = stored.to_public();
        guard.insert(id, stored);
        self.save_locked(&guard)?;
        Ok(public)
    }

    pub fn delete(&self, id: &str) -> Result<bool, String> {
        let mut guard = self.profiles.write().expect("profiles lock poisoned");
        let removed = guard.remove(id).is_some();
        if removed {
            if let Some(ref v) = self.vault {
                let _ = v.secret_delete(&vault_secret_key(id));
            }
            self.save_locked(&guard)?;
        }
        Ok(removed)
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
        atomic::replace_private(path, &raw).map_err(|e| format!("save profiles: {e}"))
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

    #[test]
    fn vault_backed_profiles_never_write_plaintext_and_migrate_legacy() {
        let dir = tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_path_buf(), "test-host").unwrap());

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
        let disk_after_migrate = std::fs::read_to_string(dir.path().join(API_PROFILES_FILE)).unwrap();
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
            })
            .unwrap();
        assert!(created.has_api_key);
        let disk_after_upsert = std::fs::read_to_string(dir.path().join(API_PROFILES_FILE)).unwrap();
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
        let reopened = ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).unwrap();
        assert_eq!(
            reopened.get_raw(&created.id).unwrap().resolved_api_key(),
            "sk-ant-very-secret-key-9999"
        );
        assert_eq!(
            reopened.get_raw("prof_legacy1").unwrap().resolved_api_key(),
            "sk-legacy-super-secret-value"
        );

        // 6. Deleting removes the secret from DeviceVault too
        assert!(reopened.delete(&created.id).unwrap());
        assert_eq!(
            vault.secret_get(&vault_secret_key(&created.id)).unwrap(),
            None
        );
    }
}
