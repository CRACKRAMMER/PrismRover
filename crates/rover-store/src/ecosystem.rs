//! Persistence layer for Migration 13 ecosystem capabilities:
//! - AI Review Guide Tour read progress (`review_tour_progress`)
//! - Passive rate-limit cooldown tracking (`env_cooldowns`)
//! - Resumable Durable Workflows (`durable_workflows`, `durable_workflow_runs`, `durable_workflow_steps`)
//! - Interactive MCP App 16 KiB reverse model context (`mcp_app_model_context`)
//! - Dismissible host pressure alerts (`host_pressure_dismissals`)

use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

pub const MCP_APP_MODEL_CONTEXT_MAX_BYTES: usize = 16 * 1024;

/// Host-derived caller identity. The ledger retains just the digest, stable
/// scope and original run id, never an input, decision or model response.
pub struct WorkflowStartReceipt {
    pub subject: String,
    pub request_id: String,
    pub input_digest: String,
    pub auth_epoch: u64,
}


#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvCooldownRecord {
    pub target_key: String,
    pub target_kind: String,
    pub provider: String,
    pub cooldown_until: String,
    pub remaining_requests: i64,
    pub remaining_tokens: i64,
    pub reason: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableWorkflowDef {
    pub id: String,
    pub name: String,
    pub description: String,
    pub repo_id: String,
    pub base_branch: String,
    pub steps_json: String,
    pub enabled: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default = "default_one_i64")]
    pub version: i64,
}

fn default_one_i64() -> i64 {
    1
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableWorkflowRunRecord {
    pub id: String,
    pub workflow_id: String,
    pub workflow_name: String,
    pub repo_id: String,
    pub worktree_id: String,
    pub status: String,
    pub current_step: i32,
    pub context_json: String,
    pub waiting_signal: String,
    pub signal_prompt: String,
    pub signal_deadline: String,
    pub last_error: String,
    pub created_at: String,
    pub updated_at: String,
    pub completed_at: String,
    #[serde(default = "default_one_i64")]
    pub definition_version: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub frozen_steps_json: String,
    #[serde(default = "default_one_i64")]
    pub run_revision: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub active_request_id: String,
    #[serde(default)]
    pub active_attempt: i32,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub last_decision_id: String,
    #[serde(default)]
    pub cancel_generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowSignalDecisionRecord {
    pub run_id: String,
    pub request_id: String,
    pub step_id: String,
    pub attempt: i32,
    pub decision_id: String,
    pub approved: bool,
    pub response_text: String,
    pub actor: String,
    pub decided_at: String,
}

#[derive(Debug, Clone)]
pub struct AtomicSignalResolveRequest {
    pub run_id: String,
    pub approved: bool,
    pub response_text: String,
    pub request_id: Option<String>,
    pub step_id: Option<String>,
    pub attempt: Option<i32>,
    pub expected_revision: Option<i64>,
    pub decision_id: Option<String>,
    pub actor: String,
    pub now_iso: String,
    pub approved_commit: Option<rover_protocol::CommitReview>,
}

#[derive(Debug, Clone)]
pub enum AtomicSignalResolveOutcome {
    Applied {
        run: DurableWorkflowRunRecord,
        decision: WorkflowSignalDecisionRecord,
    },
    IdempotentReplay {
        run: DurableWorkflowRunRecord,
        decision: WorkflowSignalDecisionRecord,
    },
    AlreadyResolved {
        status: String,
        decision: Option<WorkflowSignalDecisionRecord>,
    },
    Expired {
        run: DurableWorkflowRunRecord,
    },
    RevisionConflict {
        expected: i64,
        actual: i64,
    },
    RequestMismatch {
        field: &'static str,
        expected: String,
        actual: String,
    },
    NotWaiting {
        status: String,
    },
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DurableWorkflowStepRecord {
    pub run_id: String,
    pub step_index: i32,
    pub step_id: String,
    pub step_kind: String,
    pub title: String,
    pub status: String,
    pub output_json: String,
    pub error_text: String,
    pub started_at: String,
    pub completed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAppModelContextEntry {
    pub thread_id: String,
    pub item_id: String,
    pub server: String,
    pub tool: String,
    pub text: String,
    pub turn_seq: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressureDismissalRecord {
    pub alert_key: String,
    pub dismissed_at: String,
    pub expires_at: String,
}

impl Store {
    // ── Review Tour Progress ────────────────────────────────────────────────

    pub fn mark_review_tour_stop_read(
        &self,
        tour_key: &str,
        stop_id: &str,
        repo_id: &str,
        worktree_id: &str,
        head_sha: &str,
        read: bool,
    ) -> StoreResult<()> {
        let conn = self.lock_conn();
        if read {
            conn.execute(
                r#"
INSERT INTO review_tour_progress (tour_key, stop_id, repo_id, worktree_id, head_sha, read_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6)
ON CONFLICT(tour_key, stop_id) DO UPDATE SET
  read_at = excluded.read_at,
  head_sha = excluded.head_sha
"#,
                params![tour_key, stop_id, repo_id, worktree_id, head_sha, now_utc()],
            )?;
        } else {
            conn.execute(
                "DELETE FROM review_tour_progress WHERE tour_key = ?1 AND stop_id = ?2",
                params![tour_key, stop_id],
            )?;
        }
        Ok(())
    }

    pub fn list_review_tour_read_stops(&self, tour_key: &str) -> StoreResult<HashSet<String>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT stop_id FROM review_tour_progress WHERE tour_key = ?1",
        )?;
        let rows = stmt
            .query_map(params![tour_key], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(rows)
    }

    // ── Passive Rate-Limit Cooldowns ────────────────────────────────────────

    pub fn upsert_env_cooldown(&self, rec: &EnvCooldownRecord) -> StoreResult<()> {
        self.observe_cooldown(&mut rec.clone())
    }
    /// Overlapping model requests can finish in either order. An earlier
    /// success must not release a newer cooldown. Persist the effective
    /// deadline so a daemon restart cannot reset the backoff.
    pub fn observe_cooldown(&self, rec:&mut EnvCooldownRecord)->StoreResult<()> {
        let mut guard=self.lock_conn();
        let conn=guard.transaction()?;
        let previous=conn.query_row(
            "SELECT cooldown_until,updated_at,reason FROM env_cooldowns WHERE target_key=?1",
            [&rec.target_key],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?))
        ).optional()?;
        if let Some((until,was,reason))=previous {
            let parse=|s:&str|chrono::DateTime::parse_from_rfc3339(s).ok().map(|d|d.with_timezone(&chrono::Utc));
            let now=chrono::Utc::now();
            if let Some(old)=parse(&until){
                let requested=parse(&rec.cooldown_until);
                let mut next=requested.unwrap_or(now);
                if rec.reason.starts_with("HTTP 429") && reason.starts_with("HTTP 429") && old>now-chrono::Duration::minutes(5) {
                    if let Some(was)=parse(&was) {
                        let delay=(old-was).num_seconds().clamp(5,1800)*2;
                        next=next.max(now+chrono::Duration::seconds(delay));
                    }
                }
                if old>now && old>next {
                    rec.cooldown_until=until;
                    rec.reason=reason;
                    rec.updated_at=was;
                    return Ok(())
                }
                if next>requested.unwrap_or(now) {rec.cooldown_until=next.to_rfc3339();}
            }
        }
        let updated = if rec.updated_at.trim().is_empty() {
            now_utc()
        } else {
            rec.updated_at.clone()
        };
        conn.execute(
            r#"
INSERT INTO env_cooldowns
  (target_key, target_kind, provider, cooldown_until, remaining_requests, remaining_tokens, reason, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
ON CONFLICT(target_key) DO UPDATE SET
  target_kind        = excluded.target_kind,
  provider           = excluded.provider,
  cooldown_until     = excluded.cooldown_until,
  remaining_requests = excluded.remaining_requests,
  remaining_tokens   = excluded.remaining_tokens,
  reason             = excluded.reason,
  updated_at         = excluded.updated_at
"#,
            params![
                rec.target_key,
                rec.target_kind,
                rec.provider,
                rec.cooldown_until,
                rec.remaining_requests,
                rec.remaining_tokens,
                rec.reason,
                updated,
            ],
        )?;
        conn.commit()?;
        Ok(())
    }

    pub fn list_env_cooldowns(&self) -> StoreResult<Vec<EnvCooldownRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT target_key, target_kind, provider, cooldown_until,
       remaining_requests, remaining_tokens, reason, updated_at
FROM env_cooldowns
ORDER BY updated_at DESC
"#,
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(EnvCooldownRecord {
                    target_key: row.get(0)?,
                    target_kind: row.get(1)?,
                    provider: row.get(2)?,
                    cooldown_until: row.get(3)?,
                    remaining_requests: row.get(4)?,
                    remaining_tokens: row.get(5)?,
                    reason: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn clear_env_cooldown(&self, target_key: &str) -> StoreResult<bool> {
        self.clear_env_cooldown_if_current(target_key, None)
    }

    pub fn clear_env_cooldown_if_current(
        &self,
        target_key: &str,
        expected_updated_at: Option<&str>,
    ) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM env_cooldowns WHERE target_key = ?1 AND (?2 IS NULL OR updated_at = ?2)",
            params![target_key, expected_updated_at],
        )?;
        Ok(n > 0)
    }

    // ── Durable Workflows ───────────────────────────────────────────────────

    pub fn upsert_durable_workflow(&self, wf: &DurableWorkflowDef) -> StoreResult<()> {
        let conn = self.lock_conn();
        let now = now_utc();
        let created = if wf.created_at.trim().is_empty() {
            now.as_str()
        } else {
            wf.created_at.as_str()
        };
        let updated = if wf.updated_at.trim().is_empty() {
            now.as_str()
        } else {
            wf.updated_at.as_str()
        };
        let version = wf.version.max(1);
        let changed = conn.execute(
            r#"
INSERT INTO durable_workflows
  (id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at, version)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
ON CONFLICT(id) DO UPDATE SET
  name        = excluded.name,
  description = excluded.description,
  repo_id     = excluded.repo_id,
  base_branch = excluded.base_branch,
  steps_json  = excluded.steps_json,
  enabled     = excluded.enabled,
  updated_at  = excluded.updated_at,
  version     = excluded.version
WHERE durable_workflows.version + 1 = excluded.version
"#,
            params![
                wf.id,
                wf.name,
                wf.description,
                wf.repo_id,
                wf.base_branch,
                wf.steps_json,
                bool_to_i64(wf.enabled),
                created,
                updated,
                version,
            ],
        )?;
        if changed != 1 {
            return Err(StoreError::Invalid("workflow changed; refresh before saving".into()));
        }
        Ok(())
    }

    pub fn list_durable_workflows(&self) -> StoreResult<Vec<DurableWorkflowDef>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at, version
FROM durable_workflows
ORDER BY updated_at DESC
"#,
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(DurableWorkflowDef {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    repo_id: row.get(3)?,
                    base_branch: row.get(4)?,
                    steps_json: row.get(5)?,
                    enabled: row.get::<_, i64>(6)? != 0,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    version: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_durable_workflow(&self, id: &str) -> StoreResult<Option<DurableWorkflowDef>> {
        let conn = self.lock_conn();
        conn.query_row(
            r#"
SELECT id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at, version
FROM durable_workflows
WHERE id = ?1
"#,
            params![id],
            |row| {
                Ok(DurableWorkflowDef {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    description: row.get(2)?,
                    repo_id: row.get(3)?,
                    base_branch: row.get(4)?,
                    steps_json: row.get(5)?,
                    enabled: row.get::<_, i64>(6)? != 0,
                    created_at: row.get(7)?,
                    updated_at: row.get(8)?,
                    version: row.get(9)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_workflow_version(&self,id:&str,version:i64)-> StoreResult<bool> {
        let conn=self.lock_conn();
        Ok(conn.execute("DELETE FROM durable_workflows WHERE id=?1 AND version=?2",params![id,version])?==1)
    }

    pub fn delete_durable_workflow(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM durable_workflows WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    /// The immutable definition and the complete pending step journal become
    /// visible in a single transaction. A stale start cannot replace a run.
    pub fn begin_workflow_run(&self, def: &DurableWorkflowDef, run: &DurableWorkflowRunRecord,
                              steps: &[DurableWorkflowStepRecord]) -> StoreResult<()> {
        self.admit_workflow(def,run,steps,None)
    }
    pub fn admit_workflow(&self, def:&DurableWorkflowDef, run:&DurableWorkflowRunRecord,
        steps:&[DurableWorkflowStepRecord], fire:Option<&crate::schedules::Fire>)->StoreResult<()> {
        self.admit_workflow_request(def,run,steps,fire,None)
    }
    pub fn admit_workflow_request(
        &self, def:&DurableWorkflowDef, run:&DurableWorkflowRunRecord,
        steps:&[DurableWorkflowStepRecord], fire:Option<&crate::schedules::Fire>,
        request:Option<&WorkflowStartReceipt>,
    )->StoreResult<()> {
        let mut db=self.lock_conn();
        let tx=db.transaction()?;
        let current:bool=tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM durable_workflows WHERE id=?1 AND enabled=1 AND version=?2 AND steps_json=?3 AND repo_id=?4 AND base_branch=?5)
             AND NOT EXISTS(SELECT 1 FROM durable_workflow_runs WHERE id=?6 OR
                  (workflow_id=?1 AND status IN ('running','waiting_signal')))",
            params![def.id, def.version, def.steps_json, def.repo_id, def.base_branch, run.id],|r|r.get(0))?;
        if !current || steps.is_empty() {
            return Err(StoreError::Invalid("workflow disabled, already active or changed before launch".into()));
        }
        if let Some(req) = request {
            if fire.is_some() || req.subject.trim().is_empty() || req.request_id.trim().is_empty() {
                return Err(StoreError::Invalid("invalid manual workflow command".into()));
            }
            let result=Self::record_receipt_tx(
                &tx, &req.subject, &req.request_id, "workflow.start", "accepted",
                &serde_json::json!({"workflowId":def.id, "version":def.version, "worktreeId":run.worktree_id}),
                &req.input_digest, req.auth_epoch, &run.id, None, &serde_json::json!({"runId":run.id})
            )?;
            if !matches!(result,crate::ScopedReceiptAdmission::Fresh) {
                return Err(StoreError::Invalid("workflow start request already recorded".into()));
            }
        }
        Self::write_workflow_run(&tx,run)?;
        if let Some(fire)=fire {fire.admit(&tx,run)?;}
        for (index,step) in steps.iter().enumerate() {
            if step.run_id != run.id || step.step_index != index as i32 || step.status != "pending" {
                return Err(StoreError::Invalid("invalid workflow step journal".into()));
            }
            Self::write_workflow_step(&tx,step)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn unfinished_workflow_runs(&self) -> StoreResult<Vec<DurableWorkflowRunRecord>> {
        let conn=self.lock_conn();
        let mut stmt=conn.prepare(
            "SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
             waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
             definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
             FROM durable_workflow_runs WHERE status IN ('running','waiting_signal') ORDER BY updated_at ASC")?;
        let rows=stmt.query_map([],row_to_workflow_run)?.collect::<Result<Vec<_>,_>>()?;
        Ok(rows)
    }

    /// Recovery must never overwrite a concurrent cancellation or approval.
    pub fn fail_interrupted_workflow(&self, run:&DurableWorkflowRunRecord, reason:&str) -> StoreResult<bool> {
        let mut db=self.lock_conn();
        let tx=db.transaction()?;
        let now=now_utc();
        let changed=tx.execute(
            "UPDATE durable_workflow_runs SET status='failed', last_error=?1, updated_at=?2, completed_at=?2,
             run_revision=run_revision+1, active_request_id='', waiting_signal='', signal_prompt='', signal_deadline=''
             WHERE id=?3 AND run_revision=?4 AND status=?5 AND status IN ('running','waiting_signal')",
            params![reason,now,run.id,run.run_revision,run.status])?;
        if changed == 1 {
            tx.execute(
                "UPDATE durable_workflow_steps SET status=?1,error_text=?2,completed_at=?3
                 WHERE run_id=?4 AND (status='running' OR (step_index=?5 AND status IN ('waiting_signal','pending')))",
                params![if run.status=="waiting_signal" {"expired"} else {"failed"},reason,now,run.id,run.current_step])?;
        }
        tx.commit()?;
        Ok(changed==1)
    }

    pub fn save_durable_workflow_run(&self, run: &DurableWorkflowRunRecord) -> StoreResult<()> {
        Self::write_workflow_run(&self.lock_conn(), run)
    }

    fn write_workflow_run(conn: &rusqlite::Connection, run: &DurableWorkflowRunRecord) -> StoreResult<()> {
        let now = now_utc();
        let created = if run.created_at.trim().is_empty() {
            now.as_str()
        } else {
            run.created_at.as_str()
        };
        let updated = if run.updated_at.trim().is_empty() {
            now.as_str()
        } else {
            run.updated_at.as_str()
        };
        let def_ver = run.definition_version.max(1);
        let run_rev = run.run_revision.max(1);
        conn.execute(
            r#"
INSERT INTO durable_workflow_runs
  (id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
   waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
   definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22)
ON CONFLICT(id) DO UPDATE SET
  worktree_id       = excluded.worktree_id,
  status            = excluded.status,
  current_step      = excluded.current_step,
  context_json      = excluded.context_json,
  waiting_signal    = excluded.waiting_signal,
  signal_prompt     = excluded.signal_prompt,
  signal_deadline   = excluded.signal_deadline,
  last_error        = excluded.last_error,
  updated_at        = excluded.updated_at,
  completed_at      = excluded.completed_at,
  run_revision      = excluded.run_revision,
  active_request_id = excluded.active_request_id,
  active_attempt    = excluded.active_attempt,
  last_decision_id  = excluded.last_decision_id,
  cancel_generation = excluded.cancel_generation
"#,
            params![
                run.id,
                run.workflow_id,
                run.workflow_name,
                run.repo_id,
                run.worktree_id,
                run.status,
                run.current_step,
                run.context_json,
                run.waiting_signal,
                run.signal_prompt,
                run.signal_deadline,
                run.last_error,
                created,
                updated,
                run.completed_at,
                def_ver,
                run.frozen_steps_json,
                run_rev,
                run.active_request_id,
                run.active_attempt,
                run.last_decision_id,
                run.cancel_generation,
            ],
        )?;
        Ok(())
    }

    /// Commits a step + run update ONLY if the run is still `running` with the exact
    /// `expected_cancel_gen`, preventing late callbacks after cancel from mutating state (P1-31).
    pub fn commit_workflow_step_if_generation(
        &self,
        run: &DurableWorkflowRunRecord,
        step: Option<&DurableWorkflowStepRecord>,
        expected_cancel_gen: i64,
    ) -> StoreResult<bool> {
        self.commit_workflow_batch_if_generation(run,step.map(std::slice::from_ref).unwrap_or(&[]),expected_cancel_gen)
    }

    /// An independent read pair is claimed and published as one generation.
    /// A crash between the two commits leaves no false successor receipt.
    pub fn commit_workflow_batch_if_generation(
        &self,
        run: &DurableWorkflowRunRecord,
        steps: &[DurableWorkflowStepRecord],
        expected_cancel_gen: i64,
    ) -> StoreResult<bool> {
        if steps.len()>2 || steps.iter().any(|s|s.run_id!=run.id) {
            return Err(StoreError::Invalid("invalid workflow batch".into()))
        }
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let valid: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM durable_workflow_runs
             WHERE id=?1 AND status='running' AND cancel_generation=?2 AND run_revision+1=?3)",
            params![run.id, expected_cancel_gen,run.run_revision],|r|r.get(0))?;
        if !valid {return Ok(false);}
        for st in steps {
            let count=tx.execute(
                "UPDATE durable_workflow_steps SET status=?6, output_json=?7, error_text=?8,
                 started_at=?9, completed_at=?10 WHERE run_id=?1 AND step_index=?2 AND step_id=?3
                 AND step_kind=?4 AND title=?5 AND status IN ('pending','running')",
                params![st.run_id,st.step_index,st.step_id,st.step_kind,st.title,st.status,st.output_json,
                    st.error_text,st.started_at,st.completed_at],
            )?;
            if count!=1{return Err(StoreError::Invalid("workflow journal changed".into()))}
        }
        let n = tx.execute(
            r#"
UPDATE durable_workflow_runs
SET worktree_id = ?2,
    status = ?3,
    current_step = ?4,
    context_json = ?5,
    waiting_signal = ?6,
    signal_prompt = ?7,
    signal_deadline = ?8,
    last_error = ?9,
    updated_at = ?10,
    completed_at = ?11,
    run_revision = ?12,
    active_request_id = ?13,
    active_attempt = ?14,
    last_decision_id = ?16
WHERE id = ?1 AND status = 'running' AND cancel_generation = ?15
"#,
            params![
                run.id,
                run.worktree_id,
                run.status,
                run.current_step,
                run.context_json,
                run.waiting_signal,
                run.signal_prompt,
                run.signal_deadline,
                run.last_error,
                run.updated_at,
                run.completed_at,
                run.run_revision.max(1),
                run.active_request_id,
                run.active_attempt,
                expected_cancel_gen,
                run.last_decision_id,
            ],
        )?;
        tx.commit()?;
        Ok(n > 0)
    }

    /// Atomically cancels a workflow run, bumping `cancel_generation` and `run_revision`
    /// and marking any active/waiting step cancelled so in-flight callbacks are fenced out (P1-31).
    pub fn cancel_workflow_run_atomic(
        &self,
        run_id: &str,
        now_iso: &str,
    ) -> StoreResult<Option<DurableWorkflowRunRecord>> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let Some(mut run) = tx
            .query_row(
                r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
       definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
FROM durable_workflow_runs
WHERE id = ?1
"#,
                params![run_id],
                row_to_workflow_run,
            )
            .optional()?
        else {
            return Ok(None);
        };
        if matches!(run.status.as_str(), "completed" | "failed" | "cancelled") {
            tx.commit()?;
            return Ok(Some(run));
        }
        run.status = "cancelled".into();
        run.waiting_signal.clear();
        run.signal_prompt.clear();
        run.signal_deadline.clear();
        run.active_request_id.clear();
        run.cancel_generation += 1;
        run.run_revision += 1;
        run.updated_at = now_iso.to_string();
        run.completed_at = now_iso.to_string();
        tx.execute(
            r#"
UPDATE durable_workflow_runs
SET status = 'cancelled',
    waiting_signal = '',
    signal_prompt = '',
    signal_deadline = '',
    active_request_id = '',
    cancel_generation = ?2,
    run_revision = ?3,
    updated_at = ?4,
    completed_at = ?4
WHERE id = ?1
"#,
            params![run_id, run.cancel_generation, run.run_revision, now_iso],
        )?;
        tx.execute(
            r#"
UPDATE durable_workflow_steps
SET status = 'cancelled',
    completed_at = ?2
WHERE run_id = ?1 AND status IN ('running', 'waiting_signal')
"#,
            params![run_id, now_iso],
        )?;
        tx.commit()?;
        Ok(Some(run))
    }

    /// Atomically resolves a suspended `human_signal` request with strict single-winner CAS
    /// over `(run_id, active_request_id, step_id, active_attempt, run_revision, deadline)` (P0-11).
    pub fn resolve_workflow_signal_atomic(
        &self,
        req: &AtomicSignalResolveRequest,
    ) -> StoreResult<AtomicSignalResolveOutcome> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let Some(mut run) = tx
            .query_row(
                r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
       definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
FROM durable_workflow_runs
WHERE id = ?1
"#,
                params![req.run_id],
                row_to_workflow_run,
            )
            .optional()?
        else {
            return Ok(AtomicSignalResolveOutcome::NotFound);
        };

        let lookup_req_id = req
            .request_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(run.active_request_id.as_str());

        if !lookup_req_id.is_empty() {
            let prior: Option<WorkflowSignalDecisionRecord> = tx
                .query_row(
                    r#"
SELECT run_id, request_id, step_id, attempt, decision_id, approved, response_text, actor, decided_at
FROM workflow_signal_decisions
WHERE run_id = ?1 AND request_id = ?2
"#,
                    params![req.run_id, lookup_req_id],
                    |row| {
                        Ok(WorkflowSignalDecisionRecord {
                            run_id: row.get(0)?,
                            request_id: row.get(1)?,
                            step_id: row.get(2)?,
                            attempt: row.get(3)?,
                            decision_id: row.get(4)?,
                            approved: row.get::<_, i64>(5)? != 0,
                            response_text: row.get(6)?,
                            actor: row.get(7)?,
                            decided_at: row.get(8)?,
                        })
                    },
                )
                .optional()?;
            if let Some(existing) = prior {
                let evidence: Option<String> = tx.query_row(
                    "SELECT output_json FROM durable_workflow_steps WHERE run_id=?1 AND step_id=?2",
                    params![existing.run_id,existing.step_id], |row|row.get(0),
                ).optional()?;
                let same_approval = evidence.as_deref()
                    .and_then(|s|serde_json::from_str::<serde_json::Value>(s).ok())
                    .is_some_and(|item| {
                        item["requestId"] == existing.request_id &&
                        item["decisionId"] == existing.decision_id &&
                        item["approvedIndexTree"].is_null() &&
                        item["approvedCommit"] == serde_json::json!(&req.approved_commit) &&
                        req.expected_revision.is_none_or(|rev| item["revision"].as_i64()==Some(rev)) &&
                        req.step_id.as_ref().is_none_or(|id| id.trim()==existing.step_id) &&
                        req.attempt.is_none_or(|attempt|attempt==existing.attempt)
                    });
                tx.commit()?;
                if let Some(ref did) = req.decision_id {
                    if !did.trim().is_empty()
                        && same_approval
                        && did.trim() == existing.decision_id
                        && existing.approved == req.approved
                        && existing.actor == req.actor
                        && existing.response_text == req.response_text
                    {
                        return Ok(AtomicSignalResolveOutcome::IdempotentReplay {
                            run,
                            decision: existing,
                        });
                    }
                }
                return Ok(AtomicSignalResolveOutcome::AlreadyResolved {
                    status: run.status,
                    decision: Some(existing),
                });
            }
        }

        if run.status != "waiting_signal" {
            tx.commit()?;
            return Ok(AtomicSignalResolveOutcome::NotWaiting { status: run.status });
        }

        // Enforce deadline atomically before accepting any late approval.
        if !matches!((
            chrono::DateTime::parse_from_rfc3339(&run.signal_deadline),
            chrono::DateTime::parse_from_rfc3339(&req.now_iso),
        ), (Ok(deadline), Ok(now_dt)) if deadline > now_dt) {
                    run.status = "failed".into();
                    run.last_error = "human signal deadline expired".into();
                    run.waiting_signal.clear();
                    run.signal_prompt.clear();
                    run.active_request_id.clear();
                    run.run_revision += 1;
                    run.updated_at = req.now_iso.clone();
                    run.completed_at = req.now_iso.clone();
                    tx.execute(
                        r#"
UPDATE durable_workflow_runs
SET status = 'failed',
    last_error = ?2,
    waiting_signal = '',
    signal_prompt = '',
    active_request_id = '',
    run_revision = ?3,
    updated_at = ?4,
    completed_at = ?4
WHERE id = ?1
"#,
                        params![run.id, run.last_error, run.run_revision, req.now_iso],
                    )?;
                    tx.execute(
                        "UPDATE durable_workflow_steps SET status = 'expired', completed_at = ?2 WHERE run_id = ?1 AND step_index = ?3",
                        params![run.id, req.now_iso, run.current_step],
                    )?;
                    tx.commit()?;
                    return Ok(AtomicSignalResolveOutcome::Expired { run });
        }

        // Strict target binding checks when caller supplies requestId / stepId / attempt / expectedRevision.
        if let Some(ref wanted_req) = req.request_id {
            if !wanted_req.trim().is_empty() && wanted_req.trim() != run.active_request_id {
                tx.commit()?;
                return Ok(AtomicSignalResolveOutcome::RequestMismatch {
                    field: "requestId",
                    expected: wanted_req.trim().to_string(),
                    actual: run.active_request_id,
                });
            }
        }
        if let Some(wanted_rev) = req.expected_revision {
            if wanted_rev != run.run_revision {
                tx.commit()?;
                return Ok(AtomicSignalResolveOutcome::RevisionConflict {
                    expected: wanted_rev,
                    actual: run.run_revision,
                });
            }
        }
        if let Some(wanted_attempt) = req.attempt {
            if wanted_attempt != run.active_attempt {
                tx.commit()?;
                return Ok(AtomicSignalResolveOutcome::RequestMismatch {
                    field: "attempt",
                    expected: wanted_attempt.to_string(),
                    actual: run.active_attempt.to_string(),
                });
            }
        }

        let cur_step_id: String = tx
            .query_row(
                "SELECT step_id FROM durable_workflow_steps WHERE run_id = ?1 AND step_index = ?2
                AND status='waiting_signal' AND step_kind='human_signal'",
                params![run.id, run.current_step],
                |r| r.get(0),
            )
            ?;
        if let Some(ref wanted_step) = req.step_id {
            if !wanted_step.trim().is_empty() && wanted_step.trim() != cur_step_id {
                tx.commit()?;
                return Ok(AtomicSignalResolveOutcome::RequestMismatch {
                    field: "stepId",
                    expected: wanted_step.trim().to_string(),
                    actual: cur_step_id,
                });
            }
        }

        let effective_req_id = if run.active_request_id.is_empty() {
            format!("legacy:{}:{}", run.current_step, run.active_attempt)
        } else {
            run.active_request_id.clone()
        };
        let decision_id = req
            .decision_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("dec:{}:{}", effective_req_id, req.now_iso));

        let decision = WorkflowSignalDecisionRecord {
            run_id: run.id.clone(),
            request_id: effective_req_id.clone(),
            step_id: cur_step_id.clone(),
            attempt: run.active_attempt,
            decision_id: decision_id.clone(),
            approved: req.approved,
            response_text: req.response_text.clone(),
            actor: req.actor.clone(),
            decided_at: req.now_iso.clone(),
        };

        tx.execute(
            r#"
INSERT INTO workflow_signal_decisions
  (run_id, request_id, step_id, attempt, decision_id, approved, response_text, actor, decided_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
"#,
            params![
                decision.run_id,
                decision.request_id,
                decision.step_id,
                decision.attempt,
                decision.decision_id,
                bool_to_i64(decision.approved),
                decision.response_text,
                decision.actor,
                decision.decided_at,
            ],
        )?;

        let step_status = if req.approved { "completed" } else { "rejected" };
        let step_output = serde_json::json!({
            "approved": req.approved,
            "response": req.response_text,
            "requestId": effective_req_id,
            "decisionId": decision_id,
            "actor": req.actor,
            "signaledAt": req.now_iso,
            "approvedCommit": req.approved_commit,
            "revision": run.run_revision,
        })
        .to_string();
        tx.execute(
            r#"
UPDATE durable_workflow_steps
SET status = ?3,
    output_json = ?4,
    completed_at = ?5
WHERE run_id = ?1 AND step_index = ?2
"#,
            params![run.id, run.current_step, step_status, step_output, req.now_iso],
        )?;

        let mut ctx_map: std::collections::HashMap<String, serde_json::Value> =
            serde_json::from_str(&run.context_json).unwrap_or_default();
        ctx_map.insert(cur_step_id, serde_json::json!({"approved":req.approved,"requestId":effective_req_id,
            "decisionId":decision_id,"approvedCommit":req.approved_commit}));
        ctx_map.insert(
            format!("signal_{}", run.waiting_signal),
            serde_json::json!({
                "approved": req.approved,
                "response": req.response_text,
                "requestId": effective_req_id,
                "decisionId": decision_id,
                "actor": req.actor,
            }),
        );
        let prev_rev = run.run_revision;
        let prev_req_id = run.active_request_id.clone();
        run.context_json = serde_json::to_string(&ctx_map).unwrap_or_else(|_| "{}".into());
        run.waiting_signal.clear();
        run.signal_prompt.clear();
        run.signal_deadline.clear();
        run.active_request_id.clear();
        run.last_decision_id = decision_id;
        run.run_revision += 1;
        run.updated_at = req.now_iso.clone();

        if !req.approved {
            run.status = "cancelled".into();
            run.last_error = if req.response_text.trim().is_empty() {
                "human signal rejected".into()
            } else {
                format!("human signal rejected: {}", req.response_text.trim())
            };
            run.completed_at = req.now_iso.clone();
        } else {
            run.current_step += 1;
            run.status = "running".into();
        }

        let updated_rows = tx.execute(
            r#"
UPDATE durable_workflow_runs
SET status = ?2,
    current_step = ?3,
    context_json = ?4,
    waiting_signal = '',
    signal_prompt = '',
    signal_deadline = '',
    active_request_id = '',
    last_error = ?5,
    last_decision_id = ?6,
    run_revision = ?7,
    updated_at = ?8,
    completed_at = ?9
WHERE id = ?1 AND status = 'waiting_signal' AND run_revision = ?10 AND active_request_id = ?11
"#,
            params![
                run.id,
                run.status,
                run.current_step,
                run.context_json,
                run.last_error,
                run.last_decision_id,
                run.run_revision,
                run.updated_at,
                run.completed_at,
                prev_rev,
                prev_req_id,
            ],
        )?;
        if updated_rows == 0 {
            return Ok(AtomicSignalResolveOutcome::AlreadyResolved {
                status: "conflict".into(),
                decision: None,
            });
        }
        tx.commit()?;
        Ok(AtomicSignalResolveOutcome::Applied { run, decision })
    }

    pub fn get_durable_workflow_run(
        &self,
        run_id: &str,
    ) -> StoreResult<Option<DurableWorkflowRunRecord>> {
        let conn = self.lock_conn();
        conn.query_row(
            r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
       definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
FROM durable_workflow_runs
WHERE id = ?1
"#,
            params![run_id],
            row_to_workflow_run,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Small host inbox. No prompts, decisions, workflow inputs, paths or
    /// original step output are needed before opening a specific request.
    pub fn pending_workflow_requests(&self) -> StoreResult<serde_json::Value> {
        let db = self.lock_conn();
        let mut stmt = db.prepare(
            "SELECT id,workflow_id,workflow_name,repo_id,active_request_id,run_revision,COUNT(*) OVER ()
             FROM durable_workflow_runs WHERE status='waiting_signal' AND active_request_id<>''
             ORDER BY updated_at ASC,id ASC LIMIT 200",
        )?;
        let mut rows = stmt.query([])?;
        let mut requests = Vec::new();
        let mut total = 0i64;
        while let Some(row) = rows.next()? {
            total = row.get(6)?;
            requests.push(serde_json::json!({
                "runId": row.get::<_, String>(0)?,
                "workflowId": row.get::<_, String>(1)?,
                "workflowName": row.get::<_, String>(2)?,
                "repoId": row.get::<_, String>(3)?,
                "requestId": row.get::<_, String>(4)?,
                "revision": row.get::<_, i64>(5)?,
            }));
        }
        Ok(serde_json::json!({ "requests": requests, "total": total }))
    }

    /// A bounded index for the orchestration home. Never load step bodies,
    /// input context, commands, decision responses or worktree paths here.
    pub fn workflow_activity(&self) -> StoreResult<serde_json::Value> {
        let conn = self.lock_conn();
        let tx = conn.unchecked_transaction()?;
        let mut recent = Vec::new();
        // Separate seeks use the (status, updated_at) index. A backlog of
        // failed executions cannot crowd out active or waiting runs.
        {
            let mut query = tx.prepare(
                "SELECT id,workflow_id,workflow_name,repo_id,status,current_step,
                        updated_at,definition_version,run_revision,active_request_id
                 FROM durable_workflow_runs WHERE status=?1
                 ORDER BY updated_at DESC,id DESC LIMIT ?2",
            )?;
            for (status, limit) in [
                ("waiting_signal", 200),
                ("running", 100),
                ("failed", 50),
                ("cancelled", 50),
                ("completed", 100),
            ] {
                let mut rows = query.query(params![status, limit])?;
                while let Some(row) = rows.next()? {
                    recent.push(serde_json::json!({
                        "id": row.get::<_, String>(0)?,
                        "workflowId": row.get::<_, String>(1)?,
                        "workflowName": row.get::<_, String>(2)?,
                        "repoId": row.get::<_, String>(3)?,
                        "status": row.get::<_, String>(4)?,
                        "currentStep": row.get::<_, i64>(5)?,
                        "updatedAt": row.get::<_, String>(6)?,
                        "definitionVersion": row.get::<_, i64>(7)?,
                        "runRevision": row.get::<_, i64>(8)?,
                        "activeRequestId": row.get::<_, String>(9)?,
                    }));
                }
            }
        }
        let mut definitions = Vec::new();
        {
            let mut query = tx.prepare(
                "SELECT id,name,repo_id FROM durable_workflows ORDER BY updated_at DESC LIMIT 500",
            )?;
            let mut rows = query.query([])?;
            while let Some(row) = rows.next()? {
                definitions.push(serde_json::json!({
                    "id": row.get::<_, String>(0)?,
                    "name": row.get::<_, String>(1)?,
                    "repoId": row.get::<_, String>(2)?,
                }));
            }
        }
        tx.commit()?;
        Ok(serde_json::json!({ "runs": recent, "definitions": definitions }))
    }

    pub fn list_durable_workflow_runs(
        &self,
        workflow_id: Option<&str>,
        limit: usize,
    ) -> StoreResult<Vec<DurableWorkflowRunRecord>> {
        let conn = self.lock_conn();
        let cap = limit.clamp(1, 200) as i64;
        if let Some(wf_id) = workflow_id.map(str::trim).filter(|s| !s.is_empty()) {
            let mut stmt = conn.prepare(
                r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
       definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
FROM durable_workflow_runs
WHERE workflow_id = ?1
ORDER BY updated_at DESC
LIMIT ?2
"#,
            )?;
            let rows = stmt
                .query_map(params![wf_id, cap], row_to_workflow_run)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        } else {
            let mut stmt = conn.prepare(
                r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at,
       definition_version, frozen_steps_json, run_revision, active_request_id, active_attempt, last_decision_id, cancel_generation
FROM durable_workflow_runs
ORDER BY updated_at DESC
LIMIT ?1
"#,
            )?;
            let rows = stmt
                .query_map(params![cap], row_to_workflow_run)?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        }
    }

    pub fn queued_worktree_ids(&self) -> StoreResult<HashSet<String>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT DISTINCT worktree_id FROM threads WHERE queue_json NOT IN ('[]','null','')"
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(rows)
    }

    pub fn list_active_workflow_worktree_ids(&self) -> StoreResult<HashSet<String>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT DISTINCT worktree_id
FROM durable_workflow_runs
WHERE status IN ('running', 'waiting_signal') AND worktree_id != ''
UNION SELECT worktree_id FROM workflow_clocks WHERE state='active'
UNION SELECT worktree_id FROM workflow_writes WHERE status='unknown'
UNION SELECT worktree_id FROM automation_triggers WHERE enabled=1 AND worktree_id!=''
UNION SELECT COALESCE(NULLIF(json_extract(job.value,'$.worktreeId'),''),t.worktree_id,'')
FROM kv_meta m JOIN json_each(m.value,'$.jobs') job
LEFT JOIN threads t ON t.id=json_extract(job.value,'$.threadId')
WHERE m.key='workbench.sessions.v1' AND (json_extract(job.value,'$.enabled') OR json_extract(job.value,'$.running'))
"#,
        )?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(rows)
    }

    pub fn save_durable_workflow_step(&self, step: &DurableWorkflowStepRecord) -> StoreResult<()> {
        Self::write_workflow_step(&self.lock_conn(), step)
    }

    fn write_workflow_step(conn: &rusqlite::Connection, step: &DurableWorkflowStepRecord) -> StoreResult<()> {
        conn.execute(
            r#"
INSERT INTO durable_workflow_steps
  (run_id, step_index, step_id, step_kind, title, status, output_json, error_text, started_at, completed_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
ON CONFLICT(run_id, step_index) DO UPDATE SET
  status       = excluded.status,
  output_json  = excluded.output_json,
  error_text   = excluded.error_text,
  started_at   = excluded.started_at,
  completed_at = excluded.completed_at
"#,
            params![
                step.run_id,
                step.step_index,
                step.step_id,
                step.step_kind,
                step.title,
                step.status,
                step.output_json,
                step.error_text,
                step.started_at,
                step.completed_at,
            ],
        )?;
        Ok(())
    }

    pub fn list_durable_workflow_steps(
        &self,
        run_id: &str,
    ) -> StoreResult<Vec<DurableWorkflowStepRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT run_id, step_index, step_id, step_kind, title, status, output_json, error_text, started_at, completed_at
FROM durable_workflow_steps
WHERE run_id = ?1
ORDER BY step_index ASC
"#,
        )?;
        let rows = stmt
            .query_map(params![run_id], |row| {
                Ok(DurableWorkflowStepRecord {
                    run_id: row.get(0)?,
                    step_index: row.get(1)?,
                    step_id: row.get(2)?,
                    step_kind: row.get(3)?,
                    title: row.get(4)?,
                    status: row.get(5)?,
                    output_json: row.get(6)?,
                    error_text: row.get(7)?,
                    started_at: row.get(8)?,
                    completed_at: row.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ── Interactive MCP Apps Reverse 16 KiB Model Context ───────────────────

    pub fn set_mcp_app_model_context(
        &self,
        thread_id: &str,
        item_id: &str,
        server: &str,
        tool: &str,
        text: &str,
        turn_seq: i64,
    ) -> StoreResult<()> {
        if text.len() > MCP_APP_MODEL_CONTEXT_MAX_BYTES {
            return Err(StoreError::Invalid(format!(
                "MCP app model context exceeds {} bytes limit",
                MCP_APP_MODEL_CONTEXT_MAX_BYTES
            )));
        }
        let conn = self.lock_conn();
        if text.trim().is_empty() {
            conn.execute(
                "DELETE FROM mcp_app_model_context WHERE thread_id = ?1 AND item_id = ?2",
                params![thread_id, item_id],
            )?;
            return Ok(());
        }
        conn.execute(
            r#"
INSERT INTO mcp_app_model_context (thread_id, item_id, server, tool, text, turn_seq, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
ON CONFLICT(thread_id, item_id) DO UPDATE SET
  server     = excluded.server,
  tool       = excluded.tool,
  text       = excluded.text,
  turn_seq   = excluded.turn_seq,
  updated_at = excluded.updated_at
"#,
            params![thread_id, item_id, server, tool, text, turn_seq, now_utc()],
        )?;
        Ok(())
    }

    pub fn list_mcp_app_model_context(
        &self,
        thread_id: &str,
    ) -> StoreResult<Vec<McpAppModelContextEntry>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT thread_id, item_id, server, tool, text, turn_seq, updated_at
FROM mcp_app_model_context
WHERE thread_id = ?1
ORDER BY updated_at ASC, item_id ASC
"#,
        )?;
        let rows = stmt
            .query_map(params![thread_id], |row| {
                Ok(McpAppModelContextEntry {
                    thread_id: row.get(0)?,
                    item_id: row.get(1)?,
                    server: row.get(2)?,
                    tool: row.get(3)?,
                    text: row.get(4)?,
                    turn_seq: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn prune_mcp_app_context_after_turn(
        &self,
        thread_id: &str,
        keep_max_turn_seq: i64,
    ) -> StoreResult<usize> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM mcp_app_model_context WHERE thread_id = ?1 AND turn_seq > ?2",
            params![thread_id, keep_max_turn_seq],
        )?;
        Ok(n)
    }

    pub fn clear_mcp_app_model_context(&self, thread_id: &str) -> StoreResult<usize> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM mcp_app_model_context WHERE thread_id = ?1",
            params![thread_id],
        )?;
        Ok(n)
    }

    // ── Host Pressure Alert Dismissals ──────────────────────────────────────

    pub fn dismiss_host_pressure(
        &self,
        alert_key: &str,
        expires_at: &str,
    ) -> StoreResult<PressureDismissalRecord> {
        let conn = self.lock_conn();
        let now = now_utc();
        conn.execute(
            r#"
INSERT INTO host_pressure_dismissals (alert_key, dismissed_at, expires_at)
VALUES (?1, ?2, ?3)
ON CONFLICT(alert_key) DO UPDATE SET
  dismissed_at = excluded.dismissed_at,
  expires_at   = excluded.expires_at
"#,
            params![alert_key, now, expires_at],
        )?;
        Ok(PressureDismissalRecord {
            alert_key: alert_key.to_string(),
            dismissed_at: now,
            expires_at: expires_at.to_string(),
        })
    }

    pub fn list_host_pressure_dismissals(&self) -> StoreResult<Vec<PressureDismissalRecord>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT alert_key, dismissed_at, expires_at FROM host_pressure_dismissals ORDER BY dismissed_at DESC",
        )?;
        let rows = stmt
            .query_map([], |row| {
                Ok(PressureDismissalRecord {
                    alert_key: row.get(0)?,
                    dismissed_at: row.get(1)?,
                    expires_at: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
}

fn row_to_workflow_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<DurableWorkflowRunRecord> {
    Ok(DurableWorkflowRunRecord {
        id: row.get(0)?,
        workflow_id: row.get(1)?,
        workflow_name: row.get(2)?,
        repo_id: row.get(3)?,
        worktree_id: row.get(4)?,
        status: row.get(5)?,
        current_step: row.get(6)?,
        context_json: row.get(7)?,
        waiting_signal: row.get(8)?,
        signal_prompt: row.get(9)?,
        signal_deadline: row.get(10)?,
        last_error: row.get(11)?,
        created_at: row.get(12)?,
        updated_at: row.get(13)?,
        completed_at: row.get(14)?,
        definition_version: row.get(15)?,
        frozen_steps_json: row.get(16)?,
        run_revision: row.get(17)?,
        active_request_id: row.get(18)?,
        active_attempt: row.get(19)?,
        last_decision_id: row.get(20)?,
        cancel_generation: row.get(21)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ecosystem_tables_roundtrip_and_enforce_mcp_context_16kib_cap() {
        let store = Store::open_in_memory().unwrap();

        // Review tour progress
        store
            .mark_review_tour_stop_read("tour_abc", "stop_1", "repo_1", "wt_1", "deadbeef", true)
            .unwrap();
        assert!(store
            .list_review_tour_read_stops("tour_abc")
            .unwrap()
            .contains("stop_1"));
        store
            .mark_review_tour_stop_read("tour_abc", "stop_1", "repo_1", "wt_1", "deadbeef", false)
            .unwrap();
        assert!(store.list_review_tour_read_stops("tour_abc").unwrap().is_empty());

        // Env cooldowns
        store
            .upsert_env_cooldown(&EnvCooldownRecord {
                target_key: "profile:prof_1".into(),
                target_kind: "api_profile".into(),
                provider: "api".into(),
                cooldown_until: "2026-12-23T01:00:00Z".into(),
                remaining_requests: 0,
                remaining_tokens: 1200,
                reason: "HTTP 429 retry-after=60s".into(),
                updated_at: String::new(),
            })
            .unwrap();
        assert_eq!(store.list_env_cooldowns().unwrap().len(), 1);
        assert!(!store.clear_env_cooldown_if_current("profile:prof_1", Some("stale")).unwrap());
        let updated = store.list_env_cooldowns().unwrap()[0].updated_at.clone();
        assert!(store.clear_env_cooldown_if_current("profile:prof_1", Some(&updated)).unwrap());

        // MCP App context 16 KiB cap + turn rollback pruning
        let oversized = "x".repeat(MCP_APP_MODEL_CONTEXT_MAX_BYTES + 1);
        assert!(store
            .set_mcp_app_model_context("th_1", "item_1", "db", "query", &oversized, 1)
            .is_err());
        store
            .set_mcp_app_model_context("th_1", "item_1", "db", "query", "selected rows: [1,2]", 1)
            .unwrap();
        store
            .set_mcp_app_model_context("th_1", "item_2", "db", "query", "selected rows: [9]", 3)
            .unwrap();
        assert_eq!(store.list_mcp_app_model_context("th_1").unwrap().len(), 2);
        assert_eq!(store.prune_mcp_app_context_after_turn("th_1", 1).unwrap(), 1);
        assert_eq!(store.list_mcp_app_model_context("th_1").unwrap().len(), 1);

        // Durable workflow active worktree hold query
        store
            .save_durable_workflow_run(&DurableWorkflowRunRecord {
                id: "wfr_1".into(),
                workflow_id: "wf_1".into(),
                workflow_name: "Fix & Test".into(),
                repo_id: "repo_1".into(),
                worktree_id: "wt_hold".into(),
                status: "waiting_signal".into(),
                current_step: 2,
                context_json: "{}".into(),
                waiting_signal: "approve_pr".into(),
                signal_prompt: "Approve PR?".into(),
                signal_deadline: "2026-12-30T00:00:00Z".into(),
                last_error: String::new(),
                created_at: String::new(),
                updated_at: String::new(),
                completed_at: String::new(),
                ..Default::default()
            })
            .unwrap();
        assert!(store
            .list_active_workflow_worktree_ids()
            .unwrap()
            .contains("wt_hold"));

        // Host pressure dismissal
        store
            .dismiss_host_pressure("memory_high", "2026-12-24T00:00:00Z")
            .unwrap();
        assert_eq!(store.list_host_pressure_dismissals().unwrap().len(), 1);
    }
}
