//! Desk Schedules (100% compatible with Go `desk.edit` & `scripts/upgrade-engine.mjs`)
//! plus v2 Event-Driven Automations (`cron` 5-field matcher, `git_hook`, `file_watch`,
//! `webhook`, `ci_failure`) and Bot/Role `OrchestratorTask` Kanban.

use chrono::{DateTime, Datelike, Timelike, Utc};
use rand::RngCore;
use rover_store::Store;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

const DESK_META_KEY: &str = "workbench.sessions.v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleExecution {
    pub at: i64,
    pub result: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub thread_id: String,
}

fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskSchedule {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub every: String, // "once" | "daily" | "weekly"
    #[serde(default)]
    pub mode: String, // "session" | "reuse" | "tree"
    #[serde(default)]
    pub next: i64,
    #[serde(default)]
    pub catch_up: bool,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub running: bool,
    #[serde(default, deserialize_with = "null_as_default")]
    pub history: Vec<ScheduleExecution>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskState {
    #[serde(default, deserialize_with = "null_as_default")]
    pub jobs: Vec<DeskSchedule>,
    #[serde(default, deserialize_with = "null_as_default")]
    pub sessions: HashMap<String, Value>,
    #[serde(default, deserialize_with = "null_as_default")]
    pub folders: Vec<Value>,
    #[serde(default)]
    pub retention: i32,
    #[serde(default)]
    pub power: String,
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub awake: bool,
    #[serde(default)]
    pub power_failed: bool,
}

/// Wire-compatible persisted format shared with Go `workbench.sessions.v1`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedDeskData {
    #[serde(default, deserialize_with = "null_as_default")]
    sessions: HashMap<String, Value>,
    #[serde(default)]
    retention: i32,
    #[serde(default)]
    jobs: Value,
    #[serde(default, deserialize_with = "null_as_default")]
    power: String,
    #[serde(default)]
    version: i64,
    #[serde(default, deserialize_with = "null_as_default")]
    folders: Vec<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeskEditRequest {
    pub action: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub job: Option<DeskSchedule>,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub days: Option<i32>,
    #[serde(default)]
    pub confirm: Option<bool>,
    #[serde(default)]
    pub prompt: Option<Value>,
}

pub struct OrchestratorDesk {
    store: Arc<Store>,
    state: Mutex<DeskState>,
}

impl OrchestratorDesk {
    pub fn load(store: Arc<Store>) -> Self {
        let state = store
            .get_meta(DESK_META_KEY)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedDeskData>(&raw).ok())
            .map(|p| {
                let jobs: Vec<DeskSchedule> = match p.jobs {
                    Value::Array(arr) => arr
                        .into_iter()
                        .filter_map(|v| serde_json::from_value(v).ok())
                        .collect(),
                    Value::Object(map) => map
                        .into_values()
                        .filter_map(|v| serde_json::from_value(v).ok())
                        .collect(),
                    _ => Vec::new(),
                };
                DeskState {
                    jobs,
                    sessions: p.sessions,
                    folders: p.folders,
                    retention: p.retention,
                    power: p.power,
                    version: p.version,
                    awake: false,
                    power_failed: false,
                }
            })
            .unwrap_or_default();
        Self {
            store,
            state: Mutex::new(state),
        }
    }

    pub fn snapshot(&self) -> DeskState {
        self.state.lock().expect("desk lock poisoned").clone()
    }

    pub fn has_enabled_schedules(&self) -> bool {
        let desk_has = self
            .state
            .lock()
            .expect("desk lock poisoned")
            .jobs
            .iter()
            .any(|j| j.enabled);
        if desk_has {
            return true;
        }
        self.store
            .list_automation_triggers("")
            .map(|list| list.into_iter().any(|t| t.enabled))
            .unwrap_or(false)
    }

    pub fn edit(&self, req: DeskEditRequest) -> Result<DeskState, String> {
        let mut st = self.state.lock().expect("desk lock poisoned");
        let now = Utc::now().timestamp();
        let mut purge_thread = String::new();

        match req.action.as_str() {
            "job.save" => {
                let mut job = req.job.ok_or_else(|| "job payload is required".to_string())?;
                if job.next <= now
                    || job.next > 4_102_444_800
                    || job.text.trim().is_empty()
                    || job.text.len() > 48_000
                    || job.name.trim().is_empty()
                    || job.name.len() > 240
                {
                    return Err("enter a name, prompt and future date".into());
                }
                if !matches!(job.every.as_str(), "once" | "daily" | "weekly") {
                    return Err("invalid recurrence".into());
                }
                if !matches!(job.mode.as_str(), "session" | "reuse" | "tree") {
                    return Err("invalid schedule mode".into());
                }
                job.enabled = true;
                job.running = false;
                if !req.id.is_empty() {
                    job.id = req.id.clone();
                    if let Some(slot) = st.jobs.iter_mut().find(|j| j.id == req.id) {
                        *slot = job;
                    } else {
                        return Err("schedule missing".into());
                    }
                } else {
                    if st.jobs.len() >= 100 {
                        return Err("schedule limit reached".into());
                    }
                    if job.id.is_empty() {
                        job.id = format!("job_{}", rand_hex(6));
                    }
                    st.jobs.push(job);
                }
            }
            "job.delete" => {
                let before = st.jobs.len();
                st.jobs.retain(|j| j.id != req.id);
                if st.jobs.len() == before {
                    return Err("schedule missing".into());
                }
            }
            "job.pause" => {
                let Some(j) = st.jobs.iter_mut().find(|j| j.id == req.id) else {
                    return Err("schedule missing".into());
                };
                j.enabled = false;
            }
            "job.resume" => {
                let Some(j) = st.jobs.iter_mut().find(|j| j.id == req.id) else {
                    return Err("schedule missing".into());
                };
                if j.next <= now {
                    return Err("set a future start time".into());
                }
                j.enabled = true;
            }
            "session.purge" => {
                st.sessions.remove(&req.thread_id);
                st.jobs.retain(|j| j.thread_id != req.thread_id);
                purge_thread = req.thread_id;
            }
            "session.state" => {
                let entry = st
                    .sessions
                    .entry(req.thread_id)
                    .or_insert_with(|| serde_json::json!({ "queue": [], "paused": false }));
                if let Some(obj) = entry.as_object_mut() {
                    if req.state.is_empty() {
                        obj.remove("state");
                    } else {
                        obj.insert("state".into(), Value::String(req.state));
                    }
                    obj.entry("queue".to_string())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    obj.entry("paused".to_string())
                        .or_insert_with(|| Value::Bool(false));
                }
            }
            "session.title" => {
                if !req.thread_id.is_empty() {
                    let entry = st
                        .sessions
                        .entry(req.thread_id)
                        .or_insert_with(|| serde_json::json!({ "queue": [], "paused": false }));
                    if let Some(obj) = entry.as_object_mut() {
                        obj.insert("title".into(), Value::String(req.text));
                        obj.entry("queue".to_string())
                            .or_insert_with(|| Value::Array(Vec::new()));
                        obj.entry("paused".to_string())
                            .or_insert_with(|| Value::Bool(false));
                    }
                }
            }
            "queue" | "steer" => {
                if req.thread_id.is_empty() {
                    return Err("threadId required".into());
                }
                let qtext = req
                    .prompt
                    .as_ref()
                    .and_then(|p| p.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or(&req.text)
                    .trim()
                    .to_string();
                if qtext.is_empty() {
                    return Err("prompt text required".into());
                }
                let item_id = if req.id.is_empty() {
                    format!("q_{}", rand_hex(5))
                } else {
                    req.id.clone()
                };
                let entry = st
                    .sessions
                    .entry(req.thread_id)
                    .or_insert_with(|| serde_json::json!({ "queue": [], "paused": false }));
                if let Some(obj) = entry.as_object_mut() {
                    let queue = obj
                        .entry("queue".to_string())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if let Some(arr) = queue.as_array_mut() {
                        if !arr.iter().any(|x| x.get("id").and_then(Value::as_str) == Some(item_id.as_str())) {
                            arr.push(serde_json::json!({
                                "id": item_id,
                                "text": qtext,
                                "sending": false,
                                "prompt": req.prompt,
                            }));
                        }
                    }
                    obj.entry("paused".to_string())
                        .or_insert_with(|| Value::Bool(false));
                }
            }
            "update_queue" | "queue.update" => {
                if req.thread_id.is_empty() || req.id.is_empty() {
                    return Err("threadId and id required".into());
                }
                let qtext = req
                    .prompt
                    .as_ref()
                    .and_then(|p| p.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or(&req.text)
                    .trim()
                    .to_string();
                if qtext.is_empty() {
                    return Err("prompt text required".into());
                }
                let Some(arr) = st
                    .sessions
                    .get_mut(&req.thread_id)
                    .and_then(Value::as_object_mut)
                    .and_then(|o| o.get_mut("queue"))
                    .and_then(Value::as_array_mut)
                else {
                    return Err("queue item not found".into());
                };
                let Some(item) = arr
                    .iter_mut()
                    .find(|x| x.get("id").and_then(Value::as_str) == Some(req.id.as_str()))
                else {
                    return Err("queue item not found".into());
                };
                if item.get("sending").and_then(Value::as_bool).unwrap_or(false) {
                    return Err("queued message is already sending".into());
                }
                if let Some(obj) = item.as_object_mut() {
                    obj.insert("text".into(), Value::String(qtext));
                    if let Some(prompt_val) = req.prompt {
                        obj.insert("prompt".into(), prompt_val);
                    }
                }
            }
            "move_queue_top" | "queue.promote" => {
                if let Some(arr) = st
                    .sessions
                    .get_mut(&req.thread_id)
                    .and_then(Value::as_object_mut)
                    .and_then(|o| o.get_mut("queue"))
                    .and_then(Value::as_array_mut)
                {
                    if let Some(pos) = arr
                        .iter()
                        .position(|x| x.get("id").and_then(Value::as_str) == Some(req.id.as_str()))
                    {
                        let is_sending = arr[pos]
                            .get("sending")
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        if !is_sending {
                            let target_idx = arr
                                .iter()
                                .position(|x| !x.get("sending").and_then(Value::as_bool).unwrap_or(false))
                                .unwrap_or(0);
                            if pos > target_idx {
                                let item = arr.remove(pos);
                                arr.insert(target_idx, item);
                            }
                        }
                    }
                }
            }
            "withdraw" => {
                if let Some(obj) = st
                    .sessions
                    .get_mut(&req.thread_id)
                    .and_then(Value::as_object_mut)
                {
                    if let Some(arr) = obj.get_mut("queue").and_then(Value::as_array_mut) {
                        arr.retain(|x| x.get("id").and_then(Value::as_str) != Some(req.id.as_str()));
                    }
                }
            }
            "resume" => {
                if let Some(obj) = st
                    .sessions
                    .get_mut(&req.thread_id)
                    .and_then(Value::as_object_mut)
                {
                    obj.insert("paused".into(), Value::Bool(false));
                }
            }
            "heartbeat" | "revoke" | "interrupt" => {
                // Lightweight control signals that do not mutate persisted desk state.
                return Ok(st.clone());
            }
            "retention" => {
                if let Some(days) = req.days {
                    st.retention = days.clamp(0, 3650);
                }
            }
            "power" => {
                st.power = req.text;
            }
            other => return Err(format!("unknown desk action: {other}")),
        }

        st.version += 1;
        let mut jobs_map = serde_json::Map::new();
        for j in &st.jobs {
            if let Ok(v) = serde_json::to_value(j) {
                jobs_map.insert(j.id.clone(), v);
            }
        }
        let persisted = PersistedDeskData {
            sessions: st.sessions.clone(),
            retention: st.retention,
            jobs: Value::Object(jobs_map),
            power: st.power.clone(),
            version: st.version,
            folders: st.folders.clone(),
        };
        let encoded = serde_json::to_string(&persisted).map_err(|e| e.to_string())?;
        self.store
            .save_desk(DESK_META_KEY, &encoded, &purge_thread)
            .map_err(|e| e.to_string())?;
        Ok(st.clone())
    }

    /// Evaluates due Desk schedules and enabled `cron` AutomationTriggers once,
    /// firing prompts onto `agent` and advancing schedule timestamps atomically.
    pub async fn tick_due(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        last_fired_minute: &mut HashMap<String, i64>,
    ) -> usize {
        let now_dt = Utc::now();
        let now_ts = now_dt.timestamp();
        let cur_min = now_ts / 60;
        let mut fired = 0usize;

        // 0. Drain queued follow-up prompts on threads that are now idle.
        let queued_ready: Vec<(String, Value)> = {
            let mut st = self.state.lock().expect("desk lock poisoned");
            let mut ready = Vec::new();
            let mut changed = false;
            for (tid, entry) in st.sessions.iter_mut() {
                let paused = entry.get("paused").and_then(Value::as_bool).unwrap_or(false);
                if paused {
                    continue;
                }
                let is_idle = agent
                    .get_thread(tid)
                    .map(|th| th.status != "working" && th.status != "blocked")
                    .unwrap_or(false);
                if !is_idle {
                    continue;
                }
                if let Some(arr) = entry.get_mut("queue").and_then(Value::as_array_mut) {
                    if !arr.is_empty() {
                        let first = arr.remove(0);
                        ready.push((tid.clone(), first));
                        changed = true;
                    }
                }
            }
            if changed {
                st.version += 1;
                let mut jobs_map = serde_json::Map::new();
                for j in &st.jobs {
                    if let Ok(v) = serde_json::to_value(j) {
                        jobs_map.insert(j.id.clone(), v);
                    }
                }
                let persisted = PersistedDeskData {
                    sessions: st.sessions.clone(),
                    retention: st.retention,
                    jobs: Value::Object(jobs_map),
                    power: st.power.clone(),
                    version: st.version,
                    folders: st.folders.clone(),
                };
                if let Ok(encoded) = serde_json::to_string(&persisted) {
                    let _ = self.store.save_desk(DESK_META_KEY, &encoded, "");
                }
            }
            ready
        };
        for (tid, item) in queued_ready {
            let prompt_val = item.get("prompt").cloned().unwrap_or_else(|| {
                serde_json::json!({
                    "threadId": tid,
                    "text": item.get("text").and_then(Value::as_str).unwrap_or(""),
                    "mode": "execute",
                })
            });
            if let Ok(mut opts) = serde_json::from_value::<rover_agent::PromptOptions>(prompt_val) {
                if opts.thread_id.is_empty() {
                    opts.thread_id = tid;
                }
                if agent.prompt(opts).await.is_ok() {
                    fired += 1;
                }
            }
        }

        // 1. Desk Schedules (`job.save`)
        let due_jobs: Vec<(String, String, String, String)> = {
            let mut st = self.state.lock().expect("desk lock poisoned");
            let mut due = Vec::new();
            let mut changed = false;
            for job in &mut st.jobs {
                if !job.enabled || job.running || job.next <= 0 || job.next > now_ts {
                    continue;
                }
                due.push((
                    job.id.clone(),
                    job.name.clone(),
                    job.thread_id.clone(),
                    job.text.clone(),
                ));
                job.history.push(ScheduleExecution {
                    at: now_ts,
                    result: "dispatched".to_string(),
                    thread_id: job.thread_id.clone(),
                });
                if job.history.len() > 25 {
                    let drop_n = job.history.len() - 25;
                    job.history.drain(0..drop_n);
                }
                match job.every.as_str() {
                    "daily" => job.next += 86_400,
                    "weekly" => job.next += 604_800,
                    _ => job.enabled = false,
                }
                changed = true;
            }
            if changed {
                st.version += 1;
                let mut jobs_map = serde_json::Map::new();
                for j in &st.jobs {
                    if let Ok(v) = serde_json::to_value(j) {
                        jobs_map.insert(j.id.clone(), v);
                    }
                }
                let persisted = PersistedDeskData {
                    sessions: st.sessions.clone(),
                    retention: st.retention,
                    jobs: Value::Object(jobs_map),
                    power: st.power.clone(),
                    version: st.version,
                    folders: st.folders.clone(),
                };
                if let Ok(encoded) = serde_json::to_string(&persisted) {
                    let _ = self.store.save_desk(DESK_META_KEY, &encoded, "");
                }
            }
            due
        };

        for (_job_id, name, thread_id, text) in due_jobs {
            if thread_id.is_empty() || text.trim().is_empty() {
                continue;
            }
            if agent
                .prompt(rover_agent::PromptOptions {
                    thread_id,
                    text,
                    mode: "execute".into(),
                    trigger_provenance: format!("Scheduled · {name}"),
                    attachments: Vec::new(),
                })
                .await
                .is_ok()
            {
                fired += 1;
            }
        }

        // 2. Event-Driven Cron AutomationTriggers (`automation_triggers` table)
        if let Ok(triggers) = self.store.list_automation_triggers("") {
            for trig in triggers {
                if !trig.enabled
                    || trig.trigger_kind != "cron"
                    || trig.schedule_or_pattern.trim().is_empty()
                {
                    continue;
                }
                if last_fired_minute.get(&trig.id).copied() == Some(cur_min) {
                    continue;
                }
                if !cron_matches_now(&trig.schedule_or_pattern, now_dt) {
                    continue;
                }
                last_fired_minute.insert(trig.id.clone(), cur_min);
                if let Ok(threads) = self.store.list_threads("", "") {
                    let target_tid = threads
                        .iter()
                        .find(|t| {
                            !trig.owner_id.is_empty()
                                && (t.role_id == trig.owner_id || t.repo_id == trig.owner_id)
                        })
                        .or_else(|| threads.first())
                        .map(|t| t.id.clone());
                    if let Some(tid) = target_tid {
                        if agent
                            .prompt(rover_agent::PromptOptions {
                                thread_id: tid,
                                text: trig.prompt.clone(),
                                mode: "execute".into(),
                                trigger_provenance: format!("Cron · {}", trig.name),
                                attachments: Vec::new(),
                            })
                            .await
                            .is_ok()
                        {
                            fired += 1;
                        }
                    }
                }
            }
        }

        fired
    }

    /// Spawns a graceful 15-second background scheduler loop that runs until `shutdown` fires.
    pub fn spawn_scheduler_loop(
        self: Arc<Self>,
        agent: Arc<rover_agent::AgentManager>,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
    ) {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(15));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_fired_minute: HashMap<String, i64> = HashMap::new();
            loop {
                tokio::select! {
                    _ = shutdown.changed() => {
                        if *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let _ = self.tick_due(&agent, &mut last_fired_minute).await;
                    }
                }
            }
        });
    }
}

/// Evaluates a standard 5-field cron expression (`min hour dom month dow`) against `dt`.
pub fn cron_matches_now(expr: &str, dt: DateTime<Utc>) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return false;
    }
    cron_field_matches(fields[0], dt.minute())
        && cron_field_matches(fields[1], dt.hour())
        && cron_field_matches(fields[2], dt.day())
        && cron_field_matches(fields[3], dt.month())
        && cron_field_matches(fields[4], dt.weekday().num_days_from_sunday())
}

fn cron_field_matches(field: &str, value: u32) -> bool {
    for part in field.split(',') {
        let p = part.trim();
        if p == "*" {
            return true;
        }
        if let Some(step_str) = p.strip_prefix("*/") {
            if let Ok(step) = step_str.parse::<u32>() {
                if step > 0 && value.is_multiple_of(step) {
                    return true;
                }
            }
            continue;
        }
        if let Some((lo_s, hi_s)) = p.split_once('-') {
            if let (Ok(lo), Ok(hi)) = (lo_s.parse::<u32>(), hi_s.parse::<u32>()) {
                if value >= lo && value <= hi {
                    return true;
                }
            }
            continue;
        }
        if let Ok(exact) = p.parse::<u32>() {
            if value == exact {
                return true;
            }
        }
    }
    false
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desk_queue_supports_in_place_update_and_promote_while_protecting_sending_items() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(dir.path().join("desk.db")).unwrap());
        let desk = OrchestratorDesk::load(store);

        desk.edit(DeskEditRequest {
            action: "queue".into(),
            id: "q1".into(),
            thread_id: "th_1".into(),
            text: "first".into(),
            prompt: Some(serde_json::json!({ "text": "first", "mode": "execute" })),
            ..Default::default()
        })
        .unwrap();
        desk.edit(DeskEditRequest {
            action: "queue".into(),
            id: "q2".into(),
            thread_id: "th_1".into(),
            text: "second".into(),
            prompt: Some(serde_json::json!({ "text": "second", "mode": "plan" })),
            ..Default::default()
        })
        .unwrap();

        // Update q2 in place.
        let st = desk
            .edit(DeskEditRequest {
                action: "update_queue".into(),
                id: "q2".into(),
                thread_id: "th_1".into(),
                text: "second updated".into(),
                prompt: Some(serde_json::json!({ "text": "second updated", "mode": "execute" })),
                ..Default::default()
            })
            .unwrap();
        let q = st.sessions["th_1"]["queue"].as_array().unwrap();
        assert_eq!(q[1]["id"], "q2");
        assert_eq!(q[1]["text"], "second updated");

        // Promote q2 to the front.
        let st = desk
            .edit(DeskEditRequest {
                action: "move_queue_top".into(),
                id: "q2".into(),
                thread_id: "th_1".into(),
                ..Default::default()
            })
            .unwrap();
        let q = st.sessions["th_1"]["queue"].as_array().unwrap();
        assert_eq!(q[0]["id"], "q2");
        assert_eq!(q[1]["id"], "q1");

        // Mark q2 as sending and verify update_queue is rejected.
        {
            let mut guard = desk.state.lock().unwrap();
            if let Some(sess) = guard.sessions.get_mut("th_1") {
                sess["queue"][0]["sending"] = Value::Bool(true);
            }
        }
        let err = desk.edit(DeskEditRequest {
            action: "update_queue".into(),
            id: "q2".into(),
            thread_id: "th_1".into(),
            text: "should fail".into(),
            ..Default::default()
        });
        assert!(err.is_err());
    }
}
