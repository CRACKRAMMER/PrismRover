//! Opt-in Isolated Environments & 100% Passive Rate-Limit Guard
//! (safe adaptation of Orca's rate-limit & managed-homes concepts).
//!
//! Strict anti-abuse & privacy guarantees:
//! - `managed_envs_enabled` defaults to **false** (OFF). When OFF, PrismRover NEVER
//!   injects `CLAUDE_CONFIG_DIR` or `CODEX_HOME` and behaves identically to stock CLI.
//! - **ZERO private OAuth usage endpoint polling** (never calls `/api/oauth/usage` or
//!   `chatgpt.com/backend-api/`).
//! - Rate-limit cooldowns are recorded **strictly passively** from:
//!   1. Standard CLI stream / error outputs (`detect_quota_exhausted` + retry-after parsing)
//!   2. Normal API Profile HTTP response headers (`retry-after`, `x-ratelimit-*`,
//!      `anthropic-ratelimit-*`)
//! - CLI instances NEVER auto-rotate silently; users explicitly click a manual switch.
//! - Optional `api_auto_failover` (also default OFF) applies ONLY to compliant same-protocol
//!   API Profiles.

use crate::context_engine::detect_quota_exhausted;
use crate::profiles::ProfileStore;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use regex::Regex;
use rover_crypto::atomic;
use rover_protocol::ProviderInstance;
use rover_store::{EnvCooldownRecord, Store};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};

const RATE_LIMIT_CONFIG_FILE: &str = "rate_limit_guard.json";

static RETRY_SECS_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:retry[-_\s]*after|try\s+again\s+in|wait|resets?\s+in)\s*[:=]?\s*(\d+)\s*(ms|s|sec|secs|seconds|m|min|mins|minutes|h|hr|hrs|hours)\b")
        .expect("static retry-secs regex")
});

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitGuardConfig {
    /// Default `false`. When false, no isolated CLI config-home overrides are applied.
    #[serde(default)]
    pub managed_envs_enabled: bool,
    /// Default `false`. Applies ONLY to same-protocol API Profiles (never CLI subscriptions).
    #[serde(default)]
    pub api_auto_failover: bool,
    /// Fallback cooldown duration (seconds) when a 429 response omits retry-after.
    #[serde(default = "default_cooldown_secs")]
    pub default_cooldown_secs: u64,
}

fn default_cooldown_secs() -> u64 {
    120
}

impl Default for RateLimitGuardConfig {
    fn default() -> Self {
        Self {
            managed_envs_enabled: false,
            api_auto_failover: false,
            default_cooldown_secs: default_cooldown_secs(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveCooldownView {
    pub target_key: String,
    pub target_kind: String,
    pub provider: String,
    pub cooldown_until: String,
    pub remaining_secs: i64,
    pub active: bool,
    pub remaining_requests: i64,
    pub remaining_tokens: i64,
    pub reason: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RateLimitGuardStatus {
    pub config: RateLimitGuardConfig,
    pub cooldowns: Vec<ActiveCooldownView>,
    pub passive_only: bool,
    #[serde(default)]
    pub cooldowns_available: bool,
    #[serde(default)]
    pub quotas: Vec<crate::observed_quota::QuotaSnapshot>,
}

/// Returns `Some(config_home)` ONLY when `managed_envs_enabled` is explicitly `true`.
/// When OFF, guarantees zero `CLAUDE_CONFIG_DIR` / `CODEX_HOME` injection.
pub fn effective_config_home(managed_envs_enabled: bool, raw_config_home: &str) -> Option<&str> {
    if !managed_envs_enabled {
        return None;
    }
    let trimmed = raw_config_home.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Parses retry duration in seconds from standard HTTP headers or error messages.
pub fn parse_retry_after_secs(text: &str) -> Option<u64> {
    let trimmed = text.trim();
    if let Ok(deadline)=DateTime::parse_from_rfc2822(trimmed){
        return Some((deadline.with_timezone(&Utc)-Utc::now()).num_seconds().saturating_add(1).clamp(5,86_400) as u64);
    }
    if let Ok(secs) = trimmed.parse::<u64>() {
        return Some(secs.clamp(5, 86_400));
    }
    // Support standalone compact durations such as "45s", "2m", "1h" (from QuotaFailure::retry_after).
    let lower = trimmed.to_ascii_lowercase();
    if let Some(milliseconds) = lower.strip_suffix("ms").and_then(|v| v.trim().parse::<u64>().ok()) {
        return Some(milliseconds.div_ceil(1000).clamp(5, 86_400));
    }
    for (suffix, mult) in [
        ("seconds", 1u64),
        ("second", 1),
        ("secs", 1),
        ("sec", 1),
        ("s", 1),
        ("minutes", 60),
        ("minute", 60),
        ("mins", 60),
        ("min", 60),
        ("m", 60),
        ("hours", 3600),
        ("hour", 3600),
        ("hrs", 3600),
        ("hr", 3600),
        ("h", 3600),
    ] {
        if let Some(num_str) = lower.strip_suffix(suffix) {
            if let Ok(num) = num_str.trim().parse::<u64>() {
                return Some(num.saturating_mul(mult).clamp(5, 86_400));
            }
        }
    }
    if let Some(cap) = RETRY_SECS_RE.captures(trimmed) {
        let num: u64 = cap[1].parse().ok()?;
        let unit = cap[2].to_ascii_lowercase();
        if unit == "ms" {
            return Some(num.div_ceil(1000).clamp(5,86_400));
        }
        let mult = if unit.starts_with('h') {
            3600
        } else if unit.starts_with('m') {
            60
        } else {
            1
        };
        return Some(num.saturating_mul(mult).clamp(5, 86_400));
    }
    None
}

pub struct RateLimitGuard {
    store: Arc<Store>,
    config_path: Option<PathBuf>,
    config: RwLock<RateLimitGuardConfig>,
    pub(crate) quotas: crate::observed_quota::QuotaCache,
}

impl RateLimitGuard {
    pub fn open(store: Arc<Store>, data_dir: Option<&Path>) -> Self {
        let config_path = data_dir
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| p.join(RATE_LIMIT_CONFIG_FILE));
        let cfg = config_path
            .as_ref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<RateLimitGuardConfig>(&raw).ok())
            .unwrap_or_default();
        Self {
            store,
            config_path,
            config: RwLock::new(cfg),
            quotas: Default::default(),
        }
    }

    pub fn config(&self) -> RateLimitGuardConfig {
        let mut config=self.config.read().expect("rate limit cfg poisoned").clone();
        config.default_cooldown_secs=config.default_cooldown_secs.clamp(10,3600);
        config
    }

    pub fn set_config(&self, next: RateLimitGuardConfig) -> Result<RateLimitGuardConfig, String> {
        self.update_config(move |current| *current = next)
    }

    /// Serialize patches with persistence. Never enable a policy on a failed save.
    pub fn update_config(
        &self,
        patch: impl FnOnce(&mut RateLimitGuardConfig),
    ) -> Result<RateLimitGuardConfig, String> {
        let mut guard = self.config.write().map_err(|_| "rate limit settings unavailable")?;
        let mut next = guard.clone();
        patch(&mut next);
        next.default_cooldown_secs = next.default_cooldown_secs.clamp(10, 3600);
        if let Some(ref p) = self.config_path {
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let bytes = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
            atomic::replace_private(p, &bytes).map_err(|e| format!("save rate_limit_guard: {e}"))?;
        }
        *guard = next.clone();
        Ok(next)
    }

    /// Passively observes HTTP response headers from a normal API Profile call.
    /// Zero extra requests are ever issued.
    pub fn observe_http_response(
        &self,
        profile_id: &str,
        protocol: &str,
        status_code: u16,
        headers: &HashMap<String, String>,
    ) -> Option<EnvCooldownRecord> {
        let lower: HashMap<String, &str> = headers
            .iter()
            .map(|(k, v)| (k.to_ascii_lowercase(), v.as_str()))
            .collect();
        let rem_req = lower
            .get("x-ratelimit-remaining-requests")
            .or_else(|| lower.get("anthropic-ratelimit-requests-remaining"))
            .and_then(|v| v.trim().parse::<i64>().ok())
            .unwrap_or(-1);
        let rem_tok = lower
            .get("x-ratelimit-remaining-tokens")
            .or_else(|| lower.get("anthropic-ratelimit-tokens-remaining"))
            .and_then(|v| v.trim().parse::<i64>().ok())
            .unwrap_or(-1);

        let retry_secs = lower
            .get("retry-after")
            .and_then(|v| parse_retry_after_secs(v))
            .or_else(|| {
                lower
                    .get("x-ratelimit-reset-requests")
                    .and_then(|v| parse_retry_after_secs(v))
            });

        let hit_limit = status_code == 429 || rem_req == 0 || rem_tok == 0;
        if !hit_limit && rem_req < 0 && rem_tok < 0 {
            return None;
        }

        let cfg = self.config();
        let cooldown_until = if hit_limit {
            let secs = retry_secs.unwrap_or(cfg.default_cooldown_secs);
            (Utc::now() + ChronoDuration::seconds(secs as i64)).to_rfc3339()
        } else {
            String::new()
        };
        let reason = if status_code == 429 {
            format!(
                "HTTP 429 ({})",
                retry_secs
                    .map(|s| format!("retry-after={s}s"))
                    .unwrap_or_else(|| format!("default={}s", cfg.default_cooldown_secs))
            )
        } else if rem_req == 0 || rem_tok == 0 {
            "API rate-limit remaining reached 0".to_string()
        } else {
            "passive header telemetry".to_string()
        };

        let mut rec = EnvCooldownRecord {
            target_key: format!("profile:{profile_id}"),
            target_kind: "api_profile".into(),
            provider: protocol.to_string(),
            cooldown_until,
            remaining_requests: rem_req,
            remaining_tokens: rem_tok,
            reason,
            updated_at: Utc::now().to_rfc3339(),
        };
        let _ = self.store.observe_cooldown(&mut rec);
        Some(rec)
    }

    /// Passively observes CLI stderr/JSON stream errors via `detect_quota_exhausted`.
    pub fn observe_cli_output(
        &self,
        instance_or_provider_key: &str,
        provider: &str,
        text: &str,
    ) -> Option<EnvCooldownRecord> {
        let qf = detect_quota_exhausted(text)?;
        let cfg = self.config();
        let secs = parse_retry_after_secs(text).unwrap_or(cfg.default_cooldown_secs);
        let until = (Utc::now() + ChronoDuration::seconds(secs as i64)).to_rfc3339();
        let mut rec = EnvCooldownRecord {
            target_key: format!("cli:{instance_or_provider_key}"),
            target_kind: "cli_instance".into(),
            provider: provider.to_string(),
            cooldown_until: until,
            remaining_requests: 0,
            remaining_tokens: -1,
            reason: qf.reason,
            updated_at: Utc::now().to_rfc3339(),
        };
        let _ = self.store.observe_cooldown(&mut rec);
        Some(rec)
    }

    pub fn is_target_cooled_down(&self, target_key: &str) -> bool {
        let now = Utc::now();
        match self.store.list_env_cooldowns() {
            Ok(all)=>all.into_iter().any(|c|c.target_key==target_key && is_cooldown_active(&c.cooldown_until,now)),
            Err(_)=>true,
        }
    }

    /// Picks a healthy same-protocol fallback API Profile ONLY if `api_auto_failover == true`.
    /// Never auto-switches CLI subscription accounts.
    pub fn pick_api_failover_profile(
        &self,
        profiles: &ProfileStore,
        failed_profile_id: &str,
    ) -> Option<String> {
        if !self.config().api_auto_failover {
            return None;
        }
        let failed = profiles.get_raw(failed_profile_id)?;
        for cand in profiles.list() {
            if cand.id == failed.id || cand.protocol != failed.protocol || !cand.has_api_key {
                continue;
            }
            let key = format!("profile:{}", cand.id);
            if !self.is_target_cooled_down(&key) {
                return Some(cand.id);
            }
        }
        None
    }

    /// Lists configured non-cooled CLI instances for explicit user-triggered manual switching.
    pub fn manual_cli_alternatives(
        &self,
        instances: &[ProviderInstance],
        current_instance_id: &str,
        driver: &str,
    ) -> Vec<ProviderInstance> {
        if !self.config().managed_envs_enabled {
            return Vec::new();
        }
        instances
            .iter()
            .filter(|i| {
                i.enabled
                    && i.driver == driver
                    && i.id != current_instance_id
                    && !self.is_target_cooled_down(&format!("cli:{}", i.id))
            })
            .cloned()
            .collect()
    }

    pub fn status(&self) -> RateLimitGuardStatus {
        let now = Utc::now();
        let stored=self.store.list_env_cooldowns();
        let cooldowns_available=stored.is_ok();
        let cooldowns = stored.unwrap_or_default()
            .into_iter()
            .map(|c| {
                let rem = remaining_cooldown_secs(&c.cooldown_until, now);
                ActiveCooldownView {
                    target_key: c.target_key,
                    target_kind: c.target_kind,
                    provider: c.provider,
                    cooldown_until: c.cooldown_until,
                    remaining_secs: rem,
                    active: rem > 0,
                    remaining_requests: c.remaining_requests,
                    remaining_tokens: c.remaining_tokens,
                    reason: c.reason,
                    updated_at: c.updated_at,
                }
            })
            .collect();
        RateLimitGuardStatus {
            config: self.config(),
            cooldowns,
            passive_only: true,
            cooldowns_available,
            quotas: self.quotas.list(now),
        }
    }

    pub fn clear_cooldown(&self, target_key: &str) -> Result<bool, String> {
        self.store
            .clear_env_cooldown(target_key)
            .map_err(|e| e.to_string())
    }
}

fn remaining_cooldown_secs(until_rfc3339: &str, now: DateTime<Utc>) -> i64 {
    if until_rfc3339.trim().is_empty() {
        return 0;
    }
    let Ok(until) = DateTime::parse_from_rfc3339(until_rfc3339) else {
        return 0;
    };
    let remaining=until.with_timezone(&Utc)-now;
    remaining.num_seconds().max(0)+i64::from(remaining>chrono::Duration::zero()&&remaining.subsec_nanos()>0)
}

fn is_cooldown_active(until_rfc3339: &str, now: DateTime<Utc>) -> bool {
    remaining_cooldown_secs(until_rfc3339, now) > 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_commit_does_not_expose_unsaved_settings() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("not-a-directory");
        std::fs::write(&root, b"fixture").unwrap();
        let guard = RateLimitGuard::open(Arc::new(Store::open_in_memory().unwrap()), Some(&root));
        assert!(guard.update_config(|cfg| cfg.managed_envs_enabled = true).is_err());
        assert!(!guard.config().managed_envs_enabled);
    }

    #[test]
    fn fractional_cooldown_does_not_release_actions_early(){
        let now=Utc::now();
        for (millis,seconds) in [(-1,0),(0,0),(1,1),(1000,1),(1001,2)] {
            let deadline=(now+chrono::Duration::milliseconds(millis)).to_rfc3339();
            assert_eq!(remaining_cooldown_secs(&deadline,now),seconds);
        }
        let guard=RateLimitGuard::open(Arc::new(Store::open_in_memory().unwrap()),None);
        assert!(guard.status().cooldowns_available);
    }

    #[test]
    fn quota_classification_never_persists_raw_diagnostics_or_mistakes_ms_for_minutes() {
        let text = "status=429 /usr/private/path secret_value retry-after: 9251ms";
        let signal = detect_quota_exhausted(text).expect("quota");
        assert_eq!(signal.retry_after, "10s");
        assert_eq!(signal.reason, "HTTP 429: rate limit reached (retry-after: 10s)");
        assert_eq!(parse_retry_after_secs(&signal.reason), Some(10));
        assert_eq!(parse_retry_after_secs(text), Some(10));
        assert_eq!(detect_quota_exhausted("rate limited, try again in 3 minutes").expect("quota").retry_after, "180s");
    }
    use crate::profiles::{UpsertProfileInput, API_PROTOCOL_OPENAI_COMPAT};
    use tempfile::tempdir;

    #[test]
    fn overlapping_headers_never_clear_the_later_deadline_and_retry_backs_off(){
        let db=Arc::new(Store::open_in_memory().unwrap());
        let guard=RateLimitGuard::open(db.clone(),None);
        let report=|seconds:&str|guard.observe_http_response("test","api",429,
                &HashMap::from([("Retry-After".into(),seconds.into())])).unwrap();
        let initial=report("120");
        let late=guard.observe_http_response("test","api",200,
            &HashMap::from([("x-ratelimit-remaining-tokens".into(),"50".into())])).unwrap();
        assert_eq!(initial.cooldown_until,late.cooldown_until);
        let next=report("5");
        assert!(remaining_cooldown_secs(&next.cooldown_until,Utc::now())>=230);
        let server=report("3600");
        assert!(remaining_cooldown_secs(&server.cooldown_until,Utc::now())>=3598);
        assert!(RateLimitGuard::open(db,None).is_target_cooled_down("profile:test"));
        let http=(Utc::now()+chrono::Duration::seconds(300)).to_rfc2822();
        assert!(matches!(parse_retry_after_secs(&http), Some(299..=301)));
    }

    #[test]
    fn defaults_off_passively_tracks_headers_and_only_auto_failovers_api_profiles() {
        let dir = tempdir().unwrap();
        let store = Arc::new(Store::open_in_memory().unwrap());
        let guard = RateLimitGuard::open(store, Some(dir.path()));

        // Default OFF guarantees zero config-home injection.
        let cfg = guard.config();
        assert!(!cfg.managed_envs_enabled);
        assert!(!cfg.api_auto_failover);
        assert_eq!(effective_config_home(cfg.managed_envs_enabled, "/tmp/alt"), None);
        assert_eq!(effective_config_home(true, "/tmp/alt"), Some("/tmp/alt"));

        // Passive HTTP 429 observation records cooldown from retry-after header.
        let mut hdrs = HashMap::new();
        hdrs.insert("Retry-After".into(), "45".into());
        hdrs.insert("x-ratelimit-remaining-requests".into(), "0".into());
        let rec = guard
            .observe_http_response("prof_a", API_PROTOCOL_OPENAI_COMPAT, 429, &hdrs)
            .unwrap();
        assert_eq!(rec.target_key, "profile:prof_a");
        assert!(guard.is_target_cooled_down("profile:prof_a"));

        // Passive CLI 429 error observation records cooldown without active probing.
        let cli_rec = guard
            .observe_cli_output(
                "inst_codex_1",
                "codex",
                "HTTP 429 rate limit exceeded, try again in 3 minutes",
            )
            .unwrap();
        assert_eq!(cli_rec.target_key, "cli:inst_codex_1");
        assert!(guard.is_target_cooled_down("cli:inst_codex_1"));

        // API failover stays disabled until explicitly opted in.
        let profiles = ProfileStore::open(None).unwrap();
        let p_a = profiles
            .upsert(UpsertProfileInput {
                id: "prof_a".into(),
                name: "Primary".into(),
                protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
                api_key: Some("sk-primary-123456".into()),
                ..Default::default()
            })
            .unwrap();
        let p_b = profiles
            .upsert(UpsertProfileInput {
                id: "prof_b".into(),
                name: "Backup".into(),
                protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
                api_key: Some("sk-backup-654321".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(guard.pick_api_failover_profile(&profiles, &p_a.id), None);

        guard
            .set_config(RateLimitGuardConfig {
                managed_envs_enabled: false,
                api_auto_failover: true,
                default_cooldown_secs: 90,
            })
            .unwrap();
        assert_eq!(
            guard.pick_api_failover_profile(&profiles, &p_a.id).as_deref(),
            Some(p_b.id.as_str())
        );

        assert!(guard.clear_cooldown("profile:prof_a").unwrap());
        assert!(!guard.is_target_cooled_down("profile:prof_a"));
    }
}
