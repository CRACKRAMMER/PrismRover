//! Host-only binding of unattended actions. Paired controllers may suspend them.
use super::{DaemonHandles, RpcError, RpcServer};
use rover_protocol::AutomationTrigger;
use serde_json::{json, Value};
use std::sync::Arc;

fn public_trigger(mut t: AutomationTrigger) -> Value {
    // Older hosts attached raw provider errors, sometimes including paths.
    // Never echo that data to the renderer or a paired device.
    t.last_status = match t.last_status.split(':').next().unwrap_or_default() {
        code @ ("" | "accepted" | "queued" | "dispatched" | "dispatch_error" | "skipped_missed"
        | "requires_binding" | "completed" | "failed" | "started" | "cancelled" | "busy") => code,
        _ => "unknown",
    }
    .into();
    let mut wire = json!(t);
    wire["kind"] = wire["triggerKind"].clone();
    wire["spec"] = wire["scheduleOrPattern"].clone();
    wire
}

// Keep the two historical field names for old owners, but never choose
// between contradictory destinations or coerce invalid types to defaults.
fn validated_definition(p: &Value) -> Result<(bool, Option<String>), RpcError> {
    let enabled = p
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or_else(|| RpcError::invalid_params("select enabled explicitly with a boolean"))?;
    for field in [
        "id",
        "revision",
        "name",
        "ownerId",
        "roleId",
        "repoId",
        "worktreeId",
        "threadId",
        "mode",
        "provider",
        "profileId",
        "instanceId",
        "model",
        "reasoningEffort",
        "missedPolicy",
        "kind",
        "spec",
        "triggerKind",
        "scheduleOrPattern",
        "prompt",
    ] {
        if p.get(field).is_some_and(|v| !v.is_string()) {
            return Err(RpcError::invalid_params(format!(
                "invalid trigger field {field}"
            )));
        }
    }
    for (current, legacy) in [("kind", "triggerKind"), ("spec", "scheduleOrPattern")] {
        if matches!((p.get(current),p.get(legacy)), (Some(a),Some(b)) if a!=b) {
            return Err(RpcError::invalid_params(format!(
                "conflicting trigger field {current}"
            )));
        }
    }
    let budget=match p.get("maxBudgetUsd"){
        None | Some(Value::Null)=>None,
        Some(Value::String(v)) if !enabled && v.len()<=64 &&
            v.parse::<f64>().is_ok_and(|n|n.is_finite() && n>0.0)=>Some(v.clone()),
        _=>return Err(RpcError::invalid_params(
            "Cannot enforce a USD budget for this trigger. Keep it paused until the limit is reviewed on the host."
        )),
    };
    Ok((enabled, budget))
}

pub(super) fn register(server: &Arc<RpcServer>, h: &DaemonHandles) {
    {
        server.register_method("automation.listTriggers", move |ctx, raw| async move {
            let owner = raw
                .get("ownerId")
                .or_else(|| raw.get("repoId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let triggers = ctx
                .server
                .store
                .list_automation_triggers(owner)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let wire: Vec<_> = triggers.into_iter().map(public_trigger).collect();
            Ok(json!({ "triggers": wire }))
        });
    }
    {
        let manager = h.agent.clone();
        server.register_method("automation.upsertTrigger", move |ctx, raw| {
            let manager=manager.clone();
            async move {
            let p = raw.get("trigger").unwrap_or(&raw);
            let name = p
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let prompt = p
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() || prompt.is_empty() || name.len()>240 || prompt.len()>48_000 {
                return Err(RpcError::invalid_params("enter a trigger name and prompt within the allowed size"));
            }
            let id = p
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("trg_{:032x}", rand::random::<u128>()));
            if id.len()>96 || !id.bytes().all(|c|c.is_ascii_alphanumeric() || matches!(c,b'-'|b'_')){
                return Err(RpcError::invalid_params("invalid trigger ID"));
            }
            let repo_id = p
                .get("repoId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let worktree_id = p
                .get("worktreeId")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let owner_id = p
                .get("ownerId")
                .or_else(|| p.get("roleId"))
                .or_else(|| p.get("repoId"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            let field = |name: &str| p.get(name).and_then(Value::as_str).map(str::trim).unwrap_or_default();
            let owner_bot = ctx.server.store.get_bot(owner_id.strip_prefix("bot:").unwrap_or(&owner_id)).ok();
            let thread_id = field("threadId").to_string();
            let recipient = (!thread_id.is_empty()).then(|| {
                ctx.server.store.get_thread(&thread_id)
                    .map_err(|_| RpcError::invalid_params("bound session not found"))
            }).transpose()?;
            let worktree_id = if worktree_id.is_empty() {
                recipient.as_ref().map(|t| t.worktree_id.clone()).unwrap_or_default()
            } else { worktree_id };
            let wt = (!(worktree_id.is_empty() || worktree_id=="wt_rover_main" && owner_bot.as_ref().is_some_and(|b|b.repo_id.is_empty()))).then(|| {
                ctx.server.store.get_worktree(&worktree_id, false)
                    .map_err(|_| RpcError::invalid_params("bound checkout not found"))
            }).transpose()?;
            let effective_repo_id = if !repo_id.is_empty() {
                repo_id
            } else if let Some(w) = &wt {
                w.repo_id.clone()
            } else if let Some(bot) = &owner_bot {
                bot.repo_id.clone()
            } else if !owner_id.is_empty() && ctx.server.store.get_repository(&owner_id).is_ok() {
                owner_id.clone()
            } else {
                String::new()
            };
            if wt.as_ref().is_some_and(|w| w.repo_id != effective_repo_id)
                || owner_bot.as_ref().is_some_and(|bot| bot.repo_id != effective_repo_id)
                || recipient.as_ref().is_some_and(|t| t.repo_id != effective_repo_id || t.worktree_id != worktree_id
                    || matches!(t.lifecycle.as_str(), "archived" | "trashed") || t.role_id.starts_with("delegate:")
                    || t.role_id.starts_with("consult:") || !t.side_chat_parent_id.is_empty())
                || (owner_bot.is_none() && !owner_id.is_empty() && owner_id != effective_repo_id && owner_id != thread_id)
                || (!effective_repo_id.is_empty() && ctx.server.store.get_repository(&effective_repo_id).is_err()) {
                return Err(RpcError::invalid_params("trigger owner, project, checkout and session must match"));
            }
            let trigger_kind = p
                .get("triggerKind")
                .or_else(|| p.get("kind"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("cron")
                .to_string();
            let schedule_or_pattern = p
                .get("scheduleOrPattern")
                .or_else(|| p.get("spec"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let provider = p
                .get("provider")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("")
                .to_string();
            if trigger_kind == "cron" && !rover_orchestrator::automations::valid_cron(&schedule_or_pattern) {
                return Err(RpcError::invalid_params("invalid 5-field UTC cron expression"));
            }
            let mode = match field("mode") {
                "" if owner_bot.is_some() || recipient.is_some() => "reuse",
                "" => "session",
                m @ ("session" | "reuse" | "tree") => m,
                _ => return Err(RpcError::invalid_params("invalid execution mode")),
            }.to_string();
            let missed_policy = match field("missedPolicy") {
                "" | "skip" => "skip",
                "catchup_latest" => "catchup_latest",
                _ => return Err(RpcError::invalid_params("invalid missed-run policy")),
            }.to_string();
            let profile_id = field("profileId").to_string();
            let model = field("model").to_string();
            if mode == "reuse" && recipient.as_ref().is_some_and(|t|
                (!provider.is_empty() && provider != t.provider)
                || (!profile_id.is_empty() && t.profile_id != profile_id)
                || (!model.is_empty() && t.model != model)) {
                return Err(RpcError::invalid_params("selected agent differs from the target session"));
            }
            let bound = if mode == "reuse" {
                owner_bot.is_some() || recipient.is_some()
            } else {
                !effective_repo_id.is_empty() && (provider != "api" || !profile_id.is_empty() || !field("instanceId").is_empty())
            };
            let (enabled,max_budget_usd)=validated_definition(p)?;
            if enabled && !bound {
                return Err(RpcError::invalid_params("select a project, recipient and model before enabling this trigger"));
            }
            if !matches!(trigger_kind.as_str(),"cron"|"file_watch"|"git_hook"|"webhook"|"ci_failure"|"pr_review"|"linear_issue")
                || schedule_or_pattern.len()>256 || field("reasoningEffort").len()>64 {
                return Err(RpcError::invalid_params("unsupported trigger or schedule"));
            }
            let target_status = if bound { "bound" } else { "requiresBinding" }.into();
            let mut trigger = AutomationTrigger {
                revision:String::new(),
                instance_id:field("instanceId").into(),
                reasoning_effort:field("reasoningEffort").into(),
                receiver_digest:String::new(),
                source_cursor:String::new(),
                next_due:0,
                created_at:chrono::Utc::now().to_rfc3339(),
                id,
                owner_id,
                name,
                trigger_kind,
                schedule_or_pattern,
                prompt,
                enabled,
                max_budget_usd,
                last_run_at:String::new(),
                last_status:String::new(),
                repo_id: effective_repo_id,
                worktree_id,
                thread_id,
                profile_id,
                model,
                provider,
                mode,
                missed_policy,
                target_status,
            };
            if enabled{
                rover_orchestrator::bind_trigger(&manager,&mut trigger,chrono::Utc::now().timestamp()).await
                    .map_err(RpcError::invalid_params)?;
            }
            let _lease=if enabled && !trigger.repo_id.is_empty(){
                let wt=manager.git.get_worktree(&trigger.worktree_id)
                    .map_err(|_|RpcError::invalid_params("bound checkout not available"))?;
                Some(manager.git.try_checkout_activity(&wt.path,"enable automation").map_err(|e|RpcError::conflict(e.to_string()))?)
            }else{None};
            // A one-click resume must never approve a changed account, bot
            // or checkout. Only an explicit review on the host may rebind it.
            if !field("revision").is_empty(){
                let saved=ctx.server.store.automation_trigger(&trigger.id)
                    .map_err(|_|RpcError::conflict("trigger changed. Refresh and retry"))?;
                if saved.revision!=field("revision"){
                    return Err(RpcError::conflict("trigger changed. Refresh and retry"));
                }
                if saved.max_budget_usd.is_some() && saved.max_budget_usd!=trigger.max_budget_usd
                    && !(raw["confirmBudgetRemoval"]==true && raw["confirmTarget"]==true && trigger.max_budget_usd.is_none()) {
                    return Err(RpcError::conflict("Review the old USD budget on this host before removing it."));
                }
                if enabled && raw["confirmTarget"]!=true
                    && (saved.target_status!="bound" || saved.receiver_digest!=trigger.receiver_digest){
                    return Err(RpcError::conflict("target changed. Edit the trigger to review the workspace and assistant"));
                }
            }
            let saved=ctx.server.store.save_automation_trigger(&trigger,Some(field("revision")))
                .map_err(|_|RpcError::conflict("trigger changed. Refresh and retry"))?;
            ctx.server.bus.publish_ephemeral(rover_protocol::EVENT_AUTOMATION_CHANGED,&json!({"scope":"trigger"}));
            Ok(json!({"trigger":public_trigger(saved)}))
            }
        });
    }
    {
        server.register_method("automation.pauseTrigger", move |ctx, raw| async move {
            ctx.server
                .store
                .pause_trigger(
                    raw["id"].as_str().unwrap_or(""),
                    raw["expectedRevision"].as_str().unwrap_or(""),
                )
                .map_err(|_| RpcError::conflict("trigger changed. Refresh and retry"))?;
            ctx.server.bus.publish_ephemeral(
                rover_protocol::EVENT_AUTOMATION_CHANGED,
                &json!({"scope":"trigger"}),
            );
            Ok(json!({"paused":true}))
        });
        server.register_method("automation.deleteTrigger", move |ctx, raw| async move {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let deleted = ctx
                .server
                .store
                .delete_automation_trigger(id, raw["expectedRevision"].as_str().unwrap_or(""))
                .map_err(|_| RpcError::conflict("trigger changed. Refresh and retry"))?;
            if !deleted {
                return Err(RpcError::conflict("trigger changed. Refresh and retry"));
            }
            ctx.server.bus.publish_ephemeral(
                rover_protocol::EVENT_AUTOMATION_CHANGED,
                &json!({"scope":"trigger"}),
            );
            Ok(json!({ "deleted": deleted }))
        });
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_history_hides_legacy_diagnostics_without_changing_delivery_status() {
        for (stored, shown) in [
            ("requires_binding: provider /private/location", "requires_binding"),
            ("dispatch_error: endpoint details", "dispatch_error"),
            ("old provider failure /private", "unknown"),
            ("dispatched", "dispatched"),
            ("", ""),
        ] {
            let wire = public_trigger(AutomationTrigger {
                last_status: stored.into(),
                ..Default::default()
            });
            assert_eq!(wire["lastStatus"], shown);
            assert!(!wire.to_string().contains("private"));
        }
    }
}
