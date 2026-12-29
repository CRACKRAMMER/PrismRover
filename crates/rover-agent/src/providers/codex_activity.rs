//! Public Codex activity, scoped to the foreground turn. The assistant stream
//! carries the reply only. Reasoning content, provider IDs, MCP arguments,
//! session data and patch bodies do not enter the chat event payload.
use crate::manager::{classify_tool_error_code, extract_tool_media, rand_hex};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(crate) type Observer = Arc<dyn Fn(&'static str, Value) + Send + Sync>;
const MAX_ITEMS: usize = 4096;
const MAX_NOTES: usize = 128;
const MAX_NOTE_BYTES: usize = 64 * 1024;

/// A completed item can carry text not sent as deltas. Keep one bounded
/// buffer per message and reconcile its authoritative completion exactly
/// once. Interleaving other messages must not reorder persisted Markdown.
#[derive(Default)]
pub(super) struct Replies {
    index: HashMap<String, usize>,
    messages: Vec<(String, bool)>,
    bytes: usize,
    live: Option<usize>,
    last_newlines: usize,
}

impl Replies {
    fn slot(&mut self, key: &str) -> Result<usize, String> {
        if let Some(index) = self.index.get(key) {
            return Ok(*index);
        }
        let index = self.messages.len();
        if index >= MAX_ITEMS {
            return Err("too many Codex messages in one turn".into());
        }
        self.index.insert(key.into(), index);
        self.messages.push((String::new(), false));
        Ok(index)
    }

    pub(super) fn suppress(&mut self, item: &Value) -> Result<(), String> {
        if let Some(key) = id(&item["id"]) {
            let index = self.slot(key)?;
            let (text, closed) = &mut self.messages[index];
            self.bytes -= text.len();
            text.clear();
            *closed = true;
        }
        Ok(())
    }

    pub(super) fn receive(
        &mut self,
        key: &Value,
        text: &Value,
        completed: bool,
        emit: &super::EmitDeltaFn,
    ) -> Result<(), String> {
        let Some(key) = id(key) else { return Ok(()) };
        let content = text.as_str().unwrap_or_default();
        if !completed && content.is_empty() {
            return Ok(());
        }
        let index = self.slot(key)?;
        let (prior, closed) = &mut self.messages[index];
        if *closed {
            return Ok(());
        }
        *closed = completed;
        if content.is_empty() {
            return Ok(());
        }
        let suffix = if completed {
            self.bytes -= prior.len();
            content.strip_prefix(prior.as_str())
        } else {
            Some(content)
        };
        self.bytes += content.len();
        if self.bytes > 8 * 1024 * 1024 {
            return Err("Codex reply exceeded 8 MiB".into());
        }
        if completed {
            prior.clear();
        }
        prior.push_str(content);
        // Deltas can only append. Non-prefix corrections or out-of-order
        // completions are reconciled by the definitive assistant_message.
        if let Some(part) = suffix.filter(|s| !s.is_empty()) {
            if self.live.is_some_and(|n| n > index) {
                return Ok(());
            }
            if self.live.is_some_and(|n| n < index) {
                let sep = separator(self.last_newlines, part);
                if !sep.is_empty() {
                    emit(sep);
                }
            }
            self.live = Some(index);
            self.last_newlines = trailing_breaks(prior);
            emit(part);
        }
        Ok(())
    }

    pub(super) fn finish(self) -> String {
        let mut text = String::with_capacity(self.bytes);
        for (part, _) in self.messages {
            if part.is_empty() {
                continue;
            }
            if !text.is_empty() {
                text.push_str(separator(trailing_breaks(&text), &part));
            }
            text.push_str(&part);
        }
        text
    }
}

fn trailing_breaks(text: &str) -> usize {
    text.as_bytes()
        .iter()
        .rev()
        .take(2)
        .take_while(|&&c| c == b'\n')
        .count()
}

fn separator(before: usize, after: &str) -> &'static str {
    match before
        + after
            .as_bytes()
            .iter()
            .take(2)
            .take_while(|&&c| c == b'\n')
            .count()
    {
        0 => "\n\n",
        1 => "\n",
        _ => "",
    }
}

/// Only account quota events are unscoped. A missing identity is never a
/// wildcard, and a stray turnId cannot mask a different turn.id.
pub(super) fn belongs_to_turn(method: &str, p: &Value, thread: &str, turn: &str) -> bool {
    if method == "account/rateLimits/updated" {
        return true;
    }
    if thread.is_empty() || turn.is_empty() || p["threadId"].as_str() != Some(thread) {
        return false;
    }
    if method == "turn/completed" {
        p["turn"]["id"].as_str() == Some(turn) && p.get("turnId").is_none_or(|v| v == turn)
    } else {
        p["turnId"].as_str() == Some(turn)
    }
}

// Keep a tombstone even when dropping a draft. Otherwise a late delta could
// become final reply text or a partial proposal could appear actionable.
#[derive(Default)]
struct Drafts {
    entries: HashMap<String, Option<String>>,
    saturated: bool,
}

impl Drafts {
    fn observe(&mut self, key: &str, delta: &str) {
        if self.entries.len() >= MAX_ITEMS && !self.entries.contains_key(key) {
            self.saturated = true;
            return;
        }
        let capture = self.entries.len() < 8;
        let slot = self
            .entries
            .entry(key.to_owned())
            .or_insert_with(|| capture.then(String::new));
        if let Some(text) = slot {
            if delta.len() <= MAX_NOTE_BYTES.saturating_sub(text.len()) {
                text.push_str(delta);
            } else {
                *slot = None;
            }
        }
    }

    fn take(&mut self, key: &str) -> Option<String> {
        self.entries.remove(key).flatten()
    }
}

struct Tool {
    name: String,
    source: &'static str,
    call: String,
    kind: String,
}

#[derive(Default)]
pub(super) struct Activity {
    tools: HashMap<String, Tool>,
    completed: HashSet<String>,
    notes: Drafts,
    plans: Drafts,
    last_steps: Value,
    pub(super) plan_title: Option<String>,
    compacted: bool,
    published: usize,
}

fn id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= 256)
}

fn clip(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

impl Activity {
    /// True means that this frame is already represented in the timeline and
    /// must not be fed into the final Markdown buffer or the legacy tool callback.
    pub(super) fn observe(
        &mut self,
        observer: &Observer,
        method: &str,
        params: &Value,
        thread: &str,
        turn: &str,
    ) -> bool {
        let item = &params["item"];
        let kind = item["type"].as_str().unwrap_or_default();
        let item_id = id(&item["id"]);
        let commentary = kind == "agentMessage"
            && (item["phase"] == "commentary"
                || item_id.is_some_and(|k| self.notes.entries.contains_key(k)));
        let scoped = !thread.is_empty()
            && !turn.is_empty()
            && params["threadId"].as_str() == Some(thread)
            && params["turnId"].as_str() == Some(turn);
        match method {
            "thread/compacted" => {
                if scoped {
                    self.compact(observer);
                }
                true
            }
            "turn/plan/updated" => {
                if scoped {
                    self.steps(observer, params);
                }
                true
            }
            "item/plan/delta" => {
                if scoped {
                    if let (Some(key), Some(delta)) =
                        (id(&params["itemId"]), params["delta"].as_str())
                    {
                        if !self.completed.contains(key) {
                            self.plans.observe(key, delta);
                        }
                    }
                }
                true
            }
            "item/agentMessage/delta" => {
                let Some(key) = id(&params["itemId"]) else {
                    return true;
                };
                if !scoped || self.completed.contains(key) || self.tools.contains_key(key) {
                    return true;
                }
                if !self.notes.entries.contains_key(key) {
                    return self.notes.saturated || self.completed.len() >= MAX_ITEMS;
                }
                if let Some(delta) = params["delta"].as_str() {
                    self.notes.observe(key, delta);
                }
                true
            }
            "item/started" | "item/completed" => {
                let completed = method == "item/completed";
                if !scoped || item_id.is_some_and(|key| self.completed.contains(key)) {
                    return true;
                }
                if !commentary
                    && !matches!(
                        kind,
                        "reasoning"
                            | "plan"
                            | "contextCompaction"
                            | "commandExecution"
                            | "fileChange"
                            | "mcpToolCall"
                            | "dynamicToolCall"
                    )
                {
                    return false;
                }
                let Some(key) = item_id else { return true };
                if self.completed.len() >= MAX_ITEMS {
                    return true;
                }
                if completed {
                    self.completed.insert(key.to_string());
                }
                match kind {
                    "agentMessage" if !completed => {
                        self.notes.observe(key, "");
                    }
                    "agentMessage" => {
                        let draft = self.notes.take(key).unwrap_or_default();
                        let text = item["text"]
                            .as_str()
                            .filter(|text| !text.is_empty())
                            .unwrap_or(&draft);
                        self.note(observer, "agentMessage", text);
                    }
                    "contextCompaction" if completed => self.compact(observer),
                    "plan" if completed => {
                        let draft = self.plans.take(key);
                        let text = item["text"]
                            .as_str()
                            .filter(|v| !v.trim().is_empty())
                            .or(draft.as_deref())
                            .unwrap_or_default()
                            .trim();
                        if !text.is_empty()
                            && text.len() <= MAX_NOTE_BYTES
                            && self.published < MAX_NOTES
                        {
                            self.plan_title =
                                Some(clip(text.lines().next().unwrap_or_default(), 96));
                            self.note(observer, "plan", text);
                        }
                    }
                    "reasoning" if completed => {
                        // Only the provider's user-facing summary is public.
                        if let Some(lines) = item["summary"].as_array() {
                            let summary = lines
                                .iter()
                                .take(16)
                                .filter_map(Value::as_str)
                                .map(|s| clip(s, 1024))
                                .collect::<Vec<_>>()
                                .join("\n");
                            self.note(observer, "reasoning", &summary);
                        }
                    }
                    "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" => {
                        self.tool(observer, item, kind, key, completed)
                    }
                    _ => {}
                }
                true
            }
            _ => false,
        }
    }

    fn compact(&mut self, emit: &Observer) {
        if !self.compacted {
            self.compacted = true;
            // No fake token counts and no summaryMarkdown. Only a real host
            // summary is a compaction boundary for handoff/history reconstruction.
            emit(
                "context_compacted",
                json!({"strategy":"native", "provider":"codex"}),
            );
        }
    }

    fn note(&mut self, emit: &Observer, phase: &str, text: &str) {
        if self.published >= MAX_NOTES || text.trim().is_empty() {
            return;
        }
        self.published += 1;
        emit(
            "reasoning",
            json!({
                "phase":phase,"summary":clip(text,160),"content":clip(text,MAX_NOTE_BYTES),"durationMs":0
            }),
        );
    }

    fn steps(&mut self, emit: &Observer, params: &Value) {
        let Some(entries) = params["plan"].as_array() else {
            return;
        };
        if entries.is_empty() || entries.len() > 128 || self.published >= MAX_NOTES {
            return;
        }
        let mut steps = Vec::with_capacity(entries.len());
        for (i, entry) in entries.iter().enumerate() {
            let Some(title) = entry["step"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty())
            else {
                return;
            };
            let status = match entry["status"].as_str() {
                Some("pending") => "pending",
                Some("inProgress") => "in_progress",
                Some("completed") => "done",
                _ => return,
            };
            steps
                .push(json!({"id":format!("step-{}",i+1),"title":clip(title,512),"status":status}));
        }
        let title = params["explanation"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .or_else(|| steps[0]["title"].as_str())
            .unwrap_or_default();
        let title = clip(title, 96);
        let data = json!({"title":title,"steps":steps});
        if self.last_steps == data {
            return;
        }
        self.last_steps = data.clone();
        self.plan_title = Some(title);
        self.published += 1;
        emit("plan", data);
    }

    fn tool(&mut self, emit: &Observer, item: &Value, kind: &str, key: &str, completed: bool) {
        if !self.tools.contains_key(key) {
            if self.tools.len() >= 256 {
                return;
            }
            let (name, source) = match kind {
                "commandExecution" => ("exec", "native"),
                "fileChange" => ("patch", "native"),
                "mcpToolCall" => (item["tool"].as_str().unwrap_or("mcp"), "mcp"),
                _ => (item["tool"].as_str().unwrap_or("tool"), "native"),
            };
            let entry = Tool {
                name: clip(name, 128),
                source,
                call: format!("call_{}", rand_hex(12)),
                kind: kind.into(),
            };
            let cmd = if kind == "commandExecution" {
                item["command"].as_str().unwrap_or_default()
            } else {
                ""
            };
            let file = if kind == "fileChange" {
                item.pointer("/changes/0/path")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            } else {
                ""
            };
            let summary = if !cmd.is_empty() {
                cmd
            } else if !file.is_empty() {
                file
            } else {
                name
            };
            // Never emit a truncated command as a runnable command.
            emit(
                "tool_call",
                json!({
                    "callId":entry.call,"toolName":entry.name,"source":source,"summary":clip(summary,1024),
                    "command":if cmd.len()<=16*1024 {cmd}else{""},
                    "filePath":if file.len()<=4096{file}else{""},
                }),
            );
            self.tools.insert(key.to_string(), entry);
        }
        if !completed {
            return;
        }
        let Some(tool) = self.tools.remove(key) else {
            return;
        };
        let ok = kind == tool.kind
            && item["status"] == "completed"
            && item["error"].is_null()
            && item["exitCode"].as_i64().is_none_or(|code| code == 0)
            && item["success"] != false
            && item["result"]["isError"] != true;
        let mut output = super::extract_codex_item_output(item);
        if !ok && output.trim().is_empty() {
            output = if item["status"] == "declined" {
                "Declined".into()
            } else if let Some(code) = item["exitCode"].as_i64() {
                format!("Exit code {code}")
            } else {
                "Tool did not complete successfully".into()
            };
        }
        let error = if ok {
            String::new()
        } else {
            classify_tool_error_code(&tool.name, &output)
        };
        let blocks = crate::manager::media_from_blocks(&item["result"]["content"]);
        let media = if blocks.is_empty() {
            extract_tool_media(&output)
        } else {
            blocks
        };
        emit(
            "tool_result",
            json!({
                "callId":tool.call,"toolName":tool.name,"source":tool.source,
                "ok":ok,"output":clip(&output,4000),"errorCode":error,"media":media,
                "durationMs":item["durationMs"].as_u64().unwrap_or_default(),
            }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn scope_is_exact_before_turn_completion() {
        for params in [
            json!({"threadId":"t","turnId":"r"}),
            json!({"turn":{"id":"r"}}),
            json!({"threadId":"t","turnId":"r","turn":{"id":"old"}}),
        ] {
            assert!(!belongs_to_turn("turn/completed", &params, "t", "r"));
        }
        assert!(belongs_to_turn(
            "turn/completed",
            &json!({"threadId":"t","turn":{"id":"r"}}),
            "t",
            "r"
        ));
        assert!(!belongs_to_turn(
            "item/completed",
            &json!({"threadId":"t"}),
            "t",
            "r"
        ));
        assert!(!belongs_to_turn(
            "item/started",
            &json!({"threadId":"t","turnId":""}),
            "t",
            ""
        ));
        assert!(belongs_to_turn(
            "account/rateLimits/updated",
            &json!({}),
            "t",
            "r"
        ));
    }

    #[test]
    fn reply_reconciles_completions_and_ignores_late_text() {
        let streamed = Arc::new(Mutex::new(String::new()));
        let target = streamed.clone();
        let emit: super::super::EmitDeltaFn =
            Arc::new(move |part| target.lock().unwrap().push_str(part));
        let mut replies = Replies::default();
        for (key, text, completed) in [
            ("a", "hello", false),
            ("a", "hello 你好", true),
            ("a", "late", false),
            ("a", "not again", true),
            ("b", "next", false),
            ("b", "corrected", true),
            ("c", "unconfirmed", false),
            ("d", "", true),
        ] {
            replies
                .receive(&json!(key), &json!(text), completed, &emit)
                .unwrap();
        }
        replies.suppress(&json!({"id":"c"})).unwrap();
        replies
            .receive(&Value::Null, &json!("no ID"), true, &emit)
            .unwrap();
        assert_eq!(
            streamed.lock().unwrap().as_str(),
            "hello 你好\n\nnext\n\nunconfirmed"
        );
        assert_eq!(replies.finish(), "hello 你好\n\ncorrected");
    }

    #[test]
    fn draft_limits_reject_truncation_without_stealing_another_proposal() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let saved = out.clone();
        let emit: Observer = Arc::new(move |_, p| saved.lock().unwrap().push(p));
        let mut a = Activity::default();
        let mut send = |method, mut params: Value| {
            params["threadId"] = json!("t");
            params["turnId"] = json!("r");
            a.observe(&emit, method, &params, "t", "r")
        };
        for (name, part) in [
            ("short", "步骤".to_owned()),
            ("long", "partial".into()),
            ("long", "x".repeat(MAX_NOTE_BYTES)),
            ("short", "一".into()),
        ] {
            assert!(send("item/plan/delta", json!({"itemId":name,"delta":part})));
        }
        for name in ["other", "long", "short"] {
            assert!(send(
                "item/completed",
                json!({"item":{"id":name,"type":"plan","text":""}})
            ));
        }
        let rows = out.lock().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["content"], "步骤一");
        assert_eq!(a.plan_title.as_deref(), Some("步骤一"));
    }

    #[test]
    fn only_matching_public_events_reach_the_conversation() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let history = out.clone();
        let emit: Observer = Arc::new(move |kind, p| history.lock().unwrap().push((kind, p)));
        let mut a = Activity::default();
        let mut send = |method, params: Value| a.observe(&emit, method, &params, "t", "r");
        send(
            "turn/plan/updated",
            json!({"threadId":"x","turnId":"r","plan":[{"step":"STALE","status":"completed"}]}),
        );
        send("thread/compacted", json!({"threadId":"t"}));
        send(
            "turn/plan/updated",
            json!({"threadId":"t","turnId":"r","plan":[{"step":"FAKE","status":"unknown"}]}),
        );
        assert!(out.lock().unwrap().is_empty());
        for _ in 0..2 {
            send(
                "turn/plan/updated",
                json!({"threadId":"t","turnId":"r","plan":[{"step":"Ship","status":"inProgress"}]}),
            );
        }
        send(
            "item/completed",
            json!({"threadId":"t","turnId":"r","item":{"type":"reasoning","id":"reason","content":["private-data"],"summary":["Public summary"]}}),
        );
        send(
            "item/completed",
            json!({"threadId":"t","turnId":"r","item":{"type":"contextCompaction","id":"compact"}}),
        );
        send("thread/compacted", json!({"threadId":"t","turnId":"r"}));
        let rows = out.lock().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].1["steps"][0]["status"], "in_progress");
        assert_eq!(rows[1].1["content"], "Public summary");
        assert!(!format!("{rows:?}").contains("private-data"));
        assert!(rows[2].1.get("summaryMarkdown").is_none());
    }

    #[test]
    fn announces_the_real_start_and_correlates_out_of_order_results() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let history = out.clone();
        let emit: Observer = Arc::new(move |kind, p| history.lock().unwrap().push((kind, p)));
        let mut a = Activity::default();
        let mut send = |method, item: Value| {
            a.observe(
                &emit,
                method,
                &json!({"threadId":"t","turnId":"r","item":item}),
                "t",
                "r",
            )
        };
        let command = json!({"type":"commandExecution","id":"a","command":"false","status":"completed","exitCode":1});
        send("item/started", command.clone());
        send("item/started", command.clone());
        send(
            "item/completed",
            json!({"type":"mcpToolCall","id":"b","tool":"read","status":"completed","arguments":{"secret":"private-data"},"result":{"isError":true,"content":[{"text":"Unavailable"}]}}),
        );
        send("item/completed", command.clone());
        send("item/completed", command);
        let rows = out.lock().unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].1["callId"], rows[3].1["callId"]);
        assert_eq!(rows[1].1["callId"], rows[2].1["callId"]);
        assert_ne!(rows[0].1["callId"], rows[2].1["callId"]);
        assert_eq!(rows[2].1["ok"], false);
        assert_eq!(rows[3].1["ok"], false);
        assert!(!format!("{rows:?}").contains("private-data"));
    }
}
