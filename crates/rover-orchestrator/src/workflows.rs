//! Persistent Resumable Durable Workflows Engine
//! (inspired by T3 Code's `WorkflowEngine.ts` with `DurableDeferred` human signals).
//!
//! Features:
//! - Multi-step workflows (`worktree_create`, `agent_prompt`, `shell_verify`,
//!   `human_signal`, `git_commit`) backed by SQLite step checkpoints.
//! - `human_signal` (`DurableDeferred`) suspends a run up to 7 days waiting for
//!   explicit human input/approval from desktop or Android, persisting state to disk.
//! - On daemon restart, `recover_unfinished_runs` resumes `running` runs from the
//!   first uncommitted step without re-executing already completed steps, and marks
//!   expired `waiting_signal` runs cleanly.

pub mod graph;
pub mod calendar;
mod advance;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rand::RngCore;
use rover_store::{
    AtomicSignalResolveOutcome, AtomicSignalResolveRequest, DurableWorkflowDef,
    DurableWorkflowRunRecord, DurableWorkflowStepRecord, Store, WorkflowSignalDecisionRecord,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub const MAX_SIGNAL_WAIT_DAYS: i64 = 7;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkflowStepSpec {
    pub id: String,
    pub kind: String, // "worktree_create" | "agent_prompt" | "shell_verify" | "human_signal" | "git_commit"
    pub title: String,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub branch: String,
    #[serde(default)]
    pub signal_name: String,
    #[serde(default)]
    pub signal_timeout_hours: i64,
    #[serde(default)]
    pub commit_message: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub target_revision: String,
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub flow:Option<graph::Links>,
    #[serde(default)]
    pub base_branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableWorkflowView {
    pub id: String,
    pub name: String,
    pub description: String,
    pub repo_id: String,
    pub base_branch: String,
    pub steps: Vec<WorkflowStepSpec>,
    pub enabled: bool,
    #[serde(default = "default_one_i64")]
    pub version: i64,
    pub created_at: String,
    pub updated_at: String,
}

fn default_one_i64() -> i64 {
    1
}

#[derive(Debug, Clone, Default)]
pub struct SignalDeliveryInput {
    pub run_id: String,
    pub approved: bool,
    pub response_text: String,
    pub request_id: Option<String>,
    pub step_id: Option<String>,
    pub attempt: Option<i32>,
    pub expected_revision: Option<i64>,
    pub decision_id: Option<String>,
    pub actor: String,
    pub approved_commit: Option<rover_protocol::CommitReview>,
}

#[derive(Debug, Clone)]
pub struct SignalDeliveryError {
    pub code: &'static str,
    pub message: String,
    pub details: Value,
}

impl std::fmt::Display for SignalDeliveryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for SignalDeliveryError {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableWorkflowRunView {
    pub run: DurableWorkflowRunRecord,
    pub steps: Vec<DurableWorkflowStepRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertWorkflowInput {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub base_branch: String,
    pub steps: Vec<WorkflowStepSpec>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone)]
pub struct StepExecutionOutput {
    pub output: Value,
    pub worktree_id: Option<String>,
}

pub type StepExecutorFn = Arc<
    dyn Fn(
            DurableWorkflowRunRecord,
            WorkflowStepSpec,
            Value,
        ) -> Pin<Box<dyn Future<Output = Result<StepExecutionOutput, String>> + Send>>
        + Send
        + Sync,
>;

pub struct DurableWorkflowEngine {
    store: Arc<Store>,
    executor: StepExecutorFn,
    active: std::sync::Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>,
}

struct ActiveRun<'a> {engine:&'a DurableWorkflowEngine, id:&'a str}
impl Drop for ActiveRun<'_> {
    fn drop(&mut self) {
        self.engine.active.lock().expect("workflow activity").remove(self.id);
    }
}

fn validate_steps(specs:&[WorkflowStepSpec]) -> Result<(),String> {
    if specs.is_empty() || specs.len()>128 {return Err("workflows require 1 to 128 steps".into());}
    let mut ids=std::collections::HashSet::new();
    for (i,s) in specs.iter().enumerate(){
        if s.id.is_empty() || s.id.len()>96 || s.id.starts_with("signal_") ||
            !s.id.bytes().all(|b|b.is_ascii_alphanumeric() || b"_-.".contains(&b)) || !ids.insert(&s.id) {
            return Err("specify unique step IDs, using letters, digits, underscores, dots or dashes".into());
        }
        if s.title.trim().is_empty() || s.title.len()>512 || s.signal_timeout_hours<0 ||
            s.signal_timeout_hours>MAX_SIGNAL_WAIT_DAYS*24 {
            return Err("invalid step title or decision timeout".into());
        }
        match s.kind.as_str(){
            "worktree_create" if i==0 => (),
            "agent_prompt" | "human_signal" => (),
            "plugin_tool" | "local_artifact" | "condition" | "join" if s.flow.is_some()=>(),
            "shell_verify" if !s.command.trim().is_empty()=>(),
            "git_commit" if i>0 && specs[i-1].kind=="human_signal"=>(),
            "git_commit"=>return Err("commit requires a preceding review of staged changes".into()),
            _=>return Err(format!("unsupported or incomplete workflow step: {}",s.id)),
        }
    }
    graph::validate(specs)
}

/// The checkout binding comes from the host, never from initial context.
#[derive(Default)]
pub struct ManualLaunch {
    pub checkout: Option<(String, String)>,
    pub receipt: Option<rover_store::WorkflowStartReceipt>,
}

impl DurableWorkflowEngine {
    pub fn new(store: Arc<Store>, executor: StepExecutorFn) -> Arc<Self> {
        Arc::new(Self { store, executor,active:Default::default() })
    }

    pub fn upsert_workflow(&self, input: UpsertWorkflowInput) -> Result<DurableWorkflowView, String> {
        self.upsert_version(input,None)
    }

    pub fn upsert_version(&self,input:UpsertWorkflowInput,expected:Option<i64>) -> Result<DurableWorkflowView,String> {
        if input.name.trim().is_empty() || input.name.len()>256 || input.description.len()>4096 || input.id.len()>128 {
            return Err("workflow name is required".into());
        }
        validate_steps(&input.steps)?;
        let now = Utc::now().to_rfc3339();
        let id = if input.id.trim().is_empty() {
            format!("wf_{}", rand_hex(6))
        } else {
            input.id.trim().to_string()
        };
        let existing = self.store.get_durable_workflow(&id).map_err(|e|e.to_string())?;
        if expected.is_some_and(|v|v!=existing.as_ref().map_or(0,|e|e.version)) {
            return Err("workflow version changed; reload before saving".into());
        }
        let next_version = existing.as_ref().map(|e| e.version.max(1) + 1).unwrap_or(1);
        let mut steps=input.steps;
        for step in &mut steps {
            if step.kind=="worktree_create" {step.base_branch=input.base_branch.trim().to_string();}
        }
        let steps_json = serde_json::to_string(&steps).map_err(|e| e.to_string())?;
        if steps_json.len()>256*1024{return Err("workflow definition is too large".into());}
        let def = DurableWorkflowDef {
            id: id.clone(),
            name: input.name.trim().to_string(),
            description: input.description.trim().to_string(),
            repo_id: input.repo_id.trim().to_string(),
            base_branch: input.base_branch.trim().to_string(),
            steps_json,
            enabled: input.enabled,
            created_at: existing
                .map(|e| e.created_at)
                .unwrap_or_else(|| now.clone()),
            updated_at: now,
            version: next_version,
        };
        self.store
            .upsert_durable_workflow(&def)
            .map_err(|e| e.to_string())?;
        def_to_view(def)
    }

    pub fn list_workflows(&self) -> Result<Vec<DurableWorkflowView>, String> {
        let defs = self
            .store
            .list_durable_workflows()
            .map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(defs.len());
        for d in defs {
            out.push(def_to_view(d)?);
        }
        Ok(out)
    }

    pub fn delete_workflow(&self, id: &str) -> Result<bool, String> {
        self.store
            .delete_durable_workflow(id)
            .map_err(|e| e.to_string())
    }

    pub fn list_runs(
        &self,
        workflow_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<DurableWorkflowRunView>, String> {
        let runs = self
            .store
            .list_durable_workflow_runs(workflow_id, limit)
            .map_err(|e| e.to_string())?;
        let mut views = Vec::with_capacity(runs.len());
        for run in runs {
            let steps = self
                .store
                .list_durable_workflow_steps(&run.id)
                .map_err(|e| e.to_string())?;
            views.push(DurableWorkflowRunView { run, steps });
        }
        Ok(views)
    }

    /// Starts a new durable workflow run and advances it until completion,
    /// failure, or suspension on a `human_signal` step.
    pub async fn start_run(
        &self,
        workflow_id: &str,
        worktree_id: Option<String>,
        initial_context: Option<Value>,
    ) -> Result<DurableWorkflowRunView, String> {
        let def = self
            .store
            .get_durable_workflow(workflow_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow not found: {workflow_id}"))?;
        let run=self.begin_run(&def, worktree_id, None, initial_context)?;
        self.advance_run(&run.id).await
    }

    pub fn begin_run(&self,def:&DurableWorkflowDef,worktree_id:Option<String>,repo_id:Option<String>,
                     initial_context:Option<Value>) -> Result<DurableWorkflowRunRecord,String> {
        self.begin_manual(def,worktree_id,repo_id,initial_context,&ManualLaunch::default())
    }
    pub fn begin_manual(&self,def:&DurableWorkflowDef,worktree_id:Option<String>,repo_id:Option<String>,
             initial_context:Option<Value>, launch:&ManualLaunch) -> Result<DurableWorkflowRunRecord,String> {
        self.admit(def,worktree_id,repo_id,initial_context,None,launch)
    }
    pub fn begin_triggered(&self,def:&DurableWorkflowDef,fire:&rover_store::schedules::Fire)->Result<DurableWorkflowRunRecord,String>{
        self.admit(def,Some(fire.clock.worktree_id.clone()),Some(def.repo_id.clone()),None,Some(fire),&ManualLaunch::default())
    }
    fn admit(&self,def:&DurableWorkflowDef,worktree_id:Option<String>,repo_id:Option<String>,
             initial_context:Option<Value>,fire:Option<&rover_store::schedules::Fire>,launch:&ManualLaunch) -> Result<DurableWorkflowRunRecord,String> {
        if !def.enabled {return Err("workflow is disabled".into());}
        let repo_id=repo_id.unwrap_or_else(||def.repo_id.clone());
        if !def.repo_id.is_empty() && def.repo_id!=repo_id {return Err("workflow project mismatch".into());}
        let steps: Vec<WorkflowStepSpec> =
            serde_json::from_str(&def.steps_json).map_err(|e| e.to_string())?;
        validate_steps(&steps)?;
        if let Some(ctx)=&initial_context {
            if steps[0].flow.is_some() && ctx!=&json!({}) {return Err("graph inputs are frozen at publication".into());}
            if !ctx.is_object() || ctx.to_string().len()>65536 ||
                ctx.as_object().is_some_and(|o|o.keys().any(|k|k.starts_with("signal_") || k.starts_with("__") || steps.iter().any(|step|step.id==*k))){
                return Err("invalid workflow input or reserved step key".into());
            }
        }

        let run_id = format!("wfr_{}", rand_hex(6));
        let now = Utc::now().to_rfc3339();
        let mut ctx_val = match fire {
            Some(f)=>json!({"__trigger":{"revision":f.clock.revision,"note":f.note,"time":f.now}}),
            None=>initial_context.unwrap_or_else(|| json!({})),
        };
        if let Some(checkout) = &launch.checkout {
            ctx_val["__checkout"] = json!(checkout);
        }
        let run = DurableWorkflowRunRecord {
            id: run_id.clone(),
            workflow_id: def.id.clone(),
            workflow_name: def.name.clone(),
            repo_id,
            worktree_id: worktree_id.unwrap_or_default(),
            status: "running".into(),
            current_step: 0,
            context_json: serde_json::to_string(&ctx_val).unwrap_or_else(|_| "{}".into()),
            waiting_signal: String::new(),
            signal_prompt: String::new(),
            signal_deadline: String::new(),
            last_error: String::new(),
            created_at: now.clone(),
            updated_at: now,
            completed_at: String::new(),
            definition_version: def.version.max(1),
            frozen_steps_json: def.steps_json.clone(),
            run_revision: 1,
            active_request_id: String::new(),
            active_attempt: 0,
            last_decision_id: String::new(),
            cancel_generation: 0,
        };
        let journal:Vec<_>=steps.iter().enumerate().map(|(idx,step)|DurableWorkflowStepRecord {
                    run_id: run_id.clone(),
                    step_index: idx as i32,
                    step_id: step.id.clone(),
                    step_kind: step.kind.clone(),
                    title: step.title.clone(),
                    status: "pending".into(),
                    output_json: "{}".into(),
                    error_text: String::new(),
                    started_at: String::new(),
                    completed_at: String::new(),
                }).collect();
        self.store.admit_workflow_request(def,&run,&journal,fire,launch.receipt.as_ref()).map_err(|e|e.to_string())?;
        Ok(run)
    }

    /// Delivers a human signal (`approved: bool`, optional `payload`) to a
    /// suspended `waiting_signal` run and resumes execution from the next step.
    pub async fn deliver_signal(
        &self,
        run_id: &str,
        approved: bool,
        response_text: &str,
    ) -> Result<DurableWorkflowRunView, String> {
        self.deliver_signal_checked(SignalDeliveryInput {
            run_id: run_id.to_string(),
            approved,
            response_text: response_text.to_string(),
            actor: "local".to_string(),
            ..Default::default()
        })
        .await
        .map_err(|e| e.message)
    }

    /// Request-scoped, single-winner CAS signal delivery (P0-09, P0-11).
    pub async fn deliver_signal_checked(
        &self,
        input: SignalDeliveryInput,
    ) -> Result<DurableWorkflowRunView, SignalDeliveryError> {
        let now_iso = Utc::now().to_rfc3339();
        let outcome = self
            .store
            .resolve_workflow_signal_atomic(&AtomicSignalResolveRequest {
                run_id: input.run_id.clone(),
                approved: input.approved,
                response_text: input.response_text.clone(),
                request_id: input.request_id.clone(),
                step_id: input.step_id.clone(),
                attempt: input.attempt,
                expected_revision: input.expected_revision,
                decision_id: input.decision_id.clone(),
                actor: if input.actor.trim().is_empty() {
                    "local".to_string()
                } else {
                    input.actor.clone()
                },
                now_iso,
                approved_commit: input.approved_commit.clone(),
            })
            .map_err(|e| SignalDeliveryError {
                code: "internal_error",
                message: e.to_string(),
                details: json!({ "runId": input.run_id }),
            })?;

        match outcome {
            AtomicSignalResolveOutcome::NotFound => Err(SignalDeliveryError {
                code: "target_unavailable",
                message: format!("workflow run not found: {}", input.run_id),
                details: json!({ "code": "target_unavailable", "version": 1, "runId": input.run_id }),
            }),
            AtomicSignalResolveOutcome::NotWaiting { status } => Err(SignalDeliveryError {
                code: "request_resolved",
                message: format!(
                    "workflow run {} is not waiting for a signal (status={status})",
                    input.run_id
                ),
                details: json!({
                    "code": "request_resolved",
                    "version": 1,
                    "runId": input.run_id,
                    "status": status,
                }),
            }),
            AtomicSignalResolveOutcome::AlreadyResolved { status, decision } => {
                Err(SignalDeliveryError {
                    code: "request_resolved",
                    message: format!(
                        "workflow signal request for {} was already resolved (status={status})",
                        input.run_id
                    ),
                    details: json!({
                        "code": "request_resolved",
                        "version": 1,
                        "runId": input.run_id,
                        "status": status,
                        "actualDecision": decision.map(|d: WorkflowSignalDecisionRecord| json!({
                            "decisionId": d.decision_id,
                            "approved": d.approved,
                            "actor": d.actor,
                            "decidedAt": d.decided_at,
                        })),
                    }),
                })
            }
            AtomicSignalResolveOutcome::Expired { .. } => Err(SignalDeliveryError {
                code: "request_resolved",
                message: format!("human signal deadline expired for run {}", input.run_id),
                details: json!({
                    "code": "request_resolved",
                    "version": 1,
                    "runId": input.run_id,
                    "status": "failed",
                    "reason": "deadline_expired",
                }),
            }),
            AtomicSignalResolveOutcome::RevisionConflict { expected, actual } => {
                Err(SignalDeliveryError {
                    code: "revision_conflict",
                    message: format!(
                        "workflow run {} revision mismatch: expected {expected}, actual {actual}",
                        input.run_id
                    ),
                    details: json!({
                        "code": "revision_conflict",
                        "version": 1,
                        "runId": input.run_id,
                        "expectedRevision": expected,
                        "actualRevision": actual,
                    }),
                })
            }
            AtomicSignalResolveOutcome::RequestMismatch {
                field,
                expected,
                actual,
            } => Err(SignalDeliveryError {
                code: "request_resolved",
                message: format!(
                    "workflow signal {field} mismatch for {}: expected {expected}, actual {actual}",
                    input.run_id
                ),
                details: json!({
                    "code": "request_resolved",
                    "version": 1,
                    "runId": input.run_id,
                    "field": field,
                    "expected": expected,
                    "actual": actual,
                }),
            }),
            AtomicSignalResolveOutcome::IdempotentReplay { .. } => {
                self.get_run_view(&input.run_id).map_err(|e| SignalDeliveryError {
                    code: "internal_error",
                    message: e,
                    details: json!({ "runId": input.run_id }),
                })
            }
            AtomicSignalResolveOutcome::Applied { run, .. } => {
                if run.status == "running" {
                    self.advance_run(&input.run_id)
                        .await
                        .map_err(|e| SignalDeliveryError {
                            code: "internal_error",
                            message: e,
                            details: json!({ "runId": input.run_id }),
                        })
                } else {
                    self.get_run_view(&input.run_id).map_err(|e| SignalDeliveryError {
                        code: "internal_error",
                        message: e,
                        details: json!({ "runId": input.run_id }),
                    })
                }
            }
        }
    }

    pub fn cancel_run(&self, run_id: &str) -> Result<DurableWorkflowRunView, String> {
        let now = Utc::now().to_rfc3339();
        self.store
            .cancel_workflow_run_atomic(run_id, &now)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        if let Some(cancel)=self.active.lock().expect("workflow activity").remove(run_id) {
            let _=cancel.send(());
        }
        self.get_run_view(run_id)
    }

    pub fn active_count(&self)->usize {
        self.active.lock().expect("workflow activity").len()
    }

    pub fn expire_decisions(&self)->Result<Vec<DurableWorkflowRunView>,String>{
        let now=Utc::now();
        let mut expired=Vec::new();
        for run in self.store.unfinished_workflow_runs().map_err(|e|e.to_string())? {
            if run.status=="waiting_signal" && DateTime::parse_from_rfc3339(&run.signal_deadline)
                .map_or(true, |d| d<=now)
                && self.store.fail_interrupted_workflow(&run,"human signal deadline expired").map_err(|e|e.to_string())? {
                expired.push(self.get_run_view(&run.id)?);
            }
        }
        Ok(expired)
    }

    /// A running journal entry may already have performed a write before a crash.
    /// Only pending (unclaimed) work is safe to resume without user intervention.
    pub async fn recover_unfinished_runs(&self) -> usize {
        let _ = self.expire_decisions();
        let Ok(runs)=self.store.unfinished_workflow_runs() else {return 0;};
        let mut resumed=0;
        for run in runs {
            if run.status=="running" && self.advance_run(&run.id).await.is_ok_and(|r|r.run.status!="failed") {
                resumed+=1;
            }
        }
        resumed
    }

    pub async fn advance_run(&self,run_id:&str)->Result<DurableWorkflowRunView,String>{
        let (tx,mut cancelled)=tokio::sync::oneshot::channel();
        {
            let mut active=self.active.lock().expect("workflow activity");
            if active.contains_key(run_id){return self.get_run_view(run_id);}
            active.insert(run_id.to_string(),tx);
        }
        let _guard=ActiveRun{engine:self,id:run_id};
        let mut run = self
            .store
            .get_durable_workflow_run(run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        if run.status != "running" {
            return self.get_run_view(run_id);
        }
        let specs: Vec<WorkflowStepSpec> = match serde_json::from_str::<Vec<WorkflowStepSpec>>(&run.frozen_steps_json) {
            Ok(v) if validate_steps(&v).is_ok()=>v,
            _=>{
                self.store.fail_interrupted_workflow(&run,"missing or invalid frozen definition; review before restarting")
                    .map_err(|e|e.to_string())?;
                return self.get_run_view(run_id);
            }
        };
        let expected_cancel_gen = run.cancel_generation;
        let existing_steps = self
            .store
            .list_durable_workflow_steps(run_id)
            .map_err(|e| e.to_string())?;
        if run.current_step<0 || run.current_step as usize>specs.len() || existing_steps.len()!=specs.len() || existing_steps.iter().zip(&specs).enumerate().any(|(idx,(s,def))|
            s.step_id!=def.id || s.step_index!=idx as i32 || s.step_kind!=def.kind ||
            (idx < run.current_step as usize && s.status!="completed" && !(s.status=="skipped"&&def.flow.is_some())) ||
            (idx >= run.current_step as usize && s.status!="pending")) {
            self.store.fail_interrupted_workflow(&run,"step outcome unknown after interruption; verify existing work before restarting")
                .map_err(|e| e.to_string())?;
            return self.get_run_view(run_id);
        }
        if let Err(reason)=self.advance_steps(&mut run,&specs,&existing_steps,&mut cancelled,expected_cancel_gen).await {
            // Stop safely even when persisted inputs cannot be decoded. A concurrent
            // cancel/decision has a different revision and cannot be overwritten.
            let latest=self.store.get_durable_workflow_run(run_id).map_err(|e|e.to_string())?.ok_or("missing workflow")?;
            if latest.status=="running" && latest.run_revision<=run.run_revision &&
               latest.cancel_generation==expected_cancel_gen{
                self.store.fail_interrupted_workflow(&latest,&reason).map_err(|e|e.to_string())?;
            }
        }
        self.get_run_view(run_id)
    }

    pub fn get_run_view(&self, run_id: &str) -> Result<DurableWorkflowRunView, String> {
        let run = self
            .store
            .get_durable_workflow_run(run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        let steps = self
            .store
            .list_durable_workflow_steps(run_id)
            .map_err(|e| e.to_string())?;
        Ok(DurableWorkflowRunView { run, steps })
    }
}

fn def_to_view(def: DurableWorkflowDef) -> Result<DurableWorkflowView, String> {
    let steps: Vec<WorkflowStepSpec> =
        serde_json::from_str(&def.steps_json).map_err(|e| e.to_string())?;
    Ok(DurableWorkflowView {
        id: def.id,
        name: def.name,
        description: def.description,
        repo_id: def.repo_id,
        base_branch: def.base_branch,
        steps,
        enabled: def.enabled,
        version: def.version.max(1),
        created_at: def.created_at,
        updated_at: def.updated_at,
    })
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn durable_workflow_suspends_on_human_signal_and_resumes_without_reexecuting_steps() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let step1_calls = Arc::new(AtomicUsize::new(0));
        let step3_calls = Arc::new(AtomicUsize::new(0));
        let s1 = step1_calls.clone();
        let s3 = step3_calls.clone();

        let executor: StepExecutorFn = Arc::new(move |_run, spec, _ctx| {
            let s1 = s1.clone();
            let s3 = s3.clone();
            Box::pin(async move {
                match spec.id.as_str() {
                    "s1" => {
                        s1.fetch_add(1, Ordering::SeqCst);
                        Ok(StepExecutionOutput {
                            output: json!({ "branch": "wt/auto-fix" }),
                            worktree_id: Some("wt_durable_1".into()),
                        })
                    }
                    "s3" => {
                        s3.fetch_add(1, Ordering::SeqCst);
                        Ok(StepExecutionOutput {
                            output: json!({ "committed": true }),
                            worktree_id: None,
                        })
                    }
                    other => Err(format!("unexpected step {other}")),
                }
            })
        });

        let engine = DurableWorkflowEngine::new(store.clone(), executor.clone());
        let wf = engine
            .upsert_workflow(UpsertWorkflowInput {
                id: String::new(),
                name: "Issue Auto-Fix Pipeline".into(),
                description: "Create worktree, wait for human sign-off, commit".into(),
                repo_id: "repo_1".into(),
                base_branch: "main".into(),
                steps: vec![
                    WorkflowStepSpec {
                        id: "s1".into(),
                        kind: "worktree_create".into(),
                        title: "Create isolated worktree".into(),
                        prompt: String::new(),
                        command: String::new(),
                        branch: "wt/auto-fix".into(),
                        signal_name: String::new(),
                        signal_timeout_hours: 0,
                        commit_message: String::new(),
                        provider: String::new(),
                        model: String::new(),
            profile_id: String::new(), instance_id: String::new(),
            target_revision: String::new(), base_branch: String::new(),reasoning_effort: String::new(),flow:None,
                    },
                    WorkflowStepSpec {
                        id: "s2".into(),
                        kind: "human_signal".into(),
                        title: "Approve before commit".into(),
                        prompt: "Review generated diff and approve commit?".into(),
                        command: String::new(),
                        branch: String::new(),
                        signal_name: "approve_commit".into(),
                        signal_timeout_hours: 48,
                        commit_message: String::new(),
                        provider: String::new(),
                        model: String::new(),
            profile_id: String::new(), instance_id: String::new(),
            target_revision: String::new(), base_branch: String::new(),reasoning_effort: String::new(),flow:None,
                    },
                    WorkflowStepSpec {
                        id: "s3".into(),
                        kind: "git_commit".into(),
                        title: "Commit changes".into(),
                        prompt: String::new(),
                        command: String::new(),
                        branch: String::new(),
                        signal_name: String::new(),
                        signal_timeout_hours: 0,
                        commit_message: "fix: automated workflow".into(),
                        provider: String::new(),
                        model: String::new(),
            profile_id: String::new(), instance_id: String::new(),
            target_revision: String::new(), base_branch: String::new(),reasoning_effort: String::new(),flow:None,
                    },
                ],
                enabled: true,
            })
            .unwrap();

        let started = engine.start_run(&wf.id, None, None).await.unwrap();
        assert_eq!(started.run.status, "waiting_signal");
        assert_eq!(started.run.waiting_signal, "approve_commit");
        assert_eq!(started.run.worktree_id, "wt_durable_1");
        assert_eq!(step1_calls.load(Ordering::SeqCst), 1);
        assert_eq!(step3_calls.load(Ordering::SeqCst), 0);

        // Simulate daemon restart by creating a fresh engine on the same SQLite Store.
        let restarted_engine = DurableWorkflowEngine::new(store.clone(), executor);
        assert_eq!(restarted_engine.recover_unfinished_runs().await, 0);
        // Deliver human approval signal -> completes s3 WITHOUT re-running s1!
        let completed = restarted_engine
            .deliver_signal(&started.run.id, true, "LGTM")
            .await
            .unwrap();
        assert_eq!(completed.run.status, "completed");
        assert_eq!(step1_calls.load(Ordering::SeqCst), 1, "s1 must NOT re-execute after restart");
        assert_eq!(step3_calls.load(Ordering::SeqCst), 1);
    }

    fn simple_step(id: &str, kind: &str, cmd: &str) -> WorkflowStepSpec {
        WorkflowStepSpec {
            id: id.into(),
            kind: kind.into(),
            title: id.into(),
            prompt: String::new(),
            command: cmd.into(),
            branch: String::new(),
            signal_name: if kind == "human_signal" { id.into() } else { String::new() },
            signal_timeout_hours: if kind == "human_signal" { 24 } else { 0 },
            commit_message: String::new(),
            provider: String::new(),
            model: String::new(),
            profile_id: String::new(), instance_id: String::new(),
            target_revision: String::new(), base_branch: String::new(),reasoning_effort: String::new(),flow:None,
        }
    }

    #[tokio::test]
    async fn p0_10_resumed_run_executes_frozen_v1_snapshot_even_after_v2_mutation_or_delete() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let executed_cmds = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let cmds_ref = executed_cmds.clone();
        let executor: StepExecutorFn = Arc::new(move |_run, spec, _ctx| {
            let cmds_ref = cmds_ref.clone();
            Box::pin(async move {
                cmds_ref
                    .lock()
                    .unwrap()
                    .push(format!("{}:{}", spec.id, spec.command));
                Ok(StepExecutionOutput {
                    output: json!({ "cmd": spec.command }),
                    worktree_id: None,
                })
            })
        });
        let engine = DurableWorkflowEngine::new(store.clone(), executor);

        let wf = engine
            .upsert_workflow(UpsertWorkflowInput {
                id: "wf_freeze".into(),
                name: "Freeze Test".into(),
                description: String::new(),
                repo_id: "repo_1".into(),
                base_branch: "main".into(),
                steps: vec![
                    simple_step("s_sig", "human_signal", ""),
                    simple_step("s_v1", "shell_verify", "echo v1-safe"),
                ],
                enabled: true,
            })
            .unwrap();
        assert_eq!(wf.version, 1);

        let started = engine.start_run(&wf.id, None, None).await.unwrap();
        assert_eq!(started.run.status, "waiting_signal");
        assert_eq!(started.run.definition_version, 1);

        // Mutate workflow definition to v2 with a completely different command, then delete it!
        let wf_v2 = engine
            .upsert_workflow(UpsertWorkflowInput {
                id: "wf_freeze".into(),
                name: "Freeze Test v2".into(),
                description: String::new(),
                repo_id: "repo_1".into(),
                base_branch: "main".into(),
                steps: vec![
                    simple_step("s_sig", "human_signal", ""),
                    simple_step("s_v2", "shell_verify", "echo v2-MUTATED-DANGEROUS"),
                ],
                enabled: true,
            })
            .unwrap();
        assert_eq!(wf_v2.version, 2);
        assert!(engine.delete_workflow("wf_freeze").unwrap());

        // Resume run -> MUST run frozen v1 step and ZERO v2 steps!
        let completed = engine
            .deliver_signal_checked(SignalDeliveryInput {
                run_id: started.run.id.clone(),
                approved: true,
                response_text: "ok".into(),
                request_id: Some(started.run.active_request_id.clone()),
                step_id: Some("s_sig".into()),
                attempt: Some(started.run.active_attempt),
                expected_revision: Some(started.run.run_revision),
                decision_id: Some("dec-v1".into()),
                actor: "local".into(),
                approved_commit: None,
            })
            .await
            .unwrap();
        assert_eq!(completed.run.status, "completed");
        assert_eq!(
            *executed_cmds.lock().unwrap(),
            vec!["s_v1:echo v1-safe".to_string()],
            "P0-10: resumed run must execute frozen v1 snapshot only"
        );
    }

    #[tokio::test]
    async fn p0_11_signal_cas_single_winner_idempotent_replay_and_expired_rejection() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let step_count = Arc::new(AtomicUsize::new(0));
        let sc = step_count.clone();
        let executor: StepExecutorFn = Arc::new(move |_run, _spec, _ctx| {
            let sc = sc.clone();
            Box::pin(async move {
                sc.fetch_add(1, Ordering::SeqCst);
                Ok(StepExecutionOutput {
                    output: json!({ "ran": true }),
                    worktree_id: None,
                })
            })
        });
        let engine = DurableWorkflowEngine::new(store.clone(), executor);

        let wf = engine
            .upsert_workflow(UpsertWorkflowInput {
                id: "wf_cas".into(),
                name: "CAS Test".into(),
                description: String::new(),
                repo_id: "repo_1".into(),
                base_branch: "main".into(),
                steps: vec![
                    simple_step("approve", "human_signal", ""),
                    simple_step("finish", "shell_verify", "echo ok"),
                ],
                enabled: true,
            })
            .unwrap();

        let started = engine.start_run(&wf.id, None, None).await.unwrap();
        let req_id = started.run.active_request_id.clone();
        let rev = started.run.run_revision;
        assert!(!req_id.is_empty());

        // Wrong requestId or wrong expectedRevision must fail with zero mutation!
        let bad_req = engine
            .deliver_signal_checked(SignalDeliveryInput {
                run_id: started.run.id.clone(),
                approved: true,
                request_id: Some("wfsig_wrong".into()),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(bad_req.code, "request_resolved");

        let bad_rev = engine
            .deliver_signal_checked(SignalDeliveryInput {
                run_id: started.run.id.clone(),
                approved: true,
                request_id: Some(req_id.clone()),
                expected_revision: Some(rev + 99),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(bad_rev.code, "revision_conflict");

        // Concurrent desktop approve vs mobile reject on the SAME request -> exactly ONE winner!
        let e1 = engine.clone();
        let e2 = engine.clone();
        let rid1 = started.run.id.clone();
        let rid2 = started.run.id.clone();
        let rq1 = req_id.clone();
        let rq2 = req_id.clone();
        let (r1, r2) = tokio::join!(
            e1.deliver_signal_checked(SignalDeliveryInput {
                run_id: rid1,
                approved: true,
                request_id: Some(rq1),
                expected_revision: Some(rev),
                decision_id: Some("dec-desktop".into()),
                actor: "local".into(),
                ..Default::default()
            }),
            e2.deliver_signal_checked(SignalDeliveryInput {
                run_id: rid2,
                approved: false,
                request_id: Some(rq2),
                expected_revision: Some(rev),
                decision_id: Some("dec-mobile".into()),
                actor: "device:phone".into(),
                ..Default::default()
            }),
        );
        assert_eq!(
            usize::from(r1.is_ok()) + usize::from(r2.is_ok()),
            1,
            "P0-11: concurrent approve vs reject must have exactly 1 winner"
        );
        let loser_err = r1.as_ref().err().or(r2.as_ref().err()).unwrap();
        assert_eq!(loser_err.code, "request_resolved");

        // Replay winner's exact decision_id -> idempotent replay without re-running finish step!
        let winner_approved = r1.is_ok();
        let winner_dec = if winner_approved { "dec-desktop" } else { "dec-mobile" };
        let replay = engine
            .deliver_signal_checked(SignalDeliveryInput {
                run_id: started.run.id.clone(),
                approved: winner_approved,
                request_id: Some(req_id.clone()),
                decision_id: Some(winner_dec.into()),
                actor: if winner_approved { "local".into() } else { "device:phone".into() },
                expected_revision:Some(rev),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(
            replay.run.status,
            if winner_approved { "completed" } else { "cancelled" }
        );
        assert_eq!(
            step_count.load(Ordering::SeqCst),
            usize::from(winner_approved),
            "downstream step must execute at most once"
        );

        let malformed = engine.start_run(&wf.id, None, None).await.unwrap();
        let mut damaged = store.get_durable_workflow_run(&malformed.run.id).unwrap().unwrap();
        damaged.signal_deadline = "invalid".into();
        store.save_durable_workflow_run(&damaged).unwrap();
        let error = engine.deliver_signal_checked(SignalDeliveryInput {
            run_id: damaged.id.clone(),
            approved: true,
            request_id: Some(damaged.active_request_id),
            expected_revision: Some(damaged.run_revision),
            ..Default::default()
        }).await.unwrap_err();
        assert_eq!(error.code, "request_resolved");
        assert_eq!(engine.get_run_view(&damaged.id).unwrap().run.status, "failed");

        // Expired deadline must fail closed and reject late approval!
        let started_exp = engine.start_run(&wf.id, None, None).await.unwrap();
        let mut exp_run = store.get_durable_workflow_run(&started_exp.run.id).unwrap().unwrap();
        exp_run.signal_deadline = "2020-01-01T00:00:00Z".into();
        store.save_durable_workflow_run(&exp_run).unwrap();
        let exp_err = engine
            .deliver_signal_checked(SignalDeliveryInput {
                run_id: started_exp.run.id.clone(),
                approved: true,
                request_id: Some(exp_run.active_request_id.clone()),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert_eq!(exp_err.code, "request_resolved");
        assert_eq!(
            store.get_durable_workflow_run(&started_exp.run.id).unwrap().unwrap().status,
            "failed"
        );
    }

    #[tokio::test]
    async fn stale_or_partial_workflow_journals_do_not_repeat_side_effects() {
        let store=Arc::new(Store::open_in_memory().unwrap());
        let engine=DurableWorkflowEngine::new(store.clone(),Arc::new(|_,_,_|panic!("interrupted write must never retry")));
        let step=simple_step("verify","shell_verify","git status");
        let mut request=UpsertWorkflowInput {
            id:"safe".into(),name:"Safe".into(),repo_id:"a".into(),enabled:false,
            base_branch:"main".into(),description:String::new(),steps:vec![step.clone(),step.clone()]
        };
        assert!(engine.upsert_workflow(request.clone()).is_err());
        request.steps.pop();
        engine.upsert_version(request.clone(),Some(0)).unwrap();
        assert!(engine.start_run("safe",None,None).await.is_err());
        request.enabled=true;
        assert!(engine.upsert_version(request.clone(),Some(0)).is_err());
        engine.upsert_version(request,Some(1)).unwrap();
        let def=store.get_durable_workflow("safe").unwrap().unwrap();
        assert!(engine.begin_run(&def,None,Some("b".into()),None).is_err());
        let mut run=engine.begin_run(&def,None,None,None).unwrap();
        let mut first=store.list_durable_workflow_steps(&run.id).unwrap()[0].clone();
        run.run_revision+=1;
        first.status="running".into();
        assert!(store.commit_workflow_step_if_generation(&run,Some(&first),0).unwrap());
        assert!(!store.commit_workflow_step_if_generation(&run,Some(&first),0).unwrap());
        assert_eq!(engine.recover_unfinished_runs().await,0);
        let final_view=engine.get_run_view(&run.id).unwrap();
        assert_eq!(final_view.run.status,"failed");
        assert!(final_view.run.last_error.contains("unknown"));
        assert!(store.unfinished_workflow_runs().unwrap().is_empty());
    }

    #[tokio::test]
    async fn p1_31_cancel_fences_in_flight_step_completion_and_blocks_downstream_steps() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let step1_entered = Arc::new(tokio::sync::Notify::new());
        let step1_release = Arc::new(tokio::sync::Notify::new());
        let step2_calls = Arc::new(AtomicUsize::new(0));
        let entered = step1_entered.clone();
        let release = step1_release.clone();
        let s2 = step2_calls.clone();

        let executor: StepExecutorFn = Arc::new(move |_run, spec, _ctx| {
            let entered = entered.clone();
            let release = release.clone();
            let s2 = s2.clone();
            Box::pin(async move {
                if spec.id == "slow_s1" {
                    entered.notify_one();
                    release.notified().await;
                    Ok(StepExecutionOutput {
                        output: json!({ "late": true }),
                        worktree_id: None,
                    })
                } else {
                    s2.fetch_add(1, Ordering::SeqCst);
                    Ok(StepExecutionOutput {
                        output: json!({ "ran": true }),
                        worktree_id: None,
                    })
                }
            })
        });
        let engine = DurableWorkflowEngine::new(store.clone(), executor);
        let wf = engine
            .upsert_workflow(UpsertWorkflowInput {
                id: "wf_cancel".into(),
                name: "Cancel Fence".into(),
                description: String::new(),
                repo_id: "repo_1".into(),
                base_branch: "main".into(),
                steps: vec![
                    simple_step("slow_s1", "shell_verify", "sleep"),
                    simple_step("after_s2", "shell_verify", "echo should-not-run"),
                ],
                enabled: true,
            })
            .unwrap();

        let eng_bg = engine.clone();
        let wf_id = wf.id.clone();
        let handle = tokio::spawn(async move { eng_bg.start_run(&wf_id, None, None).await });

        step1_entered.notified().await;
        let run_id = store
            .list_durable_workflow_runs(Some(&wf.id), 5)
            .unwrap()[0]
            .id
            .clone();
        let concurrent=engine.advance_run(&run_id).await.unwrap();
        assert_eq!(concurrent.run.status,"running");
        let cancelled = engine.cancel_run(&run_id).unwrap();
        assert_eq!(cancelled.run.status, "cancelled");

        // The callback is still waiting. Cancellation must drop it promptly.
        let final_view=tokio::time::timeout(std::time::Duration::from_secs(2),handle)
            .await.unwrap().unwrap().unwrap();
        assert_eq!(engine.active_count(),0);
        step1_release.notify_one();
        assert_eq!(
            final_view.run.status, "cancelled",
            "P1-31: late step completion must NOT revert cancelled run"
        );
        assert_eq!(
            step2_calls.load(Ordering::SeqCst),
            0,
            "P1-31: downstream step must NEVER run after cancellation"
        );
    }
}
