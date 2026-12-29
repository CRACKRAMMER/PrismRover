//! Reusable assistants. Clients choose an assistant, never its internal role
//! or the underlying checkout when requesting a new independent conversation.
use super::{DaemonHandles, RpcError, RpcServer};
use rover_agent::{normalize_policy, PromptOptions, POLICY_AUTO};
use rover_protocol::BotConfig;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) fn register(server: &Arc<RpcServer>, h: &DaemonHandles) {
    {
        server.register_method("bot.list", move |ctx, _| async move {
            let bots = ctx
                .server
                .store
                .list_bots()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "bots": bots }))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("bot.upsert", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let payload = raw.get("bot").unwrap_or(&raw);
                let name = payload
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if name.is_empty() {
                    return Err(RpcError::invalid_params("bot name is required"));
                }
                let now = chrono::Utc::now().to_rfc3339();
                let id = payload
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("bot_{:032x}", rand::random::<u128>()));
                let existing = match ctx.server.store.get_bot(&id) {
                    Ok(current) => Some(current),
                    Err(rover_store::StoreError::NotFound) => None,
                    Err(_) => return Err(RpcError::internal("bot store unavailable")),
                };
                if id.len() > 96
                    || !id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                    || name.len() > 240
                {
                    return Err(RpcError::invalid_params("invalid bot ID or name"));
                }
                if payload.get("updatedAt").is_some_and(|requested| {
                    requested.as_str() != existing.as_ref().map(|b| b.updated_at.as_str())
                }) {
                    return Err(RpcError::conflict("bot changed. Refresh and retry"));
                }
                if existing.is_none()
                    && payload
                        .get("id")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                {
                    return Err(RpcError::conflict(
                        "bot no longer available. Create without an ID",
                    ));
                }
                let bot = BotConfig {
                    id,
                    name,
                    description: payload
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.description.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    icon: payload
                        .get("icon")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| {
                            existing.as_ref().map(|b| b.icon.as_str()).unwrap_or("bot")
                        })
                        .to_string(),
                    system_prompt: payload
                        .get("systemPrompt")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.system_prompt.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    repo_id: payload
                        .get("repoId")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing.as_ref().map(|b| b.repo_id.as_str()).unwrap_or("")
                        })
                        .to_string(),
                    base_branch: payload
                        .get("baseBranch")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.base_branch.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    provider: payload
                        .get("provider")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.provider.as_str())
                                .unwrap_or("codex")
                        })
                        .to_string(),
                    model: payload
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing.as_ref().map(|b| b.model.as_str()).unwrap_or("")
                        })
                        .to_string(),
                    profile_id: payload
                        .get("profileId")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.profile_id.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    policy: normalize_policy(
                        payload
                            .get("policy")
                            .and_then(Value::as_str)
                            .unwrap_or_else(|| {
                                existing
                                    .as_ref()
                                    .map(|b| b.policy.as_str())
                                    .unwrap_or(POLICY_AUTO)
                            }),
                    )
                    .to_string(),
                    schedule_every: payload
                        .get("scheduleEvery")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.schedule_every.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    trigger_kind: payload
                        .get("triggerKind")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.trigger_kind.as_str())
                                .unwrap_or("")
                        })
                        .to_string(),
                    enabled: payload
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or_else(|| existing.as_ref().map(|b| b.enabled).unwrap_or(true)),
                    thread_id: payload
                        .get("threadId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.thread_id.clone())
                                .unwrap_or_default()
                        }),
                    created_at: existing
                        .as_ref()
                        .map(|b| b.created_at.clone())
                        .unwrap_or_else(|| now.clone()),
                    updated_at: now,
                };
                if !bot.repo_id.is_empty() && ctx.server.store.get_repository(&bot.repo_id).is_err()
                {
                    return Err(RpcError::invalid_params("bot project not available"));
                }
                if bot.description.len() > 2000
                    || bot.system_prompt.len() > 48000
                    || bot.model.len() > 240
                    || bot.provider.len() > 120
                    || bot.icon.len() > 200
                {
                    return Err(RpcError::invalid_params("bot configuration is too long"));
                }
                let bot = agent
                    .save_bot(bot, existing.as_ref())
                    .map_err(|e| RpcError::conflict(e.to_string()))?;
                Ok(json!({ "bot": bot }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("bot.delete", move |_, raw| {
            let agent = agent.clone();
            async move {
                let id = raw["id"].as_str().unwrap_or("");
                let deleted = agent
                    .delete_bot(
                        id,
                        raw.get("expectedUpdatedAt")
                            .map(|x| x.as_str().unwrap_or("")),
                    )
                    .map_err(|e| RpcError::conflict(e.to_string()))?;
                Ok(json!({"deleted":deleted}))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("bot.run", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let prompt = raw.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
                let mut bot = ctx
                    .server
                    .store
                    .get_bot(id)
                    .map_err(|_| RpcError::not_found(format!("bot {id} not found")))?;
                let expected=raw.get("expectedUpdatedAt").map(|x|x.as_str().unwrap_or(""));
                if expected.is_some_and(|rev|rev!=bot.updated_at){
                    return Err(RpcError::conflict("bot changed. Refresh and retry"));
                }
                let actor=if ctx.conn.local {"local".into()} else {format!("device:{}",ctx.conn.paired_id())};
                if raw.get("newSession").is_some_and(|v|!v.is_boolean()){
                    return Err(RpcError::invalid_params("newSession must be a boolean"));
                }
                if raw["newSession"]==true{
                    let command_id=raw["requestId"].as_str().unwrap_or("").trim();
                    if expected.is_none() || command_id.is_empty() || command_id.len()>128 || !prompt.is_empty()
                        || ["roleId","worktreeId","repoId","provider","model","policy","profileId","parentThreadId"]
                           .iter().any(|k|raw.get(*k).is_some()){
                        return Err(RpcError::invalid_params("a new bot conversation requires only the current bot revision and request ID"));
                    }
                    let digest=rover_store::canonical_json_digest(&json!(["bot.run.newSession",bot.id,bot.updated_at]));
                    let node=ctx.server.node_info();
                    let thread=agent.new_bot_conversation(&bot,rover_store::PromptReceipt{
                        subject:&actor,command_id,node_id:&node.id,input_digest:&digest,
                        auth_epoch:ctx.server.auth_epoch(),
                    }).map_err(|e|RpcError::conflict(e.to_string()))?;
                    return Ok(json!({"bot":bot,"thread":thread}));
                }
                let th = agent
                    .ensure_bot_thread(&bot)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                if bot.thread_id != th.id {
                    bot=ctx.server.store.get_bot(id)
                        .map_err(|_|RpcError::conflict("bot no longer available"))?;
                    if bot.thread_id!=th.id {return Err(RpcError::conflict("bot binding changed"));}
                }
                let final_thread = if !prompt.is_empty() {
                    agent
                        .prompt_with_receipt(PromptOptions {
                            grill_me: false,
                            thread_id: th.id.clone(),
                            text: prompt.to_string(),
                            mode: "execute".into(),
                            trigger_provenance: format!("Bot · {}", bot.name),
                            attachments: Vec::new(),
                        },raw["requestId"].as_str(),Some(&actor),None,ctx.server.auth_epoch())
                        .map_err(|e| RpcError::conflict(e.to_string()))?.thread
                } else {
                    th
                };
                Ok(json!({ "bot": bot, "thread": final_thread }))
            }
        });
    }
    {
        let webhooks = h.webhooks.clone();
        server.register_method("bot.webhookConfig", move |ctx, raw| {
            let webhooks = webhooks.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied(
                        "bot.webhookConfig is restricted to the local host owner",
                    ));
                }
                let trigger_id = raw
                    .get("triggerId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let action = raw.get("action").and_then(Value::as_str).unwrap_or("get");
                let cfg = webhooks
                    .config_action(
                        trigger_id,
                        action,
                        raw.get("expectedRevision")
                            .map(|x| x.as_str().unwrap_or("")),
                    )
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "config": cfg }))
            }
        });
    }
}
