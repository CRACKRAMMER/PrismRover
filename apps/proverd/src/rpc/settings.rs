//! Host policy and budget changes share one atomic read / edit / persist path.
use super::DaemonHandles;
use rover_agent::AgentManager;
use rover_git::DaemonConfig;
use rover_net::RpcServer;
use rover_protocol::RpcError;
use serde_json::{json, Value};
use std::sync::Arc;

fn revision(cfg: &DaemonConfig) -> String {
    rover_store::canonical_json_digest(&json!([cfg.policy, cfg.telemetry]))
}

fn rules(cfg: &DaemonConfig) -> Value {
    json!({"rules": {
        "revision": revision(cfg),
        "allowCommands": cfg.policy.allow_commands,
        "denyCommands": cfg.policy.deny_commands,
        "protectedPaths": cfg.policy.protected_paths,
        "secretScanEnabled": cfg.policy.secret_scan,
        "computerUseEnabled": cfg.policy.computer_use_enabled,
        "maxAutoFixRetries": cfg.policy.max_auto_fix_retries.min(3),
        "dailyBudgetUsd": cfg.telemetry.daily_budget_usd.unwrap_or(0.0),
        "pauseOnBudgetExceeded": cfg.telemetry.pause_on_budget_exceeded,
        "compactionProfileId": cfg.telemetry.compaction_profile_id,
        "judgeProfileId": cfg.telemetry.judge_profile_id,
        "utilityModel": cfg.telemetry.utility_model,
    }})
}

fn apply(cfg: &mut DaemonConfig, patch: &Value, policy: bool) -> Result<(), String> {
    let fields = patch.as_object().ok_or("Expected a settings object")?;
    if let Some(v) = fields.get("revision") {
        if v.as_str() != Some(revision(cfg).as_str()) {
            return Err("Host settings changed. Reload the settings before saving.".into());
        }
    }
    for (name, value) in fields {
        let invalid = || format!("Invalid setting: {name}");
        let boolean = || value.as_bool().ok_or_else(invalid);
        let string = || value.as_str().map(str::to_string).ok_or_else(invalid);
        let lines = || serde_json::from_value::<Vec<String>>(value.clone()).map_err(|_| invalid());
        match name.as_str() {
            "revision" => {}
            "allowCommands" if policy => cfg.policy.allow_commands = lines()?,
            "denyCommands" if policy => cfg.policy.deny_commands = lines()?,
            "protectedPaths" if policy => cfg.policy.protected_paths = lines()?,
            "secretScanEnabled" if policy => cfg.policy.secret_scan = boolean()?,
            "computerUseEnabled" if policy => cfg.policy.computer_use_enabled = boolean()?,
            "maxAutoFixRetries" if policy => {
                cfg.policy.max_auto_fix_retries =
                    value.as_u64().filter(|x| *x <= 3).ok_or_else(invalid)? as u8
            }
            "dailyBudgetUsd" => {
                cfg.telemetry.daily_budget_usd = if value.is_null() {
                    None
                } else {
                    let amount = value
                        .as_f64()
                        .filter(|x| *x >= 0.0 && x.is_finite())
                        .ok_or_else(invalid)?;
                    (amount > 0.0).then_some(amount)
                };
            }
            "pauseOnBudgetExceeded" => cfg.telemetry.pause_on_budget_exceeded = boolean()?,
            "compactionProfileId" => cfg.telemetry.compaction_profile_id = string()?,
            "judgeProfileId" => cfg.telemetry.judge_profile_id = string()?,
            "utilityModel" if value.is_object() => {
                serde_json::from_value::<rover_git::config::UtilityModelConfig>(value.clone())
                    .map_err(|_| invalid())?;
                merge_utility_model_config(&mut cfg.telemetry.utility_model, value);
            }
            _ => return Err(invalid()),
        }
    }
    Ok(())
}

pub(super) fn register(server: &Arc<RpcServer>, h: &DaemonHandles) {
    let update_budget = move |raw: Value, agent: Arc<AgentManager>| async move {
        let cfg = agent
            .update_config(|cfg| apply(cfg, &raw, false))
            .map_err(RpcError::invalid_params)?;
        let mut val = json!(cfg.telemetry);
        val["saved"] = json!(true);
        val["ok"] = json!(true);
        val["revision"] = json!(revision(&cfg));
        Ok(val)
    };
    let a1 = h.agent.clone();
    let agent = h.agent.clone();
    server.register_method("telemetry.updateBudget", move |_, raw| {
        update_budget(raw, a1.clone())
    });
    server.register_method("usage.setBudget", move |_, raw| {
        update_budget(raw, agent.clone())
    });
    let agent = h.agent.clone();
    server.register_method("policy.getRules", move |_, _| {
        let agent = agent.clone();
        async move { Ok(rules(&agent.cfg.lock().expect("cfg"))) }
    });
    let agent = h.agent.clone();
    server.register_method("policy.setRules", move |ctx, raw| {
        let agent = agent.clone();
        async move {
            let patch = raw.get("rules").unwrap_or(&raw);
            let cfg = agent
                .update_config(|cfg| apply(cfg, patch, true))
                .map_err(RpcError::invalid_params)?;
            // Publish the latest successfully persisted value under the same
            // lock. Two overlapping saves cannot re-enable a revoked setting.
            let current = agent.cfg.lock().expect("cfg");
            ctx.server
                .engine
                .set_computer_use_enabled(current.policy.computer_use_enabled);
            Ok(rules(&cfg))
        }
    });
}

fn normalize_utility_mode(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "api" => "api".to_string(),
        "cli" => "cli".to_string(),
        _ => "local".to_string(),
    }
}

fn parse_utility_target(v: &Value) -> Option<rover_git::config::UtilityModelTarget> {
    let obj = v.as_object()?;
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .map(normalize_utility_mode)
        .unwrap_or_else(|| "local".to_string());
    Some(rover_git::config::UtilityModelTarget {
        mode,
        provider: obj
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        profile_id: obj
            .get("profileId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
        model: obj
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
    })
}

fn merge_utility_model_config(dst: &mut rover_git::config::UtilityModelConfig, v: &Value) {
    let Some(obj) = v.as_object() else {
        return;
    };
    if let Some(m) = obj.get("mode").and_then(Value::as_str) {
        dst.mode = normalize_utility_mode(m);
    }
    if let Some(p) = obj.get("provider").and_then(Value::as_str) {
        dst.provider = p.trim().to_string();
    }
    if let Some(pid) = obj.get("profileId").and_then(Value::as_str) {
        dst.profile_id = pid.trim().to_string();
    }
    if let Some(model) = obj.get("model").and_then(Value::as_str) {
        dst.model = model.trim().to_string();
    }
    if let Some(b) = obj.get("autoTitleEnabled").and_then(Value::as_bool) {
        dst.auto_title_enabled = b;
    }
    if let Some(b) = obj.get("promptPredictionEnabled").and_then(Value::as_bool) {
        dst.prompt_prediction_enabled = b;
    }
    if let Some(ov) = obj.get("titleOverride") {
        dst.title_override = if ov.is_null() {
            None
        } else {
            parse_utility_target(ov)
        };
    }
    if let Some(ov) = obj.get("predictionOverride") {
        dst.prediction_override = if ov.is_null() {
            None
        } else {
            parse_utility_target(ov)
        };
    }
}
