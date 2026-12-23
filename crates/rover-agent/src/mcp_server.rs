//! Reverse Local MCP Server (`prover mcp`, MCP `2025-06-18` over stdio).
//!
//! Exposes PrismRover native workbench tools back to Claude Code / Codex / ACP
//! agents: `ask_user_question`, `spawn_worktree_worker`, `open_preview`,
//! `read_diff_comments`, `create_checkpoint`, and `read_repo_memory`.

use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

pub trait McpHostBridge: Send + Sync {
    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;
}

pub fn local_mcp_tool_list() -> Value {
    json!([
        {
            "name": "ask_user_question",
            "description": "Ask the user a structured multiple-choice question card in PrismRover UI and wait for their answer.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "questions"],
                "properties": {
                    "title": { "type": "string" },
                    "questions": { "type": "array" }
                }
            }
        },
        {
            "name": "spawn_worktree_worker",
            "description": "Spawn a child worktree and parallel worker agent thread for a subtask.",
            "inputSchema": {
                "type": "object",
                "required": ["name", "prompt"],
                "properties": {
                    "name": { "type": "string" },
                    "prompt": { "type": "string" },
                    "provider": { "type": "string" },
                    "baseBranch": { "type": "string" }
                }
            }
        },
        {
            "name": "open_preview",
            "description": "Open or forward a local dev-server port in PrismRover's Preview & Design Mode panel.",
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
            "description": "Read pending inline diff review comments attached to the current worktree/thread.",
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
            "name": "browser_use",
            "description": "Inspect or drive PrismRover's live built-in right-pane browser with an independent virtual cursor. Read-only ops (inspect, visual_snapshot, console_logs, assert, list_tabs) are allowed immediately whenever the user has a browser tab open; interactive ops (click, fill, press_key, select, hover, scroll, navigate, back, forward, reload, set_viewport, design_pick, wait_for) require user approval or the browser toolbar's Agent Control toggle.",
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
            "description": "Read-only: inspect all registered repos, worktrees, active/blocked threads, pending approvals, bots, schedules, and memory counts across PrismRover.",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "rover_list_context",
            "description": "Read-only: list unified context across PrismRover (global personal memories, cross-repo .prover/memory/, discovered AGENTS.md/CLAUDE.md/prover.yaml, skills, MCP tools).",
            "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "rover_search_threads",
            "description": "Read-only: search threads across all projects by keyword or status.",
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
            "description": "Write (approval-gated): save or update a persistent global personal memory in Rover's unified context hub.",
            "inputSchema": {
                "type": "object",
                "required": ["title", "content"],
                "properties": {
                    "id": { "type": "string" },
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
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = req.get("id").cloned();
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        if id.is_none() {
            // Notifications (e.g., notifications/initialized) require no response.
            continue;
        }
        let id_val = id.unwrap();
        let response = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "prover-mcp", "version": env!("CARGO_PKG_VERSION") }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": local_mcp_tool_list() }
            }),
            "tools/call" => {
                let name = req
                    .pointer("/params/name")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let args = req
                    .pointer("/params/arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                match bridge.call_tool(name, args).await {
                    Ok(val) => {
                        let content = if let Some(blocks) = val.get("_mcpContent").and_then(Value::as_array) {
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
            _ => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "error": { "code": -32601, "message": format!("method not found: {method}") }
            }),
        };
        let mut encoded = serde_json::to_string(&response).unwrap_or_default();
        encoded.push('\n');
        writer.write_all(encoded.as_bytes()).await?;
        writer.flush().await?;
    }
    Ok(())
}
