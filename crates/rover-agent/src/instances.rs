//! Unified Driver + `ProviderInstance` registry with hot-reload isolation.
//!
//! Presentation / catalog metadata changes (`name`, `accent_color`,
//! `default_model`, `custom_models`) are marked `catalog_only = true` so
//! running agent turns are never disrupted. Runtime changes (`driver`,
//! `binary_override`, `config_home`, `env`, `api_profile_id`) produce a new
//! `runtime_fingerprint`.

use crate::profiles::ProfileStore;
use rand::RngCore;
use rover_platform::cli_env::{expand_tilde, home_dir};
use rover_protocol::ProviderInstance;
use rover_store::Store;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const API_INSTANCE_PREFIX: &str = "inst_api_";
pub const DEFAULT_CLI_INSTANCE_PREFIX: &str = "inst_default_";

/// Computes a deterministic SHA-256 fingerprint over all fields that affect
/// process spawning or authentication at runtime.
pub fn runtime_fingerprint(inst: &ProviderInstance) -> String {
    let mut hasher = Sha256::new();
    hasher.update(inst.driver.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(inst.binary_override.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(inst.config_home.trim().as_bytes());
    hasher.update(b"\0");
    hasher.update(inst.api_profile_id.trim().as_bytes());
    hasher.update(b"\0");
    for (k, v) in &inst.env {
        hasher.update(k.trim().as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update(b"\0");
    }
    hex::encode(hasher.finalize())
}

/// Returns `true` when updating `old` to `new` only alters display/catalog
/// metadata and therefore does not require restarting active turns.
pub fn is_catalog_only_change(old: &ProviderInstance, new: &ProviderInstance) -> bool {
    runtime_fingerprint(old) == runtime_fingerprint(new)
}

/// Builds the extra environment map for running a turn or terminal handoff
/// under a specific `ProviderInstance`.
pub fn build_instance_env(
    inst: &ProviderInstance,
    base_env: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut merged = base_env.clone();
    for (k, v) in &inst.env {
        let key = k.trim();
        if !key.is_empty() {
            merged.insert(key.to_string(), v.clone());
        }
    }
    let home_raw = inst.config_home.trim();
    if !home_raw.is_empty() {
        let expanded = expand_tilde(home_raw, home_dir().as_deref())
            .to_string_lossy()
            .into_owned();
        let env_var = match inst.driver.trim() {
            "codex" => "CODEX_HOME",
            "claude_code" => "CLAUDE_CONFIG_DIR",
            "opencode" => "OPENCODE_CONFIG_DIR",
            "pi" => "PI_CODING_AGENT_DIR",
            _ => "XDG_CONFIG_HOME",
        };
        merged.insert(env_var.to_string(), expanded);
    }
    merged
}

/// Idempotently mirrors host-local `api_profiles.json` (while keeping secrets
/// in the host vault) and legacy `cli_overrides` into
/// `provider_instances` so all providers participate in the unified registry.
pub fn sync_legacy_instances(
    store: &Store,
    profiles: &ProfileStore,
    cli_overrides: &HashMap<String, String>,
) {
    let Ok(existing) = store.list_provider_instances("") else { return; };
    let existing_by_id: HashMap<String, ProviderInstance> =
        existing.into_iter().map(|i| (i.id.clone(), i)).collect();

    // 1. Mirror API profiles into `inst_api_<profileId>` instances.
    let api_profiles = profiles.list();
    let mut valid_api_instance_ids = HashSet::new();
    for prof in api_profiles {
        let inst_id = format!("{API_INSTANCE_PREFIX}{}", prof.id);
        valid_api_instance_ids.insert(inst_id.clone());
        let prev = existing_by_id.get(&inst_id);
        let desired = ProviderInstance {
            id: inst_id,
            driver: "api".to_string(),
            name: prof.name.clone(),
            enabled: prev.map(|p| p.enabled).unwrap_or(true),
            accent_color: prev.map(|p| p.accent_color.clone()).unwrap_or_default(),
            binary_override: String::new(),
            config_home: String::new(),
            env: prev.map(|p| p.env.clone()).unwrap_or_default(),
            api_profile_id: prof.id.clone(),
            default_model: prof.model.clone(),
            custom_models: prev.map(|p| p.custom_models.clone()).unwrap_or_default(),
            created_at: prev
                .map(|p| p.created_at.clone())
                .unwrap_or_else(|| prof.created_at.clone()),
            updated_at: prev.map(|p|p.updated_at.clone()).unwrap_or_default(),
        };
        let needs_write = match prev {
            None => true,
            Some(p) => {
                p.name != desired.name
                    || p.default_model != desired.default_model
                    || p.api_profile_id != desired.api_profile_id
            }
        };
        if needs_write && store.upsert_provider_instance(desired).is_err() {return;}
    }

    // Clean up stale mirrored API instances whose backing profile was deleted.
    for (id, inst) in &existing_by_id {
        if !profiles.is_locked()
            && id.starts_with(API_INSTANCE_PREFIX)
            && inst.driver == "api"
            && !valid_api_instance_ids.contains(id)
        {
            let _ = store.delete_provider_instance(id);
        }
    }

    // 2. Mirror non-empty built-in CLI path overrides into default driver instances.
    for (driver, override_path) in cli_overrides {
        let trimmed = override_path.trim();
        if trimmed.is_empty() || rover_platform::adapter_guard::retired_driver(driver) {
            continue;
        }
        let inst_id = format!("{DEFAULT_CLI_INSTANCE_PREFIX}{driver}");
        let prev = existing_by_id.get(&inst_id);
        let needs_write = match prev {
            None => true,
            Some(p) => p.binary_override != trimmed,
        };
        if needs_write {
            let desired = ProviderInstance {
                id: inst_id,
                driver: driver.clone(),
                name: prev
                    .map(|p| p.name.clone())
                    .unwrap_or_else(|| default_driver_display_name(driver).to_string()),
                enabled: prev.map(|p| p.enabled).unwrap_or(true),
                accent_color: prev.map(|p| p.accent_color.clone()).unwrap_or_default(),
                binary_override: trimmed.to_string(),
                config_home: prev.map(|p| p.config_home.clone()).unwrap_or_default(),
                env: prev.map(|p| p.env.clone()).unwrap_or_default(),
                api_profile_id: prev.map(|p| p.api_profile_id.clone()).unwrap_or_default(),
                default_model: prev.map(|p| p.default_model.clone()).unwrap_or_default(),
                custom_models: prev.map(|p| p.custom_models.clone()).unwrap_or_default(),
                created_at: prev.map(|p| p.created_at.clone()).unwrap_or_default(),
                updated_at: prev.map(|p|p.updated_at.clone()).unwrap_or_default(),
            };
            if store.upsert_provider_instance(desired).is_err() {return;}
        }
    }
}

pub fn default_driver_display_name(driver: &str) -> &'static str {
    match driver {
        "codex" => "Default Codex",
        "claude_code" => "Default Claude",
        "opencode" => "Default OpenCode",
        "pi" => "Default Pi",
        "api" => "API",
        _ => "Default",
    }
}

/// Instance metadata is non-secret and is stored in SQLite. Credentials must
/// use the profile vault. Reject environment hooks which could redirect the
/// host or replace the storage/authentication context while passing a profile.
pub(crate) fn validate_instance_runtime(inst: &ProviderInstance) -> Result<(), String> {
    if rover_platform::adapter_guard::retired_driver(&inst.driver) {
        return Err("this assistant adapter is disabled".into());
    }
    rover_platform::adapter_guard::check_command(&inst.binary_override, &[])?;
    let raw=inst.config_home.trim();
    if !raw.is_empty() && (!expand_tilde(raw, home_dir().as_deref()).is_absolute()
        || raw.chars().any(char::is_control)) {
        return Err("config home must be an absolute directory".into());
    }
    if inst
        .id
        .strip_prefix(DEFAULT_CLI_INSTANCE_PREFIX)
        .is_some_and(|id| id != inst.driver)
        || inst
            .id
            .strip_prefix(API_INSTANCE_PREFIX)
            .is_some_and(|id| inst.driver != "api" || id != inst.api_profile_id)
        || (inst.driver == "api"
            && (inst.api_profile_id.is_empty() || !inst.binary_override.is_empty()))
    {
        return Err("instance ID is incompatible with this driver or profile".into());
    }
    for (k, v) in &inst.env {
        let key = k.to_ascii_uppercase();
        if key.is_empty()
            || key.len() > 128
            || key.starts_with(|c: char| c.is_ascii_digit())
            || !key.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
            || v.as_bytes().contains(&0)
            || v.len() > 8192
            || [
                "TOKEN",
                "PASSWORD",
                "SECRET",
                "CREDENTIAL",
                "API_KEY",
                "APIKEY",
                "AUTH",
                "PRIVATE_KEY",
                "BASE_URL",
                "PROXY",
            ]
            .iter()
            .any(|fragment| key.contains(fragment))
            || [
                "PRISM_", "PROVER_", "GEMINI_", "DBUS_", "XDG_", "LD_", "DYLD_", "SSH_", "GIT_",
                "SSL_",
            ]
            .iter()
            .any(|prefix| key.starts_with(prefix))
            || matches!(
                key.as_str(),
                "HOME"
                    | "PATH"
                    | "USERPROFILE"
                    | "APPDATA"
                    | "LOCALAPPDATA"
                    | "SHELL"
                    | "ENV"
                    | "BASH_ENV"
                    | "NODE_OPTIONS"
                    | "PYTHONPATH"
                    | "PYTHONHOME"
                    | "RUSTC_WRAPPER"
                    | "OPENAI_API_BASE"
                    | "CODEX_HOME"
                    | "CLAUDE_CONFIG_DIR"
                    | "OPENCODE_CONFIG_DIR"
                    | "PI_CODING_AGENT_DIR"
            )
        {
            return Err("invalid or reserved instance environment variable, use a secure profile for credentials".into());
        }
    }
    Ok(())
}

/// Persists a `ProviderInstance` and returns `(saved_instance, catalog_only)`.
pub fn upsert_instance(
    store: &Store,
    mut inst: ProviderInstance,
) -> Result<(ProviderInstance, bool), String> {
    inst.driver = inst.driver.trim().to_string();
    inst.name = inst.name.trim().to_string();
    inst.binary_override = inst.binary_override.trim().to_string();
    inst.config_home = inst.config_home.trim().to_string();
    inst.default_model = inst.default_model.trim().to_string();
    inst.api_profile_id = inst.api_profile_id.trim().to_string();
    inst.custom_models = inst
        .custom_models
        .into_iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();

    if inst.driver.is_empty() {
        return Err("driver is required".into());
    }
    if inst.name.is_empty() {
        return Err("instance name is required".into());
    }
    if inst.id.trim().is_empty() {
        let mut bytes = [0u8; 6];
        rand::thread_rng().fill_bytes(&mut bytes);
        // The inst_api_ and inst_default_ namespaces are reserved for mirrors.
        inst.id = format!("inst_named_{}", hex::encode(bytes));
    } else {
        inst.id = inst.id.trim().to_string();
    }

    validate_instance_runtime(&inst)?;
    let prev = match store.get_provider_instance(&inst.id) {
        Ok(prev) => Some(prev),
        Err(rover_store::StoreError::NotFound) => None,
        Err(e) => return Err(e.to_string()),
    };
    if prev.is_none() && (inst.id.starts_with(API_INSTANCE_PREFIX) || inst.id.starts_with(DEFAULT_CLI_INSTANCE_PREFIX)) {
        return Err("this instance ID is reserved".into());
    }
    if prev.as_ref().is_some_and(|p| p.updated_at != inst.updated_at) {
        return Err("instance changed or deleted, reopen settings".into());
    }
    if prev.as_ref().is_some_and(|p| p.driver != inst.driver) {
        return Err("create a new instance to change driver".into());
    }
    let catalog_only = prev
        .as_ref()
        .map(|old| is_catalog_only_change(old, &inst))
        .unwrap_or(true);
    if let Some(ref old) = prev {
        if inst.created_at.is_empty() {
            inst.created_at = old.created_at.clone();
        }
    }

    let saved = store
        .upsert_provider_instance(inst)
        .map_err(|e| e.to_string())?;
    Ok((saved, catalog_only))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::UpsertProfileInput;
    use std::collections::BTreeMap;

    #[test]
    fn catalog_only_change_distinguishes_display_vs_runtime_mutations() {
        let base = ProviderInstance {
            id: "inst_codex_work".into(),
            driver: "codex".into(),
            name: "Work".into(),
            enabled: true,
            binary_override: "/opt/homebrew/bin/codex".into(),
            config_home: "~/.codex-work".into(),
            default_model: "gpt-5.3-codex".into(),
            ..Default::default()
        };

        let mut renamed = base.clone();
        renamed.name = "Company Codex".into();
        renamed.accent_color = "#10B981".into();
        renamed.default_model = "gpt-5.4".into();
        renamed.custom_models.push("gpt-5.4".into());
        assert!(is_catalog_only_change(&base, &renamed));

        let mut changed_home = base.clone();
        changed_home.config_home = "~/.codex-alt".into();
        assert!(!is_catalog_only_change(&base, &changed_home));

        let mut changed_env = base.clone();
        changed_env.env.insert("OPENAI_ORG".into(), "org_2".into());
        assert!(!is_catalog_only_change(&base, &changed_env));
    }

    #[test]
    fn build_instance_env_maps_driver_config_homes_and_preserves_base_env() {
        let mut base = HashMap::new();
        base.insert("OPENAI_API_KEY".into(), "sk-test".into());

        let mut env = BTreeMap::new();
        env.insert("CUSTOM_FLAG".into(), "1".into());
        let codex_inst = ProviderInstance {
            id: "inst_1".into(),
            driver: "codex".into(),
            name: "Work".into(),
            config_home: "/tmp/codex-work".into(),
            env,
            ..Default::default()
        };
        let out = build_instance_env(&codex_inst, &base);
        assert_eq!(
            out.get("OPENAI_API_KEY").map(String::as_str),
            Some("sk-test")
        );
        assert_eq!(out.get("CUSTOM_FLAG").map(String::as_str), Some("1"));
        assert_eq!(
            out.get("CODEX_HOME").map(String::as_str),
            Some("/tmp/codex-work")
        );

        let claude_inst = ProviderInstance {
            id: "inst_2".into(),
            driver: "claude_code".into(),
            name: "Claude Alt".into(),
            config_home: "/tmp/claude-alt".into(),
            ..Default::default()
        };
        let out2 = build_instance_env(&claude_inst, &HashMap::new());
        assert_eq!(
            out2.get("CLAUDE_CONFIG_DIR").map(String::as_str),
            Some("/tmp/claude-alt")
        );
    }

    #[test]
    fn named_api_instance_is_not_a_mirror_and_stale_edits_cannot_resurrect_it() {
        let dir=tempfile::tempdir().unwrap();
        let store=Store::open(dir.path().join("instances.db")).unwrap();
        let (mut v1,_)=upsert_instance(&store,ProviderInstance{
            driver:"api".into(),name:"Alias".into(),api_profile_id:"example".into(),enabled:true,..Default::default()
        }).unwrap();
        assert!(!v1.id.starts_with(API_INSTANCE_PREFIX));
        let stale=v1.clone();
        v1.enabled=false;
        let (v2,_)=upsert_instance(&store,v1).unwrap();
        assert!(upsert_instance(&store,stale.clone()).is_err());
        assert!(store.upsert_provider_instance(stale).is_err());
        assert!(!store.get_provider_instance(&v2.id).unwrap().enabled);
        store.delete_provider_instance(&v2.id).unwrap();
        assert!(upsert_instance(&store,v2).is_err());
    }

    #[test]
    fn sync_legacy_instances_mirrors_and_prunes_api_profiles_idempotently() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("inst.db")).unwrap();
        let profiles = ProfileStore::open(None).unwrap();
        let p = profiles
            .upsert(UpsertProfileInput {
                name: "DeepSeek".into(),
                protocol: "openai_compat".into(),
                base_url: "https://api.deepseek.com/v1".into(),
                api_key: Some("sk-secret".into()),
                model: "deepseek-chat".into(),
                ..Default::default()
            })
            .unwrap();

        let overrides = HashMap::from([("codex".into(), "/custom/bin/codex".into())]);
        sync_legacy_instances(&store, &profiles, &overrides);

        let all = store.list_provider_instances("").unwrap();
        assert_eq!(all.len(), 2);
        let api_inst = store
            .get_provider_instance(&format!("{API_INSTANCE_PREFIX}{}", p.id))
            .unwrap();
        assert_eq!(api_inst.name, "DeepSeek");
        assert_eq!(api_inst.default_model, "deepseek-chat");
        assert_eq!(api_inst.api_profile_id, p.id);

        // Deleting the API profile prunes its mirrored instance on next sync.
        profiles.delete(&p.id).unwrap();
        sync_legacy_instances(&store, &profiles, &overrides);
        assert!(store
            .get_provider_instance(&format!("{API_INSTANCE_PREFIX}{}", p.id))
            .is_err());
        assert_eq!(store.list_provider_instances("codex").unwrap().len(), 1);
    }
}
