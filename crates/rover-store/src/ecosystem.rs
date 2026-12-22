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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
        let conn = self.lock_conn();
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
        let conn = self.lock_conn();
        let n = conn.execute(
            "DELETE FROM env_cooldowns WHERE target_key = ?1",
            params![target_key],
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
        conn.execute(
            r#"
INSERT INTO durable_workflows
  (id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT(id) DO UPDATE SET
  name        = excluded.name,
  description = excluded.description,
  repo_id     = excluded.repo_id,
  base_branch = excluded.base_branch,
  steps_json  = excluded.steps_json,
  enabled     = excluded.enabled,
  updated_at  = excluded.updated_at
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
            ],
        )?;
        Ok(())
    }

    pub fn list_durable_workflows(&self) -> StoreResult<Vec<DurableWorkflowDef>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at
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
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_durable_workflow(&self, id: &str) -> StoreResult<Option<DurableWorkflowDef>> {
        let conn = self.lock_conn();
        conn.query_row(
            r#"
SELECT id, name, description, repo_id, base_branch, steps_json, enabled, created_at, updated_at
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
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_durable_workflow(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM durable_workflows WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn save_durable_workflow_run(&self, run: &DurableWorkflowRunRecord) -> StoreResult<()> {
        let conn = self.lock_conn();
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
        conn.execute(
            r#"
INSERT INTO durable_workflow_runs
  (id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
   waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
ON CONFLICT(id) DO UPDATE SET
  worktree_id     = excluded.worktree_id,
  status          = excluded.status,
  current_step    = excluded.current_step,
  context_json    = excluded.context_json,
  waiting_signal  = excluded.waiting_signal,
  signal_prompt   = excluded.signal_prompt,
  signal_deadline = excluded.signal_deadline,
  last_error      = excluded.last_error,
  updated_at      = excluded.updated_at,
  completed_at    = excluded.completed_at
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
            ],
        )?;
        Ok(())
    }

    pub fn get_durable_workflow_run(
        &self,
        run_id: &str,
    ) -> StoreResult<Option<DurableWorkflowRunRecord>> {
        let conn = self.lock_conn();
        conn.query_row(
            r#"
SELECT id, workflow_id, workflow_name, repo_id, worktree_id, status, current_step, context_json,
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at
FROM durable_workflow_runs
WHERE id = ?1
"#,
            params![run_id],
            row_to_workflow_run,
        )
        .optional()
        .map_err(Into::into)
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
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at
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
       waiting_signal, signal_prompt, signal_deadline, last_error, created_at, updated_at, completed_at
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

    pub fn list_active_workflow_worktree_ids(&self) -> StoreResult<HashSet<String>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            r#"
SELECT DISTINCT worktree_id
FROM durable_workflow_runs
WHERE status IN ('running', 'waiting_signal') AND worktree_id != ''
"#,
        )?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<HashSet<_>, _>>()?;
        Ok(rows)
    }

    pub fn save_durable_workflow_step(&self, step: &DurableWorkflowStepRecord) -> StoreResult<()> {
        let conn = self.lock_conn();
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
        assert!(store.clear_env_cooldown("profile:prof_1").unwrap());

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
