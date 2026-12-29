//! Resolve catalog selections against the host's live registry, including legacy
//! implicit IDs. A named instance is an execution boundary, never a preference.
use super::*;
use crate::{
    instances::{API_INSTANCE_PREFIX, DEFAULT_CLI_INSTANCE_PREFIX},
    profiles::{API_PROTOCOL_ANTHROPIC, API_PROTOCOL_OPENAI_COMPAT},
};

type RuntimeMaps = (HashMap<String, String>, HashMap<String, String>);

impl AgentManager {
    /// Resolve defaults while the caller still owns the source checkout, before
    /// creating isolated copies. Creating the real thread validates the binding again.
    pub fn prepare_candidate(
        &self, mut opts: CreateThreadOptions, subject: &str,
    ) -> AgentResult<(CreateThreadOptions, Value)> {
        if opts.provider.trim().is_empty() || opts.provider=="shell" {
            return Err(AgentError::InvalidParams("Choose an assistant for every candidate".into()));
        }
        let th = self.prepare_thread(opts.clone())?;
        let pin = self.batch_receiver(&th, subject)?;
        opts.provider=th.provider;
        opts.profile_id=th.profile_id;
        opts.model=th.model;
        opts.instance_id=th.instance_id;
        Ok((opts, pin))
    }

    pub(super) fn checked_instance(
        &self,
        provider: &str,
        id: &str,
        profile: &str,
    ) -> AgentResult<Option<ProviderInstance>> {
        if rover_platform::adapter_guard::retired_driver(provider) {
            return Err(AgentError::InvalidParams(
                "this assistant adapter is disabled".into(),
            ));
        }
        // A disabled backing profile also disables named aliases and CLI
        // passthrough. The same check applies when the user supplies only an ID.
        if !profile.is_empty() {
            self.require_profile_enabled(profile)?;
        }
        if !matches!(provider, "api" | "cursor") && !BUILTIN_CLI_OVERRIDE_IDS.contains(&provider) {
            if let Some(custom) = self
                .list_custom_providers()
                .iter()
                .find(|c| c.id == provider)
            {
                custom.validate().map_err(AgentError::InvalidParams)?;
            }
        }
        let key = if !id.is_empty() {
            id.to_string()
        } else if provider != "api" {
            format!("{DEFAULT_CLI_INSTANCE_PREFIX}{provider}")
        } else if !profile.is_empty() {
            format!("{API_INSTANCE_PREFIX}{profile}")
        } else {
            return Ok(None);
        };
        let inst = match self.store.get_provider_instance(&key) {
            Ok(inst) => inst,
            Err(rover_store::StoreError::NotFound) if id.is_empty() => return Ok(None),
            Err(rover_store::StoreError::NotFound) => {
                return Err(AgentError::InvalidParams(
                    "assistant instance no longer exists, select another".into(),
                ))
            }
            Err(e) => return Err(e.into()),
        };
        if inst.id.starts_with(DEFAULT_CLI_INSTANCE_PREFIX)
            && self.override_registry()?.1.get(provider) != Some(&inst.binary_override)
        {
            return if id.is_empty() {
                Ok(None)
            } else {
                Err(AgentError::InvalidParams("assistant binding changed, reselect it".into()))
            };
        }
        if inst.driver != provider || !inst.enabled {
            return Err(AgentError::InvalidParams(
                "assistant instance disabled or incompatible with this provider".into(),
            ));
        }
        if !inst.config_home.is_empty() && !self.rate_limits.config().managed_envs_enabled {
            return Err(AgentError::InvalidParams(
                "This instance requires a separate config directory. Enable it in CLI settings or choose another instance.".into(),
            ));
        }
        if (provider == "api" && inst.api_profile_id.is_empty())
            || (!profile.is_empty()
                && !inst.api_profile_id.is_empty()
                && profile != inst.api_profile_id)
        {
            return Err(AgentError::InvalidParams(
                "instance and profile do not match".into(),
            ));
        }
        if !inst.api_profile_id.is_empty() && inst.api_profile_id != profile {
            self.require_profile_enabled(&inst.api_profile_id)?;
        }
        crate::instances::validate_instance_runtime(&inst).map_err(AgentError::InvalidParams)?;
        Ok(Some(inst))
    }

    pub(super) fn require_profile_enabled(&self, profile:&str)->AgentResult<()> {
        match self.store.get_provider_instance(&format!("{API_INSTANCE_PREFIX}{profile}")) {
            Ok(row) if row.enabled && row.driver=="api" && row.api_profile_id==profile=> Ok(()),
            Ok(_)=>Err(AgentError::InvalidParams("This API profile is disabled".into())),
            // Legacy hosts may not have built the instance mirror yet.
            Err(rover_store::StoreError::NotFound)=>Ok(()),
            Err(err)=>Err(err.into()),
        }
    }

    pub(super) fn resolve_thread_instance_runtime(&self, th: &Thread) -> AgentResult<RuntimeMaps> {
        let instance = self.checked_instance(&th.provider, &th.instance_id, &th.profile_id)?;
        if instance
            .as_ref()
            .is_some_and(|i| !i.api_profile_id.is_empty() && i.api_profile_id != th.profile_id)
        {
            return Err(AgentError::InvalidParams(
                "profile changed, please reselect the instance".into(),
            ));
        }
        let (_, mut overrides) = self.override_registry()?;
        let mut env = HashMap::new();
        if th.provider == "api" {
            // Never forward host secrets to the fallback workspace shell.
            return Ok((overrides, env));
        }
        if let Some(mut inst) = instance {
            // Mirrored default rows can outlive a removed override. Only the
            // owner's current binding is authoritative for implicit defaults.
            if !inst.id.starts_with(DEFAULT_CLI_INSTANCE_PREFIX) && !inst.binary_override.is_empty()
            {
                overrides.insert(
                    th.provider.clone(),
                    std::mem::take(&mut inst.binary_override),
                );
            }
            env = crate::instances::build_instance_env(&inst, &env);
        }
        if !th.profile_id.is_empty() {
            let p = self
                .profiles
                .get_raw(&th.profile_id)
                .ok_or_else(|| AgentError::InvalidParams("unknown CLI profile".into()))?;
            if p.cli_passthrough {
                if !matches!(
                    (th.provider.as_str(), p.protocol.as_str()),
                    ("codex", API_PROTOCOL_OPENAI_COMPAT) | ("claude_code", API_PROTOCOL_ANTHROPIC)
                ) {
                    return Err(AgentError::InvalidParams(
                        "profile passthrough requires a matching Codex or Claude Code driver"
                            .into(),
                    ));
                }
                env.extend(p.cli_env_overrides());
            }
        }
        Ok((overrides, env))
    }
}

impl CustomProviderConfig {
    pub fn validate(&self) -> Result<(), String> {
        let id = self.id.trim();
        if rover_platform::adapter_guard::retired_driver(id) {
            return Err("this assistant adapter is disabled".into());
        }
        if id.is_empty()
            || id.len() > 128
            || id != self.id
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
            || matches!(
                id.to_ascii_lowercase().as_str(),
                "api" | "cursor" | "claude"
            )
            || BUILTIN_CLI_OVERRIDE_IDS
                .iter()
                .any(|k| k.eq_ignore_ascii_case(id))
        {
            return Err("invalid or reserved custom assistant ID".into());
        }
        if self.label.trim().is_empty()
            || self.label.len() > 256
            || self.label.chars().any(char::is_control)
            || self.command.trim().is_empty()
            || self.command.len() > 4096
            || self.command.chars().any(char::is_control)
            || !matches!(self.protocol.as_str(), "cli" | "acp" | "pi-rpc")
            || self.args.len() > 128
            || self.args.iter().any(|s| s.len() > 8192 || s.contains('\0'))
            || self.models.len() > 4096
            || self
                .models
                .iter()
                .any(|s| s.len() > 512 || s.chars().any(char::is_control))
            || self.model_flag.len() > 128
            || self.model_flag.chars().any(char::is_whitespace)
        {
            return Err("invalid custom assistant command, arguments or protocol".into());
        }
        rover_platform::adapter_guard::check_command(&self.command, &self.args)?;
        Ok(())
    }
}

impl AgentManager {
    fn registry<T: serde::de::DeserializeOwned + Default>(
        &self,
        key: &str,
    ) -> AgentResult<(Option<String>, T)> {
        match self.store.get_meta(key) {
            Ok(raw) => {
                let data = serde_json::from_str(&raw).map_err(|_| {
                    AgentError::InvalidParams(
                        "invalid assistant registry, check the host configuration".into(),
                    )
                })?;
                Ok((Some(raw), data))
            }
            Err(rover_store::StoreError::NotFound) => Ok((None, T::default())),
            Err(e) => Err(e.into()),
        }
    }

    pub(super) fn write_registry<T: Serialize>(
        &self,
        key: &str,
        before: Option<&str>,
        next: &T,
    ) -> AgentResult<()> {
        let encoded = serde_json::to_string(next)
            .map_err(|_| AgentError::Internal("invalid assistant registry".into()))?;
        if !self.store.compare_and_set_meta(key, before, &encoded)? {
            return Err(AgentError::InvalidParams(
                "assistant registry changed, reload before editing".into(),
            ));
        }
        Ok(())
    }

    pub(super) fn custom_registry(
        &self,
    ) -> AgentResult<(Option<String>, Vec<CustomProviderConfig>)> {
        self.registry(CUSTOM_PROVIDERS_META_KEY)
    }

    pub(super) fn override_registry(
        &self,
    ) -> AgentResult<(Option<String>, HashMap<String, String>)> {
        self.registry(CLI_OVERRIDES_META_KEY)
    }
}
