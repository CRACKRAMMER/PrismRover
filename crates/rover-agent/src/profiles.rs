//! Host-local `0600` named API Profiles (`api_profiles.json`).
//! Keys are masked in all RPC responses and never leave the host daemon.

use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_crypto::atomic;
use rover_protocol::ApiProfile;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};

pub const API_PROTOCOL_OPENAI_COMPAT: &str = "openai_compat";
pub const API_PROTOCOL_ANTHROPIC: &str = "anthropic";
pub const API_PROTOCOL_GEMINI: &str = "gemini";

const API_PROFILES_FILE: &str = "api_profiles.json";

static ENV_VAR_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$").unwrap());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredApiProfile {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub api_key: String,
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

pub struct ProfileStore {
    file_path: Option<PathBuf>,
    profiles: RwLock<HashMap<String, StoredApiProfile>>,
}

impl ProfileStore {
    pub fn open(dir: Option<&Path>) -> Result<Self, String> {
        let mut map = HashMap::new();
        let file_path = dir
            .filter(|d| !d.as_os_str().is_empty())
            .map(|d| d.join(API_PROFILES_FILE));
        if let Some(ref p) = file_path {
            match std::fs::read_to_string(p) {
                Ok(raw) => {
                    let list: Vec<StoredApiProfile> = serde_json::from_str(&raw)
                        .map_err(|e| format!("parse {}: {e}", p.display()))?;
                    for item in list {
                        if !item.id.is_empty() {
                            map.insert(item.id.clone(), item);
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("read {}: {e}", p.display())),
            }
        }
        Ok(Self {
            file_path,
            profiles: RwLock::new(map),
        })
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
        if input.name.trim().is_empty() || input.model.trim().is_empty() {
            return Err("profile name and model are required".into());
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
        let stored = StoredApiProfile {
            id: id.clone(),
            name: input.name.trim().to_string(),
            protocol: proto.to_string(),
            base_url,
            api_key,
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
        let mut list: Vec<&StoredApiProfile> = map.values().collect();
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
