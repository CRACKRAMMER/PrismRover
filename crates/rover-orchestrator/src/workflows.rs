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

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use rand::RngCore;
use rover_store::{
    DurableWorkflowDef, DurableWorkflowRunRecord, DurableWorkflowStepRecord, Store,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub const MAX_SIGNAL_WAIT_DAYS: i64 = 7;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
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
    pub created_at: String,
    pub updated_at: String,
}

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
}

impl DurableWorkflowEngine {
    pub fn new(store: Arc<Store>, executor: StepExecutorFn) -> Arc<Self> {
        Arc::new(Self { store, executor })
    }

    pub fn upsert_workflow(&self, input: UpsertWorkflowInput) -> Result<DurableWorkflowView, String> {
        if input.name.trim().is_empty() {
            return Err("workflow name is required".into());
        }
        if input.steps.is_empty() {
            return Err("workflow must define at least one step".into());
        }
        for step in &input.steps {
            if !matches!(
                step.kind.as_str(),
                "worktree_create" | "agent_prompt" | "shell_verify" | "human_signal" | "git_commit"
            ) {
                return Err(format!("unsupported workflow step kind: {}", step.kind));
            }
        }
        let now = Utc::now().to_rfc3339();
        let id = if input.id.trim().is_empty() {
            format!("wf_{}", rand_hex(6))
        } else {
            input.id.trim().to_string()
        };
        let existing = self.store.get_durable_workflow(&id).ok().flatten();
        let steps_json = serde_json::to_string(&input.steps).map_err(|e| e.to_string())?;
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
        let steps: Vec<WorkflowStepSpec> =
            serde_json::from_str(&def.steps_json).map_err(|e| e.to_string())?;

        let run_id = format!("wfr_{}", rand_hex(6));
        let now = Utc::now().to_rfc3339();
        let ctx_val = initial_context.unwrap_or_else(|| json!({}));
        let run = DurableWorkflowRunRecord {
            id: run_id.clone(),
            workflow_id: def.id.clone(),
            workflow_name: def.name.clone(),
            repo_id: def.repo_id.clone(),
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
        };
        self.store
            .save_durable_workflow_run(&run)
            .map_err(|e| e.to_string())?;
        for (idx, step) in steps.iter().enumerate() {
            self.store
                .save_durable_workflow_step(&DurableWorkflowStepRecord {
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
                })
                .map_err(|e| e.to_string())?;
        }
        self.advance_run(&run_id).await
    }

    /// Delivers a human signal (`approved: bool`, optional `payload`) to a
    /// suspended `waiting_signal` run and resumes execution from the next step.
    pub async fn deliver_signal(
        &self,
        run_id: &str,
        approved: bool,
        response_text: &str,
    ) -> Result<DurableWorkflowRunView, String> {
        let mut run = self
            .store
            .get_durable_workflow_run(run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        if run.status != "waiting_signal" {
            return Err(format!(
                "workflow run {run_id} is not waiting for a signal (status={})",
                run.status
            ));
        }

        let steps = self
            .store
            .list_durable_workflow_steps(run_id)
            .map_err(|e| e.to_string())?;
        let now = Utc::now().to_rfc3339();
        if let Some(mut cur) = steps
            .into_iter()
            .find(|s| s.step_index == run.current_step)
        {
            cur.status = if approved { "completed" } else { "rejected" }.into();
            cur.output_json = json!({
                "approved": approved,
                "response": response_text,
                "signaledAt": now,
            })
            .to_string();
            cur.completed_at = now.clone();
            self.store
                .save_durable_workflow_step(&cur)
                .map_err(|e| e.to_string())?;
        }

        let mut ctx: HashMap<String, Value> =
            serde_json::from_str(&run.context_json).unwrap_or_default();
        ctx.insert(
            format!("signal_{}", run.waiting_signal),
            json!({ "approved": approved, "response": response_text }),
        );
        run.context_json = serde_json::to_string(&ctx).unwrap_or_else(|_| "{}".into());
        run.waiting_signal.clear();
        run.signal_prompt.clear();
        run.signal_deadline.clear();
        run.updated_at = now.clone();

        if !approved {
            run.status = "cancelled".into();
            run.last_error = if response_text.trim().is_empty() {
                "human signal rejected".into()
            } else {
                format!("human signal rejected: {}", response_text.trim())
            };
            run.completed_at = now;
            self.store
                .save_durable_workflow_run(&run)
                .map_err(|e| e.to_string())?;
            return self.get_run_view(run_id);
        }

        run.current_step += 1;
        run.status = "running".into();
        self.store
            .save_durable_workflow_run(&run)
            .map_err(|e| e.to_string())?;
        self.advance_run(run_id).await
    }

    pub fn cancel_run(&self, run_id: &str) -> Result<DurableWorkflowRunView, String> {
        let mut run = self
            .store
            .get_durable_workflow_run(run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        let now = Utc::now().to_rfc3339();
        run.status = "cancelled".into();
        run.waiting_signal.clear();
        run.updated_at = now.clone();
        run.completed_at = now;
        self.store
            .save_durable_workflow_run(&run)
            .map_err(|e| e.to_string())?;
        self.get_run_view(run_id)
    }

    /// Resumes any `running` runs interrupted by daemon restart (skipping already
    /// committed steps) and expires overdue `waiting_signal` runs (> deadline).
    pub async fn recover_unfinished_runs(&self) -> usize {
        let Ok(runs) = self.store.list_durable_workflow_runs(None, 200) else {
            return 0;
        };
        let now = Utc::now();
        let mut resumed = 0usize;
        for mut run in runs {
            if run.status == "waiting_signal" {
                if let Ok(deadline) = DateTime::parse_from_rfc3339(&run.signal_deadline) {
                    if deadline.with_timezone(&Utc) <= now {
                        run.status = "failed".into();
                        run.last_error = "human signal deadline expired".into();
                        run.completed_at = now.to_rfc3339();
                        run.updated_at = now.to_rfc3339();
                        let _ = self.store.save_durable_workflow_run(&run);
                    }
                }
            } else if run.status == "running" && self.advance_run(&run.id).await.is_ok() {
                resumed += 1;
            }
        }
        resumed
    }

    /// Advances a durable run step-by-step from its SQLite journal, skipping any
    /// step already marked `completed`.
    pub async fn advance_run(&self, run_id: &str) -> Result<DurableWorkflowRunView, String> {
        let mut run = self
            .store
            .get_durable_workflow_run(run_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow run not found: {run_id}"))?;
        if run.status != "running" {
            return self.get_run_view(run_id);
        }
        let def = self
            .store
            .get_durable_workflow(&run.workflow_id)
            .map_err(|e| e.to_string())?
            .ok_or_else(|| format!("workflow definition missing: {}", run.workflow_id))?;
        let specs: Vec<WorkflowStepSpec> =
            serde_json::from_str(&def.steps_json).map_err(|e| e.to_string())?;
        let existing_steps = self
            .store
            .list_durable_workflow_steps(run_id)
            .map_err(|e| e.to_string())?;
        let completed_indices: HashMap<i32, DurableWorkflowStepRecord> = existing_steps
            .into_iter()
            .filter(|s| s.status == "completed")
            .map(|s| (s.step_index, s))
            .collect();

        for (idx, spec) in specs.iter().enumerate() {
            let step_idx = idx as i32;
            if completed_indices.contains_key(&step_idx) {
                if run.current_step <= step_idx {
                    run.current_step = step_idx + 1;
                }
                continue;
            }
            let now = Utc::now().to_rfc3339();
            run.current_step = step_idx;
            run.updated_at = now.clone();

            // Suspend durably on `human_signal` (DurableDeferred up to 7 days).
            if spec.kind == "human_signal" {
                let hours = if spec.signal_timeout_hours <= 0 {
                    24
                } else {
                    spec.signal_timeout_hours.clamp(1, MAX_SIGNAL_WAIT_DAYS * 24)
                };
                let deadline = (Utc::now() + ChronoDuration::hours(hours)).to_rfc3339();
                run.status = "waiting_signal".into();
                run.waiting_signal = if spec.signal_name.trim().is_empty() {
                    spec.id.clone()
                } else {
                    spec.signal_name.clone()
                };
                run.signal_prompt = if spec.prompt.trim().is_empty() {
                    spec.title.clone()
                } else {
                    spec.prompt.clone()
                };
                run.signal_deadline = deadline;
                self.store
                    .save_durable_workflow_step(&DurableWorkflowStepRecord {
                        run_id: run.id.clone(),
                        step_index: step_idx,
                        step_id: spec.id.clone(),
                        step_kind: spec.kind.clone(),
                        title: spec.title.clone(),
                        status: "waiting_signal".into(),
                        output_json: "{}".into(),
                        error_text: String::new(),
                        started_at: now.clone(),
                        completed_at: String::new(),
                    })
                    .map_err(|e| e.to_string())?;
                self.store
                    .save_durable_workflow_run(&run)
                    .map_err(|e| e.to_string())?;
                return self.get_run_view(run_id);
            }

            self.store
                .save_durable_workflow_step(&DurableWorkflowStepRecord {
                    run_id: run.id.clone(),
                    step_index: step_idx,
                    step_id: spec.id.clone(),
                    step_kind: spec.kind.clone(),
                    title: spec.title.clone(),
                    status: "running".into(),
                    output_json: "{}".into(),
                    error_text: String::new(),
                    started_at: now.clone(),
                    completed_at: String::new(),
                })
                .map_err(|e| e.to_string())?;
            self.store
                .save_durable_workflow_run(&run)
                .map_err(|e| e.to_string())?;

            let ctx_val: Value =
                serde_json::from_str(&run.context_json).unwrap_or_else(|_| json!({}));
            match (self.executor)(run.clone(), spec.clone(), ctx_val).await {
                Ok(out) => {
                    let done_at = Utc::now().to_rfc3339();
                    if let Some(wt_id) = out.worktree_id {
                        if !wt_id.is_empty() {
                            run.worktree_id = wt_id;
                        }
                    }
                    let mut ctx_map: HashMap<String, Value> =
                        serde_json::from_str(&run.context_json).unwrap_or_default();
                    ctx_map.insert(spec.id.clone(), out.output.clone());
                    run.context_json =
                        serde_json::to_string(&ctx_map).unwrap_or_else(|_| "{}".into());
                    run.current_step = step_idx + 1;
                    run.updated_at = done_at.clone();
                    self.store
                        .save_durable_workflow_step(&DurableWorkflowStepRecord {
                            run_id: run.id.clone(),
                            step_index: step_idx,
                            step_id: spec.id.clone(),
                            step_kind: spec.kind.clone(),
                            title: spec.title.clone(),
                            status: "completed".into(),
                            output_json: out.output.to_string(),
                            error_text: String::new(),
                            started_at: now,
                            completed_at: done_at,
                        })
                        .map_err(|e| e.to_string())?;
                    self.store
                        .save_durable_workflow_run(&run)
                        .map_err(|e| e.to_string())?;
                }
                Err(err) => {
                    let fail_at = Utc::now().to_rfc3339();
                    run.status = "failed".into();
                    run.last_error = err.clone();
                    run.updated_at = fail_at.clone();
                    run.completed_at = fail_at.clone();
                    self.store
                        .save_durable_workflow_step(&DurableWorkflowStepRecord {
                            run_id: run.id.clone(),
                            step_index: step_idx,
                            step_id: spec.id.clone(),
                            step_kind: spec.kind.clone(),
                            title: spec.title.clone(),
                            status: "failed".into(),
                            output_json: "{}".into(),
                            error_text: err,
                            started_at: now,
                            completed_at: fail_at,
                        })
                        .map_err(|e| e.to_string())?;
                    self.store
                        .save_durable_workflow_run(&run)
                        .map_err(|e| e.to_string())?;
                    return self.get_run_view(run_id);
                }
            }
        }

        let finished_at = Utc::now().to_rfc3339();
        run.status = "completed".into();
        run.updated_at = finished_at.clone();
        run.completed_at = finished_at;
        self.store
            .save_durable_workflow_run(&run)
            .map_err(|e| e.to_string())?;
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
}
