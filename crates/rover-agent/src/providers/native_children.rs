//! Project provider-native subagents into the originating turn. These are observations,
//! never host threads or capabilities. Raw provider IDs stay inside this process.
pub(super) mod claude;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Instant};

pub(crate) type Observer = Arc<dyn Fn(Value) + Send + Sync>;
const MAX_CHILDREN: usize = 64;
const MAX_DEPTH: usize = 8;
const MAX_TEXT: usize = 16 * 1024;

fn id(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
}

fn append(text: &mut String, addition: &str) {
    let remaining = MAX_TEXT.saturating_sub(text.len());
    text.push_str(&addition[..addition.floor_char_boundary(remaining.min(addition.len()))]);
}

fn role(path: &Value) -> Option<String> {
    let name = path.as_str()?.strip_prefix("/root/")?.rsplit('/').next()?;
    (!name.is_empty()
        && name.len() <= 80
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' ')))
    .then(|| name.to_owned())
}

#[derive(Clone)]
pub(super) struct Scope {
    pub thread: String,
    pub turn: String,
    pub role: Option<String>,
}
struct Child {
    provider: &'static str,
    parent: String,
    local_id: String,
    turn: String,
    depth: usize,
    role: String,
    model: Option<String>,
    start: Instant,
    status: &'static str,
    waiting: usize,
    message: String,
    item: String,
    partial: String,
    updates: u16,
}

impl Child {
    fn new(provider: &'static str, parent: &str, depth: usize, role: String) -> Self {
        Self {
            provider,
            parent: parent.to_string(),
            local_id: format!("native_{provider}_{}", crate::manager::rand_hex(12)),
            turn: String::new(),
            depth,
            role,
            model: None,
            start: Instant::now(),
            status: "running",
            waiting: 0,
            message: String::new(),
            item: String::new(),
            partial: String::new(),
            updates: 0,
        }
    }
    fn restart(&mut self) {
        self.turn.clear();
        self.item.clear();
        self.partial.clear();
        self.message.clear();
        self.start = Instant::now();
        self.status = "running";
        self.waiting = 0;
    }
    fn live(&self) -> bool {
        self.status == "running"
    }
    fn save(&mut self, emit: &Observer) {
        if self.updates >= 48 && self.live() {
            return;
        }
        self.updates = self.updates.saturating_add(1);
        let status = if self.live() && self.waiting != 0 {
            "blocked"
        } else {
            self.status
        };
        let mut record = json!({"source":format!("{}_native",self.provider),"provider":self.provider,"threadId":self.local_id,
   "depth":self.depth,"mode":"delegate","policy":"provider","role":self.role,
   "status":status,"inputTokens":0,"outputTokens":0,"durationMs":self.start.elapsed().as_millis() as u64});
        if let Some(model) = &self.model {
            record["model"] = json!(model);
        }
        if !self.message.is_empty() {
            record["assistantText"] = json!(self.message);
        }
        emit(record);
    }
    fn finish(&mut self, status: &'static str, emit: &Observer) {
        if !self.live() {
            return;
        }
        self.status = status;
        if !self.partial.is_empty() {
            self.message = std::mem::take(&mut self.partial);
        }
        self.waiting = 0;
        self.save(emit);
    }
}

pub(super) struct Lineage {
    emit: Observer,
    children: HashMap<String, Child>,
}
impl Lineage {
    pub fn new(emit: Option<Observer>) -> Self {
        Self {
            emit: emit.unwrap_or_else(|| Arc::new(|_| {})),
            children: HashMap::new(),
        }
    }

    fn spawn(&mut self, parent: &str, key: &str, depth: usize, item: &Value) {
        if self.children.len() >= MAX_CHILDREN
            || depth > MAX_DEPTH
            || self.children.contains_key(key)
        {
            return;
        }
        let mut child = Child::new(
            "codex",
            parent,
            depth,
            role(&item["agentPath"])
                .unwrap_or_else(|| format!("Codex #{}", self.children.len() + 1)),
        );
        child.model = id(&item["model"]).map(str::to_owned);
        child.save(&self.emit);
        self.children.insert(key.to_owned(), child);
    }

    fn activity(&mut self, root: &str, parent: &str, depth: usize, item: &Value) {
        match item["type"].as_str() {
            Some("subAgentActivity") => {
                let Some(key) = id(&item["agentThreadId"]).filter(|k| *k != root && *k != parent)
                else {
                    return;
                };
                if item["kind"] == "started" {
                    self.spawn(parent, key, depth, item);
                    return;
                }
                if let Some(child) = self.children.get_mut(key).filter(|c| c.parent == parent) {
                    match item["kind"].as_str() {
                        Some("completed") => child.finish("completed", &self.emit),
                        Some("interrupted") => child.finish("cancelled", &self.emit),
                        _ => {}
                    }
                }
            }
            Some("collabAgentToolCall") if item["senderThreadId"] == parent => {
                if item["tool"] == "spawnAgent" && item["status"] != "failed" {
                    for key in item["receiverThreadIds"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .take(MAX_CHILDREN)
                        .filter_map(id)
                    {
                        if key != root && key != parent {
                            self.spawn(parent, key, depth, item);
                        }
                    }
                }
                if let Some(states) = item["agentsStates"].as_object() {
                    for (key, state) in states.iter().take(MAX_CHILDREN) {
                        let Some(child) = self.children.get_mut(key).filter(|c| c.parent == parent)
                        else {
                            continue;
                        };
                        match state["status"].as_str() {
                            Some("completed") => {
                                if child.message.is_empty() {
                                    if let Some(result) = state["message"].as_str() {
                                        append(&mut child.message, result);
                                        if !child.live() && !child.message.is_empty() {
                                            child.save(&self.emit);
                                        }
                                    }
                                }
                                child.finish("completed", &self.emit);
                            }
                            Some("interrupted") => child.finish("cancelled", &self.emit),
                            Some("errored") => child.finish("failed", &self.emit),
                            Some("shutdown" | "notFound") => child.finish("detached", &self.emit),
                            _ => {}
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Unknown children never become trusted just because a message mentioned a thread.
    pub fn observe(&mut self, root: &str, turn: &str, method: &str, p: &Value) {
        if turn.is_empty() {
            return;
        }
        let Some(sender) = id(&p["threadId"]) else {
            return;
        };
        if sender == root {
            if matches!(method, "item/started" | "item/completed") && p["turnId"] == turn {
                self.activity(root, root, 1, &p["item"]);
            }
            return;
        }
        let Some(child) = self.children.get_mut(sender) else {
            return;
        };
        if method == "turn/started" {
            let Some(next) = id(&p["turn"]["id"]) else {
                return;
            };
            if child.turn.is_empty() && child.live() {
                child.turn = next.to_owned();
            }
            return;
        }
        if !child.live() || child.turn.is_empty() {
            return;
        }
        if method == "turn/completed" {
            if p["turn"]["id"] == child.turn {
                let status = match p["turn"]["status"].as_str() {
                    Some("completed") if p["turn"]["error"].is_null() => "completed",
                    Some("interrupted") => "cancelled",
                    _ => "failed",
                };
                child.finish(status, &self.emit);
            }
            return;
        }
        if p["turnId"] != child.turn {
            return;
        }
        let item = &p["item"];
        match method {
            "item/agentMessage/delta" => {
                if let (Some(key), Some(text)) = (id(&p["itemId"]), p["delta"].as_str()) {
                    if child.item != key {
                        child.partial.clear();
                        child.item = key.to_owned();
                    }
                    append(&mut child.partial, text);
                }
            }
            "item/completed" if item["type"] == "agentMessage" => {
                if let Some(public) = item["text"].as_str().filter(|s| !s.is_empty()) {
                    child.partial.clear();
                    if child.message != public {
                        child.message.clear();
                        append(&mut child.message, public);
                        child.save(&self.emit);
                    }
                }
            }
            "item/started" | "item/completed" => {
                let depth = child.depth + 1;
                self.activity(root, sender, depth, item);
            }
            _ => {}
        }
    }

    pub fn scope(&mut self, root: &str, turn: &str, p: &Value) -> Option<Scope> {
        if !p.is_object() {
            return None;
        }
        if p.get("threadId").is_none_or(|v| v == root) {
            return Some(Scope {
                thread: root.to_owned(),
                turn: turn.to_owned(),
                role: None,
            });
        }
        let sender = id(&p["threadId"])?;
        let child = self.children.get_mut(sender)?;
        if !child.live() || child.turn.is_empty() || p["turnId"] != child.turn {
            return None;
        }
        child.waiting += 1;
        if child.waiting == 1 {
            child.save(&self.emit);
        }
        Some(Scope {
            thread: sender.to_owned(),
            turn: child.turn.clone(),
            role: Some(child.role.clone()),
        })
    }
    pub fn current(&self, scope: &Scope) -> bool {
        scope.role.is_none()
            || self
                .children
                .get(&scope.thread)
                .is_some_and(|c| c.live() && scope.turn == c.turn)
    }
    pub fn resolved(&mut self, scope: &Scope) {
        if let Some(child) = self
            .children
            .get_mut(&scope.thread)
            .filter(|c| c.live() && scope.turn == c.turn)
        {
            child.waiting = child.waiting.saturating_sub(1);
            if child.waiting == 0 {
                child.save(&self.emit);
            }
        }
    }
}
impl Drop for Lineage {
    fn drop(&mut self) {
        for child in self.children.values_mut() {
            child.finish("detached", &self.emit);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn provider_lineage_requires_current_parent_and_a_started_child_turn() {
        let out = Arc::new(Mutex::new(Vec::new()));
        let writes = out.clone();
        let mut lineage = Lineage::new(Some(Arc::new(move |value| {
            writes.lock().unwrap().push(value)
        })));
        let spawn = json!({"item":{"type":"subAgentActivity","kind":"started","agentPath":"/root/budget","agentThreadId":"invisible-key"},"threadId":"root","turnId":"current"});
        let request = json!({"threadId":"invisible-key","turnId":"child-a"});
        lineage.observe("root", "old", "item/completed", &spawn);
        assert!(lineage.scope("root", "current", &request).is_none());
        lineage.observe("root", "current", "item/started", &spawn);
        lineage.observe("root", "current", "item/completed", &spawn);
        assert_eq!(out.lock().unwrap().len(), 1);
        assert!(lineage.scope("root", "current", &request).is_none());
        lineage.observe(
            "root",
            "current",
            "turn/started",
            &json!({"threadId":"invisible-key","turn":{"id":"child-a"}}),
        );
        let scope = lineage.scope("root", "current", &request).unwrap();
        assert!(lineage.current(&scope));
        assert_eq!(scope.role.as_deref(), Some("budget"));
        assert_eq!(out.lock().unwrap().last().unwrap()["status"], "blocked");
        lineage.observe(
            "root",
            "current",
            "turn/completed",
            &json!({"threadId":"invisible-key","turn":{"id":"child-b","status":"completed"}}),
        );
        assert!(lineage.current(&scope));
        lineage.observe(
            "root",
            "current",
            "turn/completed",
            &json!({"threadId":"invisible-key","turn":{"id":"child-a","status":"failed"}}),
        );
        assert!(!lineage.current(&scope));
        lineage.resolved(&scope);
        drop(lineage);
        let rows = out.lock().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows.last().unwrap()["status"], "failed");
        assert!(!serde_json::to_string(&*rows)
            .unwrap()
            .contains("invisible-key"));
    }

    #[test]
    fn provider_lineage_caps_results_on_character_boundaries_and_rejects_fake_tasks() {
        let mut message = "中".repeat(MAX_TEXT / 3);
        append(&mut message, "国🇨🇳");
        assert_eq!(message.len(), MAX_TEXT - 1);
        let out = Arc::new(Mutex::new(Vec::new()));
        let writes = out.clone();
        let mut tasks = claude::Tasks::new(Some(Arc::new(move |v| writes.lock().unwrap().push(v))));
        for kind in ["monitor", "shell", "local_workflow", "future_kind"] {
            tasks.observe(&json!({"type":"system","subtype":"task_started","task_type":kind,"subagent_type":"worker","task_id":"job"}));
        }
        assert!(tasks.observe(&json!({"type":"assistant","parent_tool_use_id":"missing","message":{"content":[{"type":"text","text":"unexpected"}]}})));
        tasks.observe(&json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"worker","name":"Agent","input":{"description":"Check"}}]}}));
        tasks.observe(&json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"worker","content":[{"type":"text","text":"OK"}]}]}}));
        drop(tasks);
        let rows = out.lock().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["assistantText"], "OK");
        assert_eq!(rows[1]["status"], "completed");
    }
}
