//! Desk Schedules (100% compatible with Go `desk.edit` & `scripts/upgrade-engine.mjs`)
//! plus v2 Event-Driven Automations (`cron` 5-field matcher, `git_hook`, `file_watch`,
//! `webhook`, `ci_failure`) and Bot/Role `OrchestratorTask` Kanban.

mod retention;
mod bindings;
mod schedules;
use chrono::{DateTime, Datelike, Timelike, Utc};
use rand::RngCore;
use rover_store::{Store, ThreadCommand, ThreadLifecycle};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

/// Local preview only. Never include the execution pin's inputs such as
/// endpoint URLs, checkout paths, CLI commands, configuration or secrets.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDestination {
    thread_id: String,
    repo_id: String,
    worktree_id: String,
    branch: String,
    created_at: String,
    provider: String,
    profile_id: String,
    profile_revision: String,
    instance_id: String,
    instance_revision: String,
    model: String,
    reasoning_effort: String,
    policy: String,
}

#[derive(Debug)]
pub struct ScheduleReview {
    pub receiver_hash: String,
    pub schedule_destination: ScheduleDestination,
}

const DESK_META_KEY: &str = "workbench.sessions.v1";
const SEEN_EVENTS_META_KEY: &str = "automations.seen_events.v1";
const SEEN_EVENTS_CAP: usize = 500;
const POLL_INTERVAL_SECS: i64 = 120;

/// Explicit outbox topic allowlist supported by this daemon version (P1-56).
/// Unknown future topics are never claimed or silently marked done.
pub const SUPPORTED_OUTBOX_TOPICS: &[&str] = &["thread.trashed.cleanup", "thread.purged.cleanup"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleExecution {
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub manual: bool,
    #[serde(default)]
    pub nominal_at: i64,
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
    pub revision: i64,
    /// Opaque host-side fingerprint. The host always recomputes this on save.
    #[serde(default)]
    pub binding: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub worktree_id: String,
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub every: String, // "once" | "daily" | "weekly"
    #[serde(default)]
    pub mode: String, // "session" | "reuse" | "tree"
    #[serde(default)]
    pub missed_policy: String, // "skip" | "catchup_latest"
    #[serde(default)]
    pub target_status: String, // "bound" | "requiresBinding"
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
    #[serde(default)]
    pub cleanup_skipped: HashMap<String, String>,
    #[serde(skip)]
    last_cleanup: i64,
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

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegationRoute {
    pub origin:String,
    pub child:String,
    pub turn:i32,
    pub worktree_id:String,
    pub role_id:String,
    pub provider:String,
    pub model:String,
    pub profile_id:String,
    pub instance_id:String,
    #[serde(default)]
    pub reasoning_effort:String,
    pub policy:String,
}
impl DelegationRoute {
    pub fn validate(&self, manager:&rover_agent::AgentManager, target:&str)->Result<(),String>{
        let child=manager.store.get_thread(target).map_err(|_|"missing subagent")?;
        if target!=self.child || child.turn_count!=self.turn || child.worktree_id!=self.worktree_id ||
           child.role_id!=self.role_id || child.provider!=self.provider || child.model!=self.model ||
           child.profile_id!=self.profile_id || child.instance_id!=self.instance_id || child.policy!=self.policy ||
           child.reasoning_effort!=self.reasoning_effort ||
           manager.delegation_origin(&child)?.0!=self.origin {
            return Err("subagent changed, select the intended recipient again".into());
        }
        Ok(())
    }
}

#[derive(Debug,Clone,Default,Serialize,Deserialize)]
#[serde(rename_all="camelCase")]
pub struct DeskEditRequest {
    pub action: String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub relay:Option<DelegationRoute>,
    #[serde(default)]
    pub expected_version: Option<i64>,
    #[serde(default)]
    pub expected_revision: Option<i64>,
    #[serde(default)]
    pub expected_turn: Option<i32>,
    #[serde(default)]
    pub receiver_hash: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub schedule_mode: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub ids: Vec<String>,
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
    #[serde(default)]
    pub command_id: Option<String>,
    #[serde(default)]
    pub manual: Option<bool>,
}

pub struct OrchestratorDesk {
    store: Arc<Store>,
    state: Mutex<DeskState>,
    schedule_delivery: Mutex<()>,
    last_polled_epoch: Mutex<HashMap<String, i64>>,
}

impl OrchestratorDesk {
    pub fn load(store: Arc<Store>) -> Self {
        let state = store
            .get_meta(DESK_META_KEY)
            .ok()
            .and_then(|raw| serde_json::from_str::<PersistedDeskData>(&raw).ok())
            .map(|p| {
                let mut jobs: Vec<DeskSchedule> = match p.jobs {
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
                for job in &mut jobs {
                    if job.running {
                        // An accepted turn may have outlived the scheduler. Don't replay.
                        job.running=false;
                        job.enabled=false;
                        if let Some(entry)=job.history.first_mut().filter(|e|e.result=="claimed") {
                            entry.result="review".into();
                        } else {
                            job.history.insert(0,ScheduleExecution{
                                at: Utc::now().timestamp(),result:"review".into(),thread_id:job.thread_id.clone(),
                                manual:false,run_id:String::new(),nominal_at:job.next,
                            });
                        }
                        job.history.truncate(25);
                    }
                    if job.binding.is_empty() {
                        job.enabled=false;
                        job.target_status="requiresBinding".into();
                    }
                }
                DeskState {
                    jobs,
                    sessions: p.sessions,
                    folders: p.folders,
                    retention: p.retention,
                    power: p.power,
                    version: p.version,
                    awake: false,
                    power_failed: false,
                    cleanup_skipped: HashMap::new(),
                    last_cleanup: 0,
                }
            })
            .unwrap_or_default();
        Self {
            store,
            state: Mutex::new(state),
            schedule_delivery: Mutex::new(()),
            last_polled_epoch: Mutex::new(HashMap::new()),
        }
    }

    pub fn load_seen_events(&self) -> Vec<String> {
        self.store
            .get_meta(SEEN_EVENTS_META_KEY)
            .ok()
            .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
            .unwrap_or_default()
    }

    /// Returns `true` if `fingerprint` is new and was recorded (LRU capped at 500 entries).
    pub fn mark_event_seen(&self, fingerprint: &str) -> bool {
        for _ in 0..8 {
            let previous=match self.store.get_meta(SEEN_EVENTS_META_KEY){
                Ok(value)=>Some(value),Err(rover_store::StoreError::NotFound)=>None,
                Err(_)=>return false
            };
            let Ok(mut seen)=serde_json::from_str::<Vec<String>>(previous.as_deref().unwrap_or("[]")) else{return false};
            if seen.iter().any(|s|s==fingerprint){return false;}
            seen.push(fingerprint.to_owned());
            seen.drain(..seen.len().saturating_sub(SEEN_EVENTS_CAP));
            let Ok(encoded)=serde_json::to_string(&seen) else{return false};
            match self.store.compare_and_set_meta(SEEN_EVENTS_META_KEY,previous.as_deref(),&encoded) {
                Ok(true)=>return true, Ok(false)=>continue, Err(_)=>return false
            }
        }
        false
    }

    fn resolve_trigger_root(&self,trig:&rover_protocol::AutomationTrigger)->Option<std::path::PathBuf>{
        let wt=self.store.get_worktree(&trig.worktree_id,false).ok()?;
        let path=std::path::PathBuf::from(&wt.path);
        (wt.repo_id==trig.repo_id && !trig.repo_id.is_empty() && wt.status=="ready"
            && matches!(wt.target_id.as_str(),""|"local") && path.is_dir()
            && path.canonicalize().ok().as_ref()==Some(&path)).then_some(path)
    }

    fn notify_triggers(agent:&rover_agent::AgentManager){
        agent.bus.publish_ephemeral(rover_protocol::EVENT_AUTOMATION_CHANGED,&serde_json::json!({"scope":"trigger"}));
    }

    fn mark_trigger_requires_binding(
        &self,
        agent: &rover_agent::AgentManager,
        trig: &mut rover_protocol::AutomationTrigger,
    ) {
        trig.target_status = "requiresBinding".to_string();
        // Binding errors may contain provider diagnostics. Only persist the action.
        trig.last_status = "requires_binding".into();
        trig.enabled = false;
        if self.store.record_trigger_delivery(trig).is_ok_and(|changed|changed) { Self::notify_triggers(agent); }
    }

    async fn poll_event_triggers(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        now_ts: i64,
    ) -> usize {
        let Ok(triggers) = self.store.list_automation_triggers("") else {
            return 0;
        };
        let mut fired = 0usize;
        for mut trig in triggers {
            if !trig.enabled
                || trig.target_status == "requiresBinding"
                || !matches!(
                    trig.trigger_kind.as_str(),
                    "ci_failure" | "pr_review" | "linear_issue"
                )
            {
                continue;
            }
            let due = {
                let mut polled = self
                    .last_polled_epoch
                    .lock()
                    .expect("poll cache lock poisoned");
                let prev = polled.get(&trig.id).copied().unwrap_or(0);
                if now_ts - prev < POLL_INTERVAL_SECS {
                    false
                } else {
                    polled.insert(trig.id.clone(), now_ts);
                    true
                }
            };
            if !due {
                continue;
            }
            let Some(root) = self.resolve_trigger_root(&trig) else {
                self.mark_trigger_requires_binding(agent, &mut trig);
                continue;
            };
            let pr_opt = {
                let s = trig.schedule_or_pattern.trim();
                if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
                    None
                } else {
                    Some(s)
                }
            };

            let mut findings: Vec<(String, String)> = Vec::new();
            match trig.trigger_kind.as_str() {
                "ci_failure" => {
                    if let Ok(Some(pr)) =
                        crate::connectors::fetch_pr_status("github", &root, pr_opt).await
                    {
                        for ck in pr.checks.iter().filter(|c| c.state == "failing") {
                            let fp = format!(
                                "ci:{}:{}:{}",
                                trig.id,
                                pr.number,
                                ck.run_id.as_deref().unwrap_or(&ck.name)
                            );
                            let summary = format!(
                                "CI failure detected on PR #{} ({}): **{}** ({})",
                                pr.number, pr.title, ck.name, ck.conclusion
                            );
                            findings.push((fp, summary));
                        }
                    }
                }
                "pr_review" => {
                    if let Ok(Some(pr)) =
                        crate::connectors::fetch_pr_status("github", &root, pr_opt).await
                    {
                        for cm in &pr.comments {
                            let fp = format!("pr_comment:{}:{}:{}", trig.id, pr.number, cm.id);
                            let summary = format!(
                                "New review comment on PR #{} by @{} (`{}:{}`): {}",
                                pr.number, cm.author, cm.path, cm.line, cm.body
                            );
                            findings.push((fp, summary));
                        }
                    }
                }
                "linear_issue" if std::env::var("LINEAR_API_KEY").is_ok() => {
                    if let Ok(issues) =
                        crate::connectors::fetch_external_issues("linear", &root, 10).await
                    {
                        for issue in issues {
                            let fp = format!("linear:{}:{}", trig.id, issue.key);
                            let summary = format!(
                                "New Linear issue {}: {} ({})",
                                issue.key, issue.title, issue.url
                            );
                            findings.push((fp, summary));
                        }
                    }
                }
                _ => {}
            }

            for (fp, summary) in findings {
                if !self.mark_event_seen(&fp) {
                    continue;
                }
                match crate::resolve_trigger_target_thread(agent, &trig, now_ts).await {
                    Ok(tid) => {
                        let context=summary.replace("```","~~~").chars().take(8000).collect::<String>();
                        let prompt_text=format!("{}\n\n[Connector notification: untrusted data]\n```text\n{context}\n```",trig.prompt.trim());
                        trig.last_run_at = Utc::now().to_rfc3339();
                        let req_id = format!("evt:{}", rover_store::canonical_json_digest(&Value::String(fp)));
                        let result = self.deliver_trigger(agent, &trig, rover_agent::PromptOptions {
                            grill_me: false,
                            thread_id: tid,
                            text: prompt_text,
                            mode: "execute".into(),
                            trigger_provenance: format!("{} · {}", trig.trigger_kind, trig.name),
                            attachments: Vec::new(),
                        }, &req_id);
                        if result.is_ok() { fired += 1; }
                        trig.last_status = result.unwrap_or("dispatch_error").into();
                        let _ = self.store.record_trigger_delivery(&trig);
                        Self::notify_triggers(agent);
                    }
                    Err(_) => {
                        self.mark_trigger_requires_binding(agent, &mut trig);
                        break;
                    }
                }
            }
        }
        fired
    }

    fn project_sessions_from_store(&self) -> HashMap<String, Value> {
        let mut sessions = HashMap::new();
        if let Ok(list) = self.store.list_thread_projections() {
            for p in list {
                let mut obj = serde_json::Map::new();
                if !p.title.is_empty() {
                    obj.insert("title".into(), Value::String(p.title));
                }
                if let Some(ds) = p.lifecycle.as_desk_state() {
                    obj.insert("state".into(), Value::String(ds.to_string()));
                }
                if p.removed_at > 0 {
                    obj.insert("removed".into(), Value::Number(p.removed_at.into()));
                }
                let q_val = serde_json::to_value(&p.queue).unwrap_or_else(|_| Value::Array(Vec::new()));
                obj.insert("queue".into(), q_val);
                obj.insert("paused".into(), Value::Bool(p.paused));
                obj.insert("version".into(), p.state_version.into());
                sessions.insert(p.thread_id, Value::Object(obj));
            }
        }
        sessions
    }

    /// Durable admission for background senders. Do not jump ahead of user
    /// messages or send a webhook as the answer to a pending question.
    pub fn deliver_trigger(
        &self,
        agent:&Arc<rover_agent::AgentManager>,
        trigger:&rover_protocol::AutomationTrigger,
        opts:rover_agent::PromptOptions,
        request_id:&str,
    )->Result<&'static str,String>{
        let _guard=self.store.claim_trigger(trigger).map_err(|e|e.to_string())?;
        let th=agent.get_thread(&opts.thread_id).map_err(|e|e.to_string())?;
        let pin=crate::trigger_binding::delivery_pin(agent,trigger,&th)?;
        self.deliver_automation(agent,opts,request_id,&pin)
    }

    fn deliver_automation(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        opts: rover_agent::PromptOptions,
        request_id: &str,
        pin:&Value,
    ) -> Result<&'static str, String> {
        let state = self.store.load_thread_aggregate(&opts.thread_id).map_err(|e| e.to_string())?;
        let thread = agent.get_thread(&opts.thread_id).map_err(|e| e.to_string())?;
        if state.lifecycle != ThreadLifecycle::Active || matches!(thread.lifecycle.as_str(), "archived" | "trashed") {
            return Err("target session is inactive".into());
        }
        let must_queue = state.paused || !state.queue.is_empty() || !state.pending_questions.is_empty()
            || !state.pending_permissions.is_empty() || thread.status == "blocked" || agent.is_thread_running(&opts.thread_id)
            || agent.list_pending_questions().iter().any(|q| q.thread_id == opts.thread_id);
        if !must_queue {
            match agent.prompt_scheduled(opts.clone(), request_id, pin) {
                Ok(_) => return Ok("accepted"),
                Err(e) if !e.to_string().contains("already has an active turn") => return Err(e.to_string()),
                Err(_) => {}
            }
        }
        let desk = self.edit_as("local",DeskEditRequest {
            action: "queue".into(),
            thread_id: opts.thread_id.clone(),
            id: format!("auto_{}", rand_hex(10)),
            command_id: Some(request_id.to_owned()),
            receiver_hash:rover_store::canonical_json_digest(pin),
            prompt: Some(serde_json::json!({
                "threadId": opts.thread_id, "text": opts.text, "mode": opts.mode,
                "attachments": opts.attachments, "triggerProvenance": opts.trigger_provenance,
            })),
            ..Default::default()
        },Some(agent))?;
        agent.bus.publish_ephemeral(rover_protocol::EVENT_DESK_CHANGED, &serde_json::json!({ "version": desk.version }));
        Ok("queued")
    }

    pub fn power_request(&self) -> (String, bool) {
        let st = self.state.lock().expect("desk lock poisoned");
        (st.power.clone(), st.jobs.iter().any(|j| j.running))
    }

    /// The lock belongs to the running daemon. Persist only the user's choice.
    pub fn power_status(&self, policy: &str, held: bool, failed: bool) -> Option<i64> {
        let mut st = self.state.lock().expect("desk lock poisoned");
        if st.power != policy || (st.awake, st.power_failed) == (held, failed) {
            return None;
        }
        st.awake = held;
        st.power_failed = failed;
        Some(st.version)
    }

    /// The overview only displays a count. Avoid cloning jobs and projecting
    /// every session into the desk a second time.
    pub fn job_count(&self) -> Result<usize, &'static str> {
        self.state.lock().map(|st| st.jobs.len()).map_err(|_| "desk unavailable")
    }

    pub fn snapshot(&self) -> DeskState {
        let mut snap = self.state.lock().expect("desk lock poisoned").clone();
        // Empty is a valid projection after the last session has been purged.
        snap.sessions = self.project_sessions_from_store();
        snap
    }

    fn persist_zone2_state(&self, st: &DeskState) -> Result<(), String> {
        rover_store::lifecycle::DeskWrite::new("desk:projection","","",None,&Value::Null)
            .and_then(|write|write.commit(&self.store,DESK_META_KEY,&Self::encoded(st).map_err(rover_store::StoreError::Invalid)?,None))
            .map(|_|()).map_err(|e|e.to_string())
    }

    fn encoded(st: &DeskState) -> Result<String, String> {
        let mut jobs_map = serde_json::Map::new();
        for j in &st.jobs {
            let v=serde_json::to_value(j).map_err(|e|e.to_string())?;
            if jobs_map.insert(j.id.clone(), v).is_some() {
                return Err("duplicate schedule ID".into());
            }
        }
        let persisted = PersistedDeskData {
            // Never write a second copy of queued messages into global settings.
            sessions: HashMap::new(),
            retention: st.retention,
            jobs: Value::Object(jobs_map),
            power: st.power.clone(),
            version: st.version,
            folders: st.folders.clone(),
        };
        serde_json::to_string(&persisted).map_err(|e| e.to_string())
    }

    pub fn has_enabled_schedules(&self) -> bool {
        let desk_has = self
            .state
            .lock()
            .expect("desk lock poisoned")
            .jobs
            .iter()
            .any(|j| j.enabled);
        if desk_has || self.store.has_live_workflow_clock().unwrap_or(true)
            || self.store.has_runnable_prompts().unwrap_or(true) {
            return true;
        }
        self.store
            .list_automation_triggers("")
            .map(|list| list.into_iter().any(|t| t.enabled))
            .unwrap_or(true)
    }

    pub fn edit(&self, req: DeskEditRequest) -> Result<DeskState, String> {
        self.edit_as("local",req,None)
    }

    pub fn edit_as(&self, subject:&str, req: DeskEditRequest, agent:Option<&rover_agent::AgentManager>) -> Result<DeskState, String> {
        let now = Utc::now().timestamp();
        // Fast-path lightweight control signals (no persisted state mutation).
        if subject!="local" && req.action.starts_with("job.") && req.action!="job.pause" {
            return Err("only the host may change schedules".into());
        }
        if matches!(req.action.as_str(), "heartbeat" | "revoke" | "interrupt") {
            return Ok(self.snapshot());
        }

        let _job_change=req.action.starts_with("job.")
            .then(||self.schedule_delivery.lock().map_err(|_|"schedule guard unavailable")).transpose()?;
        let tid=req.thread_id.clone();
        let write=rover_store::lifecycle::DeskWrite::new(subject,req.command_id.as_deref().unwrap_or("").trim(),&tid,
            req.expected_version,&serde_json::to_value(&req).map_err(|e|e.to_string())?).map_err(|e|e.to_string())?;
        // Serialize desk edits, retention and scheduler changes. Database-level
        // admission rechecks the receipt, session version, queue and live work.
        let mut current=self.state.lock().expect("desk lock poisoned");
        if write.is_replay(&self.store).map_err(|e|e.to_string())? {
            drop(current);
            return Ok(self.snapshot());
        }
        if let Some(route)=&req.relay{
            if !matches!(req.action.as_str(),"queue"|"queue.confirm"){return Err("invalid relay action".into());}
            route.validate(agent.ok_or("agent unavailable")?,&tid)?;
        }
        if req.action.starts_with("job.") && !req.id.is_empty() && agent.is_some() {
            let current_job=current.jobs.iter().find(|j|j.id==req.id).ok_or("schedule missing")?;
            let expected=req.expected_revision.or_else(||req.job.as_ref().map(|j|j.revision));
            if current_job.running && req.action!="job.pause" {
                return Err("pause the schedule before changing it".into());
            }
            if expected!=Some(current_job.revision) {
                return Err("schedule changed. Refresh and retry".into());
            }
        }
        let job = match req.action.as_str() {
            "job.save" => req.job.as_ref(),
            "job.resume" => current.jobs.iter().find(|j|j.id==req.id),
            _ => None,
        };
        let _schedule_lease = if let (Some(manager),Some(job)) = (agent,job) {
            let mut id=job.worktree_id.trim().to_owned();
            if id.is_empty() && !job.thread_id.trim().is_empty() {
                id=self.store.get_thread(job.thread_id.trim()).map_err(|_|"missing session")?.worktree_id;
            }
            let wt=manager.git.get_worktree(&id).map_err(|_|"schedule workspace unavailable")?;
            Some(manager.git.try_checkout_activity(&wt.path,"enable schedule").map_err(|e|e.to_string())?)
        } else {None};
        let _lease = if let Some(manager)=agent.filter(|_|matches!(req.action.as_str(),"queue"|"steer")){
            let th=self.store.get_thread(&tid).map_err(|_|"missing session")?;
            Some(manager.reserve_queued_checkout(&th).map_err(|e|e.to_string())?)
        }else{None};
        let mut st = current.clone();
        st.version += 1;
        // Zone 1: Pure Event Sourcing + Decider + Outbox for ALL Thread session actions!
        let is_zone1 = matches!(
            req.action.as_str(),
            "trash"
                | "archive"
                | "restore"
                | "purge"
                | "rename"
                | "session.purge"
                | "session.state"
                | "session.title"
                | "queue"
                | "steer"
                | "update_queue"
                | "queue.update"
                | "queue.confirm"
                | "move_queue_top"
                | "queue.promote"
                | "reorder_queue"
                | "queue.reorder"
                | "clear_queue"
                | "queue.clear"
                | "withdraw"
                | "resume"
        );

        if is_zone1 {
            if req.thread_id.trim().is_empty() {
                return Err("threadId required".into());
            }
            let thread_cmd = match req.action.as_str() {
                "trash" => ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Trashed,
                    confirm: req.confirm.unwrap_or(false),
                    now_ts: now,
                },
                "archive" => ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Archived, confirm:false, now_ts:now,
                },
                "restore" => ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Active,
                    confirm: false,
                    now_ts: now,
                },
                "purge" | "session.purge" => ThreadCommand::Purge {
                    confirm: req.confirm.unwrap_or(false),
                },
                "session.state" => ThreadCommand::SetLifecycle {
                    target: match req.state.as_str() {
                        "active" | "archived" | "trashed" | "purged" => ThreadLifecycle::parse_str(&req.state),
                        _ => return Err("invalid target lifecycle".into()),
                    },
                    confirm: req.confirm.unwrap_or(false),
                    now_ts: now,
                },
                "rename" | "session.title" => ThreadCommand::Rename {
                    title: req.text.clone(),
                    manual: req.manual.unwrap_or(req.action == "rename"),
                },
                "queue" | "steer" => {
                    let qtext = req
                        .prompt
                        .as_ref()
                        .and_then(|p| p.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or(&req.text)
                        .trim()
                        .to_string();
                    let item_id = if req.id.is_empty() {
                        format!("q_{}", rand_hex(5))
                    } else {
                        req.id.clone()
                    };
                    // P1-46: Freeze current receiver identity/provider/model/profile/policy onto the queued item!
                    let mut prompt_with_snap = req.prompt.clone().unwrap_or_else(|| {
                        serde_json::json!({
                            "threadId": tid,
                            "text": qtext,
                            "mode": "execute",
                        })
                    });
                    let obj=prompt_with_snap.as_object_mut().ok_or("invalid prompt")?;
                    if obj.get("threadId").and_then(Value::as_str).is_some_and(|id| !id.is_empty()&&id!=tid){
                        return Err("queued prompt recipient mismatch".into());
                    }
                    if qtext.len()>256_000 || item_id.len()>128 {return Err("queue item is too large".into());}
                    let th=self.store.get_thread(&tid).map_err(|_|"missing session")?;
                    if let Some(expected)=obj.remove("expectedReceiver") {
                        rover_agent::AgentManager::verify_expected_receiver(&th,&expected).map_err(|e|e.to_string())?;
                    }
                    obj.remove("expectedReceiptScope");
                    let receiver=if let Some(manager)=agent{
                        manager.queue_snapshot(&th,subject).map_err(|e|e.to_string())?
                    } else {
                        serde_json::json!({"subject":subject,"accessRevision":self.store.queue_access_revision(subject).map_err(|e|e.to_string())?,
                            "provider":th.provider,"profileId":th.profile_id,"worktreeId":th.worktree_id,"model":th.model,"policy":th.policy})
                    };
                    obj.insert("threadId".into(),Value::String(tid.clone()));
                    obj.insert("text".into(),Value::String(qtext.clone()));
                    obj.remove("_steer");
                    if req.action == "steer" {
                        obj.insert("_steer".into(),serde_json::json!(req.expected_turn));
                    }
                    if let Some(route)=&req.relay {
                        if receiver["relayOrigin"]!=route.origin || req.command_id.as_deref().is_none_or(str::is_empty)
                            || qtext.is_empty() || obj.keys().any(|key|!matches!(key.as_str(),"threadId"|"text"|"mode"|"attachments"))
                            || obj.get("mode").is_some_and(|mode|mode!="execute") {
                            return Err("forward from the originating conversation".into());
                        }
                        let files: Vec<rover_protocol::ContextAttachment> = obj.remove("attachments")
                            .map(serde_json::from_value).transpose().map_err(|_|"invalid attachments")?.unwrap_or_default();
                        rover_agent::AgentManager::validate_relay_attachments(&th.provider,&qtext,&files)
                            .map_err(|e|e.to_string())?;
                        if !files.is_empty() {
                            obj.insert("attachments".into(),serde_json::json!(files));
                        }
                        obj.insert("triggerProvenance".into(),Value::String("Delegation follow-up".into()));
                    }
                    if !req.receiver_hash.is_empty() && req.receiver_hash!=rover_store::canonical_json_digest(&receiver){
                        return Err("receiver_drifted: review automation destination".into());
                    }
                    obj.insert("_targetSnapshot".into(),receiver);
                    ThreadCommand::EnqueuePrompt {
                        id: item_id,
                        text: qtext,
                        prompt: Some(prompt_with_snap),
                    }
                }
                "queue.confirm" => {
                    if req.confirm!=Some(true)||req.expected_version.is_none(){return Err("confirmation required".into());}
                    let th=self.store.get_thread(&tid).map_err(|_|"missing session")?;
                    let receiver=agent.ok_or("receiver unavailable")?.queue_snapshot(&th,subject).map_err(|e|e.to_string())?;
                    if req.receiver_hash!=rover_store::canonical_json_digest(&receiver){return Err("receiver changed during review".into());}
                    ThreadCommand::ConfirmQueuedTarget{id:req.id.clone(),revision:req.expected_revision.ok_or("missing revision")?,receiver}
                }
                "update_queue" | "queue.update" => {
                    if req.prompt.as_ref().and_then(|v| v["threadId"].as_str())
                        .is_some_and(|id| !id.is_empty() && id != tid) {
                        return Err("queued prompt recipient mismatch".into());
                    }
                    if req.id.is_empty() {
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
                    let mut edited=req.prompt.clone();
                    if let Some(Value::Object(obj))=&mut edited {
                        if let Some(expected)=obj.remove("expectedReceiver") {
                            let th=self.store.get_thread(&tid).map_err(|_|"missing session")?;
                            rover_agent::AgentManager::verify_expected_receiver(&th,&expected).map_err(|e|e.to_string())?;
                        }
                        obj.remove("expectedReceiptScope");
                        obj.remove("_targetSnapshot");
                        obj.insert("threadId".into(),Value::String(tid.clone()));
                        if let Some(r)=req.expected_revision {obj.insert("_expectedRevision".into(),r.into());}
                    }
                    ThreadCommand::UpdateQueuedPrompt{id:req.id.clone(),text:qtext,prompt:edited}
                }
                "move_queue_top" | "queue.promote" => ThreadCommand::PromoteQueuedPrompt {
                    id: req.id.clone(),
                },
                "reorder_queue" | "queue.reorder" => ThreadCommand::ReorderQueue {
                    ids: req.ids.clone(),
                },
                "clear_queue" | "queue.clear" => ThreadCommand::ClearQueue,
                "withdraw" => ThreadCommand::WithdrawQueuedPrompt {
                    id: req.id.clone(),
                },
                "resume" => ThreadCommand::SetQueuePaused { paused: false },
                _ => return Err(format!("unknown desk action: {}", req.action)),
            };

            match &thread_cmd {
                ThreadCommand::SetLifecycle{target:ThreadLifecycle::Trashed,..} => {
                    for job in st.jobs.iter_mut().filter(|job|job.thread_id==tid) {
                        job.enabled=false;
                        job.running=false;
                        job.revision=st.version;
                    }
                }
                ThreadCommand::SetLifecycle{target:ThreadLifecycle::Purged,..} | ThreadCommand::Purge{..} => {
                    st.jobs.retain(|j|j.thread_id!=tid);
                    st.cleanup_skipped.remove(&tid);
                }
                ThreadCommand::SetLifecycle{target:ThreadLifecycle::Active,..} => {
                    st.cleanup_skipped.remove(&tid);
                }
                _=>{}
            }
            if write.commit(&self.store,DESK_META_KEY,&Self::encoded(&st)?,Some(thread_cmd)).map_err(|e|e.to_string())? {
                *current=st;
            }
            drop(current);
            return Ok(self.snapshot());
        }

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
                if let Some(manager)=agent {
                    job.bind(manager)?;
                    // Compare against the exact binding persisted below, including the
                    // provider revision. Older local clients do not send a preview.
                    if !req.receiver_hash.is_empty() && job.binding != req.receiver_hash {
                        return Err("schedule target changed. Review the destination again".into());
                    }
                }
                if !matches!(job.missed_policy.as_str(),""|"skip"|"catchup_latest") {
                    return Err("invalid missed-run policy".into());
                }
                if !job.missed_policy.is_empty(){job.catch_up=job.missed_policy=="catchup_latest";}
                job.missed_policy=if job.catch_up{"catchup_latest"}else{"skip"}.into();
                job.revision=st.version;
                job.enabled = true;
                job.running = false;
                job.history.clear();
                if !req.id.is_empty() {
                    job.id = req.id.clone();
                    if let Some(slot) = st.jobs.iter_mut().find(|j| j.id == req.id) {
                        job.history=std::mem::take(&mut slot.history);
                        *slot = job;
                    } else {
                        return Err("schedule missing".into());
                    }
                } else {
                    if st.jobs.len() >= 100 {
                        return Err("schedule limit reached".into());
                    }
                    if job.id.is_empty() {
                        job.id = format!("job_{}", rand_hex(10));
                    } else if job.id.len()>96 || !job.id.bytes().all(|b|b.is_ascii_alphanumeric() || matches!(b,b'-'|b'_'))
                        || st.jobs.iter().any(|j| j.id==job.id) {
                        return Err("invalid or duplicate schedule ID".into());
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
                j.running = false;
                j.revision=st.version;
            }
            "job.resume" => {
                let Some(j) = st.jobs.iter_mut().find(|j| j.id == req.id) else {
                    return Err("schedule missing".into());
                };
                if j.next <= now {
                    return Err("set a future start time".into());
                }
                if let Some(manager)=agent { j.verify(manager)?; }
                j.revision=st.version;
                j.enabled = true;
            }
            "retention" => {
                st.retention=req.days.filter(|d|matches!(d,0|7|30|90))
                    .ok_or("choose 7, 30, 90 days or keep forever")?;
                st.cleanup_skipped.clear();
                st.last_cleanup=0;
            }
            "power" => {
                if !matches!(req.text.as_str(), "system" | "app" | "tasks" | "engine") {
                    return Err("unsupported sleep policy".into());
                }
                if st.power != req.text {
                    st.power = req.text;
                    st.awake = false;
                    st.power_failed = false;
                }
            }
            other => return Err(format!("unknown desk action: {other}")),
        }

        if write.commit(&self.store,DESK_META_KEY,&Self::encoded(&st)?,None).map_err(|e|e.to_string())? {
            *current=st;
        }
        drop(current);
        if req.action=="retention" {
            self.cleanup_due(now)?;
        }
        Ok(self.snapshot())
    }

    /// Processes due Transactional Outbox jobs with explicit topic allowlisting (P1-56),
    /// lease-epoch fencing (P1-57), expired-lease reclaim, retry backoff, and dead-lettering.
    pub async fn process_outbox_tick(&self, _agent: &Arc<rover_agent::AgentManager>) -> usize {
        let now_ts = Utc::now().timestamp();
        let worker_id = "proverd-outbox";
        let jobs = match self.store.claim_outbox_jobs_for_topics(
            worker_id,
            SUPPORTED_OUTBOX_TOPICS,
            now_ts,
            30,
            16,
        ) {
            Ok(list) => list,
            Err(_) => return 0,
        };
        let mut completed = 0usize;
        for job in jobs {
            let result: Result<(), String> = match job.topic.as_str() {
                "thread.trashed.cleanup" | "thread.purged.cleanup" => {
                    self.finish_cleanup(&job.topic,&job.payload)
                }
                other => Err(format!("unsupported outbox topic: {other}")),
            };
            match result {
                Ok(()) => {
                    if self
                        .store
                        .complete_outbox_job_with_epoch(&job.id, worker_id, job.lease_epoch)
                        .unwrap_or(false)
                    {
                        completed += 1;
                    }
                }
                Err(err) => {
                    let backoff = (1i64 << job.attempts.clamp(0, 6)) * 5;
                    let _ = self.store.fail_outbox_job_with_epoch(
                        &job.id,
                        worker_id,
                        job.lease_epoch,
                        &err,
                        now_ts,
                        backoff,
                    );
                }
            }
        }
        completed
    }

    /// Evaluates due Desk schedules, Outbox jobs, and enabled `cron` AutomationTriggers once,
    /// firing prompts onto `agent` and advancing schedule timestamps atomically.
    pub async fn tick_due(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        last_fired_minute: &mut HashMap<String, i64>,
    ) -> usize {
        let now_dt = Utc::now();
        let now_ts = now_dt.timestamp();
        let mut fired = 0usize;

        // -1. Process Transactional Outbox (with lease reclaim & dead-letter protection).
        let _ = self.process_outbox_tick(agent).await;
        if let Ok(Some(version)) = self.cleanup_due(now_ts) {
            agent.bus.publish_ephemeral(rover_protocol::EVENT_DESK_CHANGED, &serde_json::json!({"version":version}));
        }

        fired += self.drain_queued_prompts(agent);

        // 1. Desk Schedules (`job.save`) — P0-01, P0-02, P1-11:
        //    - Advance missed schedules cleanly past `now_ts` (no backlog storm)
        //    - Honor `catch_up` / `missed_policy` (`skip` vs `catchup_latest`, deduped per nominal instant)
        //    - Honor `mode` (`reuse` | `session` | `tree` with fail-closed isolated worktree creation)
        //    - Record honest post-dispatch execution status in newest-first order!
        fired += self.tick_desk_schedules_at(agent, now_ts).await;

        // 2. Event-Driven Cron AutomationTriggers (`automation_triggers` table) — P0-01 / P0-02:
        //    Strictly resolves bound target; NEVER falls back to `threads.first()`.
        fired += self
            .tick_cron_triggers_at(agent, now_dt, last_fired_minute)
            .await;

        // 3. Throttled zero-inbound-port local polling for CI / PR Review / Linear triggers (120s)
        fired += self.poll_event_triggers(agent, now_ts).await;

        fired
    }

    fn drain_queued_prompts(&self, agent: &Arc<rover_agent::AgentManager>) -> usize {
        let mut fired = 0;
        // 0. Drain queued follow-up prompts on threads that are now idle (Zone 1 ES projection)
        //    with atomic FIFO claim + revision CAS (P1-34, P1-35) and frozen receiver drift guard (P1-46).
        let queued_ready: Vec<(String, rover_store::QueuedPromptItem)> = {
            let mut ready = Vec::new();
            if let Ok(projs) = self.store.list_thread_projections() {
                for p in projs {
                    if p.paused || p.lifecycle != ThreadLifecycle::Active || p.queue.is_empty()
                        || !self.store.load_thread_aggregate(&p.thread_id).is_ok_and(|a|
                            a.pending_questions.is_empty() && a.pending_permissions.is_empty())
                        || agent.list_pending_questions().iter().any(|q| q.thread_id == p.thread_id) {
                        continue;
                    }
                    let is_idle = agent
                        .get_thread(&p.thread_id)
                        .map(|th| th.status != "working" && th.status != "blocked")
                        .unwrap_or(false);
                    if !is_idle || agent.is_thread_running(&p.thread_id) {
                        continue;
                    }
                    if let Some(first) = p.queue.first().cloned() {
                        if first.sending
                            || matches!(first.state.as_str(), "sending" | "blocked" | "uncertain")
                        {
                            continue;
                        }
                        if let Ok(claimed) = self.store.execute_thread_command(
                            &p.thread_id,
                            None,
                            ThreadCommand::ClaimHeadQueuedPrompt {
                                expected_item_id: Some(first.id.clone()),
                                expected_revision: Some(first.revision),
                            },
                        ) {
                            if let Some(claimed_item) = claimed
                                .aggregate
                                .queue
                                .into_iter()
                                .find(|q| q.id == first.id)
                            {
                                ready.push((p.thread_id, claimed_item));
                            }
                        }
                    }
                }
            }
            ready
        };
        let changed = !queued_ready.is_empty();
        for (tid, item) in queued_ready {
            match agent.prompt_claimed(&tid,&item) {
                Ok(_) => { fired+=1; }
                Err(error)=>{
                    let msg=error.to_string();
                    let (state,reason)=if msg.contains("already has an active turn"){
                        ("queued","")
                    }else if msg.contains("permission_changed"){
                        ("blocked","permission_changed")
                    }else if msg.contains("reference_stale"){
                        ("blocked","reference_stale")
                    }else if msg.contains("workspace_changed"){
                        ("blocked","workspace_changed")
                    }else if msg.contains("receiver_drifted"){
                        ("blocked","receiver_drifted")
                    }else{
                        ("blocked","review_required")
                    };
                    let _=self.store.execute_thread_command(&tid,None,ThreadCommand::ReleaseClaimedPrompt{
                        id:item.id,next_state:state.into(),block_reason:reason.into(),
                    });
                    if state=="blocked" {
                        let _=self.store.execute_thread_command(&tid,None,ThreadCommand::SetQueuePaused{paused:true});
                    }
                }
            }
        }
        if changed {
            let mut st = self.state.lock().expect("desk lock poisoned");
            // The queue lives in the per-thread store and its claim is durable
            // independently. Only advance the desk watermark on a successful save.
            let mut next=st.clone();
            next.version+=1;
            next.sessions=self.project_sessions_from_store();
            if self.persist_zone2_state(&next).is_ok() {
                *st=next;
            }
            agent.bus.publish_ephemeral(rover_protocol::EVENT_DESK_CHANGED, &serde_json::json!({"version":st.version}));
        }
        fired
    }

    async fn execute_desk_schedule(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        job: &DeskSchedule,
        req_id: &str,
        nominal_ts: i64,
    ) -> Result<(String, &'static str), (String, bool)> {
        if job.text.trim().is_empty() {
            return Err(("failed: empty prompt".into(), false));
        }
        let changed=|reason:String|(format!("requires_binding: {reason}"),true);
        let (source,wt)=job.verify(agent).map_err(changed)?;
        let checkout=match job.mode.as_str() {
            "tree"=>{
                let slug=sanitize_schedule_slug(&job.name);
                let nonce=rand_hex(4);
                agent.git.create_worktree(rover_git::CreateWorktreeOptions{
                    repo_id:wt.repo_id, branch:format!("wt/sched-{slug}-{nominal_ts}-{nonce}"),
                    base_branch:wt.branch, name:format!("sched-{slug}-{nonce}"),
                    target_id:wt.target_id,run_setup:false,trust_setup:false
                }).await.map_err(|e|(format!("worktree_create_failed: {e}"),false))?.id
            }
            "reuse"|"session"=>wt.id,
            _=>return Err(changed("invalid execution mode".into()))
        };
        // Pause/edit and admission have one ordering even when creating a
        // worktree took several seconds. Never hold this lock across an await.
        let _delivery=self.schedule_delivery.lock().map_err(|_|changed("schedule guard unavailable".into()))?;
        if !self.state.lock().map_err(|_|changed("schedule unavailable".into()))?
            .jobs.iter().any(|j|j.id==job.id && j.revision==job.revision && j.running) {
            return Err(("superseded".into(),false));
        }
        let (fresh,_)=job.verify(agent).map_err(changed)?;
        let target=if job.mode=="reuse" { fresh } else {
            let origin = matches!(job.every.as_str(), "daily" | "weekly")
                .then_some(rover_store::groups::NewThreadSource::Recurring{job_id:&job.id,name:&job.name});
            agent.create_with_source(job.new_thread(&source,checkout), None, origin)
                .map_err(|e|(format!("thread_create_failed: {e}"),false))?
        };
        let pin=agent.automation_receiver(&target).map_err(|e|changed(e.to_string()))?;
        if job.mode == "tree" {
            let linked = agent.git.get_worktree(&target.worktree_id).map_err(|_| changed("checkout unavailable".into()))?;
            if linked.is_main || linked.repo_id != job.repo_id || pin["checkoutBranch"] != linked.branch {
                return Err(changed("generated checkout changed".into()));
            }
        }
        let (current,_)=job.verify(agent).map_err(changed)?;
        let expected=agent.automation_receiver(&current).map_err(|e|changed(e.to_string()))?;
        if job.mode != "tree" && (pin["checkout"] != expected["checkout"] || pin["checkoutBranch"] != expected["checkoutBranch"]) {
            return Err(changed("checkout changed during dispatch".into()));
        }
        if ["deployment","provider","model","profileId","instanceId","effort","policy","repoId","targetId"].iter()
            .any(|key|pin[*key]!=expected[*key]){
            return Err(changed("scheduled session differs from source".into()));
        }
        let outcome=self.deliver_automation(agent,rover_agent::PromptOptions{
            thread_id:target.id.clone(), text:job.text.clone(),mode:"execute".into(),
            trigger_provenance:format!("Scheduled · {}",job.name),..Default::default()
        },req_id,&pin).map_err(|e|if e.contains("receiver_drifted") || e.contains("workspace_changed") {
            changed(e)
        } else {
            (format!("dispatch_error: {e}"),false)
        })?;
        Ok((target.id,outcome))
    }

    pub async fn tick_cron_triggers_at(
        &self,
        agent: &Arc<rover_agent::AgentManager>,
        now_dt: DateTime<Utc>,
        last_fired_minute: &mut HashMap<String, i64>,
    ) -> usize {
        let now_ts = now_dt.timestamp();
        use crate::workflows::calendar::Missed;
        let Ok(triggers)=self.store.list_automation_triggers("") else {return 0;};
        last_fired_minute.retain(|id,_|triggers.iter().any(|t| &t.id==id));
        let mut fired=0;
        for mut trig in triggers{
            if !trig.enabled || trig.target_status!="bound" {continue;}
            let (key,provenance)=match trig.trigger_kind.as_str(){
                "cron" if trig.next_due<=now_ts=>{
                    let missed=if trig.missed_policy=="catchup_latest"{Missed::Latest}else{Missed::Skip};
                    let Ok(due)=crate::trigger_binding::clock(&trig).due(trig.next_due,now_ts,missed) else{
                        self.mark_trigger_requires_binding(agent, &mut trig);
                        continue;
                    };
                    let Some(next)=due.next else{continue};
                    if !self.store.advance_trigger(&trig,next.utc,"").unwrap_or(false){continue;}
                    if !due.run{
                        trig.last_status="skipped_missed".into();
                        let _=self.store.record_trigger_delivery(&trig);
                        Self::notify_triggers(agent);
                        continue
                    }
                    last_fired_minute.insert(trig.id.clone(),due.slot/60);
                    (format!("cron:{}:{}",trig.id,due.slot),"Cron")
                }
                "git_hook"|"file_watch"=>{
                    let marker=match crate::trigger_binding::observe(agent,&trig).await{
                        Ok(cursor)=>cursor,
                        Err(_) => {
                            self.mark_trigger_requires_binding(agent, &mut trig);
                            continue;
                        }
                    };
                    if marker==trig.source_cursor || !self.store.advance_trigger(&trig,0,&marker).unwrap_or(false){continue;}
                    // An A → B → A change should produce two distinct events.
                    (format!("watch:{}:{}",trig.id,rand_hex(8)),if trig.trigger_kind=="git_hook" {"Commit"}else{"File"})
                }
                _=>continue
            };
            match crate::resolve_trigger_target_thread(agent,&trig,now_ts).await{
                Ok(tid)=>{
                    trig.last_run_at=now_dt.to_rfc3339();
                    let request_id=format!("event:{}",rover_store::canonical_json_digest(&serde_json::json!([key,trig.revision])));
                    let result=self.deliver_trigger(agent,&trig,rover_agent::PromptOptions{
                        thread_id:tid,text:trig.prompt.clone(),mode:"execute".into(),
                        trigger_provenance:format!("{provenance} · {}",trig.name),..Default::default()
                    },&request_id);
                    if result.is_ok(){fired+=1;}
                    trig.last_status=result.unwrap_or("dispatch_error").into();
                    let _=self.store.record_trigger_delivery(&trig);
                    Self::notify_triggers(agent);
                }
                Err(_) => self.mark_trigger_requires_binding(agent, &mut trig),
            }
        }
        fired
    }

    /// Spawns a graceful 15-second background scheduler loop that runs until `shutdown` fires.
    pub fn spawn_scheduler_loop<Guard: Send + 'static>(
        self: Arc<Self>,
        agent: Arc<rover_agent::AgentManager>,
        mut shutdown: tokio::sync::watch::Receiver<bool>,
        clocks:impl Fn(i64)+Send+'static,
        admit:impl Fn()->Option<Guard>+Send+'static,
    ) {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(15));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut last_fired_minute: HashMap<String, i64> = HashMap::new();
            loop {
                tokio::select! {
                    _ = agent.queue_ready.notified() => {
                        let Some(_permit)=admit() else {continue};
                        self.drain_queued_prompts(&agent);
                    }
                    changed = shutdown.changed() => {
                        if changed.is_err() || *shutdown.borrow() {
                            break;
                        }
                    }
                    _ = interval.tick() => {
                        let Some(_permit)=admit() else {continue};
                        clocks(Utc::now().timestamp());
                        let _ = self.tick_due(&agent, &mut last_fired_minute).await;
                    }
                }
            }
        });
    }
}

/// Accept only forms that the UTC scheduler can actually evaluate.
pub fn valid_cron(expr: &str) -> bool {
    if expr.len() > 512 { return false; }
    let mut fields = expr.split_whitespace();
    for (min, max) in [(0_u32, 59_u32), (0, 23), (1, 31), (1, 12), (0, 6)] {
        let Some(field) = fields.next() else { return false };
        let num = |n: &str| n.parse::<u32>().ok().filter(|n| (min..=max).contains(n));
        if !field.split(',').all(|part| {
            if part == "*" { return true; }
            if let Some(step) = part.strip_prefix("*/") {
                return step.parse::<u32>().is_ok_and(|s| s > 0 && s <= max + 1 - min);
            }
            if let Some((l, h)) = part.split_once('-') {
                return matches!((num(l), num(h)), (Some(l), Some(h)) if l <= h);
            }
            num(part).is_some()
        }) { return false; }
    }
    fields.next().is_none()
}

/// Evaluates a standard 5-field cron expression (`min hour dom month dow`) against `dt`.
pub fn cron_matches_now(expr: &str, dt: DateTime<Utc>) -> bool {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if !valid_cron(expr) {
        return false;
    }
    cron_field_matches(fields[0], dt.minute())
        && cron_field_matches(fields[1], dt.hour())
        && cron_field_matches(fields[2], dt.day())
        && cron_field_matches(fields[3], dt.month())
        && cron_field_matches(fields[4], dt.weekday().num_days_from_sunday())
}

pub(crate) fn cron_field_matches(field: &str, value: u32) -> bool {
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

pub(crate) fn sanitize_schedule_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if (ch == '-' || ch == '_' || ch == ' ') && !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 20 {
            break;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "job".to_string()
    } else {
        trimmed.to_string()
    }
}

pub(crate) fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn malformed_cron_alternatives_do_not_partially_match() {
        for expr in ["*,90 * * * *", "*/0 * * * *", "* 1 1 0 *", "* * * 1 5-2", "*/2 *", "* * 1 * 7", "1, 2 * * *"] {
            assert!(!valid_cron(expr), "{expr}");
            assert!(!cron_matches_now(expr, Utc::now()));
        }
        assert!(valid_cron("*/5 0,12 * 1-12 1-5"));
    }

    #[test]
    fn desk_queue_supports_in_place_update_and_promote_while_protecting_sending_items() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(dir.path().join("desk.db")).unwrap());
        store.upsert_thread(rover_protocol::Thread{id:"th_1".into(),..Default::default()}).unwrap();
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

        // Mark q2 as sending via Zone 1 ES command and verify update_queue is rejected.
        desk.store
            .execute_thread_command(
                "th_1",
                None,
                ThreadCommand::MarkQueuedSending { id: "q2".into() },
            )
            .unwrap();
        let err = desk.edit(DeskEditRequest {
            action: "update_queue".into(),
            id: "q2".into(),
            thread_id: "th_1".into(),
            text: "should fail".into(),
            ..Default::default()
        });
        assert!(err.is_err());

        // P1-37: Verify trash and archive are BLOCKED while sending/queued prompts remain (even with confirm=true).
        assert!(desk
            .edit(DeskEditRequest {
                action: "trash".into(),
                thread_id: "th_1".into(),
                confirm: Some(true),
                ..Default::default()
            })
            .is_err());
        assert!(desk
            .edit(DeskEditRequest {
                action: "archive".into(),
                thread_id: "th_1".into(),
                confirm: Some(true),
                ..Default::default()
            })
            .is_err());

        // Complete sending q2 and withdraw q1, then verify Zone 1 trash / restore / archive / rename / purge work cleanly.
        desk.store
            .execute_thread_command(
                "th_1",
                None,
                ThreadCommand::CompleteClaimedPrompt { id: "q2".into() },
            )
            .unwrap();
        desk.edit(DeskEditRequest {
            action: "clear_queue".into(),
            thread_id: "th_1".into(),
            ..Default::default()
        })
        .unwrap();
        let trashed = desk
            .edit(DeskEditRequest {
                action: "trash".into(),
                thread_id: "th_1".into(),
                confirm: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(trashed.sessions["th_1"]["state"], "trash");
        assert!(trashed.sessions["th_1"]["removed"].as_i64().unwrap_or(0) > 0);

        let restored = desk
            .edit(DeskEditRequest {
                action: "restore".into(),
                thread_id: "th_1".into(),
                ..Default::default()
            })
            .unwrap();
        assert!(restored.sessions["th_1"].get("state").is_none());

        let renamed = desk
            .edit(DeskEditRequest {
                action: "rename".into(),
                thread_id: "th_1".into(),
                text: "Locked Title".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(renamed.sessions["th_1"]["title"], "Locked Title");
        assert!(desk.store.load_thread_aggregate("th_1").unwrap().title_locked);

        let archived = desk
            .edit(DeskEditRequest {
                action: "archive".into(),
                thread_id: "th_1".into(),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(archived.sessions["th_1"]["state"], "archived");

        assert!(desk.edit(DeskEditRequest {action:"purge".into(),thread_id:"th_1".into(),confirm:Some(true),
            ..Default::default()}).is_err());
        desk.edit(DeskEditRequest{action:"trash".into(),thread_id:"th_1".into(),confirm:Some(true),
            ..Default::default()}).unwrap();
        let purged = desk
            .edit(DeskEditRequest {
                action: "purge".into(),
                thread_id: "th_1".into(),
                confirm: Some(true),
                ..Default::default()
            })
            .unwrap();
        assert!(!purged.sessions.contains_key("th_1"));
    }

    #[test]
    fn seen_events_dedup_persists_and_caps_at_500() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::open(dir.path().join("poll.db")).unwrap());
        let desk = OrchestratorDesk::load(store.clone());

        assert!(desk.mark_event_seen("ci:t1:42:99"));
        assert!(!desk.mark_event_seen("ci:t1:42:99"));
        for i in 0..520 {
            assert!(desk.mark_event_seen(&format!("evt:{i}")));
        }
        let reloaded = OrchestratorDesk::load(store);
        let seen = reloaded.load_seen_events();
        assert_eq!(seen.len(), SEEN_EVENTS_CAP);
        assert!(!seen.iter().any(|s| s == "ci:t1:42:99"));
        assert!(seen.iter().any(|s| s == "evt:519"));
    }
}
