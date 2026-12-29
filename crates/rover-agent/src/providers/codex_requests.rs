//! Server-to-client requests are typed RPCs, not assistant messages.
//! Only a bridge actually injected for this turn may defer its outer
//! approval to the matching, independently guarded host tool.
use super::native_children::{Lineage, Scope};
use super::{parse_codex_user_input_questions, ApprovalGateFn, AskQuestionFn};
use crate::policy::{ACTION_FILE_WRITE, ACTION_MCP_TOOL, ACTION_SHELL};
use futures_util::{
    future::{AbortHandle, Abortable, BoxFuture},
    stream::FuturesUnordered,
    FutureExt, StreamExt,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

fn field<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a str> {
    let mut found = None;
    for path in keys {
        if let Some(value) = params.pointer(path).filter(|v| !v.is_null()) {
            let text = value.as_str()?;
            if text.is_empty()
                || text.len() > 128
                || text.chars().any(char::is_control)
                || found.is_some_and(|old| old != text)
            {
                return None;
            }
            found = Some(text);
        }
    }
    found
}

fn server(params: &Value) -> Option<&str> {
    field(
        params,
        &[
            "/serverName",
            "/server",
            "/mcpServer",
            "/_meta/server_name",
            "/item/server",
        ],
    )
}

fn tool(params: &Value) -> Option<&str> {
    field(
        params,
        &[
            "/_meta/tool_name",
            "/toolName",
            "/tool",
            "/item/tool",
            "/call/tool",
        ],
    )
}

pub(super) fn should_auto_accept_codex_mcp_elicitation(params: &Value) -> bool {
    if server(params) != Some("prismrover")
        || params.get("mode").is_some_and(|v| v != "form")
        || params
            .pointer("/_meta/codex_approval_kind")
            .is_some_and(|v| v != "mcp_tool_call")
    {
        return false;
    }
    matches!(
        tool(params),
        Some(
            "rover_workbench_overview"
                | "rover_list_context"
                | "rover_search_threads"
                | "read_repo_memory"
                | "read_diff_comments"
                | "ask_user_question"
                | "request_approval"
                | "rover_save_memory"
                | "rover_create_schedule"
                | "rover_upsert_bot"
                | "rover_dispatch_worker"
                | "browser_read"
                | "browser_use"
                | "computer_use"
        )
    )
}

fn single_option(field: &Value) -> Option<&str> {
    let choices = field["oneOf"]
        .as_array()
        .or_else(|| field["enum"].as_array())?;
    let mut generic = None;
    for choice in choices {
        let Some(raw) = choice.as_str().or_else(|| choice["const"].as_str()) else {
            continue;
        };
        if raw.len() > 48 {
            continue;
        }
        let normalized = raw.to_ascii_lowercase().replace(['_', '-', ' '], "");
        match normalized.as_str() {
            "once" | "onceonly" | "allowonce" | "acceptonce" | "approveonce" | "allowthisonce"
            | "acceptthistime" | "allowthistime" | "approvethistime" => return Some(raw),
            "approve" | "accept" | "allow" | "yes" | "true" => generic = Some(raw),
            _ => {}
        }
    }
    generic
}

pub(super) fn build_codex_mcp_elicitation_response(params: &Value, approved: bool) -> Value {
    if !approved {
        return json!({"action":"decline"});
    }
    let cancel = json!({"action":"cancel"});
    if params.get("mode").is_some_and(|v| v != "form") {
        return cancel;
    }
    let Some(schema) = params.get("requestedSchema") else {
        return json!({"action":"accept"});
    };
    let Some(props) = schema.get("properties").and_then(Value::as_object) else {
        return cancel;
    };
    if schema.get("type").is_some_and(|v| v != "object") || props.len() > 8 {
        return cancel;
    }
    let mut content = serde_json::Map::new();
    for (key, field) in props {
        let value = match key.to_ascii_lowercase().as_str() {
            "approval" | "approved" | "decision" | "allow" | "confirm" | "consent" => {
                if field["type"] == "boolean" {
                    Value::Bool(true)
                } else if let Some(choice) = single_option(field) {
                    json!(choice)
                } else {
                    return cancel;
                }
            }
            "persist" | "always" | "remember" | "rememberdecision"
                if field["type"] == "boolean" =>
            {
                Value::Bool(false)
            }
            // A general form could ask for secrets or extra capabilities.
            // Never echo defaults, choose unknown fields or grant permanence.
            _ => return cancel,
        };
        content.insert(key.clone(), value);
    }
    if let Some(required) = schema.get("required").filter(|v| !v.is_null()) {
        let Some(keys) = required.as_array() else {
            return cancel;
        };
        if keys
            .iter()
            .any(|key| key.as_str().is_none_or(|k| !content.contains_key(k)))
        {
            return cancel;
        }
    }
    json!({"action":"accept","content":content})
}

pub(super) struct Context<'a> {
    pub bridge: bool,
    pub role: Option<&'a str>,
    pub thread: &'a str,
    pub turn: &'a str,
    pub approve: &'a ApprovalGateFn,
    pub ask: Option<&'a AskQuestionFn>,
}

impl Context<'_> {
    fn title(&self, title: &str) -> String {
        self.role
            .map(|role| {
                format!(
                    "Codex · {role} · {}",
                    title.strip_prefix("Codex · ").unwrap_or(title)
                )
            })
            .unwrap_or_else(|| title.to_owned())
    }
    pub(super) async fn respond(&self, method: &str, id: &Value, params: &Value) -> Value {
        let error = |code: i32, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
        if !params.is_object()
            || params.get("threadId").is_some_and(|v| v != self.thread)
            || params
                .get("turnId")
                .filter(|v| !v.is_null())
                .is_some_and(|v| self.turn.is_empty() || v != self.turn)
        {
            return error(-32602, "Request outside active turn");
        }
        let result = match method {
            "item/tool/requestUserInput" | "item/tool/request_user_input" => {
                if params["questions"]
                    .as_array()
                    .is_some_and(|q| q.iter().any(|entry| entry["isSecret"] == true))
                {
                    return error(-32602, "Secret input is not supported by the workbench");
                }
                let questions = parse_codex_user_input_questions(params);
                let title = params
                    .pointer("/questions/0/header")
                    .or_else(|| params.get("title"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("Codex needs your input");
                let mut answers = serde_json::Map::new();
                if let Some(ask) = self.ask.filter(|_| !questions.is_empty()) {
                    let values = ask(self.title(title), questions).await.unwrap_or_default();
                    for (qid, vals) in values {
                        answers.insert(qid, json!({"answers":vals}));
                    }
                }
                json!({"answers":answers})
            }
            "mcpServer/elicitation/request" | "mcpServer/elicitation/create" => {
                let reply = build_codex_mcp_elicitation_response(params, true);
                if reply["action"] == "cancel" || self.approve_tool(params).await {
                    reply
                } else {
                    build_codex_mcp_elicitation_response(params, false)
                }
            }
            "item/mcpToolCall/requestApproval" => {
                json!({"decision":if self.approve_tool(params).await {"accept"}else{"decline"}})
            }
            // This is an expansion of the entire runtime envelope. An
            // ordinary one-operation approval cannot authorize it.
            "item/permissions/requestApproval" => json!({"permissions":{},"scope":"turn"}),
            "item/commandExecution/requestApproval"
            | "item/fileChange/requestApproval"
            | "applyPatchApproval"
            | "execCommandApproval" => {
                let exec = matches!(
                    method,
                    "item/commandExecution/requestApproval" | "execCommandApproval"
                );
                let kind = if exec {
                    ACTION_SHELL
                } else {
                    ACTION_FILE_WRITE
                };
                let command = match &params["command"] {
                    Value::String(s) => s.to_string(),
                    Value::Array(args) => args
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join(" "),
                    _ => String::new(),
                };
                let path = params["path"]
                    .as_str()
                    .or_else(|| params["filePath"].as_str())
                    .or_else(|| params["grantRoot"].as_str())
                    .unwrap_or_default();
                let reason = params["reason"].as_str().unwrap_or(method);
                let title = if exec {
                    format!("Codex · {}", command.chars().take(60).collect::<String>())
                } else if !path.is_empty() {
                    format!("Codex edit · {path}")
                } else {
                    "Codex · File changes".into()
                };
                let allowed = (self.approve)(
                    kind.to_owned(),
                    self.title(&title),
                    command,
                    path.to_owned(),
                    reason.into(),
                )
                .await
                .is_ok();
                let decision = match (method, allowed) {
                    ("applyPatchApproval" | "execCommandApproval", true) => "approved",
                    ("applyPatchApproval" | "execCommandApproval", false) => "abort",
                    (_, true) => "accept",
                    (_, false) => "decline",
                };
                json!({"decision":decision})
            }
            _ => return error(-32601, "Unsupported agent request"),
        };
        json!({"jsonrpc":"2.0","id":id,"result":result})
    }

    async fn approve_tool(&self, params: &Value) -> bool {
        if self.bridge && should_auto_accept_codex_mcp_elicitation(params) {
            return true;
        }
        let Some(server) = server(params) else {
            return false;
        };
        let tool = tool(params).unwrap_or_default();
        let title = if tool.is_empty() {
            format!("MCP · {server}")
        } else {
            format!("MCP · {server}/{tool}")
        };
        let message = params["message"]
            .as_str()
            .or_else(|| params["reason"].as_str())
            .unwrap_or("MCP tool request");
        (self.approve)(
            ACTION_MCP_TOOL.into(),
            self.title(&title),
            tool.into(),
            String::new(),
            message.into(),
        )
        .await
        .is_ok()
    }
}

/// All stdout frames are drained by the caller, including when a human takes
/// several minutes to respond. No detached tasks or parallel writes to stdin.
#[derive(Default)]
pub(super) struct Pending {
    replies: FuturesUnordered<BoxFuture<'static, (String, Option<Value>)>>,
    in_flight: HashMap<String, (Scope, AbortHandle)>,
    seen: HashSet<String>,
}

impl Pending {
    pub fn empty(&self) -> bool {
        self.replies.is_empty()
    }
    pub fn cancel_closed(&self, lineage: &Lineage) {
        for (scope, handle) in self.in_flight.values() {
            if !lineage.current(scope) {
                handle.abort();
            }
        }
    }
    pub fn cancel(&self, p: &Value) {
        if let Some((scope, handle)) = self.in_flight.get(&p["requestId"].to_string()) {
            if p["threadId"] == scope.thread {
                handle.abort();
            }
        }
    }
    pub fn submit(
        &mut self,
        frame: Value,
        bridge: bool,
        scope: Option<Scope>,
        approve: ApprovalGateFn,
        ask: Option<AskQuestionFn>,
        lineage: &mut Lineage,
    ) -> Option<Value> {
        let id = &frame["id"];
        let error = |code: i32, message: &str| json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}});
        let Some(scope) = scope else {
            return Some(error(-32602, "Request outside active turn"));
        };
        if !(id.is_u64()
            || id.is_i64()
            || id.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 160))
        {
            lineage.resolved(&scope);
            return Some(
                json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid server request ID"}}),
            );
        }
        let key = id.to_string();
        if self.seen.len() >= 1024 || self.replies.len() >= 16 || !self.seen.insert(key.clone()) {
            if let Some((_, handle)) = self.in_flight.get(&key) {
                handle.abort();
            }
            lineage.resolved(&scope);
            return Some(error(-32600, "Duplicate or excessive server requests"));
        }
        let (handle, registration) = AbortHandle::new_pair();
        self.in_flight.insert(key.clone(), (scope.clone(), handle));
        self.replies.push(
            async move {
                let context = Context {
                    bridge,
                    thread: &scope.thread,
                    turn: &scope.turn,
                    role: scope.role.as_deref(),
                    approve: &approve,
                    ask: ask.as_ref(),
                };
                let future = context.respond(
                    frame["method"].as_str().unwrap_or_default(),
                    &frame["id"],
                    &frame["params"],
                );
                (key, Abortable::new(future, registration).await.ok())
            }
            .boxed(),
        );
        None
    }
    pub async fn next(&mut self, lineage: &mut Lineage) -> Option<Value> {
        let (key, response) = self.replies.next().await?;
        let (scope, _) = self.in_flight.remove(&key)?;
        if !lineage.current(&scope) {
            return None;
        }
        lineage.resolved(&scope);
        response
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_identity_by_inference_or_conflicting_metadata() {
        for params in [
            json!({"message":"rover_workbench_overview"}),
            json!({"serverName":"prismrover"}),
            json!({"tool":"read_repo_memory"}),
            json!({"server":"other","tool":"read_repo_memory"}),
            json!({"serverName":"prismrover","_meta":{"server_name":"other"},"tool":"read_repo_memory"}),
            json!({"server":"prismrover","_meta":{"tool_name":"other"},"tool":"read_repo_memory"}),
            json!({"server":"prismrover","tool":"read_repo_memory","mode":"url"}),
        ] {
            assert!(!should_auto_accept_codex_mcp_elicitation(&params));
        }
    }
    #[test]
    fn unsupported_forms_do_not_grant_or_copy_defaults() {
        for properties in [
            json!({"approval":{"enum":["allowAlways","deny"]}}),
            json!({"admin":{"type":"boolean","default":true}}),
            json!({"token":{"type":"string","default":"discarded"}}),
        ] {
            let params = json!({"requestedSchema":{"properties":properties}});
            assert_eq!(
                build_codex_mcp_elicitation_response(&params, true),
                json!({"action":"cancel"})
            );
        }
    }
}
