//! Claude stream-json can multiplex foreground, background, and resumed agents.
//! A task ID survives resume; a tool-use ID only names one attempt.
use super::{append, id, Child, Observer, MAX_CHILDREN, MAX_DEPTH};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

pub(in crate::providers) struct Tasks {
    emit: Observer,
    children: HashMap<String, Child>,
    by_task: HashMap<String, String>,
    by_tool: HashMap<String, String>,
    background: HashSet<String>,
}
impl Tasks {
    pub fn new(emit: Option<Observer>) -> Self {
        Self {
            emit: emit.unwrap_or_else(|| Arc::new(|_| {})),
            children: HashMap::new(),
            by_task: HashMap::new(),
            by_tool: HashMap::new(),
            background: HashSet::new(),
        }
    }

    fn start(&mut self, task: Option<&str>, tool: Option<&str>, input: &Value, background: bool) {
        let depth = input["spawn_depth"].as_u64().unwrap_or(1);
        if depth == 0 || depth > MAX_DEPTH as u64 || self.by_tool.len() >= 256 {
            return;
        }
        let old_task = task.and_then(|t| self.by_task.get(t));
        let old_tool = tool.and_then(|t| self.by_tool.get(t));
        if old_task.zip(old_tool).is_some_and(|(a, b)| a != b) {
            return;
        }
        let Some(key) = old_task
            .or(old_tool)
            .cloned()
            .or_else(|| tool.map(|t| format!("tool:{t}")))
            .or_else(|| task.map(|t| format!("task:{t}")))
        else {
            return;
        };
        let alias = tool.unwrap_or_default();
        if let Some(child) = self.children.get_mut(&key) {
            if alias != child.turn {
                if alias.is_empty() || old_tool.is_some() || child.live() {
                    return;
                }
                child.restart();
                child.turn = alias.to_string();
                child.save(&self.emit);
            }
        } else {
            if self.children.len() >= MAX_CHILDREN {
                return;
            }
            let title = id(&input["description"])
                .or_else(|| id(&input["subagent_type"]))
                .unwrap_or("Claude Code");
            let mut child = Child::new(
                "claude_code",
                "",
                depth as usize,
                title.chars().take(80).collect(),
            );
            child.turn = alias.to_owned();
            child.model = id(&input["model"]).map(str::to_owned);
            child.save(&self.emit);
            self.children.insert(key.clone(), child);
        }
        if let Some(task) = task {
            self.by_task.insert(task.to_string(), key.clone());
        }
        if let Some(tool) = tool {
            self.by_tool.insert(tool.to_string(), key.clone());
        }
        if background {
            self.background.insert(key);
        }
    }
    fn system(&mut self, v: &Value) {
        let Some(task) = id(&v["task_id"]) else {
            return;
        };
        let tool = id(&v["tool_use_id"]);
        match v["subtype"].as_str() {
            Some("task_started")
                if v["ambient"] != true
                    && v["skip_transcript"] != true
                    && (matches!(
                        v["task_type"].as_str(),
                        Some("local_agent" | "local_subagent" | "subagent" | "teammate")
                    ) || (v["task_type"].is_null() && id(&v["subagent_type"]).is_some())) =>
            {
                self.start(Some(task), tool, v, v["is_backgrounded"] == true);
            }
            Some("task_notification") => {
                let Some(child) = self
                    .by_task
                    .get(task)
                    .and_then(|key| self.children.get_mut(key))
                    .filter(|c| c.live() && tool.is_none_or(|t| t == c.turn))
                else {
                    return;
                };
                let status = match v["status"].as_str() {
                    Some("completed") => "completed",
                    Some("stopped") => "cancelled",
                    Some("failed") => "failed",
                    _ => return,
                };
                if let Some(text) = v["summary"].as_str().filter(|s| !s.is_empty()) {
                    child.message.clear();
                    append(&mut child.message, text);
                }
                child.finish(status, &self.emit);
            }
            _ => {}
        }
    }

    /// Returns true for sidechain frames, even if the parent is not recognized.
    /// An unrelated stream can never supply the root session id, usage or text.
    pub fn observe(&mut self, v: &Value) -> bool {
        let kind = v["type"].as_str();
        if kind == Some("system") {
            self.system(v);
        }
        let content = v["message"]["content"].as_array().into_iter().flatten();
        if !v["parent_tool_use_id"].is_null() || v["isSidechain"] == true {
            if kind == Some("assistant") {
                if let Some(alias) = id(&v["parent_tool_use_id"]) {
                    if let Some(child) = self
                        .by_tool
                        .get(alias)
                        .and_then(|key| self.children.get_mut(key))
                        .filter(|c| c.live() && c.turn == alias)
                    {
                        let mut message = String::new();
                        for part in content.filter(|p| p["type"] == "text") {
                            if let Some(text) = part["text"].as_str() {
                                append(&mut message, text);
                            }
                        }
                        if !message.is_empty() && child.message != message {
                            child.message = message;
                            child.save(&self.emit);
                        }
                    }
                }
            }
            return true;
        }
        for part in content {
            if kind == Some("assistant")
                && part["type"] == "tool_use"
                && matches!(part["name"].as_str(), Some("Agent" | "Task"))
            {
                self.start(
                    None,
                    id(&part["id"]),
                    &part["input"],
                    part["input"]["run_in_background"] == true,
                );
            }
            if kind == Some("user") && part["type"] == "tool_result" {
                let Some(alias) = id(&part["tool_use_id"]) else {
                    continue;
                };
                let Some(key) = self.by_tool.get(alias) else {
                    continue;
                };
                let Some(child) = self
                    .children
                    .get_mut(key)
                    .filter(|c| c.live() && c.turn == alias)
                else {
                    continue;
                };
                if part["is_error"] == true {
                    child.finish("failed", &self.emit);
                } else if !self.background.contains(key) {
                    if child.message.is_empty() {
                        if let Some(text) = part["content"].as_str() {
                            append(&mut child.message, text);
                        } else if let Some(parts) = part["content"].as_array() {
                            for text in parts
                                .iter()
                                .filter(|p| p["type"] == "text")
                                .filter_map(|p| p["text"].as_str())
                            {
                                append(&mut child.message, text);
                            }
                        }
                    }
                    child.finish("completed", &self.emit);
                }
            }
        }
        false
    }
}
impl Drop for Tasks {
    fn drop(&mut self) {
        for child in self.children.values_mut() {
            child.finish("detached", &self.emit);
        }
    }
}
