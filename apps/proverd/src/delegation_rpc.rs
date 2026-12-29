//! Cross-Framework Agent-to-Agent Invocation RPC handlers (`agent.available`,
//! `agent.invoke`, `agent.sendMessage`, `agent.status`, `agent.cancel`) and
//! built-in API tool router.

use crate::rpc::DaemonHandles;
use rover_agent::AgentInvokeInput;
use rover_net::RpcServer;
use rover_protocol::RpcError;
use serde_json::{json, Value};
use std::sync::Arc;

pub fn register_delegation_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    {
        let agent = h.agent.clone();
        server.register_method("agent.available", move |_, _| {
            let agent = agent.clone();
            async move { Ok(agent.list_available_agents()) }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.invoke", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let input: AgentInvokeInput = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(format!("invalid agent.invoke params: {e}")))?;
                let subject = if ctx.conn.local && ctx.conn.paired_id().is_empty() {
                    "local".into()
                } else {
                    format!("device:{}",ctx.conn.paired_id())
                };
                let res = agent
                    .invoke_delegation_as(input, &subject)
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "delegation": res }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.sendMessage", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let text = raw.get("text").and_then(Value::as_str).unwrap_or("");
                let wait = raw.get("wait").and_then(Value::as_bool).unwrap_or(false);
                let timeout = raw
                    .get("timeoutSec")
                    .and_then(Value::as_u64)
                    .unwrap_or(180);
                if tid.trim().is_empty() || text.trim().is_empty() {
                    return Err(RpcError::invalid_params("threadId and text are required"));
                }
                let subject=if ctx.conn.local && ctx.conn.paired_id().is_empty() {"local".to_owned()}else{format!("device:{}",ctx.conn.paired_id())};
                let attachments = raw.get("attachments").cloned().map(serde_json::from_value)
                    .transpose().map_err(|_| RpcError::invalid_params("invalid attachments"))?.unwrap_or_default();
                let res = agent
                    .send_delegation_message(&subject,tid, text, attachments, wait, timeout)
                    .await
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "delegation": res }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.status", move |_, raw| {
            let agent = agent.clone();
            async move {
                let wait = raw.get("wait").and_then(Value::as_bool).unwrap_or(false);
                let timeout = raw
                    .get("timeoutSec")
                    .and_then(Value::as_u64)
                    .unwrap_or(180);
                if let Some(items) = raw.get("threadIds") {
                    let ids: Vec<String> = serde_json::from_value(items.clone())
                        .map_err(|_| RpcError::invalid_params("threadIds must be an array of strings"))?;
                    let list = agent.delegation_batch(&ids, wait, timeout).await
                        .map_err(RpcError::invalid_params)?;
                    return Ok(json!({ "delegations": list }));
                }
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                if tid.trim().is_empty() {
                    return Err(RpcError::invalid_params("threadId or threadIds is required"));
                }
                let res = agent
                    .delegation_status(tid, wait, timeout)
                    .await
                    .map_err(RpcError::not_found)?;
                Ok(json!({ "delegation": res }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.cancel", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                if tid.trim().is_empty() {
                    return Err(RpcError::invalid_params("threadId is required"));
                }
                let res = agent
                    .cancel_delegation_tree(tid)
                    .map_err(RpcError::not_found)?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
}

pub fn is_delegation_tool(name: &str) -> bool {
    matches!(
        name,
        "agent_list_available"
            | "agent_invoke"
            | "agent_send_message"
            | "agent_wait"
            | "agent_status"
            | "agent_cancel"
    )
}

pub async fn execute_delegation_tool_string(
    h: &DaemonHandles,
    parent_thread_id: &str,
    tool: &str,
    args: Value,
) -> Result<String, String> {
    if h.agent.turn_is_read_only(parent_thread_id) && !rover_agent::read_only_tool(tool) {
        return Err("this turn is read-only".into());
    }
    let parent = h.agent.store.get_thread(parent_thread_id)
        .map_err(|_| "delegation requires a bound parent session".to_string())?;
    let check_child = |tid: &str| -> Result<(), String> {
        if !h.agent.store.get_thread(tid).is_ok_and(|th| rover_agent::is_delegated_child(&th, &parent.id)) {
            return Err("the target is not a delegated child of this session".into());
        }
        Ok(())
    };
    if matches!(tool, "agent_status" | "agent_send_message" | "agent_cancel") {
        check_child(args["threadId"].as_str().unwrap_or(""))?;
    }
    let val = match tool {
        "agent_list_available" => h.agent.list_available_agents(),
        "agent_invoke" => {
            let mut input: AgentInvokeInput = serde_json::from_value(args)
                .map_err(|e| format!("invalid agent_invoke arguments: {e}"))?;
            if (!input.parent_thread_id.is_empty() && input.parent_thread_id != parent.id)
                || (!input.worktree_id.is_empty() && input.worktree_id != parent.worktree_id)
            {
                return Err("an agent cannot rebind the parent session or checkout".into());
            }
            if parent.role_id.starts_with("consult:") && !input.mode.eq_ignore_ascii_case("consult") {
                return Err("read-only consultations cannot launch write-capable workers".into());
            }
            input.parent_thread_id = parent.id.clone();
            // Leave isolation selection to the host, even when the supplied id is the parent's.
            input.worktree_id.clear();
            let res = h.agent.invoke_delegation(input).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())?
        }
        "agent_send_message" => {
            let tid = args.get("threadId").and_then(Value::as_str).unwrap_or("");
            let text = args.get("text").and_then(Value::as_str).unwrap_or("");
            let wait = args.get("wait").and_then(Value::as_bool).unwrap_or(false);
            let timeout = args.get("timeoutSec").and_then(Value::as_u64).unwrap_or(180);
            let attachments = args.get("attachments").cloned().map(serde_json::from_value)
                .transpose().map_err(|_| "invalid attachments")?.unwrap_or_default();
            let res = h.agent.send_delegation_message("local",tid, text, attachments, wait, timeout).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())?
        }
        "agent_wait" => {
            let ids: Vec<String> = serde_json::from_value(args["threadIds"].clone())
                .map_err(|_| "threadIds must be an array of strings".to_owned())?;
            let timeout = args.get("timeoutSec").and_then(Value::as_u64).unwrap_or(180);
            if ids.is_empty() || ids.len() > 64 {
                return Err("expected 1–64 delegated sessions".into());
            }
            for id in &ids { check_child(id)?; }
            let list = h.agent.delegation_batch(&ids, true, timeout).await?;
            json!({ "delegations": list })
        }
        "agent_status" => {
            let tid = args.get("threadId").and_then(Value::as_str).unwrap_or("");
            let res = h.agent.delegation_status(tid, false, 180).await?;
            serde_json::to_value(res).map_err(|e| e.to_string())?
        }
        "agent_cancel" => {
            let tid = args.get("threadId").and_then(Value::as_str).unwrap_or("");
            let res = h.agent.cancel_delegation_tree(tid)?;
            serde_json::to_value(res).map_err(|e| e.to_string())?
        }
        other => return Err(format!("unknown delegation tool: {other}")),
    };
    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())
}
