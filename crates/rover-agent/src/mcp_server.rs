//! Reverse Local MCP Server (`prover mcp`, MCP `2025-06-18` over stdio).
//!
//! Exposes PrismRover native workbench tools back to Claude Code / Codex / ACP
//! agents: `ask_user_question`, `spawn_worktree_worker`, `open_preview`,
//! `read_diff_comments`, `create_checkpoint`, and `read_repo_memory`.

use crate::mcp_pool::MAX_FRAME_BYTES;
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

pub trait McpHostBridge: Send + Sync {
    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;

    /// Product-specific bridges override the built-ins to advertise only
    /// tools that can actually execute in their permission scope.
    fn built_in_tools(&self) -> Vec<Value> {
        built_in_mcp_tools()
    }

    /// Optional dynamically federated tools (e.g. PrismRover-hosted MCP servers
    /// `mcp__<server_id>__<tool_name>` or active Swarm tools).
    fn extra_tools<'a>(&'a self) -> Pin<Box<dyn Future<Output = Vec<Value>> + Send + 'a>> {
        Box::pin(async { Vec::new() })
    }
}

pub fn local_mcp_tool_list() -> Value {
    Value::Array(built_in_mcp_tools())
}

pub(crate) fn built_in_mcp_tools() -> Vec<Value> {
    let mut tools = core_mcp_tools();
    tools.extend(hub_and_delegation_mcp_tools());
    tools
}

fn question_tool() -> Value {
    json!({
        "name": "ask_user_question",
        "description": "Ask one or more related questions in this session and wait for the user's choice or text. Call alone. Answers are not execution permissions. Never ask for credentials. If skipped, do not repeat or infer approval.",
        "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["title", "questions"],
            "properties": {
                "title": { "type": "string", "minLength": 1, "maxLength": 256 },
                "questions": {
                    "type": "array", "minItems": 1, "maxItems": 64,
                    "items": {
                        "type": "object",
                        "required": ["id", "prompt", "options"],
                        "additionalProperties": false,
                        "properties": {
                            "id": { "type": "string", "minLength": 1, "maxLength": 256 },
                            "prompt": { "type": "string", "minLength": 1, "maxLength": 32768 },
                            "context": { "type": "string", "maxLength": 8192 },
                            "multiSelect": { "type": "boolean" },
                            "allowCustom": { "type": "boolean" },
                            "options": {
                                "type": "array", "maxItems": 64,
                                "items": {
                                    "type": "object",
                                    "required": ["id", "label"],
                                    "additionalProperties": false,
                                    "properties": {
                                        "id": { "type": "string", "minLength": 1, "maxLength": 256 },
                                        "label": { "type": "string", "minLength": 1, "maxLength": 8192 },
                                        "description": { "type": "string", "maxLength": 8192 },
                                        "recommended": { "type": "boolean" }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    })
}

fn core_mcp_tools() -> Vec<Value> {
    json!([
        question_tool(),
        {
            "name": "spawn_worktree_worker",
            "description": "Spawn a child worktree and parallel worker agent thread for a subtask.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "prompt"],
                "properties": {
                    "repoId": { "type": "string", "description": "Optional repository ID (inferred from active worktree when omitted)." },
                    "name": { "type": "string" },
                    "prompt": { "type": "string" },
                    "provider": { "type": "string" },
                    "model": { "type": "string" },
                    "baseBranch": { "type": "string" }
                }
            }
        },
        {
            "name": "open_preview",
            "description": "Register a local preview in the current workspace. It stays private on the host.",
            "inputSchema": {
                "type": "object",
                "required": ["port"],
                "properties": {
                    "port": { "type": "integer" },
                    "label": { "type": "string" }
                }
            }
        },
        {
            "name": "read_diff_comments",
            "description": "Read the most recent submitted inline review in this conversation. No access to other conversations or unsent drafts.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" }
                }
            }
        },
        {
            "name": "create_checkpoint",
            "description": "Create an explicit hidden Git checkpoint snapshot of the active worktree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "summary": { "type": "string" }
                }
            }
        },
        {
            "name": "read_repo_memory",
            "description": "Read project-level persistent conventions, decisions, and pitfalls from .prover/memory/.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "paths": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "request_approval",
            "description": "Route a tool permission check to PrismRover's unified approval dock and wait for allow/deny decision.",
            "inputSchema": {
                "type": "object",
                "required": ["tool_name"],
                "properties": {
                    "tool_name": { "type": "string" },
                    "input": { "type": "object" },
                    "reason": { "type": "string" }
                }
            }
        },
        {
            "name": "browser_read",
            "description": "Read-only inspection of PrismRover's live built-in right-pane browser. Requires an active page share for your current session. Supports op: 'inspect' (URL, title, visible text, interactive DOM elements), 'visual_snapshot' (live screenshot image + URL/title), 'console_logs' (console & network errors), 'list_tabs' (shared foreground tab only), and 'assert'.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "required": ["op"],
                "properties": {
                    "op": { "type": "string", "enum": ["inspect", "visual_snapshot", "console_logs", "list_tabs", "assert"] },
                    "selector": { "type": "string" },
                    "text": { "type": "string" }
                }
            }
        },
        {
            "name": "browser_use",
            "description": "Inspect or drive PrismRover's live built-in right-pane browser with an independent virtual cursor. Read-only ops (inspect, visual_snapshot, console_logs, assert, list_tabs for the current tab) require an explicit share to this session, and interactive ops (click, fill, press_key, select, hover, scroll, navigate, back, forward, reload, set_viewport, design_pick, wait_for) require user approval or the browser toolbar's Agent Control toggle.",
            "inputSchema": {
                "type": "object",
                "required": ["op"],
                "properties": {
                    "op": { "type": "string" },
                    "target": { "type": "string" },
                    "text": { "type": "string" },
                    "key": { "type": "string" },
                    "url": { "type": "string" },
                    "selector": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "width": { "type": "integer" },
                    "height": { "type": "integer" },
                    "button": { "type": "string" },
                    "clickCount": { "type": "integer" },
                    "deltaY": { "type": "number" },
                    "timeoutMs": { "type": "integer" }
                }
            }
        },
        {
            "name": "computer_use",
            "description": "On-demand approval-gated desktop automation (Isolated Virtual Display or Background A11y window; requires Computer Use enabled in Settings). Supports inspect, visual_snapshot (returns image), move, click, fill, press_key, scroll, and assert.",
            "inputSchema": {
                "type": "object",
                "required": ["op"],
                "properties": {
                    "op": { "type": "string" },
                    "target": { "type": "string" },
                    "text": { "type": "string" },
                    "key": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "button": { "type": "string" },
                    "clickCount": { "type": "integer" },
                    "deltaY": { "type": "number" }
                }
            }
        },
        {
            "name": "rover_workbench_overview",
            "description": "Read-only: inspect the active project and session. The dedicated Rover workspace can summarize all projects.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "rover_list_context",
            "description": "Read-only: list enabled project memories. The dedicated Rover workspace can inspect the unified context hub.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "rover_search_threads",
            "description": "Read-only: search visible session titles in this project by keyword or status.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "status": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_save_memory",
            "description": "Write only on explicit user request. Save a global personal memory. For updates supply both the id and the exact expectedUpdatedAt from rover_list_context. Pinned memories are shared with future agent requests across projects. Omit pinned unless requested.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "content"],
                "properties": {
                    "id": { "type": "string" },
                    "expectedUpdatedAt": { "type": "string" },
                    "title": { "type": "string" },
                    "category": { "type": "string" },
                    "content": { "type": "string" },
                    "pinned": { "type": "boolean" }
                }
            }
        },
        {
            "name": "rover_create_schedule",
            "description": "Write (approval-gated): create a recurring 5-field cron automation trigger.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "spec", "prompt"],
                "properties": {
                    "name": { "type": "string" },
                    "spec": { "type": "string" },
                    "prompt": { "type": "string" },
                    "repoId": { "type": "string" },
                    "provider": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_upsert_bot",
            "description": "Write (approval-gated): create or update a reusable PrismRover Bot.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "systemPrompt"],
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "icon": { "type": "string" },
                    "systemPrompt": { "type": "string" },
                    "repoId": { "type": "string" },
                    "provider": { "type": "string" },
                    "model": { "type": "string" },
                    "policy": { "type": "string" },
                    "scheduleEvery": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_dispatch_worker",
            "description": "Write (approval-gated): spawn a child thread (optionally in an isolated worktree) in a repository and send an initial prompt.",
            "inputSchema": {
                "type": "object",
                "required": ["repoId", "prompt"],
                "properties": {
                    "repoId": { "type": "string" },
                    "name": { "type": "string" },
                    "prompt": { "type": "string" },
                    "provider": { "type": "string" },
                    "model": { "type": "string" },
                    "worktreeId": { "type": "string" }
                }
            }
        }
    ])
    .as_array()
    .cloned()
    .unwrap_or_default()
}

fn hub_and_delegation_mcp_tools() -> Vec<Value> {
    json!([
        {
            "name": "rover_skill_list",
            "description": "Read-only: list PrismRover-hosted universal Skills shared across all agent frameworks (Codex, Claude Code, ACP, API).",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "repoId": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_skill_read",
            "description": "Read-only: load full SKILL.md instructions (or a relative file inside a skill) from PrismRover's universal Skill Hub.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "file": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_skill_install",
            "description": "Add a new inline skill to this project. Use the host Hub for external imports or global changes.",
            "inputSchema": {
                "type": "object",
                "required": ["sourceKind", "id", "content"],
                "properties": {
                    "sourceKind": { "type": "string", "enum": ["inline"] },
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "content": { "type": "string" },
                    "scope": { "type": "string", "enum": ["repo"] }
                }
            }
        },
        {
            "name": "rover_skill_remove",
            "description": "Remove an agent-installed skill from this project.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" },
                    "scope": { "type": "string", "enum": ["repo"] }
                }
            }
        },
        {
            "name": "rover_mcp_list",
            "description": "Read-only: list PrismRover-hosted universal MCP servers shared across all frameworks.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "rover_mcp_install",
            "description": "Propose a disabled project MCP server. Its host owner must review and enable it.",
            "inputSchema": {
                "type": "object",
                "required": ["id", "name", "transport"],
                "properties": {
                    "id": { "type": "string" },
                    "name": { "type": "string" },
                    "description": { "type": "string" },
                    "transport": { "type": "string", "enum": ["stdio", "http"] },
                    "command": { "type": "string" },
                    "args": { "type": "array", "items": { "type": "string" } },
                    "url": { "type": "string" },
                    "scope": { "type": "string", "enum": ["repo"] }
                }
            }
        },
        {
            "name": "rover_mcp_remove",
            "description": "Remove an agent-proposed MCP registration in this project.",
            "inputSchema": {
                "type": "object",
                "required": ["id"],
                "properties": {
                    "id": { "type": "string" }
                }
            }
        },
        {
            "name": "rover_mcp_call",
            "description": "Invoke a tool on any enabled PrismRover-hosted MCP server via the shared MCP process pool.",
            "inputSchema": {
                "type": "object",
                "required": ["serverId", "toolName"],
                "properties": {
                    "serverId": { "type": "string" },
                    "toolName": { "type": "string" },
                    "arguments": { "type": "object" }
                }
            }
        },
        {
            "name": "agent_list_available",
            "description": "Read-only: list all available agent frameworks, instances, models, and API profiles on this host.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "agent_invoke",
            "description": "Invoke another agent framework (Codex, Claude Code, OpenCode, Pi, API). Use mode='consult' for synchronous read-only consultation or mode='delegate' for asynchronous isolated-worktree execution (depth<=3, max 4 children, never escalates policy).",
            "inputSchema": {
                "type": "object",
                "required": ["provider", "prompt"],
                "properties": {
                    "mode": { "type": "string", "enum": ["consult", "delegate"] },
                    "provider": { "type": "string" },
                    "model": { "type": "string" },
                    "profileId": { "type": "string" },
                    "instanceId": { "type": "string" },
                    "role": { "type": "string" },
                    "prompt": { "type": "string" },
                    "policy": { "type": "string" },
                    "timeoutSec": { "type": "integer" }
                }
            }
        },
        {
            "name": "agent_send_message",
            "description": "Send a follow-up message to an existing delegated/consulted child agent thread.",
            "inputSchema": {
                "type": "object",
                "required": ["threadId", "text"],
                "properties": {
                    "threadId": { "type": "string" },
                    "text": { "type": "string" },
                    "wait": { "type": "boolean" },
                    "timeoutSec": { "type": "integer" }
                }
            }
        },
        {
            "name": "agent_wait",
            "description": "Check up to 64 of your delegated children in order. Blocked children need a decision. A timed_out result does not cancel a running child.",
            "inputSchema": {
                "type": "object",
                "required": ["threadIds"],
                "properties": {
                    "threadIds": { "type": "array", "minItems": 1, "maxItems": 64, "items": { "type": "string", "minLength": 1, "maxLength": 128 } },
                    "timeoutSec": { "type": "integer" }
                }
            }
        },
        {
            "name": "agent_status",
            "description": "Read-only: inspect status, latest output, diff counts, and token usage of a delegated child agent thread.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "required": ["threadId"],
                "properties": {
                    "threadId": { "type": "string" }
                }
            }
        },
        {
            "name": "agent_cancel",
            "description": "Cancel a delegated child agent thread and any nested descendant threads immediately.",
            "inputSchema": {
                "type": "object",
                "required": ["threadId"],
                "properties": {
                    "threadId": { "type": "string" }
                }
            }
        }
    ])
    .as_array()
    .cloned()
    .unwrap_or_default()
}

/// Formats Swarm-specific MCP tool metadata for `prover mcp` extra_tools when a thread
/// belongs to an active Swarm (`PRISM_ROVER_SWARM_ID` + `PRISM_ROVER_SWARM_MEMBER`).
pub fn swarm_mcp_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "swarm_board_read",
            "description": "Read-only: read messages from the shared Swarm message board.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": {
                "type": "object",
                "properties": {
                    "sinceSeq": { "type": "integer" },
                    "limit": { "type": "integer" }
                }
            }
        }),
        json!({
            "name": "swarm_board_post",
            "description": "Post a message to the shared Swarm message board. Include @member or @all to wake idle teammates.",
            "inputSchema": {
                "type": "object",
                "required": ["text"],
                "properties": {
                    "text": { "type": "string" },
                    "kind": { "type": "string", "enum": ["post", "brief", "review", "task"] }
                }
            }
        }),
        json!({
            "name": "swarm_task_list",
            "description": "Read-only: list all tasks in the Swarm task ledger.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        }),
        json!({
            "name": "swarm_task_claim",
            "description": "Claim an unassigned pending task in the Swarm task ledger.",
            "inputSchema": {
                "type": "object",
                "required": ["taskId"],
                "properties": { "taskId": { "type": "string" } }
            }
        }),
        json!({
            "name": "swarm_task_update",
            "description": "Create a task with a title or patch your claimed task by taskId. Only the coordinator can reassign tasks. Status: pending|claimed|in_progress|review|done|blocked.",
            "inputSchema": {
                "type": "object",
                "anyOf": [{"required":["title"]},{"required":["taskId"]}],
                "properties": {
                    "taskId": { "type": "string" },
                    "title": { "type": "string" },
                    "description": { "type": "string" },
                    "status": { "type": "string" },
                    "ownerMember": { "type": "string" },
                    "resultSummary": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "swarm_spawn_member",
            "description": "Coordinator-only: add a new heterogeneous agent member (codex/claude_code/acp/api) to this Swarm.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "provider"],
                "properties": {
                    "name": { "type": "string" },
                    "role": { "type": "string" },
                    "provider": { "type": "string" },
                    "model": { "type": "string" },
                    "workspaceMode": { "type": "string", "enum": ["inherit", "worktree"] },
                    "brief": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "swarm_request_merge",
            "description": "Signal that your isolated worktree branch is ready for verification and human-confirmed merge into the target branch.",
            "inputSchema": {
                "type": "object",
                "required": ["summary"],
                "properties": { "summary": { "type": "string" } }
            }
        }),
    ]
}

/// Serves MCP JSON-RPC 2.0 over arbitrary async `reader` / `writer` (stdin/stdout in `prover mcp`).
pub async fn serve_local_mcp_stdio<R, W>(
    reader: R,
    mut writer: W,
    bridge: &dyn McpHostBridge,
) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let read_only = std::env::var_os("PRISM_ROVER_READ_ONLY").is_some();
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = (&mut reader)
            .take((MAX_FRAME_BYTES + 1) as u64)
            .read_until(b'\n', &mut line)
            .await?;
        if n == 0 {
            return Ok(());
        }
        // Do not try to find the next newline after a truncated request. A
        // suffix of a rejected frame must never become a new tool invocation.
        if n > MAX_FRAME_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "MCP request too large",
            ));
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        if let Some(response) = dispatch_line(&line, bridge, read_only).await {
            let encoded = encode_response(&response)?;
            writer.write_all(&encoded).await?;
            writer.flush().await?;
        }
    }
}

fn rpc_error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code, "message":message}})
}

async fn dispatch_line(line: &[u8], bridge: &dyn McpHostBridge, read_only: bool) -> Option<Value> {
    let Ok(req) = serde_json::from_slice::<Value>(line) else {
        return Some(rpc_error(Value::Null, -32700, "Parse error"));
    };
    // Ignore replies and notifications. Neither can authorize an invocation.
    if req.get("method").is_none() && (req.get("result").is_some() || req.get("error").is_some()) {
        return None;
    }
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    if req["jsonrpc"] != "2.0"
        || method.is_empty()
        || req.get("error").is_some()
        || req.get("result").is_some()
    {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    let id_val = req.get("id")?.clone();
    if !(id_val.is_string() || id_val.is_i64() || id_val.is_u64()) {
        return Some(rpc_error(Value::Null, -32600, "Invalid Request"));
    }
    if req.get("params").is_some_and(|v| !v.is_object()) {
        return Some(rpc_error(id_val, -32602, "Expected object parameters"));
    }
    Some(match method {
        "ping" => json!({"jsonrpc":"2.0","id":id_val,"result":{}}),
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id_val,
            "result": {
                "protocolVersion": "2025-06-18",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "prover-mcp", "version": env!("CARGO_PKG_VERSION") }
            }
        }),
        "tools/list" => {
            let mut tools = bridge.built_in_tools();
            if read_only {
                tools.retain(|item| item["name"].as_str().is_some_and(crate::read_only_tool));
            } else {
                tools.extend(bridge.extra_tools().await);
            }
            json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": tools }
            })
        }
        "tools/call" => {
            let name = req
                .pointer("/params/name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let args = req
                .pointer("/params/arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let result = if name.is_empty() || !args.is_object() {
                Err("a tool name and object arguments are required".into())
            } else if read_only
                && (!crate::read_only_tool(name)
                    || !bridge.built_in_tools().iter().any(|t| t["name"] == name))
            {
                Err("tool unavailable in a read-only turn".into())
            } else {
                bridge.call_tool(name, args).await
            };
            match result {
                Ok(val) => {
                    let content = if let Some(blocks) =
                        val.get("_mcpContent").and_then(Value::as_array)
                    {
                        Value::Array(blocks.clone())
                    } else {
                        json!([{ "type": "text", "text": serde_json::to_string_pretty(&val).unwrap_or_default() }])
                    };
                    json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": content,
                            "isError": false
                        }
                    })
                }
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": id_val,
                    "result": {
                        "content": [{ "type": "text", "text": err }],
                        "isError": true
                    }
                }),
            }
        }
        _ => rpc_error(id_val, -32601, "Method not found"),
    })
}

// Bound the serialized representation as well as the incoming frame. Escaping
// text and embedding an image may otherwise amplify an already large reply.
#[derive(Default)]
struct Frame(Vec<u8>);
impl std::io::Write for Frame {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() >= MAX_FRAME_BYTES - self.0.len() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "MCP response too large",
            ));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn encode_response(response: &Value) -> std::io::Result<Vec<u8>> {
    let mut frame = Frame::default();
    if serde_json::to_writer(&mut frame, response).is_err() {
        frame.0.clear();
        // The action may have completed. Avoid prompting an automatic retry.
        let err = rpc_error(
            response["id"].clone(),
            -32603,
            "MCP response too large. Check the result before retrying.",
        );
        serde_json::to_writer(&mut frame, &err)?;
    }
    frame.0.push(b'\n');
    Ok(frame.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[derive(Default)]
    struct Probe(AtomicUsize);

    impl McpHostBridge for Probe {
        fn call_tool<'a>(
            &'a self,
            _: &'a str,
            _: Value,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Ok(json!({"ok":true})) })
        }
    }

    #[tokio::test]
    async fn malformed_envelopes_never_invoke_tools_or_hide_the_next_request() {
        let probe = Probe::default();
        let input = concat!(
            "bad-request-contents\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"tools/call","params":{"name":"open_preview"}}"#,
            "\n",
            r#"{"id":3,"method":"tools/call","params":{"name":"open_preview"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":{},"method":"tools/call","params":{"name":"open_preview"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":null,"method":"tools/call","params":{"name":"open_preview"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":1.9,"method":"tools/call","params":{"name":"open_preview"}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":42}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":"health","method":"ping"}"#,
            "\r\n",
            r#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"read_diff_comments"}}"#
        );
        let mut out = Vec::new();
        serve_local_mcp_stdio(input.as_bytes(), &mut out, &probe)
            .await
            .unwrap();
        assert_eq!(probe.0.load(Ordering::SeqCst), 1);
        let text = String::from_utf8(out).unwrap();
        assert!(!text.contains("bad-request-contents"));
        let rows: Vec<Value> = text
            .lines()
            .map(|r| serde_json::from_str(r).unwrap())
            .collect();
        assert_eq!(rows.len(), 8);
        assert_eq!(rows[0]["error"]["code"], -32700);
        for row in &rows[1..5] {
            assert_eq!(row["error"]["code"], -32600);
        }
        assert_eq!(rows[5]["error"]["code"], -32602);
        assert_eq!(rows[6], json!({"jsonrpc":"2.0","id":"health","result":{}}));
        assert_eq!(rows[7]["result"]["isError"], false);
    }

    #[tokio::test]
    async fn planning_bridge_only_executes_its_published_read_only_tools() {
        let probe = Probe::default();
        for name in [
            "read_file",
            "swarm_task_list",
            "create_checkpoint",
            "dynamic__read",
            "read_diff_comments",
        ] {
            let request =
                json!({"jsonrpc":"2.0","id":"check","method":"tools/call","params":{"name":name}});
            let row = dispatch_line(&serde_json::to_vec(&request).unwrap(), &probe, true)
                .await
                .unwrap();
            assert_eq!(row["result"]["isError"], name != "read_diff_comments");
        }
        assert_eq!(probe.0.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn oversized_response_is_an_error_for_the_same_request_without_partial_output() {
        let response = json!({"jsonrpc":"2.0","id":"chart","result":"a".repeat(MAX_FRAME_BYTES)});
        let frame = encode_response(&response).unwrap();
        assert!(frame.len() < 512);
        assert!(frame.ends_with(b"\n"));
        let msg: Value = serde_json::from_slice(&frame).unwrap();
        assert_eq!(msg["id"], "chart");
        assert_eq!(msg["error"]["code"], -32603);
        assert!(msg.get("result").is_none());
    }

    #[tokio::test]
    async fn oversized_frame_stops_before_a_partial_or_following_tool_call() {
        let probe = Probe::default();
        let mut input = vec![b' '; MAX_FRAME_BYTES + 1];
        input.extend_from_slice(b"\n");
        input.extend_from_slice(br#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"read_diff_comments"}}"#);
        let mut out = Vec::new();
        let result = serve_local_mcp_stdio(&input[..], &mut out, &probe).await;
        assert_eq!(probe.0.load(Ordering::SeqCst), 0);
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::InvalidData);
        assert!(out.is_empty());
    }
}
