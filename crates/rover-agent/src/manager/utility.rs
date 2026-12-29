//! Bound destinations for lightweight model calls. The chat, compaction,
//! prediction and title settings have independent data-sharing decisions.
use super::*;

impl ResolvedUtilityTarget {
    pub(super) fn identity(&self) -> String {
        match self {
            Self::Local => "local".into(),
            Self::Api {
                profile,
                model_override,
            } => rover_store::canonical_json_digest(&json!([
                "api",
                profile.id,
                profile.updated_at,
                profile.protocol,
                profile.model,
                model_override
            ])),
            Self::Cli {
                provider,
                model,
                overrides,
            } => rover_store::canonical_json_digest(&json!([
                "cli",
                provider,
                model,
                overrides.get(provider)
            ])),
        }
    }
}

impl AgentManager {
    pub(super) fn resolve_utility_target(&self, purpose: UtilityPurpose) -> ResolvedUtilityTarget {
        let cfg = self
            .cfg
            .lock()
            .expect("cfg lock")
            .telemetry
            .utility_model
            .clone();
        let ov = match purpose {
            UtilityPurpose::Title => cfg.title_override.as_ref(),
            UtilityPurpose::Prediction => cfg.prediction_override.as_ref(),
        };
        let (mode, provider, id, model) = match ov {
            Some(target) => (
                &target.mode,
                &target.provider,
                &target.profile_id,
                &target.model,
            ),
            None => (&cfg.mode, &cfg.provider, &cfg.profile_id, &cfg.model),
        };
        let model = (!model.trim().is_empty()).then(|| model.trim().to_owned());
        match mode.trim() {
            "api" if !id.trim().is_empty() => {
                self.profiles
                    .get_raw(id.trim())
                    .map_or(ResolvedUtilityTarget::Local, |profile| {
                        ResolvedUtilityTarget::Api {
                            profile: Box::new(profile),
                            model_override: model,
                        }
                    })
            }
            "cli" if matches!(provider.trim(), "claude_code" | "claude" | "codex") => {
                let name = if provider.trim() == "claude" {
                    "claude_code"
                } else {
                    provider.trim()
                };
                ResolvedUtilityTarget::Cli {
                    provider: name.into(),
                    model,
                    overrides: self.list_cli_overrides(),
                }
            }
            _ => ResolvedUtilityTarget::Local,
        }
    }

    pub(super) fn utility_within_budget(&self, target: &ResolvedUtilityTarget) -> bool {
        let key = match target {
            ResolvedUtilityTarget::Local => return true,
            ResolvedUtilityTarget::Api { profile, .. } => format!("profile:{}", profile.id),
            ResolvedUtilityTarget::Cli { provider, .. } => format!("cli:{provider}"),
        };
        self.utility_key_available(&key)
    }

    pub(super) fn utility_key_available(&self, key: &str) -> bool {
        let cfg = self.cfg.lock().expect("cfg lock").telemetry.clone();
        if self.rate_limits.is_target_cooled_down(key) {
            return false;
        }
        !cfg.pause_on_budget_exceeded || !check_daily_budget_exceeded(&self.store, cfg.daily_budget_usd)
    }

    pub(super) fn compaction_target(&self) -> Option<StoredApiProfile> {
        let id = self
            .cfg
            .lock()
            .expect("cfg lock")
            .telemetry
            .compaction_profile_id
            .clone();
        if id.is_empty() {
            return None;
        }
        self.profiles.get_raw(&id)
    }
}
