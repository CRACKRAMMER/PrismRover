//! Provider discovery, model/command catalog, Native API runner (OpenAI-compat,
//! Anthropic, Gemini) with L1/L2 auto-compaction, Codex `app-server` native
//! session/resume/compact adapter, Claude Code `stream-json` `--resume` adapter,
//! and ACP stdio adapter.

use crate::context_engine::{detect_quota_exhausted, l1_clear_old_tool_results, ChatMessage, QuotaFailure};
use crate::policy::{
    evaluate_policy, normalize_policy, PolicyDecision, ACTION_FILE_WRITE, ACTION_SHELL,
    POLICY_AUTO, POLICY_TURBO,
};
use crate::profiles::{
    ProfileStore, StoredApiProfile, API_PROTOCOL_ANTHROPIC, API_PROTOCOL_GEMINI,
};
use crate::sandbox_tools::{execute_sandbox_tool, sandbox_tool_definitions};
use crate::telemetry::estimate_tokens;
use rover_platform::Product;
use rover_protocol::{AgentCommandItem, PolicyRuleSet};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub label: String,
    pub name: String,
    pub protocol: String, // "cli" | "acp" | "api"
    pub kind: String,     // alias of protocol
    pub command: String,
    pub available: bool,
    pub custom: bool,
    pub path: String,
    pub resolved_path: String,
    pub supports_model: bool,
    pub supports_policy: bool,
    pub supports_mcp: bool,
    pub supports_raw_cli: bool,
    pub supports_native_compact: bool,
    pub default_model: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub override_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub resolution_source: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub probe_diagnostic: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub profile_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instance_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub instance_name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub protocol: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasoning_efforts: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelCatalogResult {
    pub models: Vec<ModelInfo>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub current_model: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub current_reasoning_effort: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProbeModelsResult {
    pub ok: bool,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub message: String,
    pub rtt_ms: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub endpoint: String,
}

#[derive(Debug, Clone, Default)]
pub struct TurnOutcome {
    pub assistant_text: String,
    pub input_tokens: i64,
    pub cached_input_tokens: i64,
    pub output_tokens: i64,
    pub codex_thread_id: Option<String>,
    pub claude_session_id: Option<String>,
    pub effective_model: Option<String>,
    pub effective_reasoning_effort: Option<String>,
    pub session_rebuilt: bool,
    pub quota_failure: Option<QuotaFailure>,
}

pub type EmitDeltaFn = Arc<dyn Fn(&str) + Send + Sync>;
pub type EmitToolFn = Arc<dyn Fn(&str, &Value, &str, bool) + Send + Sync>;
pub type ApprovalGateFn = Arc<
    dyn Fn(String, String, String, String, String)
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send>>
        + Send
        + Sync,
>;

struct BuiltinProviderSpec {
    id: &'static str,
    name: &'static str,
    kind: &'static str,
    bin: &'static str,
    raw_cli: bool,
    supports_policy: bool,
    native_compact: bool,
    def_model: &'static str,
    efforts: &'static [&'static str],
}

pub fn discover_providers(product: &Product, profiles: &ProfileStore) -> Vec<ProviderInfo> {
    discover_providers_with_overrides(product, profiles, &HashMap::new(), false)
}

pub fn resolve_provider_binary(
    provider_id: &str,
    bin: &str,
    cli_overrides: &HashMap<String, String>,
) -> rover_platform::cli_env::CliResolution {
    let override_path = cli_overrides.get(provider_id).map(String::as_str);
    rover_platform::cli_env::resolve_binary(bin, override_path, false)
}

pub fn discover_providers_with_overrides(
    product: &Product,
    profiles: &ProfileStore,
    cli_overrides: &HashMap<String, String>,
    force_refresh: bool,
) -> Vec<ProviderInfo> {
    if force_refresh {
        rover_platform::cli_env::invalidate_cache();
    }
    let mut out = Vec::new();
    let specs: &[BuiltinProviderSpec] = &[
        BuiltinProviderSpec {
            id: "claude_code",
            name: "Claude Code",
            kind: "cli",
            bin: "claude",
            raw_cli: true,
            supports_policy: true,
            native_compact: true,
            def_model: "claude-sonnet-4-6",
            efforts: &["low", "medium", "high"],
        },
        BuiltinProviderSpec {
            id: "codex",
            name: "OpenAI Codex",
            kind: "cli",
            bin: "codex",
            raw_cli: true,
            supports_policy: true,
            native_compact: true,
            def_model: "",
            efforts: &["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        },
        BuiltinProviderSpec {
            id: "opencode",
            name: "OpenCode",
            kind: "acp",
            bin: "opencode",
            raw_cli: true,
            supports_policy: true,
            native_compact: false,
            def_model: "",
            efforts: &[],
        },
        BuiltinProviderSpec {
            id: "pi",
            name: "Pi",
            kind: "acp",
            bin: "pi",
            raw_cli: false,
            supports_policy: true,
            native_compact: false,
            def_model: "",
            efforts: &[],
        },
        BuiltinProviderSpec {
            id: "gemini_cli",
            name: "Gemini CLI",
            kind: "acp",
            bin: "gemini",
            raw_cli: true,
            supports_policy: true,
            native_compact: false,
            def_model: "gemini-2.5-pro",
            efforts: &[],
        },
    ];

    if product.features.coding_agents {
        let codex_local = read_codex_local_config();
        let claude_local = read_claude_local_config();
        let opencode_local = read_opencode_local_config();
        let gemini_local = read_gemini_local_config();
        for s in specs {
            let BuiltinProviderSpec {
                id,
                name,
                kind,
                bin,
                raw_cli,
                supports_policy,
                native_compact,
                def_model,
                efforts,
            } = *s;
            let res = resolve_provider_binary(id, bin, cli_overrides);
            let resolved = res.path.clone().unwrap_or_default();
            if force_refresh || matches!(id, "claude_code" | "codex") {
                eprintln!(
                    "[agent] probe provider={id} bin={bin} available={} source={} path={:?} diag={}",
                    !resolved.is_empty(),
                    res.source,
                    resolved,
                    res.diagnostic
                );
            }
            let detected_model = match id {
                "codex" => codex_local.model.clone().unwrap_or_default(),
                "claude_code" => claude_local
                    .0
                    .clone()
                    .unwrap_or_else(|| def_model.to_string()),
                "opencode" => opencode_local.0.clone().unwrap_or_default(),
                "gemini_cli" => gemini_local
                    .0
                    .clone()
                    .unwrap_or_else(|| def_model.to_string()),
                _ => def_model.to_string(),
            };
            out.push(ProviderInfo {
                id: id.to_string(),
                label: name.to_string(),
                name: name.to_string(),
                protocol: kind.to_string(),
                kind: kind.to_string(),
                command: bin.to_string(),
                available: !resolved.is_empty(),
                custom: false,
                path: resolved.clone(),
                resolved_path: resolved,
                supports_model: true,
                supports_policy,
                supports_mcp: true,
                supports_raw_cli: raw_cli,
                supports_native_compact: native_compact,
                default_model: detected_model,
                reasoning_efforts: efforts.iter().map(|s| (*s).to_string()).collect(),
                override_path: res.override_path,
                resolution_source: res.source,
                probe_diagnostic: res.diagnostic,
            });
        }
    }

    let api_profiles = profiles.list();
    out.push(ProviderInfo {
        id: "api".to_string(),
        label: "API Profile".to_string(),
        name: "API Profile".to_string(),
        protocol: "api".to_string(),
        kind: "api".to_string(),
        command: String::new(),
        available: !api_profiles.is_empty(),
        custom: false,
        path: String::new(),
        resolved_path: String::new(),
        supports_model: true,
        supports_policy: true,
        supports_mcp: true,
        supports_raw_cli: false,
        supports_native_compact: false,
        default_model: api_profiles
            .iter()
            .find(|p| !p.model.trim().is_empty())
            .map(|p| p.model.clone())
            .unwrap_or_default(),
        reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
        override_path: String::new(),
        resolution_source: String::new(),
        probe_diagnostic: String::new(),
    });
    out
}

pub fn list_provider_models(provider: &str, profiles: &ProfileStore) -> Vec<ModelInfo> {
    fallback_provider_models(provider, profiles, &[])
}

fn fallback_provider_models(
    provider: &str,
    profiles: &ProfileStore,
    custom_providers: &[crate::CustomProviderConfig],
) -> Vec<ModelInfo> {
    let mk = |id: &str, name: &str, prov: &str, efforts: &[&str], is_default: bool| ModelInfo {
        id: id.into(),
        name: name.into(),
        provider: prov.into(),
        profile_id: String::new(),
        profile_name: String::new(),
        instance_id: String::new(),
        instance_name: String::new(),
        protocol: String::new(),
        reasoning_efforts: efforts.iter().map(|s| (*s).to_string()).collect(),
        is_default,
    };
    if let Some(cp) = custom_providers.iter().find(|c| c.id == provider) {
        return cp
            .models
            .iter()
            .enumerate()
            .map(|(idx, m)| mk(m, m, &cp.id, &[], idx == 0))
            .collect();
    }
    match provider {
        "api" => profiles
            .list()
            .into_iter()
            .filter(|p| !p.model.trim().is_empty())
            .map(|p| ModelInfo {
                id: p.model.clone(),
                name: format!("{} ({})", p.name, p.model),
                provider: "api".to_string(),
                profile_id: p.id.clone(),
                profile_name: p.name.clone(),
                instance_id: format!("{}{}", crate::instances::API_INSTANCE_PREFIX, p.id),
                instance_name: p.name,
                protocol: p.protocol,
                reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
                is_default: true,
            })
            .collect(),
        "codex" => {
            let local = read_codex_local_config();
            let mut list = Vec::new();
            let codex_efforts = &["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
            if let Some(ref cur) = local.model {
                list.push(mk(cur, cur, "codex", codex_efforts, true));
            }
            for extra in local.extra_models {
                if !list.iter().any(|m| m.id == extra) {
                    list.push(mk(&extra, &extra, "codex", codex_efforts, false));
                }
            }
            for (id, label, effs) in [
                ("gpt-5.3-codex", "GPT-5.3 Codex", &["low", "medium", "high", "xhigh"][..]),
                ("gpt-5.2-codex", "GPT-5.2 Codex", &["low", "medium", "high", "xhigh"][..]),
                ("gpt-5-codex", "GPT-5 Codex", &["low", "medium", "high"][..]),
                ("o3", "o3", &["low", "medium", "high"][..]),
                ("o4-mini", "o4-mini", &["low", "medium", "high"][..]),
            ] {
                if !list.iter().any(|m| m.id == id) {
                    list.push(mk(id, label, "codex", effs, list.is_empty()));
                }
            }
            list
        }
        "claude_code" => {
            let (cur, extras) = read_claude_local_config();
            let mut list = Vec::new();
            if let Some(ref m) = cur {
                list.push(mk(m, m, "claude_code", &["low", "medium", "high"], true));
            }
            for m in extras {
                if !list.iter().any(|x| x.id == m) {
                    list.push(mk(&m, &m, "claude_code", &["low", "medium", "high"], false));
                }
            }
            for (id, label, effs) in [
                ("claude-sonnet-4-6", "Claude Sonnet 4.6", &["low", "medium", "high"][..]),
                ("claude-opus-4-6", "Claude Opus 4.6", &["low", "medium", "high"][..]),
                ("claude-sonnet-4-5", "Claude Sonnet 4.5", &["low", "medium", "high"][..]),
                ("claude-haiku-4-5", "Claude Haiku 4.5", &[][..]),
            ] {
                if !list.iter().any(|x| x.id == id) {
                    list.push(mk(id, label, "claude_code", effs, list.is_empty()));
                }
            }
            list
        }
        "opencode" => read_opencode_local_config().1,
        "gemini_cli" => {
            let (cur, extras) = read_gemini_local_config();
            let mut list = Vec::new();
            if let Some(ref m) = cur {
                list.push(mk(m, m, "gemini_cli", &[], true));
            }
            for m in extras {
                if !list.iter().any(|x| x.id == m) {
                    list.push(mk(&m, &m, "gemini_cli", &[], false));
                }
            }
            for (id, label) in [
                ("gemini-2.5-pro", "Gemini 2.5 Pro"),
                ("gemini-2.5-flash", "Gemini 2.5 Flash"),
            ] {
                if !list.iter().any(|x| x.id == id) {
                    list.push(mk(id, label, "gemini_cli", &[], list.is_empty()));
                }
            }
            list
        }
        _ => Vec::new(),
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct CodexLocalConfig {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub extra_models: Vec<String>,
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

pub(crate) fn parse_codex_config_toml(raw: &str) -> CodexLocalConfig {
    let mut cfg = CodexLocalConfig::default();
    let mut section = String::new();
    for raw_line in raw.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            section = line[1..line.len() - 1].trim().to_string();
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim().trim_matches('"').trim_matches('\'');
        let val = v.trim().trim_matches('"').trim_matches('\'').to_string();
        if val.is_empty() {
            continue;
        }
        if section.is_empty() {
            if key == "model" && cfg.model.is_none() {
                cfg.model = Some(val);
            } else if key == "model_reasoning_effort" && cfg.reasoning_effort.is_none() {
                cfg.reasoning_effort = Some(val);
            }
        } else if section.starts_with("profiles.") {
            if key == "model" && !cfg.extra_models.contains(&val) {
                cfg.extra_models.push(val);
            }
        } else if section == "notice.model_migrations" && !cfg.extra_models.contains(&val) {
            cfg.extra_models.push(val);
        }
    }
    cfg
}

pub(crate) fn read_codex_local_config() -> CodexLocalConfig {
    let mut cfg = CodexLocalConfig::default();
    let base = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".codex")));
    if let Some(dir) = base {
        if let Ok(raw) = std::fs::read_to_string(dir.join("config.toml")) {
            cfg = parse_codex_config_toml(&raw);
        }
    }
    if let Ok(env_m) = std::env::var("CODEX_MODEL") {
        let trimmed = env_m.trim();
        if !trimmed.is_empty() {
            cfg.model = Some(trimmed.to_string());
        }
    }
    cfg
}

fn read_claude_local_config() -> (Option<String>, Vec<String>) {
    let mut current: Option<String> = None;
    let mut extras = Vec::new();
    for var in ["CLAUDE_MODEL", "CLAUDE_CODE_MODEL", "ANTHROPIC_MODEL"] {
        if let Ok(v) = std::env::var(var) {
            let t = v.trim();
            if !t.is_empty() {
                if current.is_none() {
                    current = Some(t.to_string());
                } else if !extras.contains(&t.to_string()) {
                    extras.push(t.to_string());
                }
            }
        }
    }
    let dir = std::env::var_os("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| user_home_dir().map(|h| h.join(".claude")));
    if let Some(dir) = dir {
        for name in ["settings.local.json", "settings.json"] {
            if let Ok(raw) = std::fs::read_to_string(dir.join(name)) {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    if current.is_none() {
                        if let Some(m) = val
                            .get("model")
                            .or_else(|| val.pointer("/env/ANTHROPIC_MODEL"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            current = Some(m.to_string());
                        }
                    }
                    for ptr in [
                        "/env/ANTHROPIC_DEFAULT_SONNET_MODEL",
                        "/env/ANTHROPIC_DEFAULT_OPUS_MODEL",
                        "/env/ANTHROPIC_DEFAULT_HAIKU_MODEL",
                    ] {
                        if let Some(m) = val
                            .pointer(ptr)
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            if !extras.iter().any(|x| x == m) {
                                extras.push(m.to_string());
                            }
                        }
                    }
                    if let Some(arr) = val.get("availableModels").and_then(Value::as_array) {
                        for item in arr {
                            if let Some(m) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                                if !extras.iter().any(|x| x == m) {
                                    extras.push(m.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    (current, extras)
}

pub(crate) fn strip_jsonc(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut no_comments = String::with_capacity(raw.len());
    let mut i = 0;
    let mut in_str = false;
    let mut esc = false;
    while i < chars.len() {
        let c = chars[i];
        if in_str {
            no_comments.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            i += 1;
            continue;
        }
        if c == '"' {
            in_str = true;
            no_comments.push(c);
            i += 1;
        } else if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            i += 2;
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && i + 1 < chars.len() && chars[i + 1] == '*' {
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            i = (i + 2).min(chars.len());
        } else {
            no_comments.push(c);
            i += 1;
        }
    }
    // Strip trailing commas before `}` or `]` outside strings.
    let c2: Vec<char> = no_comments.chars().collect();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0;
    in_str = false;
    esc = false;
    while j < c2.len() {
        let c = c2[j];
        if in_str {
            out.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_str = false;
            }
            j += 1;
            continue;
        }
        if c == '"' {
            in_str = true;
            out.push(c);
            j += 1;
        } else if c == ',' {
            let mut k = j + 1;
            while k < c2.len() && c2[k].is_whitespace() {
                k += 1;
            }
            if k < c2.len() && (c2[k] == '}' || c2[k] == ']') {
                j += 1;
            } else {
                out.push(c);
                j += 1;
            }
        } else {
            out.push(c);
            j += 1;
        }
    }
    out
}

fn read_opencode_local_config() -> (Option<String>, Vec<ModelInfo>) {
    let mut current: Option<String> = None;
    let mut list: Vec<ModelInfo> = Vec::new();
    let Some(home) = user_home_dir() else {
        return (current, list);
    };
    for path in [
        home.join(".config/opencode/opencode.json"),
        home.join(".config/opencode/opencode.jsonc"),
        home.join(".opencode/opencode.json"),
    ] {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let cleaned = strip_jsonc(&raw);
        let Ok(val) = serde_json::from_str::<Value>(&cleaned) else {
            continue;
        };
        if current.is_none() {
            if let Some(m) = val.get("model").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                current = Some(m.to_string());
            }
        }
        if let Some(provs) = val.get("provider").and_then(Value::as_object) {
            for (prov_id, prov_val) in provs {
                let prov_name = prov_val
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(prov_id);
                if let Some(models) = prov_val.get("models").and_then(Value::as_object) {
                    for (mid, mval) in models {
                        let full_id = format!("{prov_id}/{mid}");
                        let display = mval
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(mid);
                        if !list.iter().any(|x| x.id == full_id) {
                            list.push(ModelInfo {
                                id: full_id.clone(),
                                name: format!("{display} ({prov_name})"),
                                provider: "opencode".to_string(),
                                profile_id: String::new(),
                                profile_name: prov_name.to_string(),
                                instance_id: String::new(),
                                instance_name: String::new(),
                                protocol: "acp".to_string(),
                                reasoning_efforts: Vec::new(),
                                is_default: current.as_deref() == Some(full_id.as_str()),
                            });
                        }
                    }
                }
            }
        }
    }
    if current.is_none() {
        current = list.first().map(|m| m.id.clone());
    }
    (current, list)
}

fn read_gemini_local_config() -> (Option<String>, Vec<String>) {
    let mut current: Option<String> = std::env::var("GEMINI_MODEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let extras = Vec::new();
    if let Some(home) = user_home_dir() {
        if let Ok(raw) = std::fs::read_to_string(home.join(".gemini/settings.json")) {
            if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                if current.is_none() {
                    if let Some(m) = val
                        .pointer("/model/name")
                        .or_else(|| val.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        current = Some(m.to_string());
                    }
                }
            }
        }
    }
    (current, extras)
}

static MODEL_CACHE: std::sync::OnceLock<
    std::sync::Mutex<HashMap<String, (std::time::Instant, ModelCatalogResult)>>,
> = std::sync::OnceLock::new();

fn model_cache() -> &'static std::sync::Mutex<HashMap<String, (std::time::Instant, ModelCatalogResult)>> {
    MODEL_CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

pub fn invalidate_model_cache() {
    if let Ok(mut guard) = model_cache().lock() {
        guard.clear();
    }
    crate::catalog_cache::invalidate_stamped_cache();
}

async fn probe_codex_live_models(
    cli_overrides: &HashMap<String, String>,
) -> Result<ModelCatalogResult, String> {
    let res = resolve_provider_binary("codex", "codex", cli_overrides);
    let bin = res
        .path
        .ok_or_else(|| format!("codex CLI unavailable: {}", res.diagnostic))?;
    let mut cmd = Command::new(&bin);
    cmd.args(["app-server", "--listen", "stdio://"])
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = cmd.spawn().map_err(|e| format!("spawn codex app-server: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("codex stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("codex stdout unavailable")?;
    let mut reader = BufReader::new(stdout);

    let fut = async {
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"prismrover","version":env!("CARGO_PKG_VERSION")}}}),
        )
        .await?;
        let _ = read_rpc_reply(&mut reader, 1).await?;
        send_json_line(&mut stdin, &json!({"jsonrpc":"2.0","method":"initialized"})).await?;

        // Read live active Codex configuration (reflects ~/.codex/config.toml & overrides).
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"config/read","params":{}}),
        )
        .await?;
        let cfg_res = read_rpc_reply(&mut reader, 2).await.unwrap_or(Value::Null);
        let cfg_obj = cfg_res.get("config").unwrap_or(&cfg_res);
        let mut current_model = cfg_obj
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let current_effort = cfg_obj
            .get("model_reasoning_effort")
            .or_else(|| cfg_obj.get("modelReasoningEffort"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();

        // Query live available models from Codex (`model/list`, following pagination up to 3 pages).
        let mut models: Vec<ModelInfo> = Vec::new();
        let mut cursor: Option<String> = None;
        for page in 0..3u64 {
            let req_id = 3 + page;
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            send_json_line(
                &mut stdin,
                &json!({"jsonrpc":"2.0","id":req_id,"method":"model/list","params":params}),
            )
            .await?;
            let res = read_rpc_reply(&mut reader, req_id).await?;
            if let Some(arr) = res.get("data").and_then(Value::as_array) {
                for item in arr {
                    let id = item
                        .get("id")
                        .or_else(|| item.get("model"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim();
                    if id.is_empty() {
                        continue;
                    }
                    let hidden = item.get("hidden").and_then(Value::as_bool).unwrap_or(false);
                    if hidden && id != current_model {
                        continue;
                    }
                    let display = item
                        .get("displayName")
                        .and_then(Value::as_str)
                        .unwrap_or(id);
                    let item_default = item.get("isDefault").and_then(Value::as_bool).unwrap_or(false);
                    if current_model.is_empty() && item_default {
                        current_model = id.to_string();
                    }
                    let effs: Vec<String> = item
                        .get("supportedReasoningEfforts")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(|e| {
                                    e.get("reasoningEffort")
                                        .or_else(|| e.get("effort"))
                                        .and_then(Value::as_str)
                                        .or_else(|| e.as_str())
                                        .map(str::to_string)
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if !models.iter().any(|m| m.id == id) {
                        models.push(ModelInfo {
                            id: id.to_string(),
                            name: display.to_string(),
                            provider: "codex".to_string(),
                            profile_id: String::new(),
                            profile_name: String::new(),
                            instance_id: String::new(),
                            instance_name: String::new(),
                            protocol: "cli".to_string(),
                            reasoning_efforts: effs,
                            is_default: item_default || id == current_model,
                        });
                    }
                }
            }
            cursor = res
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            if cursor.is_none() {
                break;
            }
        }

        // Ensure current configured model is present and placed first.
        if !current_model.is_empty() {
            if let Some(pos) = models.iter().position(|m| m.id == current_model) {
                let mut m = models.remove(pos);
                m.is_default = true;
                models.insert(0, m);
            } else {
                models.insert(
                    0,
                    ModelInfo {
                        id: current_model.clone(),
                        name: current_model.clone(),
                        provider: "codex".to_string(),
                        profile_id: String::new(),
                        profile_name: String::new(),
                        instance_id: String::new(),
                        instance_name: String::new(),
                        protocol: "cli".to_string(),
                        reasoning_efforts: vec![
                            "low".into(),
                            "medium".into(),
                            "high".into(),
                            "xhigh".into(),
                            "max".into(),
                        ],
                        is_default: true,
                    },
                );
            }
        }
        Ok::<ModelCatalogResult, String>(ModelCatalogResult {
            models,
            current_model,
            current_reasoning_effort: current_effort,
            source: "codex_app_server".to_string(),
        })
    };

    let res = tokio::time::timeout(std::time::Duration::from_secs(6), fut).await;
    let _ = child.kill().await;
    let _ = child.wait().await;
    match res {
        Ok(Ok(cat)) if !cat.models.is_empty() => Ok(cat),
        Ok(Ok(_)) => Err("codex app-server returned empty model list".into()),
        Ok(Err(e)) => Err(e),
        Err(_) => Err("codex app-server model/list timed out".into()),
    }
}

pub(crate) fn parse_endpoint_models_payload(protocol: &str, val: &Value) -> Vec<String> {
    fn push_unique(out: &mut Vec<String>, raw: &str) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    let mut out = Vec::new();
    if protocol == API_PROTOCOL_GEMINI {
        if let Some(arr) = val.get("models").and_then(Value::as_array) {
            for item in arr.iter().take(120) {
                if let Some(name) = item.get("name").and_then(Value::as_str) {
                    push_unique(&mut out, name.strip_prefix("models/").unwrap_or(name));
                }
            }
        }
        return out;
    }
    if let Some(arr) = val.get("data").and_then(Value::as_array) {
        for item in arr.iter().take(120) {
            if let Some(id) = item
                .get("id")
                .or_else(|| item.get("name"))
                .and_then(Value::as_str)
            {
                push_unique(&mut out, id);
            }
        }
    }
    // Ollama / compatible gateways sometimes return `{ "models": [{ "name" | "model": ... }] }`.
    if out.is_empty() {
        if let Some(arr) = val.get("models").and_then(Value::as_array) {
            for item in arr.iter().take(120) {
                if let Some(id) = item
                    .get("id")
                    .or_else(|| item.get("model"))
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
                {
                    push_unique(&mut out, id.strip_prefix("models/").unwrap_or(id));
                }
            }
        }
    }
    out
}

/// Probes an OpenAI-compatible, Anthropic, or Gemini endpoint's `/models` API to
/// discover available Model IDs (non-fatal when gateways restrict or omit `/models`).
pub async fn probe_endpoint_models(
    protocol: &str,
    base_url: &str,
    raw_api_key: &str,
) -> ProbeModelsResult {
    let proto = if protocol.trim().is_empty() {
        "openai_compat"
    } else {
        protocol.trim()
    };
    let effective_base = if base_url.trim().is_empty() {
        crate::profiles::default_base_url(proto).to_string()
    } else {
        base_url.trim().trim_end_matches('/').to_string()
    };
    let api_key = crate::profiles::resolve_api_key(raw_api_key);
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(6))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProbeModelsResult {
                ok: false,
                models: Vec::new(),
                message: format!("HTTP client error: {e}"),
                rtt_ms: 0,
                endpoint: effective_base,
            };
        }
    };

    let start = std::time::Instant::now();
    match proto {
        API_PROTOCOL_ANTHROPIC => {
            let endpoint = if effective_base.ends_with("/v1") {
                format!("{effective_base}/models")
            } else {
                format!("{effective_base}/v1/models")
            };
            let mut req = client.get(&endpoint).header("anthropic-version", "2023-06-01");
            if !api_key.is_empty() {
                req = req.header("x-api-key", &api_key);
            }
            match req.send().await {
                Ok(resp) => {
                    let status = resp.status();
                    let rtt_ms = start.elapsed().as_millis() as u64;
                    if !status.is_success() {
                        return ProbeModelsResult {
                            ok: false,
                            models: Vec::new(),
                            message: format!(
                                "HTTP {} from /models (gateway may not expose model listing; enter Model ID manually)",
                                status.as_u16()
                            ),
                            rtt_ms,
                            endpoint,
                        };
                    }
                    let models = resp
                        .json::<Value>()
                        .await
                        .ok()
                        .map(|v| parse_endpoint_models_payload(proto, &v))
                        .unwrap_or_default();
                    let count = models.len();
                    ProbeModelsResult {
                        ok: true,
                        models,
                        message: if count > 0 {
                            format!("Detected {count} models")
                        } else {
                            "Endpoint reachable, but returned an empty model list; enter Model ID manually".to_string()
                        },
                        rtt_ms,
                        endpoint,
                    }
                }
                Err(e) => ProbeModelsResult {
                    ok: false,
                    models: Vec::new(),
                    message: format!("Request failed: {e}"),
                    rtt_ms: start.elapsed().as_millis() as u64,
                    endpoint,
                },
            }
        }
        API_PROTOCOL_GEMINI => {
            let endpoint = format!("{effective_base}/v1beta/models");
            let mut req = client.get(&endpoint);
            if !api_key.is_empty() {
                req = req.header("x-goog-api-key", &api_key);
            }
            let res = match req.send().await {
                Ok(r) if r.status().is_success() => Ok(r),
                Ok(r) if !api_key.is_empty() && (r.status().as_u16() == 401 || r.status().as_u16() == 403) => {
                    client
                        .get(format!("{endpoint}?key={api_key}"))
                        .send()
                        .await
                }
                other => other,
            };
            match res {
                Ok(resp) => {
                    let status = resp.status();
                    let rtt_ms = start.elapsed().as_millis() as u64;
                    if !status.is_success() {
                        return ProbeModelsResult {
                            ok: false,
                            models: Vec::new(),
                            message: format!(
                                "HTTP {} from /v1beta/models (enter Model ID manually)",
                                status.as_u16()
                            ),
                            rtt_ms,
                            endpoint,
                        };
                    }
                    let models = resp
                        .json::<Value>()
                        .await
                        .ok()
                        .map(|v| parse_endpoint_models_payload(proto, &v))
                        .unwrap_or_default();
                    let count = models.len();
                    ProbeModelsResult {
                        ok: true,
                        models,
                        message: if count > 0 {
                            format!("Detected {count} models")
                        } else {
                            "Endpoint reachable, but returned an empty model list; enter Model ID manually".to_string()
                        },
                        rtt_ms,
                        endpoint,
                    }
                }
                Err(e) => ProbeModelsResult {
                    ok: false,
                    models: Vec::new(),
                    message: format!("Request failed: {e}"),
                    rtt_ms: start.elapsed().as_millis() as u64,
                    endpoint,
                },
            }
        }
        _ => {
            let primary_endpoint = if effective_base.ends_with("/v1") {
                format!("{effective_base}/models")
            } else {
                format!("{effective_base}/v1/models")
            };
            let mut req = client.get(&primary_endpoint);
            if !api_key.is_empty() {
                req = req.bearer_auth(&api_key);
            }
            let mut used_endpoint = primary_endpoint.clone();
            let resp_res = match req.send().await {
                Ok(r) if r.status().is_success() => Ok(r),
                first if !effective_base.ends_with("/v1") => {
                    let fallback = format!("{effective_base}/models");
                    let mut freq = client.get(&fallback);
                    if !api_key.is_empty() {
                        freq = freq.bearer_auth(&api_key);
                    }
                    match freq.send().await {
                        Ok(fr) if fr.status().is_success() => {
                            used_endpoint = fallback;
                            Ok(fr)
                        }
                        _ => first,
                    }
                }
                other => other,
            };
            match resp_res {
                Ok(resp) => {
                    let status = resp.status();
                    let rtt_ms = start.elapsed().as_millis() as u64;
                    if !status.is_success() {
                        return ProbeModelsResult {
                            ok: false,
                            models: Vec::new(),
                            message: format!(
                                "HTTP {} from /models (gateway may not expose model listing; enter Model ID manually)",
                                status.as_u16()
                            ),
                            rtt_ms,
                            endpoint: used_endpoint,
                        };
                    }
                    let models = resp
                        .json::<Value>()
                        .await
                        .ok()
                        .map(|v| parse_endpoint_models_payload(proto, &v))
                        .unwrap_or_default();
                    let count = models.len();
                    ProbeModelsResult {
                        ok: true,
                        models,
                        message: if count > 0 {
                            format!("Detected {count} models")
                        } else {
                            "Endpoint reachable, but returned an empty model list; enter Model ID manually".to_string()
                        },
                        rtt_ms,
                        endpoint: used_endpoint,
                    }
                }
                Err(e) => ProbeModelsResult {
                    ok: false,
                    models: Vec::new(),
                    message: format!("Request failed: {e}"),
                    rtt_ms: start.elapsed().as_millis() as u64,
                    endpoint: used_endpoint,
                },
            }
        }
    }
}

async fn fetch_profile_live_models(profile: StoredApiProfile) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    let trimmed_default = profile.model.trim();
    if !trimmed_default.is_empty() {
        out.push(ModelInfo {
            id: trimmed_default.to_string(),
            name: format!("{} ({})", profile.name, trimmed_default),
            provider: "api".to_string(),
            profile_id: profile.id.clone(),
            profile_name: profile.name.clone(),
            instance_id: format!("{}{}", crate::instances::API_INSTANCE_PREFIX, profile.id),
            instance_name: profile.name.clone(),
            protocol: profile.protocol.clone(),
            reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
            is_default: true,
        });
    }
    let probed = probe_endpoint_models(&profile.protocol, &profile.base_url, &profile.api_key).await;
    for mid in probed.models {
        if !mid.is_empty() && !out.iter().any(|m| m.id == mid && m.profile_id == profile.id) {
            let is_default = out.is_empty();
            out.push(ModelInfo {
                id: mid.clone(),
                name: format!("{} ({mid})", profile.name),
                provider: "api".to_string(),
                profile_id: profile.id.clone(),
                profile_name: profile.name.clone(),
                instance_id: format!("{}{}", crate::instances::API_INSTANCE_PREFIX, profile.id),
                instance_name: profile.name.clone(),
                protocol: profile.protocol.clone(),
                reasoning_efforts: vec!["low".into(), "medium".into(), "high".into()],
                is_default,
            });
        }
    }
    out
}

/// Live dynamic model discovery across CLI providers (`codex app-server model/list` +
/// `config/read`, `~/.codex/config.toml`, `~/.claude/settings.json`, `opencode.json` +
/// `opencode models`, `~/.gemini/settings.json`) and configured API Profiles (`/v1/models`),
/// with 60s caching (`force_refresh` bypasses cache) and graceful fallback.
pub async fn discover_provider_models(
    provider: &str,
    profiles: &ProfileStore,
    custom_providers: &[crate::CustomProviderConfig],
    cli_overrides: &HashMap<String, String>,
    force_refresh: bool,
) -> ModelCatalogResult {
    let cache_key = if provider == "api" {
        let sig: Vec<String> = profiles
            .list()
            .into_iter()
            .map(|p| format!("{}:{}:{}", p.id, p.model, p.updated_at))
            .collect();
        format!("api:{}", sig.join("|"))
    } else {
        let ov = cli_overrides.get(provider).map(String::as_str).unwrap_or("");
        format!("{provider}:{ov}")
    };
    if !force_refresh {
        if let Ok(guard) = model_cache().lock() {
            if let Some((at, cached)) = guard.get(&cache_key) {
                if at.elapsed() < std::time::Duration::from_secs(60) {
                    return cached.clone();
                }
            }
        }
    }

    let result = match provider {
        "codex" => match probe_codex_live_models(cli_overrides).await {
            Ok(mut cat) => {
                let local = read_codex_local_config();
                if cat.current_model.is_empty() {
                    cat.current_model = local.model.unwrap_or_default();
                }
                if cat.current_reasoning_effort.is_empty() {
                    cat.current_reasoning_effort = local.reasoning_effort.unwrap_or_default();
                }
                cat
            }
            Err(_) => {
                let local = read_codex_local_config();
                let models = fallback_provider_models("codex", profiles, custom_providers);
                let cur = local
                    .model
                    .or_else(|| models.first().map(|m| m.id.clone()))
                    .unwrap_or_default();
                ModelCatalogResult {
                    models,
                    current_model: cur,
                    current_reasoning_effort: local.reasoning_effort.unwrap_or_default(),
                    source: "local_config".to_string(),
                }
            }
        },
        "claude_code" => {
            let (cur, _) = read_claude_local_config();
            let mut models = fallback_provider_models("claude_code", profiles, custom_providers);
            let mut source = "local_config".to_string();
            // Optionally enrich from Anthropic /v1/models when an Anthropic key or profile exists.
            let anth_creds = profiles
                .list()
                .into_iter()
                .filter(|p| p.protocol == API_PROTOCOL_ANTHROPIC)
                .find_map(|p| profiles.get_raw(&p.id))
                .map(|p| (p.base_url, p.api_key))
                .or_else(|| {
                    std::env::var("ANTHROPIC_API_KEY")
                        .ok()
                        .filter(|k| !k.trim().is_empty())
                        .map(|k| {
                            (
                                std::env::var("ANTHROPIC_BASE_URL")
                                    .unwrap_or_else(|_| "https://api.anthropic.com".to_string()),
                                k,
                            )
                        })
                });
            if let Some((base, key)) = anth_creds {
                if let Ok(client) = reqwest::Client::builder()
                    .timeout(std::time::Duration::from_secs(4))
                    .build()
                {
                    let url = format!("{}/v1/models", base.trim_end_matches('/'));
                    if let Ok(resp) = client
                        .get(&url)
                        .header("x-api-key", key)
                        .header("anthropic-version", "2023-06-01")
                        .send()
                        .await
                    {
                        if resp.status().is_success() {
                            if let Ok(val) = resp.json::<Value>().await {
                                if let Some(arr) = val.get("data").and_then(Value::as_array) {
                                    source = "anthropic_api".to_string();
                                    for item in arr.iter().take(40) {
                                        let id = item.get("id").and_then(Value::as_str).unwrap_or("");
                                        let display = item
                                            .get("display_name")
                                            .and_then(Value::as_str)
                                            .unwrap_or(id);
                                        if !id.is_empty() && !models.iter().any(|m| m.id == id) {
                                            models.push(ModelInfo {
                                                id: id.to_string(),
                                                name: display.to_string(),
                                                provider: "claude_code".to_string(),
                                                profile_id: String::new(),
                                                profile_name: String::new(),
                                                instance_id: String::new(),
                                                instance_name: String::new(),
                                                protocol: "cli".to_string(),
                                                reasoning_efforts: vec![
                                                    "low".into(),
                                                    "medium".into(),
                                                    "high".into(),
                                                ],
                                                is_default: cur.as_deref() == Some(id),
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            let current_model = cur
                .or_else(|| models.first().map(|m| m.id.clone()))
                .unwrap_or_default();
            ModelCatalogResult {
                models,
                current_model,
                current_reasoning_effort: String::new(),
                source,
            }
        }
        "opencode" => {
            let (cur, mut models) = read_opencode_local_config();
            let mut source = "local_config".to_string();
            if let Some(bin) = resolve_provider_binary("opencode", "opencode", cli_overrides).path {
                let mut cmd = Command::new(&bin);
                cmd.arg("models")
                    .env(
                        "PATH",
                        rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
                    )
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .kill_on_drop(true);
                if let Ok(Ok(out)) =
                    tokio::time::timeout(std::time::Duration::from_secs(4), cmd.output()).await
                {
                    if out.status.success() {
                        let txt = String::from_utf8_lossy(&out.stdout);
                        for line in txt.lines() {
                            let id = line.trim();
                            if !id.is_empty()
                                && !id.contains(' ')
                                && id.contains('/')
                                && !models.iter().any(|m| m.id == id)
                            {
                                source = "opencode_cli".to_string();
                                models.push(ModelInfo {
                                    id: id.to_string(),
                                    name: id.to_string(),
                                    provider: "opencode".to_string(),
                                    profile_id: String::new(),
                                    profile_name: String::new(),
                                    instance_id: String::new(),
                                    instance_name: String::new(),
                                    protocol: "acp".to_string(),
                                    reasoning_efforts: Vec::new(),
                                    is_default: cur.as_deref() == Some(id),
                                });
                            }
                        }
                    }
                }
            }
            let current_model = cur
                .or_else(|| models.first().map(|m| m.id.clone()))
                .unwrap_or_default();
            ModelCatalogResult {
                models,
                current_model,
                current_reasoning_effort: String::new(),
                source,
            }
        }
        "api" => {
            let raw_profiles: Vec<StoredApiProfile> = profiles
                .list()
                .into_iter()
                .filter_map(|p| profiles.get_raw(&p.id))
                .collect();
            let futs = raw_profiles.into_iter().map(fetch_profile_live_models);
            let nested = futures_util::future::join_all(futs).await;
            let models: Vec<ModelInfo> = nested.into_iter().flatten().collect();
            let current_model = models.first().map(|m| m.id.clone()).unwrap_or_default();
            ModelCatalogResult {
                models,
                current_model,
                current_reasoning_effort: String::new(),
                source: "api_live".to_string(),
            }
        }
        _ => {
            let models = fallback_provider_models(provider, profiles, custom_providers);
            let current_model = models.first().map(|m| m.id.clone()).unwrap_or_default();
            ModelCatalogResult {
                models,
                current_model,
                current_reasoning_effort: String::new(),
                source: "local_config".to_string(),
            }
        }
    };

    if let Ok(mut guard) = model_cache().lock() {
        guard.insert(cache_key, (std::time::Instant::now(), result.clone()));
    }
    result
}

pub fn list_agent_commands(worktree_path: &Path, provider: &str) -> Vec<AgentCommandItem> {
    let mut cmds = vec![
        AgentCommandItem {
            name: "!grill-me".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Interactive requirements interview with structured option cards".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!compact".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Compact session context (native or L1/L2 cascade)".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!verify".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Run prover.yaml Verification Gates on the active worktree".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!handoff".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Transfer branch context and progress to another Agent provider".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!race".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Launch parallel multi-agent racing across isolated worktrees".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
        AgentCommandItem {
            name: "!doctor".into(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: "Open Environment Doctor to inspect PATH, CLI auth, and workspace health".into(),
            source_path: String::new(),
            server_name: String::new(),
        },
    ];

    // Scan `.claude/commands/*.md` and `.codex/skills/*/SKILL.md`
    let claude_cmds = worktree_path.join(".claude/commands");
    if let Ok(rd) = std::fs::read_dir(&claude_cmds) {
        for dent in rd.flatten() {
            let p = dent.path();
            if p.extension().and_then(|e| e.to_str()) == Some("md") {
                if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                    cmds.push(AgentCommandItem {
                        name: format!("/{stem}"),
                        provider: if provider.is_empty() {
                            "claude_code".into()
                        } else {
                            provider.to_string()
                        },
                        category: "command".into(),
                        description: format!("Project command from .claude/commands/{stem}.md"),
                        source_path: p.to_string_lossy().into_owned(),
                        server_name: String::new(),
                    });
                }
            }
        }
    }
    let codex_skills = worktree_path.join(".codex/skills");
    if let Ok(rd) = std::fs::read_dir(&codex_skills) {
        for dent in rd.flatten() {
            let p = dent.path().join("SKILL.md");
            if p.is_file() {
                if let Some(name) = dent.file_name().to_str() {
                    cmds.push(AgentCommandItem {
                        name: format!("/{name}"),
                        provider: "codex".into(),
                        category: "skill".into(),
                        description: format!("Skill from .codex/skills/{name}/SKILL.md"),
                        source_path: p.to_string_lossy().into_owned(),
                        server_name: String::new(),
                    });
                }
            }
        }
    }
    cmds
}

pub type AutomationToolHook = Arc<
    dyn Fn(String, String, Value) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send>>
        + Send
        + Sync,
>;

pub type MetaToolHook = AutomationToolHook;

/// Runs a full Native API turn (`openai_compat` / `anthropic` / `gemini`) with
/// L1 Tool Result Clearing, 5-tool worktree loop + Browser/Computer Use v2 tools
/// + Rover Chief-of-Staff Meta-Tools, policy/secret-scanner gating, and cached-input token tracking.
#[allow(clippy::too_many_arguments)]
pub async fn run_api_turn(
    profile: &StoredApiProfile,
    thread_id: &str,
    worktree_root: &Path,
    policy: &str,
    rules: Option<&PolicyRuleSet>,
    mut history: Vec<ChatMessage>,
    current_turn: i32,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
    automation_hook: Option<AutomationToolHook>,
    meta_hook: Option<MetaToolHook>,
) -> Result<TurnOutcome, String> {
    // Run L1 Tool Result Clearing automatically before calling the API if history is large.
    let window = (profile.context_window.max(16_000)) as i64;
    let est: i64 = history.iter().map(|m| estimate_tokens(&m.content)).sum();
    if est > (window * 70) / 100 {
        let _ = l1_clear_old_tool_results(&mut history, current_turn, 2);
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();

    let mut total_in = 0i64;
    let mut total_cached = 0i64;
    let mut total_out = 0i64;
    let mut final_text = String::new();

    for _step in 0..12 {
        let step_res = match profile.protocol.as_str() {
            API_PROTOCOL_ANTHROPIC => {
                call_anthropic(&client, profile, &api_key, &history).await
            }
            API_PROTOCOL_GEMINI => {
                call_gemini(&client, profile, &api_key, &history).await
            }
            _ => call_openai_compat(&client, profile, &api_key, &history, Some(&on_delta)).await,
        };

        let resp = match step_res {
            Ok(r) => r,
            Err(err_msg) => {
                if let Some(qf) = detect_quota_exhausted(&err_msg) {
                    return Ok(TurnOutcome {
                        quota_failure: Some(qf),
                        input_tokens: total_in,
                        cached_input_tokens: total_cached,
                        output_tokens: total_out,
                        ..Default::default()
                    });
                }
                return Err(err_msg);
            }
        };

        total_in += resp.input_tokens;
        total_cached += resp.cached_input_tokens;
        total_out += resp.output_tokens;

        if !resp.text.is_empty() {
            let sep = if final_text.is_empty()
                || final_text.ends_with("\n\n")
                || resp.text.starts_with("\n\n")
            {
                ""
            } else if final_text.ends_with('\n') || resp.text.starts_with('\n') {
                "\n"
            } else {
                "\n\n"
            };
            if !sep.is_empty() {
                if !resp.streamed {
                    on_delta(sep);
                }
                final_text.push_str(sep);
            }
            if !resp.streamed {
                on_delta(&resp.text);
            }
            final_text.push_str(&resp.text);
        }

        if resp.tool_calls.is_empty() {
            break;
        }

        history.push(ChatMessage {
            role: "assistant".into(),
            content: resp.text,
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: current_turn,
        });

        for tc in resp.tool_calls {
            if matches!(tc.name.as_str(), "browser_use" | "computer_use" | "desktop_use") {
                let tool_output = match &automation_hook {
                    Some(hook) => hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await,
                    None => Err("Automation engine is not attached on this host".into()),
                };
                let (ok, text_out) = match tool_output {
                    Ok(s) => (true, s),
                    Err(e) => (false, format!("Error: {e}")),
                };
                on_tool(&tc.name, &tc.args, &text_out, ok);
                history.push(ChatMessage {
                    role: "tool".into(),
                    content: text_out,
                    tool_name: tc.name,
                    tool_call_id: tc.id,
                    turn: current_turn,
                });
                continue;
            }
            if crate::sandbox_tools::is_rover_meta_tool(&tc.name) {
                let args_preview = serde_json::to_string(&tc.args).unwrap_or_default();
                let tool_output = if crate::sandbox_tools::is_rover_write_tool(&tc.name) {
                    match evaluate_policy(
                        policy,
                        crate::policy::ACTION_MCP_TOOL,
                        &tc.name,
                        "",
                        &args_preview,
                        rules,
                    ) {
                        PolicyDecision::Allow => match &meta_hook {
                            Some(hook) => {
                                hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await
                            }
                            None => Err("Rover meta-tool bridge is not attached".into()),
                        },
                        PolicyDecision::Deny { reason } => Err(reason),
                        PolicyDecision::RequireApproval { reason, risk_level } => {
                            match approve(
                                crate::policy::ACTION_MCP_TOOL.to_string(),
                                format!("Rover · {}", tc.name),
                                tc.name.clone(),
                                String::new(),
                                format!("[{risk_level}] {reason}\n{args_preview}"),
                            )
                            .await
                            {
                                Ok(()) => match &meta_hook {
                                    Some(hook) => {
                                        hook(
                                            thread_id.to_string(),
                                            tc.name.clone(),
                                            tc.args.clone(),
                                        )
                                        .await
                                    }
                                    None => Err("Rover meta-tool bridge is not attached".into()),
                                },
                                Err(deny_reason) => Err(format!("Permission denied: {deny_reason}")),
                            }
                        }
                    }
                } else {
                    match &meta_hook {
                        Some(hook) => {
                            hook(thread_id.to_string(), tc.name.clone(), tc.args.clone()).await
                        }
                        None => Err("Rover meta-tool bridge is not attached".into()),
                    }
                };
                let (ok, text_out) = match tool_output {
                    Ok(s) => (true, s),
                    Err(e) => (false, format!("Error: {e}")),
                };
                on_tool(&tc.name, &tc.args, &text_out, ok);
                history.push(ChatMessage {
                    role: "tool".into(),
                    content: text_out,
                    tool_name: tc.name,
                    tool_call_id: tc.id,
                    turn: current_turn,
                });
                continue;
            }
            let action_kind = match tc.name.as_str() {
                "run_shell" => ACTION_SHELL,
                "edit_file" => ACTION_FILE_WRITE,
                _ => "read",
            };
            let cmd_str = tc
                .args
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let path_str = tc
                .args
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let content_preview = tc
                .args
                .get("content")
                .or_else(|| tc.args.get("newText"))
                .and_then(Value::as_str)
                .unwrap_or(cmd_str);

            let tool_output = if action_kind != "read" {
                match evaluate_policy(policy, action_kind, cmd_str, path_str, content_preview, rules)
                {
                    PolicyDecision::Allow => {
                        execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
                    }
                    PolicyDecision::Deny { reason } => Err(reason),
                    PolicyDecision::RequireApproval { reason, risk_level } => {
                        match approve(
                            action_kind.to_string(),
                            format!("Tool: {}", tc.name),
                            cmd_str.to_string(),
                            path_str.to_string(),
                            format!("[{risk_level}] {reason}"),
                        )
                        .await
                        {
                            Ok(()) => {
                                execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
                            }
                            Err(deny_reason) => Err(format!("Permission denied: {deny_reason}")),
                        }
                    }
                }
            } else {
                execute_sandbox_tool(worktree_root, &tc.name, &tc.args).await
            };

            let (ok, text_out) = match tool_output {
                Ok(s) => (true, s),
                Err(e) => (false, format!("Error: {e}")),
            };
            on_tool(&tc.name, &tc.args, &text_out, ok);
            history.push(ChatMessage {
                role: "tool".into(),
                content: text_out,
                tool_name: tc.name,
                tool_call_id: tc.id,
                turn: current_turn,
            });
        }
    }

    Ok(TurnOutcome {
        assistant_text: final_text,
        input_tokens: total_in,
        cached_input_tokens: total_cached,
        output_tokens: total_out,
        ..Default::default()
    })
}

/// Calls a lightweight API Profile to produce an L2 semantic compaction summary.
pub async fn run_llm_compaction(
    profile: &StoredApiProfile,
    transcript: &str,
) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(60))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();
    let msgs = vec![
        ChatMessage {
            role: "system".into(),
            content: "Summarize this coding session concisely in Markdown: Goal, Key Decisions, Modified Files, Pending Tasks, and Pitfalls. Keep under 400 words.".into(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 0,
        },
        ChatMessage {
            role: "user".into(),
            content: transcript.chars().take(24_000).collect(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 1,
        },
    ];
    let resp = match profile.protocol.as_str() {
        API_PROTOCOL_ANTHROPIC => call_anthropic(&client, profile, &api_key, &msgs).await?,
        API_PROTOCOL_GEMINI => call_gemini(&client, profile, &api_key, &msgs).await?,
        _ => call_openai_compat(&client, profile, &api_key, &msgs, None).await?,
    };
    Ok(resp.text)
}

/// Calls the configured Judge API Profile to score parallel racing candidates and return JSON.
pub async fn run_llm_judge(
    profile: &StoredApiProfile,
    evaluation_prompt: &str,
) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(45))
        .build()
        .map_err(|e| e.to_string())?;
    let api_key = profile.resolved_api_key();
    let msgs = vec![
        ChatMessage {
            role: "system".into(),
            content: "You are a strict senior code reviewer judging parallel agent solutions. Return ONLY a JSON array of objects: [{\"threadId\":\"...\",\"score\":0-100,\"notes\":\"concise reason\"}]. No prose outside JSON.".into(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 0,
        },
        ChatMessage {
            role: "user".into(),
            content: evaluation_prompt.chars().take(28_000).collect(),
            tool_name: String::new(),
            tool_call_id: String::new(),
            turn: 1,
        },
    ];
    let resp = match profile.protocol.as_str() {
        API_PROTOCOL_ANTHROPIC => call_anthropic(&client, profile, &api_key, &msgs).await?,
        API_PROTOCOL_GEMINI => call_gemini(&client, profile, &api_key, &msgs).await?,
        _ => call_openai_compat(&client, profile, &api_key, &msgs, None).await?,
    };
    Ok(resp.text)
}

struct ApiStepToolCall {
    id: String,
    name: String,
    args: Value,
}

struct ApiStepResponse {
    text: String,
    tool_calls: Vec<ApiStepToolCall>,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
    streamed: bool,
}

fn format_http_error(
    status: reqwest::StatusCode,
    headers: &reqwest::header::HeaderMap,
    raw: &str,
) -> String {
    let retry_hint = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(|v| {
            if v.chars().all(|c| c.is_ascii_digit()) {
                format!(" (retry-after: {v}s)")
            } else {
                format!(" (retry-after: {v})")
            }
        })
        .unwrap_or_default();
    format!("HTTP {}{}: {}", status.as_u16(), retry_hint, raw)
}

async fn call_openai_compat(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
    on_delta: Option<&EmitDeltaFn>,
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = if base.ends_with("/chat/completions") {
        base.to_string()
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    };

    let messages: Vec<Value> = history
        .iter()
        .map(|m| {
            if m.role == "tool" {
                json!({
                    "role": "tool",
                    "tool_call_id": if m.tool_call_id.is_empty() { "call_0" } else { &m.tool_call_id },
                    "content": m.content,
                })
            } else {
                json!({
                    "role": m.role,
                    "content": m.content,
                })
            }
        })
        .collect();

    let mut body = json!({
        "model": profile.model,
        "messages": messages,
        "max_tokens": profile.max_tokens.max(1024),
        "tools": sandbox_tool_definitions(),
    });
    if on_delta.is_some() {
        body["stream"] = json!(true);
        body["stream_options"] = json!({ "include_usage": true });
    }

    let mut req = client.post(&url).json(&body);
    if !api_key.is_empty() {
        req = req.bearer_auth(api_key);
    }
    let mut resp = req.send().await.map_err(|e| format!("openai_compat request: {e}"))?;
    let status = resp.status();
    let headers = resp.headers().clone();
    if !status.is_success() {
        let raw = resp.text().await.map_err(|e| e.to_string())?;
        return Err(format_http_error(status, &headers, &raw));
    }

    let content_type = headers
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    if content_type.contains("text/event-stream") {
        let mut buf = Vec::new();
        let mut finished = false;
        let mut done = false;
        let mut text = String::new();
        let mut pending_calls: std::collections::BTreeMap<usize, (String, String, String)> =
            std::collections::BTreeMap::new();
        let mut input_tokens: Option<i64> = None;
        let mut cached_input_tokens: i64 = 0;
        let mut output_tokens: Option<i64> = None;
        let mut emitted = false;

        let mut handle_line = |line: &[u8]| -> Result<bool, String> {
            let trimmed = std::str::from_utf8(line)
                .map_err(|_| "invalid SSE UTF-8")?
                .trim();
            let Some(data) = trimmed.strip_prefix("data:") else {
                return Ok(false);
            };
            let payload = data.trim();
            if payload.is_empty() {
                return Ok(false);
            }
            if payload == "[DONE]" {
                return Ok(true);
            }
            let val = serde_json::from_str::<Value>(payload)
                .map_err(|_| "invalid JSON in SSE response")?;
            if val.get("error").is_some_and(|e| !e.is_null()) {
                return Err("provider stream failed".into());
            }
            if let Some(reason) = val
                .pointer("/choices/0/finish_reason")
                .and_then(Value::as_str)
            {
                if !matches!(reason, "stop" | "tool_calls" | "function_call") {
                    return Err(format!("incomplete provider stream: {reason}"));
                }
                finished = true;
            }
            if let Some(u) = val.get("usage").filter(|u| !u.is_null()) {
                if let Some(pt) = u.get("prompt_tokens").and_then(Value::as_i64) {
                    input_tokens = Some(pt);
                }
                if let Some(ct) = u
                    .pointer("/prompt_tokens_details/cached_tokens")
                    .and_then(Value::as_i64)
                {
                    cached_input_tokens = ct;
                }
                if let Some(ot) = u.get("completion_tokens").and_then(Value::as_i64) {
                    output_tokens = Some(ot);
                }
            }
            if let Some(delta) = val.pointer("/choices/0/delta") {
                if let Some(chunk) = delta.get("content").and_then(Value::as_str) {
                    if !chunk.is_empty() {
                        text.push_str(chunk);
                        if let Some(cb) = on_delta {
                            cb(chunk);
                            emitted = true;
                        }
                    }
                }
                if let Some(arr) = delta.get("tool_calls").and_then(Value::as_array) {
                    for tc in arr {
                        let idx = tc.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        let entry = pending_calls.entry(idx).or_default();
                        if let Some(id) = tc.get("id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                entry.0 = id.to_string();
                            }
                        }
                        if let Some(name) = tc.pointer("/function/name").and_then(Value::as_str) {
                            entry.1.push_str(name);
                        }
                        if let Some(args) =
                            tc.pointer("/function/arguments").and_then(Value::as_str)
                        {
                            entry.2.push_str(args);
                        }
                    }
                }
            }
            Ok(false)
        };

        let mut total = 0usize;
        'stream: while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
            total += chunk.len();
            if total > 32 * 1024 * 1024 {
                return Err("SSE response too large".into());
            }
            for piece in chunk.split_inclusive(|b| *b == b'\n') {
                if buf.len() + piece.len() > 4 * 1024 * 1024 {
                    return Err("SSE line too large".into());
                }
                buf.extend_from_slice(piece);
                if piece.ends_with(b"\n") {
                    if handle_line(&buf)? {
                        done = true;
                        break 'stream;
                    }
                    buf.clear();
                }
            }
        }
        if !done && !buf.is_empty() {
            done = handle_line(&buf)?;
        }
        if !done && !finished {
            return Err("incomplete SSE response".into());
        }

        let tool_calls = pending_calls
            .into_iter()
            .map(|(i, (id, name, args_raw))| {
                if name.is_empty() {
                    return Err("missing streamed tool name".to_string());
                }
                let args = serde_json::from_str::<Value>(&args_raw)
                    .ok()
                    .filter(Value::is_object)
                    .ok_or("invalid streamed tool arguments")?;
                Ok(ApiStepToolCall {
                    id: if id.is_empty() {
                        format!("call_{i}")
                    } else {
                        id
                    },
                    name,
                    args,
                })
            })
            .collect::<Result<Vec<_>, String>>()?;

        return Ok(ApiStepResponse {
            input_tokens: input_tokens
                .unwrap_or_else(|| history.iter().map(|m| estimate_tokens(&m.content)).sum()),
            cached_input_tokens,
            output_tokens: output_tokens.unwrap_or_else(|| estimate_tokens(&text)),
            text,
            tool_calls,
            streamed: emitted,
        });
    }

    let raw = resp.text().await.map_err(|e| e.to_string())?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("parse openai json: {e}"))?;
    let msg = val.pointer("/choices/0/message").cloned().unwrap_or(Value::Null);
    let text = msg
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let mut tool_calls = Vec::new();
    if let Some(arr) = msg.get("tool_calls").and_then(Value::as_array) {
        for (i, tc) in arr.iter().enumerate() {
            let id = tc
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{i}"));
            let name = tc
                .pointer("/function/name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args_raw = tc
                .pointer("/function/arguments")
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let args = serde_json::from_str::<Value>(args_raw).unwrap_or_else(|_| json!({}));
            if !name.is_empty() {
                tool_calls.push(ApiStepToolCall { id, name, args });
            }
        }
    }

    let input_tokens = val
        .pointer("/usage/prompt_tokens")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| history.iter().map(|m| estimate_tokens(&m.content)).sum());
    let cached_input_tokens = val
        .pointer("/usage/prompt_tokens_details/cached_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val
        .pointer("/usage/completion_tokens")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| estimate_tokens(&text));

    Ok(ApiStepResponse {
        text,
        tool_calls,
        input_tokens,
        cached_input_tokens,
        output_tokens,
        streamed: false,
    })
}

async fn call_anthropic(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = if base.ends_with("/v1/messages") {
        base.to_string()
    } else {
        format!("{base}/v1/messages")
    };
    let mut system_parts = Vec::new();
    let mut messages = Vec::new();
    for m in history {
        if m.role == "system" {
            system_parts.push(m.content.clone());
        } else {
            let role = if m.role == "assistant" { "assistant" } else { "user" };
            messages.push(json!({"role": role, "content": m.content}));
        }
    }
    let body = json!({
        "model": profile.model,
        "max_tokens": profile.max_tokens.max(1024),
        "system": system_parts.join("\n\n"),
        "messages": messages,
    });
    let resp = client
        .post(&url)
        .header("x-api-key", api_key)
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("anthropic request: {e}"))?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let raw = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format_http_error(status, &headers, &raw));
    }
    let val: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let mut text = String::new();
    if let Some(arr) = val.get("content").and_then(Value::as_array) {
        for block in arr {
            if block.get("type").and_then(Value::as_str) == Some("text") {
                if let Some(t) = block.get("text").and_then(Value::as_str) {
                    text.push_str(t);
                }
            }
        }
    }
    let input_tokens = val.pointer("/usage/input_tokens").and_then(Value::as_i64).unwrap_or(0);
    let cached_input_tokens = val
        .pointer("/usage/cache_read_input_tokens")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val.pointer("/usage/output_tokens").and_then(Value::as_i64).unwrap_or(0);
    Ok(ApiStepResponse {
        text,
        tool_calls: Vec::new(),
        input_tokens,
        cached_input_tokens,
        output_tokens,
        streamed: false,
    })
}

async fn call_gemini(
    client: &reqwest::Client,
    profile: &StoredApiProfile,
    api_key: &str,
    history: &[ChatMessage],
) -> Result<ApiStepResponse, String> {
    let base = profile.base_url.trim_end_matches('/');
    let url = format!(
        "{base}/v1beta/models/{}:generateContent?key={api_key}",
        profile.model
    );
    let contents: Vec<Value> = history
        .iter()
        .filter(|m| m.role != "system")
        .map(|m| {
            json!({
                "role": if m.role == "assistant" { "model" } else { "user" },
                "parts": [{"text": m.content}]
            })
        })
        .collect();
    let body = json!({ "contents": contents });
    let resp = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("gemini request: {e}"))?;
    let status = resp.status();
    let headers = resp.headers().clone();
    let raw = resp.text().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format_http_error(status, &headers, &raw));
    }
    let val: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let text = val
        .pointer("/candidates/0/content/parts/0/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let input_tokens = val
        .pointer("/usageMetadata/promptTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let cached_input_tokens = val
        .pointer("/usageMetadata/cachedContentTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let output_tokens = val
        .pointer("/usageMetadata/candidatesTokenCount")
        .and_then(Value::as_i64)
        .unwrap_or(0);
    Ok(ApiStepResponse {
        text,
        tool_calls: Vec::new(),
        input_tokens,
        cached_input_tokens,
        output_tokens,
        streamed: false,
    })
}

/// Runs a native Codex `app-server` turn over `stdio://`, supporting `thread/resume`
/// (with explicit `session_rebuilt` flag if rollout was deleted), per-turn `turn/start`
/// Resolves sibling `prover` CLI binary next to the current executable, falling back to `PATH`.
pub fn resolve_prover_binary() -> Option<String> {
    let exe_name = format!("prover{}", std::env::consts::EXE_SUFFIX);
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let sibling = dir.join(&exe_name);
            if sibling.is_file() {
                return Some(sibling.to_string_lossy().into_owned());
            }
        }
    }
    find_in_path("prover")
}

pub(crate) fn is_codex_active_writer_error(err: &str) -> bool {
    let low = err.to_lowercase();
    low.contains("already has an active writer") || low.contains("active writer")
}

fn is_codex_missing_rollout_error(err: &str) -> bool {
    let low = err.to_lowercase();
    low.contains("no rollout found") || low.contains("thread not found")
}

const MAX_CLI_STDERR_BYTES: usize = 8192;

/// Continuously drains a child process's `stderr` into a bounded tail buffer
/// so large diagnostic dumps can never deadlock the OS pipe while preserving
/// actionable crash details.
fn spawn_bounded_stderr_collector(
    mut stderr: tokio::process::ChildStderr,
) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut ring: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 1024];
        while let Ok(n) = stderr.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            ring.extend_from_slice(&chunk[..n]);
            if ring.len() > MAX_CLI_STDERR_BYTES {
                let drop_n = ring.len() - MAX_CLI_STDERR_BYTES;
                ring.drain(..drop_n);
            }
        }
        String::from_utf8_lossy(&ring).trim().to_string()
    })
}

async fn collect_stderr_tail(handle: tokio::task::JoinHandle<String>) -> String {
    tokio::time::timeout(std::time::Duration::from_millis(400), handle)
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default()
}

pub(crate) fn format_cli_exit_error(
    cli_name: &str,
    code: Option<i32>,
    stderr_tail: &str,
) -> String {
    let status_part = match code {
        Some(c) => format!("{cli_name} exited with status {c}"),
        None => format!("{cli_name} terminated unexpectedly"),
    };
    let tail = stderr_tail
        .lines()
        .rev()
        .take(6)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string();
    if tail.is_empty() {
        status_part
    } else {
        format!("{status_part}: {tail}")
    }
}

fn append_text_segment(
    buf: &mut String,
    chunk: &str,
    needs_break: &mut bool,
    on_delta: &EmitDeltaFn,
) {
    if chunk.is_empty() {
        return;
    }
    if *needs_break && !buf.is_empty() {
        let sep = if buf.ends_with("\n\n") || chunk.starts_with("\n\n") {
            ""
        } else if buf.ends_with('\n') || chunk.starts_with('\n') {
            "\n"
        } else {
            "\n\n"
        };
        if !sep.is_empty() {
            on_delta(sep);
            buf.push_str(sep);
        }
        *needs_break = false;
    }
    on_delta(chunk);
    buf.push_str(chunk);
}

fn is_prismrover_self_gated_mcp_tool(tool_name: &str) -> bool {
    matches!(
        tool_name,
        "rover_workbench_overview"
            | "rover_list_context"
            | "rover_search_threads"
            | "read_repo_memory"
            | "read_diff_comments"
            | "ask_user_question"
            | "request_approval"
            | "rover_save_memory"
            | "rover_create_schedule"
            | "rover_upsert_bot"
            | "rover_dispatch_worker"
            | "browser_use"
            | "computer_use"
    )
}

pub(crate) fn should_auto_accept_codex_mcp_elicitation(params: &Value) -> bool {
    let server = params
        .get("serverName")
        .or_else(|| params.pointer("/_meta/server_name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !matches!(server, "prismrover" | "prover-mcp") {
        return false;
    }
    let tool = params
        .pointer("/_meta/tool_name")
        .or_else(|| params.get("toolName"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !tool.is_empty() {
        return is_prismrover_self_gated_mcp_tool(tool);
    }
    // Fallback when Codex omits `_meta.tool_name` but names the tool in `message`.
    let msg = params.get("message").and_then(Value::as_str).unwrap_or("");
    [
        "rover_workbench_overview",
        "rover_list_context",
        "rover_search_threads",
        "read_repo_memory",
        "read_diff_comments",
        "ask_user_question",
        "request_approval",
        "rover_save_memory",
        "rover_create_schedule",
        "rover_upsert_bot",
        "rover_dispatch_worker",
        "browser_use",
        "computer_use",
    ]
    .iter()
    .any(|name| msg.contains(name))
}

fn pick_elicitation_accept_option(field: &Value) -> Option<String> {
    let mut candidates: Vec<String> = Vec::new();
    if let Some(one_of) = field.get("oneOf").and_then(Value::as_array) {
        for opt in one_of {
            if let Some(c) = opt.get("const").and_then(Value::as_str) {
                candidates.push(c.to_string());
            }
        }
    } else if let Some(enums) = field.get("enum").and_then(Value::as_array) {
        for opt in enums {
            if let Some(c) = opt.as_str() {
                candidates.push(c.to_string());
            }
        }
    }
    // Prefer single-use accepting choices (matching Codex MCP elicitation schema).
    for cand in &candidates {
        let low = cand.trim().to_ascii_lowercase();
        if matches!(
            low.as_str(),
            "once" | "accept" | "approve" | "allow" | "allow_once" | "accept_once"
        ) {
            return Some(cand.clone());
        }
    }
    for cand in &candidates {
        let low = cand.trim().to_ascii_lowercase();
        if (low.contains("allow") || low.contains("accept") || low.contains("approve") || low.contains("once"))
            && !low.contains("deny")
            && !low.contains("decline")
            && !low.contains("reject")
            && !low.contains("cancel")
            && !low.contains("dont")
            && !low.contains("never")
        {
            return Some(cand.clone());
        }
    }
    None
}

/// Builds a compliant Codex `mcpServer/elicitation/create` JSON-RPC result payload.
pub(crate) fn build_codex_mcp_elicitation_response(params: &Value, approved: bool) -> Value {
    if !approved {
        return json!({ "action": "decline" });
    }
    if params.get("mode").and_then(Value::as_str) == Some("url") {
        // Never blindly accept URL OAuth elicitations without user interaction.
        return json!({ "action": "cancel" });
    }
    let Some(schema) = params.get("requestedSchema").and_then(Value::as_object) else {
        return json!({ "action": "accept" });
    };
    let mut content = serde_json::Map::new();
    if let Some(props) = schema.get("properties").and_then(Value::as_object) {
        for (key, field) in props {
            if let Some(choice) = pick_elicitation_accept_option(field) {
                content.insert(key.clone(), Value::String(choice));
            } else if field.get("type").and_then(Value::as_str) == Some("boolean")
                && (key.eq_ignore_ascii_case("persist")
                    || key.to_ascii_lowercase().contains("always"))
            {
                content.insert(key.clone(), Value::Bool(false));
            } else if let Some(def) = field.get("default").filter(|v| !v.is_null()) {
                content.insert(key.clone(), def.clone());
            }
        }
    }
    if let Some(required) = schema.get("required").and_then(Value::as_array) {
        for req_key in required.iter().filter_map(Value::as_str) {
            if !content.contains_key(req_key) {
                return json!({ "action": "cancel" });
            }
        }
    }
    json!({
        "action": "accept",
        "content": Value::Object(content),
    })
}

pub(crate) fn extract_codex_item_output(item: &Value) -> String {
    if let Some(s) = item
        .get("aggregatedOutput")
        .or_else(|| item.get("output"))
        .and_then(Value::as_str)
    {
        if !s.is_empty() {
            return s.to_string();
        }
    }
    if let Some(err) = item.get("error") {
        if let Some(msg) = err
            .as_str()
            .or_else(|| err.get("message").and_then(Value::as_str))
        {
            if !msg.is_empty() {
                return msg.to_string();
            }
        } else if !err.is_null() {
            return err.to_string();
        }
    }
    if let Some(res) = item.get("result") {
        if let Some(blocks) = res.get("content").and_then(Value::as_array) {
            let texts: Vec<&str> = blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect();
            if !texts.is_empty() {
                return texts.join("\n");
            }
        }
        if let Some(s) = res.as_str() {
            return s.to_string();
        }
        if !res.is_null() {
            return res.to_string();
        }
    }
    String::new()
}

/// Runs a native Codex turn via `codex app-server --listen stdio://` with
/// `thread/resume`, automatic recovery from stale active-writer locks or deleted
/// rollouts, bidirectional tool approval bridging, live tool events,
/// reverse MCP (`prover mcp`) auto-injection, and streaming deltas.
#[allow(clippy::too_many_arguments)]
pub async fn run_codex_turn(
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    model: &str,
    reasoning_effort: &str,
    policy: &str,
    existing_codex_thread_id: &str,
    prompt_text: &str,
    fallback_context: &str,
    extra_env: &HashMap<String, String>,
    bin_override: Option<&str>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
) -> Result<TurnOutcome, String> {
    let res = rover_platform::cli_env::resolve_binary("codex", bin_override, false);
    let bin = res
        .path
        .ok_or_else(|| format!("codex CLI not found ({})", res.diagnostic))?;
    let mut cmd = Command::new(&bin);
    cmd.args(["app-server", "--listen", "stdio://"]);
    if let Some(prover_bin) = resolve_prover_binary() {
        cmd.args([
            "-c",
            &format!("mcp_servers.prismrover.command={}", json!(prover_bin)),
            "-c",
            r#"mcp_servers.prismrover.args=["mcp"]"#,
            "-c",
            &format!(
                "mcp_servers.prismrover.env.PRISM_ROVER_THREAD_ID={}",
                json!(thread_id)
            ),
            "-c",
            &format!(
                "mcp_servers.prismrover.env.PRISM_ROVER_WORKTREE_ID={}",
                json!(worktree_id)
            ),
        ]);
        if let Ok(dd) = std::env::var("PRISM_ROVER_DATA_DIR") {
            if !dd.trim().is_empty() {
                cmd.args([
                    "-c",
                    &format!(
                        "mcp_servers.prismrover.env.PRISM_ROVER_DATA_DIR={}",
                        json!(dd)
                    ),
                ]);
            }
        }
    }
    cmd.current_dir(cwd)
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
        )
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn codex app-server: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("codex stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("codex stdout unavailable")?;
    let stderr_task = child.stderr.take().map(spawn_bounded_stderr_collector);
    let mut reader = BufReader::new(stdout);

    let (approval_policy, sandbox) = match normalize_policy(policy) {
        POLICY_AUTO => ("on-request", "workspace-write"),
        POLICY_TURBO => ("never", "danger-full-access"),
        _ => ("untrusted", "workspace-write"),
    };

    // 1. initialize
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": { "name": "prismrover", "version": env!("CARGO_PKG_VERSION") },
                "capabilities": { "experimentalApi": true }
            }
        }),
    )
    .await?;
    let _ = read_rpc_reply(&mut reader, 1).await?;
    send_json_line(&mut stdin, &json!({"jsonrpc":"2.0","method":"initialized"})).await?;

    // 2. thread/resume (if bound) else thread/start
    let mut session_rebuilt = false;
    let mut thread_params = json!({
        "cwd": cwd.to_string_lossy(),
        "sandbox": sandbox,
        "approvalPolicy": approval_policy,
    });
    if !model.is_empty() {
        thread_params["model"] = json!(model);
    }

    let extract_effective_model = |val: &Value| -> Option<String> {
        val.pointer("/model")
            .or_else(|| val.pointer("/thread/model"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };

    let (mut codex_tid, mut effective_model) = if !existing_codex_thread_id.is_empty() {
        let mut res_p = thread_params.clone();
        res_p["threadId"] = json!(existing_codex_thread_id);
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"thread/resume","params":res_p}),
        )
        .await?;
        match read_rpc_reply(&mut reader, 2).await {
            Ok(res) => (
                res.pointer("/thread/id")
                    .and_then(Value::as_str)
                    .unwrap_or(existing_codex_thread_id)
                    .to_string(),
                extract_effective_model(&res),
            ),
            Err(err) if is_codex_active_writer_error(&err) => {
                // Retry once after brief settle in case a just-terminated PTY or prior turn is releasing its lock.
                tokio::time::sleep(std::time::Duration::from_millis(600)).await;
                send_json_line(
                    &mut stdin,
                    &json!({"jsonrpc":"2.0","id":20,"method":"thread/resume","params":res_p}),
                )
                .await?;
                match read_rpc_reply(&mut reader, 20).await {
                    Ok(res) => (
                        res.pointer("/thread/id")
                            .and_then(Value::as_str)
                            .unwrap_or(existing_codex_thread_id)
                            .to_string(),
                        extract_effective_model(&res),
                    ),
                    Err(retry_err)
                        if is_codex_active_writer_error(&retry_err)
                            || is_codex_missing_rollout_error(&retry_err) =>
                    {
                        // External process still holds the writer lock; transparently start a clean
                        // Codex rollout with compact PrismRover context so the user is never bricked.
                        session_rebuilt = true;
                        send_json_line(
                            &mut stdin,
                            &json!({"jsonrpc":"2.0","id":3,"method":"thread/start","params":thread_params}),
                        )
                        .await?;
                        let started = read_rpc_reply(&mut reader, 3).await?;
                        (
                            started
                                .pointer("/thread/id")
                                .and_then(Value::as_str)
                                .unwrap_or_default()
                                .to_string(),
                            extract_effective_model(&started),
                        )
                    }
                    Err(retry_err) => {
                        let _ = child.kill().await;
                        return Err(retry_err);
                    }
                }
            }
            Err(err) if is_codex_missing_rollout_error(&err) => {
                session_rebuilt = true;
                send_json_line(
                    &mut stdin,
                    &json!({"jsonrpc":"2.0","id":3,"method":"thread/start","params":thread_params}),
                )
                .await?;
                let started = read_rpc_reply(&mut reader, 3).await?;
                (
                    started
                        .pointer("/thread/id")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                    extract_effective_model(&started),
                )
            }
            Err(err) => {
                let _ = child.kill().await;
                return Err(err);
            }
        }
    } else {
        send_json_line(
            &mut stdin,
            &json!({"jsonrpc":"2.0","id":2,"method":"thread/start","params":thread_params}),
        )
        .await?;
        let started = read_rpc_reply(&mut reader, 2).await?;
        (
            started
                .pointer("/thread/id")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            extract_effective_model(&started),
        )
    };

    // 3. turn/start (with compact rebuilt context if session was rebuilt)
    let build_turn_params = |tid_arg: &str, rebuilt: bool| -> Value {
        let input_text = if rebuilt && !fallback_context.is_empty() {
            format!("[Session context rebuilt after local rollout reset]\n{fallback_context}\n\nUser request:\n{prompt_text}")
        } else {
            prompt_text.to_string()
        };
        let mut p = json!({
            "threadId": tid_arg,
            "approvalPolicy": approval_policy,
            "sandbox": sandbox,
            "input": [{ "type": "text", "text": input_text }],
        });
        if !reasoning_effort.is_empty() {
            p["effort"] = json!(reasoning_effort);
        }
        p
    };

    let mut turn_req_id: u64 = 4;
    let mut retried_turn_on_lock = false;
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": turn_req_id,
            "method": "turn/start",
            "params": build_turn_params(&codex_tid, session_rebuilt),
        }),
    )
    .await?;

    let mut outcome = TurnOutcome {
        codex_thread_id: Some(codex_tid.clone()),
        effective_model: effective_model.clone(),
        session_rebuilt,
        ..Default::default()
    };
    let mut active_msg_item_id: Option<String> = None;
    let mut needs_paragraph_break = false;
    let mut turn_completed = false;
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        let trimmed = line.trim();
        if let Ok(frame) = serde_json::from_str::<Value>(trimmed) {
            let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
            // Handle RPC error response to `turn/start` (e.g. active writer lock on turn/start).
            if frame.get("id").and_then(Value::as_u64) == Some(turn_req_id) && method.is_empty() {
                if let Some(err) = frame.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("codex turn/start failed")
                        .to_string();
                    if is_codex_active_writer_error(&msg) && !retried_turn_on_lock {
                        retried_turn_on_lock = true;
                        send_json_line(
                            &mut stdin,
                            &json!({"jsonrpc":"2.0","id":5,"method":"thread/start","params":thread_params}),
                        )
                        .await?;
                        let started = read_rpc_reply(&mut reader, 5).await?;
                        codex_tid = started
                            .pointer("/thread/id")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        if let Some(m) = extract_effective_model(&started) {
                            effective_model = Some(m);
                        }
                        outcome.codex_thread_id = Some(codex_tid.clone());
                        outcome.effective_model = effective_model.clone();
                        outcome.session_rebuilt = true;
                        turn_req_id = 6;
                        send_json_line(
                            &mut stdin,
                            &json!({
                                "jsonrpc": "2.0",
                                "id": turn_req_id,
                                "method": "turn/start",
                                "params": build_turn_params(&codex_tid, true),
                            }),
                        )
                        .await?;
                        line.clear();
                        continue;
                    }
                    if let Some(qf) = detect_quota_exhausted(&msg) {
                        outcome.quota_failure = Some(qf);
                        break;
                    }
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return Err(msg);
                }
                line.clear();
                continue;
            }
            // Handle bidirectional Codex server-to-client approval & MCP elicitation requests!
            if let (Some(req_id), false) = (frame.get("id").cloned(), method.is_empty()) {
                let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));
                let is_mcp_elicitation = method.starts_with("mcpServer/elicitation");
                if is_mcp_elicitation {
                    let allowed = if should_auto_accept_codex_mcp_elicitation(&params) {
                        true
                    } else {
                        let server = params
                            .get("serverName")
                            .and_then(Value::as_str)
                            .unwrap_or("mcp");
                        let tool = params
                            .pointer("/_meta/tool_name")
                            .or_else(|| params.get("toolName"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let message = params
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or(method)
                            .to_string();
                        let title = if !tool.is_empty() {
                            format!("MCP · {server}/{tool}")
                        } else {
                            format!("MCP · {server}")
                        };
                        approve(
                            crate::policy::ACTION_MCP_TOOL.to_string(),
                            title,
                            tool.to_string(),
                            String::new(),
                            message,
                        )
                        .await
                        .is_ok()
                    };
                    let result = build_codex_mcp_elicitation_response(&params, allowed);
                    let _ = send_json_line(
                        &mut stdin,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": result
                        }),
                    )
                    .await;
                    line.clear();
                    continue;
                }

                let is_exec = method.contains("command") || method.contains("exec");
                let action_kind = if is_exec { ACTION_SHELL } else { ACTION_FILE_WRITE };
                let command_str = params
                    .get("command")
                    .and_then(|v| {
                        v.as_str().map(str::to_string).or_else(|| {
                            v.as_array().map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                        })
                    })
                    .unwrap_or_default();
                let file_path = params
                    .get("path")
                    .or_else(|| params.get("filePath"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let reason = params
                    .get("reason")
                    .and_then(Value::as_str)
                    .unwrap_or(method)
                    .to_string();
                let title = if !command_str.is_empty() {
                    format!("Codex · {}", command_str.chars().take(60).collect::<String>())
                } else if !file_path.is_empty() {
                    format!("Codex edit · {file_path}")
                } else {
                    format!("Codex approval · {method}")
                };
                let allowed = approve(
                    action_kind.to_string(),
                    title,
                    command_str,
                    file_path,
                    reason,
                )
                .await
                .is_ok();
                let decision = if allowed { "accept" } else { "decline" };
                let _ = send_json_line(
                    &mut stdin,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "decision": decision }
                    }),
                )
                .await;
                line.clear();
                continue;
            }

            if method == "item/agentMessage/delta" {
                let item_id = frame
                    .pointer("/params/itemId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty());
                if let Some(id) = item_id {
                    if active_msg_item_id.as_deref() != Some(id) {
                        if !outcome.assistant_text.is_empty() {
                            needs_paragraph_break = true;
                        }
                        active_msg_item_id = Some(id.to_string());
                    }
                }
                if let Some(delta) = frame.pointer("/params/delta").and_then(Value::as_str) {
                    append_text_segment(
                        &mut outcome.assistant_text,
                        delta,
                        &mut needs_paragraph_break,
                        &on_delta,
                    );
                }
            } else if method == "item/started" {
                if let Some(item) = frame.pointer("/params/item") {
                    let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if kind == "agentMessage" {
                        if let Some(id) = item.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                            if active_msg_item_id.as_deref() != Some(id) {
                                if !outcome.assistant_text.is_empty() {
                                    needs_paragraph_break = true;
                                }
                                active_msg_item_id = Some(id.to_string());
                            }
                        } else if !outcome.assistant_text.is_empty() {
                            needs_paragraph_break = true;
                        }
                    } else if !outcome.assistant_text.is_empty() {
                        needs_paragraph_break = true;
                    }
                }
            } else if method == "item/completed" {
                if let Some(item) = frame.pointer("/params/item") {
                    let kind = item.get("type").and_then(Value::as_str).unwrap_or("");
                    if !outcome.assistant_text.is_empty() {
                        needs_paragraph_break = true;
                    }
                    if matches!(kind, "commandExecution" | "fileChange" | "mcpToolCall") {
                        let tool_name = match kind {
                            "commandExecution" => "exec",
                            "fileChange" => "patch",
                            _ => item.get("tool").and_then(Value::as_str).unwrap_or("mcp"),
                        };
                        let ok = item.get("status").and_then(Value::as_str) != Some("failed");
                        let out = extract_codex_item_output(item);
                        on_tool(tool_name, item, &out, ok);
                    }
                }
            } else if method == "thread/tokenUsage/updated" {
                if let Some(inp) = frame.pointer("/params/tokenUsage/last/inputTokens").and_then(Value::as_i64) {
                    outcome.input_tokens = inp;
                }
                if let Some(cached) = frame.pointer("/params/tokenUsage/last/cachedInputTokens").and_then(Value::as_i64) {
                    outcome.cached_input_tokens = cached;
                }
                if let Some(out) = frame.pointer("/params/tokenUsage/last/outputTokens").and_then(Value::as_i64) {
                    outcome.output_tokens = out;
                }
            } else if method == "turn/completed" {
                turn_completed = true;
                if let Some(err_msg) = frame.pointer("/params/turn/error/message").and_then(Value::as_str) {
                    if let Some(qf) = detect_quota_exhausted(err_msg) {
                        outcome.quota_failure = Some(qf);
                    }
                }
                break;
            }
        }
        line.clear();
    }

    // Handle stdout-EOF-before-exit race (t3code protocol.ts:245): wait briefly for exit
    // status when the turn ended prematurely so crash exit codes & stderr diagnostics surface.
    if !turn_completed && outcome.assistant_text.is_empty() && outcome.quota_failure.is_none() {
        let waited = tokio::time::timeout(std::time::Duration::from_millis(500), child.wait())
            .await
            .ok()
            .and_then(|r| r.ok());
        if waited.is_none() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        let tail = match stderr_task {
            Some(h) => collect_stderr_tail(h).await,
            None => String::new(),
        };
        if let Some(qf) = detect_quota_exhausted(&tail) {
            outcome.quota_failure = Some(qf);
            return Ok(outcome);
        }
        return Err(format_cli_exit_error(
            "codex app-server",
            waited.and_then(|s| s.code()),
            &tail,
        ));
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
    if let Some(h) = stderr_task {
        h.abort();
    }
    Ok(outcome)
}

/// Runs a native Claude Code turn via `claude -p --output-format stream-json --verbose`,
/// preserving `--resume`, auto-injecting `prover mcp` via temporary `0600` `--mcp-config`,
/// routing non-turbo permission prompts to `mcp__prismrover__request_approval`, and streaming tool events!
#[allow(clippy::too_many_arguments)]
pub async fn run_claude_turn(
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    model: &str,
    policy: &str,
    existing_claude_session_id: &str,
    prompt_text: &str,
    extra_env: &HashMap<String, String>,
    bin_override: Option<&str>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
) -> Result<TurnOutcome, String> {
    let res = rover_platform::cli_env::resolve_binary("claude", bin_override, false);
    let bin = res
        .path
        .ok_or_else(|| format!("claude CLI not found ({})", res.diagnostic))?;
    let mut args = vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
    ];
    if !existing_claude_session_id.is_empty() {
        args.push("--resume".to_string());
        args.push(existing_claude_session_id.to_string());
    }
    if !model.is_empty() {
        args.push("--model".to_string());
        args.push(model.to_string());
    }

    // Write temporary private MCP config injecting `prover mcp` if binary is present.
    let mut _mcp_tmp: Option<tempfile::TempDir> = None;
    let prover_bin = resolve_prover_binary();
    if let Some(ref pbin) = prover_bin {
        if let Ok(td) = tempfile::tempdir() {
            let cfg_path = td.path().join("mcp-config.json");
            let mut mcp_env = serde_json::Map::new();
            mcp_env.insert("PRISM_ROVER_THREAD_ID".into(), json!(thread_id));
            mcp_env.insert("PRISM_ROVER_WORKTREE_ID".into(), json!(worktree_id));
            if let Ok(dd) = std::env::var("PRISM_ROVER_DATA_DIR") {
                if !dd.trim().is_empty() {
                    mcp_env.insert("PRISM_ROVER_DATA_DIR".into(), json!(dd));
                }
            }
            let mcp_json = json!({
                "mcpServers": {
                    "prismrover": {
                        "command": pbin,
                        "args": ["mcp"],
                        "env": Value::Object(mcp_env)
                    }
                }
            });
            if rover_crypto::atomic::replace_private(
                &cfg_path,
                serde_json::to_string_pretty(&mcp_json)
                    .unwrap_or_default()
                    .as_bytes(),
            )
            .is_ok()
            {
                args.push("--mcp-config".to_string());
                args.push(cfg_path.to_string_lossy().into_owned());
                _mcp_tmp = Some(td);
            }
        }
    }

    match normalize_policy(policy) {
        POLICY_TURBO => {
            args.push("--dangerously-skip-permissions".to_string());
        }
        POLICY_AUTO => {
            args.push("--permission-mode".to_string());
            args.push("acceptEdits".to_string());
            if _mcp_tmp.is_some() {
                args.push("--permission-prompt-tool".to_string());
                args.push("mcp__prismrover__request_approval".to_string());
            }
        }
        _ => {
            args.push("--permission-mode".to_string());
            args.push("default".to_string());
            if _mcp_tmp.is_some() {
                args.push("--permission-prompt-tool".to_string());
                args.push("mcp__prismrover__request_approval".to_string());
            }
        }
    }
    args.push("--".to_string());
    args.push(prompt_text.to_string());

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .current_dir(cwd)
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
        )
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }

    let mut child = cmd.spawn().map_err(|e| format!("spawn claude: {e}"))?;
    let stdout = child.stdout.take().ok_or("claude stdout unavailable")?;
    let stderr_task = child.stderr.take().map(spawn_bounded_stderr_collector);
    let mut reader = BufReader::new(stdout);
    let mut outcome = TurnOutcome::default();
    let mut pending_tools: HashMap<String, (String, Value)> = HashMap::new();
    let mut needs_paragraph_break = false;
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
            if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                if !sid.is_empty() {
                    outcome.claude_session_id = Some(sid.to_string());
                }
            }
            if outcome.effective_model.is_none() {
                if let Some(m) = val
                    .get("model")
                    .or_else(|| val.pointer("/message/model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    outcome.effective_model = Some(m.to_string());
                }
            }
            match val.get("type").and_then(Value::as_str).unwrap_or("") {
                "assistant" => {
                    if !outcome.assistant_text.is_empty() {
                        needs_paragraph_break = true;
                    }
                    if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            match block.get("type").and_then(Value::as_str).unwrap_or("") {
                                "text" => {
                                    if let Some(t) = block.get("text").and_then(Value::as_str) {
                                        append_text_segment(
                                            &mut outcome.assistant_text,
                                            t,
                                            &mut needs_paragraph_break,
                                            &on_delta,
                                        );
                                    }
                                }
                                "tool_use" => {
                                    if !outcome.assistant_text.is_empty() {
                                        needs_paragraph_break = true;
                                    }
                                    let id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                                    let name = block.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
                                    let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                                    pending_tools.insert(id, (name, input));
                                }
                                _ => {}
                            }
                        }
                    }
                }
                "user" => {
                    if !outcome.assistant_text.is_empty() {
                        needs_paragraph_break = true;
                    }
                    if let Some(arr) = val.pointer("/message/content").and_then(Value::as_array) {
                        for block in arr {
                            if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                                let tid = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
                                let ok = block.get("is_error").and_then(Value::as_bool) != Some(true);
                                let out = block
                                    .get("content")
                                    .and_then(|c| {
                                        c.as_str()
                                            .map(str::to_string)
                                            .or_else(|| serde_json::to_string(c).ok())
                                    })
                                    .unwrap_or_default();
                                if let Some((name, input)) = pending_tools.remove(tid) {
                                    on_tool(&name, &input, &out, ok);
                                }
                            }
                        }
                    }
                }
                "result" => {
                    if let Some(res_txt) = val.get("result").and_then(Value::as_str) {
                        if let Some(qf) = detect_quota_exhausted(res_txt) {
                            outcome.quota_failure = Some(qf);
                        }
                        if outcome.assistant_text.is_empty() && !res_txt.is_empty() {
                            on_delta(res_txt);
                            outcome.assistant_text.push_str(res_txt);
                        }
                    }
                    outcome.input_tokens = val
                        .pointer("/usage/input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.input_tokens);
                    outcome.cached_input_tokens = val
                        .pointer("/usage/cache_read_input_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.cached_input_tokens);
                    outcome.output_tokens = val
                        .pointer("/usage/output_tokens")
                        .and_then(Value::as_i64)
                        .unwrap_or(outcome.output_tokens);
                }
                _ => {}
            }
        }
        line.clear();
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let stderr_tail = match stderr_task {
        Some(h) => collect_stderr_tail(h).await,
        None => String::new(),
    };
    if !status.success() && outcome.assistant_text.is_empty() {
        if let Some(qf) = detect_quota_exhausted(&stderr_tail) {
            outcome.quota_failure = Some(qf);
            return Ok(outcome);
        }
        return Err(format_cli_exit_error("claude", status.code(), &stderr_tail));
    }
    Ok(outcome)
}

/// Runs any standard ACP (Agent Client Protocol, JSON-RPC 2.0 over stdio) agent
/// such as OpenCode, Pi, Cursor CLI, Gemini CLI, or user-configured custom ACP binaries.
#[allow(clippy::too_many_arguments)]
pub async fn run_acp_turn(
    command: &str,
    extra_args: &[String],
    cwd: &Path,
    thread_id: &str,
    worktree_id: &str,
    prompt_text: &str,
    extra_env: &HashMap<String, String>,
    bin_override: Option<&str>,
    on_delta: EmitDeltaFn,
    on_tool: EmitToolFn,
    approve: ApprovalGateFn,
) -> Result<TurnOutcome, String> {
    let res = rover_platform::cli_env::resolve_binary(command, bin_override, false);
    let bin = res
        .path
        .ok_or_else(|| format!("ACP CLI '{command}' not found ({})", res.diagnostic))?;
    let mut cmd = Command::new(&bin);
    cmd.args(extra_args)
        .current_dir(cwd)
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
        )
        .env("PRISM_ROVER_THREAD_ID", thread_id)
        .env("PRISM_ROVER_WORKTREE_ID", worktree_id)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().map_err(|e| format!("spawn ACP {command}: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("ACP stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("ACP stdout unavailable")?;
    let stderr_task = child.stderr.take().map(spawn_bounded_stderr_collector);
    let mut reader = BufReader::new(stdout);

    // 1. ACP initialize
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": true } },
                "clientInfo": { "name": "prismrover", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
    )
    .await?;
    let _ = read_rpc_reply(&mut reader, 1).await?;

    // 2. ACP session/new with reverse MCP server (`prover mcp`) injected
    let mut mcp_servers = Vec::new();
    if let Some(prover_bin) = resolve_prover_binary() {
        let mut env_arr = vec![
            json!({ "name": "PRISM_ROVER_THREAD_ID", "value": thread_id }),
            json!({ "name": "PRISM_ROVER_WORKTREE_ID", "value": worktree_id }),
        ];
        if let Ok(dd) = std::env::var("PRISM_ROVER_DATA_DIR") {
            if !dd.trim().is_empty() {
                env_arr.push(json!({ "name": "PRISM_ROVER_DATA_DIR", "value": dd }));
            }
        }
        mcp_servers.push(json!({
            "name": "prismrover",
            "command": prover_bin,
            "args": ["mcp"],
            "env": env_arr
        }));
    }
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": {
                "cwd": cwd.to_string_lossy(),
                "mcpServers": mcp_servers,
            }
        }),
    )
    .await?;
    let sess = read_rpc_reply(&mut reader, 2).await?;
    let session_id = sess
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("default")
        .to_string();

    // 3. ACP session/prompt
    send_json_line(
        &mut stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "session/prompt",
            "params": {
                "sessionId": session_id,
                "prompt": [{ "type": "text", "text": prompt_text }],
            }
        }),
    )
    .await?;

    let mut outcome = TurnOutcome::default();
    let mut needs_paragraph_break = false;
    let mut prompt_completed = false;
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        let trimmed = line.trim();
        if let Ok(frame) = serde_json::from_str::<Value>(trimmed) {
            if frame.get("id").and_then(Value::as_u64) == Some(3) {
                prompt_completed = true;
                if let Some(err) = frame.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ACP prompt error");
                    if let Some(qf) = detect_quota_exhausted(msg) {
                        outcome.quota_failure = Some(qf);
                    } else {
                        let _ = child.kill().await;
                        return Err(msg.to_string());
                    }
                }
                break;
            }
            let method = frame.get("method").and_then(Value::as_str).unwrap_or("");
            if method == "session/request_permission" {
                let req_id = frame.get("id").cloned().unwrap_or(Value::Null);
                let title = frame
                    .pointer("/params/toolCall/title")
                    .and_then(Value::as_str)
                    .unwrap_or("ACP tool permission")
                    .to_string();
                let kind = frame
                    .pointer("/params/toolCall/kind")
                    .and_then(Value::as_str)
                    .unwrap_or("other");
                let action_kind = if kind == "execute" {
                    ACTION_SHELL
                } else if kind == "edit" {
                    ACTION_FILE_WRITE
                } else {
                    crate::policy::ACTION_MCP_TOOL
                };
                let allowed = approve(
                    action_kind.to_string(),
                    title.clone(),
                    String::new(),
                    String::new(),
                    title,
                )
                .await
                .is_ok();
                let option_id = if allowed { "allow_once" } else { "reject_once" };
                let _ = send_json_line(
                    &mut stdin,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "outcome": { "outcome": "selected", "optionId": option_id } }
                    }),
                )
                .await;
            } else if method == "session/update" {
                if let Some(upd) = frame.pointer("/params/update") {
                    let kind = upd
                        .get("sessionUpdate")
                        .or_else(|| upd.get("type"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    match kind {
                        "agent_message_chunk" => {
                            if let Some(txt) = upd
                                .pointer("/content/text")
                                .or_else(|| upd.get("text"))
                                .and_then(Value::as_str)
                            {
                                append_text_segment(
                                    &mut outcome.assistant_text,
                                    txt,
                                    &mut needs_paragraph_break,
                                    &on_delta,
                                );
                            }
                        }
                        "tool_call" | "tool_call_update" => {
                            if !outcome.assistant_text.is_empty() {
                                needs_paragraph_break = true;
                            }
                            let name = upd
                                .get("title")
                                .or_else(|| upd.get("toolName"))
                                .and_then(Value::as_str)
                                .unwrap_or("acp_tool");
                            let status = upd.get("status").and_then(Value::as_str).unwrap_or("completed");
                            if status == "completed" || status == "failed" {
                                let out = upd
                                    .get("output")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                on_tool(name, upd, out, status != "failed");
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        line.clear();
    }

    if !prompt_completed && outcome.assistant_text.is_empty() && outcome.quota_failure.is_none() {
        let waited = tokio::time::timeout(std::time::Duration::from_millis(500), child.wait())
            .await
            .ok()
            .and_then(|r| r.ok());
        if waited.is_none() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        let tail = match stderr_task {
            Some(h) => collect_stderr_tail(h).await,
            None => String::new(),
        };
        if let Some(qf) = detect_quota_exhausted(&tail) {
            outcome.quota_failure = Some(qf);
            return Ok(outcome);
        }
        return Err(format_cli_exit_error(
            command,
            waited.and_then(|s| s.code()),
            &tail,
        ));
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
    if let Some(h) = stderr_task {
        h.abort();
    }
    Ok(outcome)
}

async fn send_json_line(stdin: &mut tokio::process::ChildStdin, val: &Value) -> Result<(), String> {
    let mut s = serde_json::to_string(val).map_err(|e| e.to_string())?;
    s.push('\n');
    stdin.write_all(s.as_bytes()).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

async fn read_rpc_reply(
    reader: &mut BufReader<tokio::process::ChildStdout>,
    expected_id: u64,
) -> Result<Value, String> {
    let mut line = String::new();
    while reader.read_line(&mut line).await.unwrap_or(0) > 0 {
        if let Ok(val) = serde_json::from_str::<Value>(line.trim()) {
            if val.get("id").and_then(Value::as_u64) == Some(expected_id) {
                if let Some(err) = val.get("error") {
                    let msg = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("rpc error");
                    return Err(msg.to_string());
                }
                return Ok(val.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        line.clear();
    }
    Err("process closed before replying".into())
}

pub fn find_in_path(bin: &str) -> Option<String> {
    rover_platform::cli_env::resolve_binary(bin, None, false).path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn rejects_truncated_stream_and_malformed_tool_arguments() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for (body,expected) in [
            ("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n", "incomplete SSE response"),
            ("data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"function\":{\"name\":\"write_file\",\"arguments\":\"{\"}}]}}]}\n\ndata: [DONE]\n\n","invalid streamed tool arguments"),
        ] {
            let socket=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base=format!("http://{}",socket.local_addr().unwrap());
            let responder=tokio::spawn(async move {
                let (mut client,_)=socket.accept().await.unwrap();
                let mut input=Vec::new();
                let mut buf=[0u8;4096];
                loop {
                    let n=client.read(&mut buf).await.unwrap();
                    assert!(n>0 && input.len()<1024*1024);
                    input.extend_from_slice(&buf[..n]);
                    if let Some(start)=input.windows(4).position(|w|w==b"\r\n\r\n"){
                        if serde_json::from_slice::<Value>(&input[start+4..]).is_ok(){break;}
                    }
                }
                client.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            });
            let profile=serde_json::from_value(json!({"id":"fake","name":"test","baseUrl":base,"protocol":"openai_compat","model":"test","createdAt":"","updatedAt":""})).unwrap();
            let http=reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(5)).build().unwrap();
            let result=call_openai_compat(&http,&profile,"",&[],None).await;
            assert_eq!(result.err().as_deref(),Some(expected));
            responder.await.unwrap();
        }
    }

    #[test]
    fn parses_codex_config_toml_active_model_and_effort() {
        let raw = r#"
# user config
model = "gpt-6.3-astra"
model_reasoning_effort = "medium"

[profiles.fast]
model = "gpt-6-luna"

[notice.model_migrations]
"gpt-5.3-codex" = "gpt-5.4"
"#;
        let parsed = parse_codex_config_toml(raw);
        assert_eq!(parsed.model.as_deref(), Some("gpt-6.3-astra"));
        assert_eq!(parsed.reasoning_effort.as_deref(), Some("medium"));
        assert!(parsed.extra_models.contains(&"gpt-6-luna".to_string()));
        assert!(parsed.extra_models.contains(&"gpt-5.4".to_string()));
    }

    #[test]
    fn strips_jsonc_comments_and_trailing_commas() {
        let raw = r#"{
          // comment
          "provider": {
            "nvidia": {
              "models": {
                "z-ai/glm4.7": { "name": "GLM-4.7" },
              },
            }
          }
        }"#;
        let cleaned = strip_jsonc(raw);
        let parsed: Value = serde_json::from_str(&cleaned).expect("valid json after jsonc strip");
        assert_eq!(
            parsed.pointer("/provider/nvidia/models/z-ai~1glm4.7/name").and_then(Value::as_str),
            Some("GLM-4.7")
        );
    }

    #[test]
    fn detects_codex_active_writer_error() {
        assert!(is_codex_active_writer_error(
            "thread 01a2971e-075b-71b1-8eb2-b60806226fd0 already has an active writer"
        ));
        assert!(!is_codex_active_writer_error("rate limit exceeded"));
    }

    #[test]
    fn parses_openai_anthropic_gemini_and_ollama_model_payloads() {
        let openai = json!({
            "data": [
                { "id": "deepseek-chat" },
                { "id": "deepseek-reasoner" },
                { "id": "deepseek-chat" }
            ]
        });
        assert_eq!(
            parse_endpoint_models_payload("openai_compat", &openai),
            vec!["deepseek-chat", "deepseek-reasoner"]
        );

        let ollama = json!({
            "models": [
                { "name": "qwen2.5-coder:32b" },
                { "model": "llama3.3:70b" }
            ]
        });
        assert_eq!(
            parse_endpoint_models_payload("openai_compat", &ollama),
            vec!["qwen2.5-coder:32b", "llama3.3:70b"]
        );

        let gemini = json!({
            "models": [
                { "name": "models/gemini-2.5-pro" },
                { "name": "models/gemini-2.5-flash" }
            ]
        });
        assert_eq!(
            parse_endpoint_models_payload(API_PROTOCOL_GEMINI, &gemini),
            vec!["gemini-2.5-pro", "gemini-2.5-flash"]
        );
    }

    #[test]
    fn profile_store_requires_name_but_allows_optional_model_and_skips_empty_fallback_rows() {
        let td = tempfile::tempdir().unwrap();
        let store = ProfileStore::open(Some(td.path())).unwrap();

        // Empty name must be rejected.
        let bad = store.upsert(crate::UpsertProfileInput {
            name: "   ".into(),
            protocol: "openai_compat".into(),
            base_url: "https://api.deepseek.com".into(),
            model: "deepseek-chat".into(),
            ..Default::default()
        });
        assert!(bad.is_err());

        // Non-empty name with empty model must succeed.
        let ok = store
            .upsert(crate::UpsertProfileInput {
                name: "DeepSeek".into(),
                protocol: "openai_compat".into(),
                base_url: "https://api.deepseek.com".into(),
                model: "".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(ok.name, "DeepSeek");
        assert!(ok.model.is_empty());

        // Fallback model list must NOT emit an empty `id: ""` row.
        let rows = fallback_provider_models("api", &store, &[]);
        assert!(rows.is_empty());
    }

    #[test]
    fn codex_mcp_elicitation_formats_accept_and_auto_allows_prismrover_tools() {
        let req = json!({
            "mode": "form",
            "serverName": "prismrover",
            "message": "Allow prismrover to run rover_workbench_overview?",
            "_meta": {
                "codex_approval_kind": "mcp_tool_call",
                "tool_name": "rover_workbench_overview"
            },
            "requestedSchema": {
                "type": "object",
                "properties": {
                    "approval": {
                        "type": "string",
                        "oneOf": [
                            { "const": "once", "title": "Allow once" },
                            { "const": "decline", "title": "Decline" }
                        ]
                    }
                },
                "required": ["approval"]
            }
        });
        assert!(should_auto_accept_codex_mcp_elicitation(&req));
        assert_eq!(
            build_codex_mcp_elicitation_response(&req, true),
            json!({ "action": "accept", "content": { "approval": "once" } })
        );
        assert_eq!(
            build_codex_mcp_elicitation_response(&req, false),
            json!({ "action": "decline" })
        );

        let third_party = json!({
            "mode": "form",
            "serverName": "github",
            "_meta": { "tool_name": "delete_repo" },
            "requestedSchema": { "type": "object", "properties": {} }
        });
        assert!(!should_auto_accept_codex_mcp_elicitation(&third_party));
    }

    #[test]
    fn multi_segment_text_inserts_blank_line_before_headings() {
        let mut buf = String::new();
        let mut needs_break = false;
        let streamed = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let s_clone = streamed.clone();
        let on_delta: EmitDeltaFn = std::sync::Arc::new(move |chunk: &str| {
            s_clone.lock().unwrap().push_str(chunk);
        });

        append_text_segment(
            &mut buf,
            "我会先查看项目说明和目录结构，再沿着插件入口梳理主要流程与测试覆盖。",
            &mut needs_break,
            &on_delta,
        );
        // Simulate tool call / new agentMessage boundary.
        needs_break = true;
        append_text_segment(&mut buf, "## 项目概览\n\n内容", &mut needs_break, &on_delta);

        assert_eq!(
            buf,
            "我会先查看项目说明和目录结构，再沿着插件入口梳理主要流程与测试覆盖。\n\n## 项目概览\n\n内容"
        );
        assert_eq!(*streamed.lock().unwrap(), buf);
    }

    #[test]
    fn extracts_codex_mcp_tool_error_and_result_text() {
        let failed = json!({
            "type": "mcpToolCall",
            "tool": "rover_workbench_overview",
            "status": "failed",
            "error": { "message": "tool call rejected" }
        });
        assert_eq!(extract_codex_item_output(&failed), "tool call rejected");

        let ok = json!({
            "type": "mcpToolCall",
            "tool": "rover_workbench_overview",
            "status": "completed",
            "result": { "content": [{ "type": "text", "text": "{\"repos\":2}" }] }
        });
        assert_eq!(extract_codex_item_output(&ok), "{\"repos\":2}");
    }

    #[test]
    fn formats_cli_exit_error_with_stderr_tail_cap() {
        let stderr = "line1\nline2\nline3\nline4\nline5\nline6\nline7\nError: invalid auth token";
        let msg = format_cli_exit_error("codex app-server", Some(1), stderr);
        assert!(msg.contains("codex app-server exited with status 1"));
        assert!(msg.contains("Error: invalid auth token"));
        assert!(!msg.contains("line1"));

        let empty = format_cli_exit_error("claude", None, "   ");
        assert_eq!(empty, "claude terminated unexpectedly");
    }
}
