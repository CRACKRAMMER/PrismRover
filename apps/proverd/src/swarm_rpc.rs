//! Cross-Framework Multi-Agent Swarm Collaboration RPCs (`swarm.*`) and
//! built-in API Swarm tool router.
//!
//! Safety & invariant enforcement:
//! - `swarm.mergeMember` enforces `assert_checkout_idle_for_worktree(...)` fail-closed
//!   on BOTH the target worktree and the member's isolated worktree before mutating disk state.
//! - `swarm.mergeMember` defaults to dry-run diff/conflict preview unless `confirmed: true`.

use crate::rpc::{assert_checkout_idle_for_worktree, DaemonHandles};
use rover_net::RpcServer;
use rover_orchestrator::{AddSwarmMemberInput, CreateSwarmInput, UpsertSwarmTaskInput};
use rover_protocol::RpcError;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn register_swarm_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.list", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let repo_id = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                let swarms = swarm.list_swarms(repo_id).map_err(RpcError::internal)?;
                Ok(json!({ "swarms": swarms }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.get", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                if id.trim().is_empty() {
                    return Err(RpcError::invalid_params("swarmId is required"));
                }
                let snap = swarm.get_snapshot(id.trim()).map_err(RpcError::not_found)?;
                Ok(json!({ "swarm": snap }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.board", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                if id.trim().is_empty() {
                    return Err(RpcError::invalid_params("swarmId is required"));
                }
                let since = raw.get("sinceSeq").and_then(Value::as_i64).unwrap_or(0);
                let limit = raw.get("limit").and_then(Value::as_i64).unwrap_or(100);
                let posts = swarm
                    .list_board(id.trim(), since, limit)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "posts": posts }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.create", move |ctx, raw| {
            let swarm = swarm.clone();
            async move {
                let input: CreateSwarmInput = serde_json::from_value(raw).map_err(|e| {
                    RpcError::invalid_params(format!("invalid swarm.create params: {e}"))
                })?;
                let epoch = ctx.server.auth_epoch();
                let subject = if ctx.conn.local && ctx.conn.paired_id().is_empty() {
                    "local".to_owned()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                let snap = swarm
                    .create_swarm(input, &subject, || {
                        ctx.server.auth_epoch() == epoch && ctx.conn.can_control()
                    })
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "swarm": snap }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.addMember", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let input: AddSwarmMemberInput = serde_json::from_value(raw).map_err(|e| {
                    RpcError::invalid_params(format!("invalid swarm.addMember params: {e}"))
                })?;
                let (member, snap) = swarm
                    .add_member(input)
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "member": member, "swarm": snap }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.post", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                let from = raw
                    .get("fromMember")
                    .and_then(Value::as_str)
                    .unwrap_or("user");
                let kind = raw.get("kind").and_then(Value::as_str).unwrap_or("post");
                let text = raw.get("text").and_then(Value::as_str).unwrap_or("");
                let atts: Vec<String> = raw
                    .get("attachments")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                let (post, woken) = swarm
                    .post_message(id.trim(), from, kind, text, atts)
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "post": post, "wokenMembers": woken }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.upsertTask", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let input: UpsertSwarmTaskInput = serde_json::from_value(raw).map_err(|e| {
                    RpcError::invalid_params(format!("invalid swarm.upsertTask params: {e}"))
                })?;
                let task = swarm
                    .upsert_task(input)
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "task": task }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.pause", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                let session = swarm.pause_swarm(id.trim()).map_err(RpcError::not_found)?;
                Ok(json!({ "swarm": session }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.resume", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                let session = swarm
                    .resume_swarm(id.trim())
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "swarm": session }))
            }
        });
    }
    {
        let swarm = h.swarm.clone();
        server.register_method("swarm.abort", move |_, raw| {
            let swarm = swarm.clone();
            async move {
                let id = raw.get("swarmId").and_then(Value::as_str).unwrap_or("");
                let (session, cancelled) =
                    swarm.abort_swarm(id.trim()).map_err(RpcError::not_found)?;
                Ok(json!({ "swarm": session, "cancelledThreadIds": cancelled }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("swarm.mergeMember", move |ctx, raw| {
            let h = h.clone();
            async move {
                let swarm_id = raw
                    .get("swarmId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let member_id = raw
                    .get("memberId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let confirmed = raw
                    .get("confirmed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let preview = raw.get("previewRevision").and_then(Value::as_str);
                if confirmed
                    && !preview
                        .is_some_and(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err(RpcError::invalid_params(
                        "Preview the current branches before confirming a merge",
                    ));
                }
                let subject = if ctx.conn.local {
                    "local".to_owned()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                let epoch = h
                    .agent
                    .store
                    .queue_access_revision(&subject)
                    .map_err(|_| RpcError::permission_denied("merge authority unavailable"))?;
                let actor = format!("{subject}:{epoch}");
                if swarm_id.is_empty() || member_id.is_empty() {
                    return Err(RpcError::invalid_params(
                        "swarmId and memberId are required",
                    ));
                }
                // Fail-closed checkout concurrency lock on BOTH target and member worktrees
                // before any mutating merge (CI Invariant #4).
                let snap = h
                    .swarm
                    .get_snapshot(swarm_id)
                    .map_err(RpcError::not_found)?;
                let member = snap
                    .members
                    .iter()
                    .find(|m| m.id == member_id || m.name.eq_ignore_ascii_case(member_id))
                    .ok_or_else(|| {
                        RpcError::not_found(format!("member '{member_id}' not found"))
                    })?;
                let _checkout_guards = if confirmed {
                    if member.worktree_id.trim().is_empty()
                        || member.worktree_id == snap.session.base_worktree_id
                    {
                        return Err(RpcError::invalid_params(format!(
                            "member '@{}' does not own an isolated worktree branch to merge",
                            member.name
                        )));
                    }
                    let target_guard = assert_checkout_idle_for_worktree(
                        &h.git,
                        &h.agent.store,
                        &h.agent,
                        &snap.session.base_worktree_id,
                        "swarm.mergeMember (target worktree)",
                    )?;
                    let member_guard = assert_checkout_idle_for_worktree(
                        &h.git,
                        &h.agent.store,
                        &h.agent,
                        &member.worktree_id,
                        "swarm.mergeMember (member worktree)",
                    )?;
                    Some((target_guard, member_guard))
                } else {
                    None
                };
                let res = h
                    .swarm
                    .merge_member(swarm_id, &member.id, confirmed, preview, &actor)
                    .await
                    .map_err(|msg| {
                        if msg.contains("conflict")
                            || msg.contains("abort")
                            || msg.contains("backup")
                            || msg.contains("actively working")
                        {
                            RpcError::conflict(msg)
                        } else {
                            RpcError::invalid_params(msg)
                        }
                    })?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
}

pub fn is_swarm_tool(name: &str) -> bool {
    matches!(
        name,
        "swarm_board_read"
            | "swarm_board_post"
            | "swarm_task_list"
            | "swarm_task_claim"
            | "swarm_task_update"
            | "swarm_spawn_member"
            | "swarm_request_merge"
    )
}

fn parse_swarm_identity_from_thread(
    h: &DaemonHandles,
    thread_id: &str,
) -> Result<(String, String), String> {
    h.agent
        .store
        .active_swarm_identity(thread_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "swarm tools require an active membership for this thread".to_string())
}

pub async fn execute_swarm_tool_string(
    h: &DaemonHandles,
    thread_id: &str,
    tool: &str,
    args: Value,
) -> Result<String, String> {
    if h.agent.turn_is_read_only(thread_id) && !rover_agent::read_only_tool(tool) {
        return Err("this turn is read-only".into());
    }
    let (swarm_id, member_name) = parse_swarm_identity_from_thread(h, thread_id)?;
    let val = match tool {
        "swarm_board_read" => {
            let since = args.get("sinceSeq").and_then(Value::as_i64).unwrap_or(0);
            let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(50);
            let posts = h.swarm.list_board(&swarm_id, since, limit)?;
            json!({ "posts": posts })
        }
        "swarm_board_post" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or("");
            let kind = args.get("kind").and_then(Value::as_str).unwrap_or("post");
            let (post, woken) = h
                .swarm
                .post_message(&swarm_id, &member_name, kind, text, Vec::new())
                .await?;
            json!({ "post": post, "wokenMembers": woken })
        }
        "swarm_task_list" => {
            let snap = h.swarm.get_snapshot(&swarm_id)?;
            json!({ "tasks": snap.tasks })
        }
        "swarm_task_claim" | "swarm_task_update" => {
            let edit =
                serde_json::from_value(args).map_err(|_| "Invalid task fields".to_owned())?;
            let updated = h
                .swarm
                .edit_member_task(thread_id, edit, tool == "swarm_task_claim")
                .await?;
            json!({ "task": updated })
        }
        "swarm_spawn_member" => {
            // Only coordinator member may spawn new workers into the Swarm
            let snap = h.swarm.get_snapshot(&swarm_id)?;
            let caller = snap.members.iter().find(|m| m.name == member_name);
            let is_coord = caller.is_some_and(|m| {
                m.id == snap.session.coordinator_member_id && m.thread_id == thread_id
            });
            if !is_coord {
                return Err("only the Swarm coordinator may spawn new members".into());
            }
            let input = AddSwarmMemberInput {
                swarm_id: swarm_id.clone(),
                name: args
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                role: args
                    .get("role")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                provider: args
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                model: args
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                profile_id: args
                    .get("profileId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                instance_id: args
                    .get("instanceId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                workspace_mode: args
                    .get("workspaceMode")
                    .and_then(Value::as_str)
                    .unwrap_or("worktree")
                    .to_string(),
                policy: args
                    .get("policy")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                brief: args
                    .get("brief")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            };
            let member = h.swarm.spawn_member(thread_id, input).await?;
            json!({ "member": member })
        }
        "swarm_request_merge" => {
            let summary = args
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("Branch ready for review and merge.");
            let (post, woken) = h
                .swarm
                .post_message(
                    &swarm_id,
                    &member_name,
                    "merge_request",
                    &format!("Merge requested for @{member_name}: {summary}"),
                    Vec::new(),
                )
                .await?;
            json!({ "requested": true, "post": post, "wokenMembers": woken })
        }
        other => return Err(format!("unknown swarm tool: {other}")),
    };
    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())
}
