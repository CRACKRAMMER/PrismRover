//! Atomic CQRS + Event Sourcing persistence, command receipts, snapshots,
//! and Transactional Outbox (with lease acquisition, expired-lease reclaim,
//! retry backoff, and dead-lettering) for PrismRover.
//!
//! Architectural boundaries:
//! - Zone 1 (Pure Event Sourcing + Decider + Outbox): `Thread` execution aggregate
//!   (folding legacy `desk.sessions` lifecycle/title/queue/paused into Thread).
//! - Zone 2 (Standard CQRS CRUD + Command Receipts + Change Events): Repos, Worktrees,
//!   Bots, Schedules, Global Desk Settings, Memories, Workflows, SSH, Provider Instances.
//! - Zone 3 (Independent Infrastructure): Vault secrets, paired devices, PTY streams, FTS5.

use crate::decider::{
    decide, evolve, replay, DeciderError, QueuedPromptItem, ThreadAggregate, ThreadCommand,
    ThreadDomainEvent, ThreadLifecycle,
};
use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use chrono::Utc;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

/// Produces a deterministic SHA-256 hex digest over any JSON value by sorting
/// object keys recursively so semantically equivalent payloads yield identical digests.
pub fn canonical_json_digest(val: &Value) -> String {
    fn canonicalize(v: &Value) -> Value {
        match v {
            Value::Object(map) => {
                let sorted: BTreeMap<&str, Value> = map
                    .iter()
                    .map(|(k, v)| (k.as_str(), canonicalize(v)))
                    .collect();
                let mut out = serde_json::Map::with_capacity(sorted.len());
                for (k, v) in sorted {
                    out.insert(k.to_string(), v);
                }
                Value::Object(out)
            }
            Value::Array(arr) => Value::Array(arr.iter().map(canonicalize).collect()),
            other => other.clone(),
        }
    }
    let normalized = canonicalize(val);
    let encoded = serde_json::to_vec(&normalized).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&encoded);
    hex::encode(hasher.finalize())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DomainEventRecord {
    pub seq: i64,
    pub stream_id: String,
    pub stream_version: i64,
    pub event_type: String,
    pub payload: Value,
    pub command_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandReceipt {
    pub command_id: String,
    pub command_type: String,
    pub status: String,
    pub result: Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScopedCommandReceipt {
    pub subject: String,
    pub command_id: String,
    pub command_type: String,
    pub status: String,
    pub target: Value,
    pub input_digest: String,
    pub auth_epoch: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub effect_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<i32>,
    pub result: Value,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ScopedReceiptAdmission {
    Fresh,
    Replay(ScopedCommandReceipt),
    Conflict(ScopedCommandReceipt),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OutboxJob {
    pub id: String,
    pub topic: String,
    pub payload: Value,
    pub status: String,
    pub attempts: i32,
    pub max_attempts: i32,
    pub lease_owner: String,
    pub lease_expires_at: i64,
    pub next_run_at: i64,
    pub last_error: String,
    pub dead_lettered_at: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub lease_epoch: i64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub effect_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub command_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadProjectionSummary {
    pub thread_id: String,
    pub title: String,
    pub title_locked: bool,
    pub lifecycle: ThreadLifecycle,
    pub removed_at: i64,
    pub queue: Vec<QueuedPromptItem>,
    pub paused: bool,
    pub state_version: i64,
}

#[derive(Debug, Clone)]
pub struct ThreadCommandOutcome {
    pub aggregate: ThreadAggregate,
    pub appended_events: Vec<DomainEventRecord>,
    pub idempotent_hit: bool,
}

pub fn thread_stream_id(thread_id: &str) -> String {
    format!("thread:{thread_id}")
}

pub(crate) fn load_aggregate_tx(tx: &Transaction<'_>, thread_id: &str) -> StoreResult<ThreadAggregate> {
    let stream_id = thread_stream_id(thread_id);
    let snap: Option<(i64, String)> = tx
        .query_row(
            "SELECT version, state_json FROM domain_snapshots WHERE stream_id = ?1",
            params![&stream_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;

    let (mut agg, after_ver) = if let Some((ver, raw)) = snap {
        let mut parsed: ThreadAggregate = serde_json::from_str(&raw)?;
        if (!parsed.thread_id.is_empty() && parsed.thread_id != thread_id) || parsed.version != ver {
            return Err(StoreError::Invalid("thread snapshot identity or version mismatch".into()));
        }
        if parsed.thread_id.is_empty() {
            parsed.thread_id = thread_id.to_string();
        }
        (parsed, ver)
    } else {
        (
            ThreadAggregate {
                thread_id: thread_id.to_string(),
                ..Default::default()
            },
            0,
        )
    };

    let mut stmt = tx.prepare(
        "SELECT stream_version, payload_json FROM domain_events
         WHERE stream_id = ?1 AND stream_version > ?2
         ORDER BY stream_version ASC",
    )?;
    let mut rows = stmt.query(params![&stream_id, after_ver])?;
    let mut had_events = after_ver > 0;
    while let Some(row) = rows.next()? {
        had_events = true;
        let expected_ver: i64 = row.get(0)?;
        let raw: String = row.get(1)?;
        if agg.version.checked_add(1) != Some(expected_ver) {
            return Err(StoreError::Invalid("non-contiguous thread event history".into()));
        }
        let ev = serde_json::from_str::<ThreadDomainEvent>(&raw)?;
        evolve(&mut agg, &ev);
        if agg.thread_id != thread_id {
            return Err(StoreError::Invalid("thread event identity mismatch".into()));
        }
    }
    drop(rows);
    drop(stmt);

    // Hydrate from `threads` table if the thread exists in SQLite prior to its first ES event.
    if !had_events {
        struct LegacyThreadRow {
            title: String,
            title_locked: i64,
            lifecycle: String,
            removed_at: i64,
            queue_json: String,
            paused: i64,
            status: String,
            turn_count: i32,
            forked_turn: i32,
            state_version: i64,
        }
        let existing: Option<LegacyThreadRow> = tx
            .query_row(
                "SELECT title, title_locked, lifecycle, removed_at, queue_json, paused, status, turn_count, forked_turn, state_version
                 FROM threads WHERE id = ?1",
                params![thread_id],
                |r| {
                    Ok(LegacyThreadRow {
                        title: r.get(0)?,
                        title_locked: r.get(1)?,
                        lifecycle: r.get(2)?,
                        removed_at: r.get(3)?,
                        queue_json: r.get(4)?,
                        paused: r.get(5)?,
                        status: r.get(6)?,
                        turn_count: r.get(7)?,
                        forked_turn: r.get(8)?,
                        state_version: r.get(9)?,
                    })
                },
            )
            .optional()?;
        if let Some(row) = existing {
            agg.title = row.title;
            agg.title_locked = row.title_locked != 0;
            agg.lifecycle = ThreadLifecycle::parse_str(&row.lifecycle);
            agg.removed_at = row.removed_at;
            agg.queue = serde_json::from_str(&row.queue_json)?;
            agg.paused = row.paused != 0;
            agg.status = row.status;
            agg.turn_count = row.turn_count;
            agg.forked_turn = row.forked_turn;
            agg.version = row.state_version;
        }
    }
    Ok(agg)
}

fn project_aggregate_to_threads_tx(
    tx: &Transaction<'_>,
    agg: &ThreadAggregate,
    now: &str,
) -> StoreResult<()> {
    if agg.lifecycle == ThreadLifecycle::Purged {
        return crate::lifecycle::retire_thread(tx,agg);
    }
    let queue_json = serde_json::to_string(&agg.queue)?;
    tx.execute(
        "UPDATE threads
         SET title = CASE WHEN ?2 != '' THEN ?2 ELSE title END,
             title_locked = ?3,
             lifecycle = ?4,
             removed_at = ?5,
             queue_json = ?6,
             paused = ?7,
             state_version = ?8,
             forked_turn = CASE WHEN ?9 > 0 THEN ?9 ELSE forked_turn END,
             updated_at = ?10
         WHERE id = ?1",
        params![
            &agg.thread_id,
            &agg.title,
            bool_to_i64(agg.title_locked),
            agg.lifecycle.as_db_str(),
            agg.removed_at,
            &queue_json,
            bool_to_i64(agg.paused),
            agg.version,
            agg.forked_turn,
            now,
        ],
    )?;
    Ok(())
}

impl Store {
    /// Executes a Zone 1 pure Event-Sourced `ThreadCommand` atomically inside one SQLite transaction:
    /// 1. Checks `command_receipts` idempotency when `command_id` is supplied.
    /// 2. Reconstructs the `ThreadAggregate` from `domain_snapshots` + tail `domain_events`.
    /// 3. Runs pure `decider::decide` & `decider::evolve`.
    /// 4. Appends events to `domain_events`, refreshes `domain_snapshots`, enqueues `outbox_jobs`,
    ///    updates the `threads` read projection, and records `command_receipts`.
    pub fn execute_thread_command(
        &self,
        thread_id: &str,
        command_id: Option<&str>,
        cmd: ThreadCommand,
    ) -> Result<ThreadCommandOutcome, String> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let outcome = Self::execute_thread_command_tx(&tx, thread_id, command_id, cmd)?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(outcome)
    }

    pub(crate) fn execute_thread_command_tx(
        tx: &Transaction<'_>,
        thread_id: &str,
        command_id: Option<&str>,
        cmd: ThreadCommand,
    ) -> Result<ThreadCommandOutcome, String> {
        let clean_cmd_id = command_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("");

        // 1. Idempotency check via `command_receipts`
        if !clean_cmd_id.is_empty() {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT status FROM command_receipts WHERE command_id = ?1",
                    params![clean_cmd_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if existing.as_deref() == Some("ok") {
                let agg = load_aggregate_tx(tx, thread_id).map_err(|e| e.to_string())?;
                return Ok(ThreadCommandOutcome {
                    aggregate: agg,
                    appended_events: Vec::new(),
                    idempotent_hit: true,
                });
            }
        }

        // 2. Load aggregate & run pure Decider
        let mut agg = load_aggregate_tx(tx, thread_id).map_err(|e| e.to_string())?;
        crate::lifecycle::ensure_available(tx,thread_id,&cmd).map_err(|e|e.to_string())?;
        let decision = decide(&agg, cmd).map_err(|e: DeciderError| e.to_string())?;

        let stream_id = thread_stream_id(thread_id);
        let now = now_utc();
        let now_ts = Utc::now().timestamp();
        let mut appended = Vec::with_capacity(decision.events.len());
        let mut last_event_type = "noop";

        for ev in &decision.events {
            evolve(&mut agg, ev);
            let payload_val = serde_json::to_value(ev).map_err(|e| e.to_string())?;
            let payload_str = serde_json::to_string(&payload_val).map_err(|e| e.to_string())?;
            let ev_type = ev.event_type();
            last_event_type = ev_type;
            tx.execute(
                "INSERT INTO domain_events (stream_id, stream_version, event_type, payload_json, command_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    &stream_id,
                    agg.version,
                    ev_type,
                    &payload_str,
                    clean_cmd_id,
                    &now
                ],
            )
            .map_err(|e| e.to_string())?;
            let seq = tx.last_insert_rowid();
            appended.push(DomainEventRecord {
                seq,
                stream_id: stream_id.clone(),
                stream_version: agg.version,
                event_type: ev_type.to_string(),
                payload: payload_val,
                command_id: clean_cmd_id.to_string(),
                created_at: now.clone(),
            });
        }

        // 3. Persist snapshot on every state transition so projections and crash recovery are instant.
        if !appended.is_empty() {
            let snap_json = serde_json::to_string(&agg).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO domain_snapshots (stream_id, version, state_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(stream_id) DO UPDATE SET
                   version = excluded.version,
                   state_json = excluded.state_json,
                   updated_at = excluded.updated_at",
                params![&stream_id, agg.version, &snap_json, &now],
            )
            .map_err(|e| e.to_string())?;
        }

        // 4. Enqueue transactional outbox side-effects in the SAME transaction
        for (idx, intent) in decision.outbox.iter().enumerate() {
            let job_id = format!(
                "obx_{}_{}_{}",
                thread_id,
                agg.version,
                idx
            );
            let payload_str =
                serde_json::to_string(&intent.payload).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT OR IGNORE INTO outbox_jobs
                 (id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', 0, 5, '', 0, ?4, '', '', ?5, ?5)",
                params![&job_id, &intent.topic, &payload_str, now_ts, &now],
            )
            .map_err(|e| e.to_string())?;
        }

        // 5. Update `threads` read projection atomically
        if !appended.is_empty() {
            project_aggregate_to_threads_tx(tx, &agg, &now).map_err(|e| e.to_string())?;
        }

        // 6. Record idempotent command receipt
        if !clean_cmd_id.is_empty() {
            let res_json = serde_json::to_string(&json!({
                "threadId": agg.thread_id,
                "version": agg.version,
                "lifecycle": agg.lifecycle.as_db_str(),
            }))
            .map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO command_receipts (command_id, command_type, status, result_json, created_at)
                 VALUES (?1, ?2, 'ok', ?3, ?4)
                 ON CONFLICT(command_id) DO NOTHING",
                params![clean_cmd_id, last_event_type, &res_json, &now],
            )
            .map_err(|e| e.to_string())?;
        }

        Ok(ThreadCommandOutcome {
            aggregate: agg,
            appended_events: appended,
            idempotent_hit: false,
        })
    }

    /// Loads a thread's authoritative Zone 1 aggregate state.
    pub fn load_thread_aggregate(&self, thread_id: &str) -> StoreResult<ThreadAggregate> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let agg = load_aggregate_tx(&tx, thread_id)?;
        tx.commit()?;
        Ok(agg)
    }

    /// Replays all domain events for `thread_id` from scratch (ignoring snapshots) and
    /// verifies/rebuilds the `threads` read projection.
    pub fn rebuild_thread_projection_from_events(
        &self,
        thread_id: &str,
    ) -> StoreResult<ThreadAggregate> {
        let stream_id = thread_stream_id(thread_id);
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let mut stmt = tx.prepare(
            "SELECT payload_json FROM domain_events WHERE stream_id = ?1 ORDER BY stream_version ASC",
        )?;
        let rows = stmt.query_map(params![&stream_id], |r| r.get::<_, String>(0))?;
        let mut events = Vec::new();
        for item in rows {
            let raw = item?;
            events.push(serde_json::from_str::<ThreadDomainEvent>(&raw)?);
        }
        drop(stmt);
        let mut agg = replay(&events);
        if agg.thread_id.is_empty() {
            agg.thread_id = thread_id.to_string();
        }
        let now = now_utc();
        if !events.is_empty() {
            let snap_json = serde_json::to_string(&agg)?;
            tx.execute(
                "INSERT INTO domain_snapshots (stream_id, version, state_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(stream_id) DO UPDATE SET
                   version = excluded.version,
                   state_json = excluded.state_json,
                   updated_at = excluded.updated_at",
                params![&stream_id, agg.version, &snap_json, &now],
            )?;
            project_aggregate_to_threads_tx(&tx, &agg, &now)?;
        }
        tx.commit()?;
        Ok(agg)
    }

    /// An unpaused queue needs a running scheduler, even between two turns.
    pub fn has_runnable_prompts(&self) -> StoreResult<bool> {
        self.lock_read_conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE paused=0 AND queue_json NOT IN ('[]','null',''))",
            [], |r| r.get(0),
        ).map_err(Into::into)
    }

    pub fn has_queued_prompts(&self, thread_id: &str) -> StoreResult<bool> {
        self.lock_read_conn().query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id = ?1 AND queue_json != '[]' AND paused = 0)",
            params![thread_id], |r| r.get(0),
        ).map_err(Into::into)
    }

    /// Answer a completed textual question ahead of later user supplements.
    /// Native tool callbacks already have their own waiter and never use this.
    pub(crate) fn queue_question_reply_tx(
        tx: &rusqlite::Transaction<'_>, thread: &rover_protocol::Thread,
        question_id: &str, reply: crate::QuestionReply,
    ) -> StoreResult<()> {
        let crate::QuestionReply {text, planning, interview, target}=reply;
        crate::queue::validate_origin(tx,&target,target["subject"].as_str().unwrap_or_default())?;
        if thread.lifecycle=="archiving" {
            Self::execute_thread_command_tx(tx,&thread.id,None,ThreadCommand::SetLifecycle{
                target:ThreadLifecycle::Active,confirm:false,now_ts:0,
            }).map_err(StoreError::Invalid)?;
        }
        let id = format!("reply_{question_id}");
        let prompt = json!({
            "threadId": thread.id, "text": text, "mode": if planning || interview { "plan" } else { "execute" },
            "grillMe": interview, "triggerProvenance": "Grill-Me", "attachments": [],
            "_targetSnapshot": target,
        });
        Self::execute_thread_command_tx(tx, &thread.id, None,
            ThreadCommand::EnqueuePrompt { id: id.clone(), text, prompt: Some(prompt) }
        ).map_err(StoreError::Invalid)?;
        Self::execute_thread_command_tx(tx, &thread.id, None,
            ThreadCommand::PromoteQueuedPrompt { id }
        ).map_err(StoreError::Invalid)?;
        Ok(())
    }

    pub fn list_thread_projections(&self) -> StoreResult<Vec<ThreadProjectionSummary>> {
        let conn = self.lock_conn();
        let mut out = Vec::new();
        let mut seen = std::collections::HashSet::new();
        {
            let mut stmt = conn.prepare(
                "SELECT id, title, title_locked, lifecycle, removed_at, queue_json, paused, state_version
                 FROM threads ORDER BY updated_at DESC",
            )?;
            let rows = stmt.query_map([], |r| {
                let id: String = r.get(0)?;
                let title: String = r.get(1)?;
                let title_locked: i64 = r.get(2)?;
                let lifecycle: String = r.get(3)?;
                let removed_at: i64 = r.get(4)?;
                let queue_json: String = r.get(5)?;
                let paused: i64 = r.get(6)?;
                let state_version: i64 = r.get(7)?;
                Ok(ThreadProjectionSummary {
                    thread_id: id,
                    title,
                    title_locked: title_locked != 0,
                    lifecycle: ThreadLifecycle::parse_str(&lifecycle),
                    removed_at,
                    queue: serde_json::from_str(&queue_json).unwrap_or_default(),
                    paused: paused != 0,
                    state_version,
                })
            })?;
            for item in rows {
                let p = item?;
                seen.insert(p.thread_id.clone());
                out.push(p);
            }
        }
        // Also surface any Zone 1 ES thread snapshots whose backing row was not pre-inserted (e.g. unit tests / async sync).
        {
            let mut stmt = conn.prepare(
                "SELECT stream_id, state_json FROM domain_snapshots WHERE stream_id LIKE 'thread:%'",
            )?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            for item in rows {
                let (stream_id, raw) = item?;
                let tid = stream_id.strip_prefix("thread:").unwrap_or(&stream_id);
                if seen.contains(tid) {
                    continue;
                }
                if let Ok(agg) = serde_json::from_str::<ThreadAggregate>(&raw) {
                    if agg.lifecycle == ThreadLifecycle::Purged {
                        continue;
                    }
                    let id = if agg.thread_id.is_empty() {
                        tid.to_string()
                    } else {
                        agg.thread_id
                    };
                    seen.insert(id.clone());
                    out.push(ThreadProjectionSummary {
                        thread_id: id,
                        title: agg.title,
                        title_locked: agg.title_locked,
                        lifecycle: agg.lifecycle,
                        removed_at: agg.removed_at,
                        queue: agg.queue,
                        paused: agg.paused,
                        state_version: agg.version,
                    });
                }
            }
        }
        Ok(out)
    }

    /// Lists domain events globally ordered by monotonic `seq` for incremental sync / audit.
    pub fn list_domain_events_since(
        &self,
        after_seq: i64,
        limit: i64,
    ) -> StoreResult<Vec<DomainEventRecord>> {
        let lim = limit.clamp(1, 1000);
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT seq, stream_id, stream_version, event_type, payload_json, command_id, created_at
             FROM domain_events WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![after_seq, lim], |r| {
            let raw: String = r.get(4)?;
            Ok(DomainEventRecord {
                seq: r.get(0)?,
                stream_id: r.get(1)?,
                stream_version: r.get(2)?,
                event_type: r.get(3)?,
                payload: serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
                command_id: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Zone 2 CQRS Idempotent Command Receipts
    // ========================================================================

    pub fn get_command_receipt(&self, command_id: &str) -> StoreResult<Option<CommandReceipt>> {
        let cid = command_id.trim();
        if cid.is_empty() {
            return Ok(None);
        }
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT command_id, command_type, status, result_json, created_at
             FROM command_receipts WHERE command_id = ?1",
            params![cid],
            |r| {
                let raw: String = r.get(3)?;
                Ok(CommandReceipt {
                    command_id: r.get(0)?,
                    command_type: r.get(1)?,
                    status: r.get(2)?,
                    result: serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
                    created_at: r.get(4)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn record_command_receipt(
        &self,
        command_id: &str,
        command_type: &str,
        status: &str,
        result: &Value,
    ) -> StoreResult<()> {
        let cid = command_id.trim();
        if cid.is_empty() {
            return Ok(());
        }
        let conn = self.lock_conn();
        let res_str = serde_json::to_string(result)?;
        conn.execute(
            "INSERT INTO command_receipts (command_id, command_type, status, result_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(command_id) DO UPDATE SET
               status = excluded.status,
               result_json = excluded.result_json",
            params![cid, command_type, status, res_str, now_utc()],
        )?;
        Ok(())
    }

    // ========================================================================
    // Subject-Scoped Durable Command Receipt Ledger (T01: P1-47, P2-07, C01)
    // ========================================================================

    pub fn lookup_scoped_command_receipt(
        &self,
        subject: &str,
        command_id: &str,
    ) -> StoreResult<Option<ScopedCommandReceipt>> {
        let subj = subject.trim();
        let cid = command_id.trim();
        if subj.is_empty() || cid.is_empty() {
            return Ok(None);
        }
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT subject, command_id, command_type, status, target_json, input_digest,
                    auth_epoch, effect_id, turn, result_json, created_at, updated_at
             FROM command_receipt_ledger
             WHERE subject = ?1 AND command_id = ?2",
            params![subj, cid],
            scan_scoped_receipt,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn check_scoped_command_receipt(
        &self,
        subject: &str,
        command_id: &str,
        command_type: &str,
        input_digest: &str,
    ) -> StoreResult<ScopedReceiptAdmission> {
        let Some(existing) = self.lookup_scoped_command_receipt(subject, command_id)? else {
            return Ok(ScopedReceiptAdmission::Fresh);
        };
        if existing.command_type == command_type && existing.input_digest == input_digest {
            Ok(ScopedReceiptAdmission::Replay(existing))
        } else {
            Ok(ScopedReceiptAdmission::Conflict(existing))
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_scoped_command_receipt(
        &self,
        subject: &str,
        command_id: &str,
        command_type: &str,
        status: &str,
        target: &Value,
        input_digest: &str,
        auth_epoch: u64,
        effect_id: &str,
        turn: Option<i32>,
        result: &Value,
    ) -> StoreResult<ScopedReceiptAdmission> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let outcome = Self::record_receipt_tx(&tx, subject, command_id, command_type, status,
            target, input_digest, auth_epoch, effect_id, turn, result)?;
        tx.commit()?;
        Ok(outcome)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn record_receipt_tx(
        tx: &Transaction<'_>,
        subject: &str,
        command_id: &str,
        command_type: &str,
        status: &str,
        target: &Value,
        input_digest: &str,
        auth_epoch: u64,
        effect_id: &str,
        turn: Option<i32>,
        result: &Value,
    ) -> StoreResult<ScopedReceiptAdmission> {
        let subj = subject.trim();
        let cid = command_id.trim();
        if subj.is_empty() || cid.is_empty() {
            return Ok(ScopedReceiptAdmission::Fresh);
        }
        let now = now_utc();
        let target_str = serde_json::to_string(target)?;
        let res_str = serde_json::to_string(result)?;
        if let Some(existing) = tx
            .query_row(
                "SELECT subject, command_id, command_type, status, target_json, input_digest,
                        auth_epoch, effect_id, turn, result_json, created_at, updated_at
                 FROM command_receipt_ledger
                 WHERE subject = ?1 AND command_id = ?2",
                params![subj, cid],
                scan_scoped_receipt,
            )
            .optional()?
        {
            if existing.command_type == command_type && existing.input_digest == input_digest {
                return Ok(ScopedReceiptAdmission::Replay(existing));
            }
            return Ok(ScopedReceiptAdmission::Conflict(existing));
        }
        tx.execute(
            "INSERT INTO command_receipt_ledger
             (subject, command_id, command_type, status, target_json, input_digest,
              auth_epoch, effect_id, turn, result_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
            params![
                subj,
                cid,
                command_type,
                status,
                target_str,
                input_digest,
                auth_epoch as i64,
                effect_id,
                turn,
                res_str,
                &now
            ],
        )?;
        Ok(ScopedReceiptAdmission::Fresh)
    }

    pub fn update_scoped_command_receipt_status(
        &self,
        subject: &str,
        command_id: &str,
        status: &str,
        effect_id: Option<&str>,
        result: Option<&Value>,
    ) -> StoreResult<bool> {
        let subj = subject.trim();
        let cid = command_id.trim();
        if subj.is_empty() || cid.is_empty() {
            return Ok(false);
        }
        let now = now_utc();
        let conn = self.lock_conn();
        let n = match (effect_id, result) {
            (Some(eid), Some(res)) => {
                let res_str = serde_json::to_string(res)?;
                conn.execute(
                    "UPDATE command_receipt_ledger
                     SET status = ?3, effect_id = ?4, result_json = ?5, updated_at = ?6
                     WHERE subject = ?1 AND command_id = ?2",
                    params![subj, cid, status, eid, res_str, now],
                )?
            }
            (Some(eid), None) => conn.execute(
                "UPDATE command_receipt_ledger
                 SET status = ?3, effect_id = ?4, updated_at = ?5
                 WHERE subject = ?1 AND command_id = ?2",
                params![subj, cid, status, eid, now],
            )?,
            (None, Some(res)) => {
                let res_str = serde_json::to_string(res)?;
                conn.execute(
                    "UPDATE command_receipt_ledger
                     SET status = ?3, result_json = ?4, updated_at = ?5
                     WHERE subject = ?1 AND command_id = ?2",
                    params![subj, cid, status, res_str, now],
                )?
            }
            (None, None) => conn.execute(
                "UPDATE command_receipt_ledger
                 SET status = ?3, updated_at = ?4
                 WHERE subject = ?1 AND command_id = ?2",
                params![subj, cid, status, now],
            )?,
        };
        Ok(n > 0)
    }

    // ========================================================================
    // Transactional Outbox with Lease Epoch Fencing & Topic Whitelist (P1-56, P1-57)
    // ========================================================================

    pub fn enqueue_outbox_job(
        &self,
        id: &str,
        topic: &str,
        payload: &Value,
        max_attempts: i32,
    ) -> StoreResult<()> {
        self.enqueue_outbox_job_with_meta(id, topic, payload, max_attempts, "", "")
    }

    pub fn enqueue_outbox_job_with_meta(
        &self,
        id: &str,
        topic: &str,
        payload: &Value,
        max_attempts: i32,
        command_id: &str,
        effect_id: &str,
    ) -> StoreResult<()> {
        let now = now_utc();
        let now_ts = Utc::now().timestamp();
        let payload_str = serde_json::to_string(payload)?;
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR IGNORE INTO outbox_jobs
             (id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at, lease_epoch, effect_id, command_id)
             VALUES (?1, ?2, ?3, 'pending', 0, ?4, '', 0, ?5, '', '', ?6, ?6, 0, ?7, ?8)",
            params![
                id,
                topic,
                payload_str,
                max_attempts.max(1),
                now_ts,
                now,
                effect_id,
                command_id
            ],
        )?;
        Ok(())
    }

    pub fn get_outbox_job(&self, job_id: &str) -> StoreResult<Option<OutboxJob>> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at, lease_epoch, effect_id, command_id
             FROM outbox_jobs WHERE id = ?1",
            params![job_id],
            scan_outbox_job,
        )
        .optional()
        .map_err(Into::into)
    }

    /// Reclaims any expired leases back to `pending`, then atomically leases up to `limit`
    /// due jobs for `worker_id` for `lease_secs` seconds, incrementing `lease_epoch`.
    pub fn claim_outbox_jobs(
        &self,
        worker_id: &str,
        now_ts: i64,
        lease_secs: i64,
        limit: i64,
    ) -> StoreResult<Vec<OutboxJob>> {
        self.claim_outbox_jobs_inner(worker_id, None, now_ts, lease_secs, limit)
    }

    /// Topic-allowlisted claim (P1-56): older workers ONLY reclaim and lease topics they
    /// explicitly know how to execute, leaving unknown future topics completely untouched.
    pub fn claim_outbox_jobs_for_topics(
        &self,
        worker_id: &str,
        allowed_topics: &[&str],
        now_ts: i64,
        lease_secs: i64,
        limit: i64,
    ) -> StoreResult<Vec<OutboxJob>> {
        if allowed_topics.is_empty() {
            return Ok(Vec::new());
        }
        self.claim_outbox_jobs_inner(worker_id, Some(allowed_topics), now_ts, lease_secs, limit)
    }

    fn claim_outbox_jobs_inner(
        &self,
        worker_id: &str,
        allowed_topics: Option<&[&str]>,
        now_ts: i64,
        lease_secs: i64,
        limit: i64,
    ) -> StoreResult<Vec<OutboxJob>> {
        let lim = limit.clamp(1, 100);
        let expires_at = now_ts + lease_secs.max(1);
        let now_iso = now_utc();
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;

        // 1. Reclaim expired leases from crashed/stalled workers (scoped to allowed_topics if set).
        if let Some(topics) = allowed_topics {
            let placeholders = (0..topics.len())
                .map(|i| format!("?{}", i + 3))
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "UPDATE outbox_jobs
                 SET status = 'pending',
                     lease_owner = '',
                     lease_expires_at = 0,
                     updated_at = ?1
                 WHERE status = 'leased' AND lease_expires_at <= ?2 AND topic IN ({placeholders})"
            );
            let mut dyn_params: Vec<&dyn rusqlite::ToSql> = Vec::with_capacity(topics.len() + 2);
            dyn_params.push(&now_iso);
            dyn_params.push(&now_ts);
            for t in topics {
                dyn_params.push(t);
            }
            tx.execute(&sql, dyn_params.as_slice())?;
        } else {
            tx.execute(
                "UPDATE outbox_jobs
                 SET status = 'pending',
                     lease_owner = '',
                     lease_expires_at = 0,
                     updated_at = ?1
                 WHERE status = 'leased' AND lease_expires_at <= ?2",
                params![&now_iso, now_ts],
            )?;
        }

        // 2. Select due pending jobs (scoped to allowed_topics if set).
        let mut ids = Vec::new();
        {
            if let Some(topics) = allowed_topics {
                let placeholders = (0..topics.len())
                    .map(|i| format!("?{}", i + 3))
                    .collect::<Vec<_>>()
                    .join(", ");
                let sql = format!(
                    "SELECT id FROM outbox_jobs
                     WHERE status = 'pending' AND next_run_at <= ?1 AND topic IN ({placeholders})
                     ORDER BY next_run_at ASC, created_at ASC
                     LIMIT ?2"
                );
                let mut dyn_params: Vec<&dyn rusqlite::ToSql> =
                    Vec::with_capacity(topics.len() + 2);
                dyn_params.push(&now_ts);
                dyn_params.push(&lim);
                for t in topics {
                    dyn_params.push(t);
                }
                let mut stmt = tx.prepare(&sql)?;
                let rows = stmt.query_map(dyn_params.as_slice(), |r| r.get::<_, String>(0))?;
                for item in rows {
                    ids.push(item?);
                }
            } else {
                let mut stmt = tx.prepare(
                    "SELECT id FROM outbox_jobs
                     WHERE status = 'pending' AND next_run_at <= ?1
                     ORDER BY next_run_at ASC, created_at ASC
                     LIMIT ?2",
                )?;
                let rows = stmt.query_map(params![now_ts, lim], |r| r.get::<_, String>(0))?;
                for item in rows {
                    ids.push(item?);
                }
            }
        }

        let mut claimed = Vec::with_capacity(ids.len());
        for id in ids {
            let updated_rows = tx.execute(
                "UPDATE outbox_jobs
                 SET status = 'leased',
                     lease_owner = ?2,
                     lease_expires_at = ?3,
                     lease_epoch = lease_epoch + 1,
                     updated_at = ?4
                 WHERE id = ?1 AND status = 'pending'",
                params![&id, worker_id, expires_at, &now_iso],
            )?;
            if updated_rows == 0 {
                continue;
            }
            let job = tx
                .query_row(
                    "SELECT id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at, lease_epoch, effect_id, command_id
                     FROM outbox_jobs WHERE id = ?1",
                    params![&id],
                    scan_outbox_job,
                )
                .optional()?;
            if let Some(j) = job {
                claimed.push(j);
            }
        }

        tx.commit()?;
        Ok(claimed)
    }

    /// Completes a leased outbox job ONLY if it is still actively leased by `worker_id`
    /// (never completes unleased `pending` jobs — P1-57).
    pub fn complete_outbox_job(&self, job_id: &str, worker_id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "UPDATE outbox_jobs
             SET status = 'done',
                 lease_owner = '',
                 lease_expires_at = 0,
                 updated_at = ?3
             WHERE id = ?1 AND status = 'leased' AND lease_owner = ?2",
            params![job_id, worker_id, now_utc()],
        )?;
        Ok(n > 0)
    }

    /// Lease-epoch fenced completion (P1-57): succeeds ONLY when `status = 'leased'`,
    /// `lease_owner = worker_id`, and `lease_epoch = expected_epoch`.
    pub fn complete_outbox_job_with_epoch(
        &self,
        job_id: &str,
        worker_id: &str,
        lease_epoch: i64,
    ) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "UPDATE outbox_jobs
             SET status = 'done',
                 lease_owner = '',
                 lease_expires_at = 0,
                 updated_at = ?4
             WHERE id = ?1 AND status = 'leased' AND lease_owner = ?2 AND lease_epoch = ?3",
            params![job_id, worker_id, lease_epoch, now_utc()],
        )?;
        Ok(n > 0)
    }

    /// Marks an active lease as `uncertain` when a write side-effect may have occurred
    /// before confirmation; uncertain jobs are NEVER automatically replayed.
    pub fn mark_outbox_job_uncertain(
        &self,
        job_id: &str,
        worker_id: &str,
        lease_epoch: i64,
        effect_id: &str,
        error_msg: &str,
    ) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute(
            "UPDATE outbox_jobs
             SET status = 'uncertain',
                 lease_owner = '',
                 lease_expires_at = 0,
                 effect_id = CASE WHEN ?4 != '' THEN ?4 ELSE effect_id END,
                 last_error = ?5,
                 updated_at = ?6
             WHERE id = ?1 AND status = 'leased' AND lease_owner = ?2 AND lease_epoch = ?3",
            params![job_id, worker_id, lease_epoch, effect_id, error_msg, now_utc()],
        )?;
        Ok(n > 0)
    }

    /// Marks an outbox attempt as failed. Transitions to `dead_letter` once `attempts >= max_attempts`,
    /// otherwise releases the lease and schedules retry with `retry_backoff_secs`.
    /// Fails closed if `worker_id` no longer holds the active lease (P1-57).
    pub fn fail_outbox_job(
        &self,
        job_id: &str,
        worker_id: &str,
        error_msg: &str,
        now_ts: i64,
        retry_backoff_secs: i64,
    ) -> StoreResult<OutboxJob> {
        self.fail_outbox_job_inner(job_id, worker_id, None, error_msg, now_ts, retry_backoff_secs)
    }

    /// Lease-epoch fenced failure transition (P1-57): rejects stale worker/epoch without mutating.
    pub fn fail_outbox_job_with_epoch(
        &self,
        job_id: &str,
        worker_id: &str,
        lease_epoch: i64,
        error_msg: &str,
        now_ts: i64,
        retry_backoff_secs: i64,
    ) -> StoreResult<OutboxJob> {
        self.fail_outbox_job_inner(
            job_id,
            worker_id,
            Some(lease_epoch),
            error_msg,
            now_ts,
            retry_backoff_secs,
        )
    }

    fn fail_outbox_job_inner(
        &self,
        job_id: &str,
        worker_id: &str,
        expected_epoch: Option<i64>,
        error_msg: &str,
        now_ts: i64,
        retry_backoff_secs: i64,
    ) -> StoreResult<OutboxJob> {
        let now_iso = now_utc();
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let (attempts, max_attempts, status, owner, cur_epoch): (i32, i32, String, String, i64) = tx
            .query_row(
                "SELECT attempts, max_attempts, status, lease_owner, lease_epoch FROM outbox_jobs WHERE id = ?1",
                params![job_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?
            .ok_or(StoreError::NotFound)?;

        if status != "leased"
            || owner != worker_id
            || expected_epoch.is_some_and(|ep| ep != cur_epoch)
        {
            return Err(StoreError::Invalid(format!(
                "stale outbox lease for job {job_id}: worker={worker_id} epoch={expected_epoch:?} actual=({status},{owner},{cur_epoch})"
            )));
        }

        let next_attempts = attempts + 1;
        let is_dead = next_attempts >= max_attempts.max(1);
        let updated_rows = if is_dead {
            tx.execute(
                "UPDATE outbox_jobs
                 SET status = 'dead_letter',
                     attempts = ?2,
                     lease_owner = '',
                     lease_expires_at = 0,
                     last_error = ?3,
                     dead_lettered_at = ?4,
                     updated_at = ?4
                 WHERE id = ?1 AND status = 'leased' AND lease_owner = ?5 AND lease_epoch = ?6",
                params![job_id, next_attempts, error_msg, &now_iso, worker_id, cur_epoch],
            )?
        } else {
            let next_run = now_ts + retry_backoff_secs.max(1);
            tx.execute(
                "UPDATE outbox_jobs
                 SET status = 'pending',
                     attempts = ?2,
                     lease_owner = '',
                     lease_expires_at = 0,
                     next_run_at = ?3,
                     last_error = ?4,
                     updated_at = ?5
                 WHERE id = ?1 AND status = 'leased' AND lease_owner = ?6 AND lease_epoch = ?7",
                params![
                    job_id,
                    next_attempts,
                    next_run,
                    error_msg,
                    &now_iso,
                    worker_id,
                    cur_epoch
                ],
            )?
        };
        if updated_rows == 0 {
            return Err(StoreError::Invalid(format!(
                "stale outbox lease for job {job_id}"
            )));
        }

        let updated = tx.query_row(
            "SELECT id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at, lease_epoch, effect_id, command_id
             FROM outbox_jobs WHERE id = ?1",
            params![job_id],
            scan_outbox_job,
        )?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn list_dead_letter_outbox_jobs(&self, limit: i64) -> StoreResult<Vec<OutboxJob>> {
        let lim = limit.clamp(1, 200);
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, topic, payload_json, status, attempts, max_attempts, lease_owner, lease_expires_at, next_run_at, last_error, dead_lettered_at, created_at, updated_at, lease_epoch, effect_id, command_id
             FROM outbox_jobs WHERE status = 'dead_letter' ORDER BY updated_at DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![lim], scan_outbox_job)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn retry_dead_letter_outbox_job(&self, job_id: &str) -> StoreResult<bool> {
        let now_ts = Utc::now().timestamp();
        let conn = self.lock_conn();
        let n = conn.execute(
            "UPDATE outbox_jobs
             SET status = 'pending',
                 attempts = 0,
                 lease_owner = '',
                 lease_expires_at = 0,
                 next_run_at = ?2,
                 dead_lettered_at = '',
                 updated_at = ?3
             WHERE id = ?1 AND status = 'dead_letter'",
            params![job_id, now_ts, now_utc()],
        )?;
        Ok(n > 0)
    }
}

fn scan_scoped_receipt(r: &rusqlite::Row<'_>) -> rusqlite::Result<ScopedCommandReceipt> {
    let target_raw: String = r.get(4)?;
    let res_raw: String = r.get(9)?;
    let auth_epoch_i64: i64 = r.get(6)?;
    Ok(ScopedCommandReceipt {
        subject: r.get(0)?,
        command_id: r.get(1)?,
        command_type: r.get(2)?,
        status: r.get(3)?,
        target: serde_json::from_str(&target_raw).unwrap_or_else(|_| json!({})),
        input_digest: r.get(5)?,
        auth_epoch: auth_epoch_i64.max(0) as u64,
        effect_id: r.get(7)?,
        turn: r.get(8)?,
        result: serde_json::from_str(&res_raw).unwrap_or_else(|_| json!({})),
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
    })
}

fn scan_outbox_job(r: &rusqlite::Row<'_>) -> rusqlite::Result<OutboxJob> {
    let raw: String = r.get(2)?;
    Ok(OutboxJob {
        id: r.get(0)?,
        topic: r.get(1)?,
        payload: serde_json::from_str(&raw).unwrap_or_else(|_| json!({})),
        status: r.get(3)?,
        attempts: r.get(4)?,
        max_attempts: r.get(5)?,
        lease_owner: r.get(6)?,
        lease_expires_at: r.get(7)?,
        next_run_at: r.get(8)?,
        last_error: r.get(9)?,
        dead_lettered_at: r.get(10)?,
        created_at: r.get(11)?,
        updated_at: r.get(12)?,
        lease_epoch: r.get(13)?,
        effect_id: r.get(14)?,
        command_id: r.get(15)?,
    })
}

/// Performs smooth one-time data backfill from legacy `threads` + `kv_meta['workbench.sessions.v1']`
/// into Zone 1 `domain_events`, `domain_snapshots`, and `threads` projection columns.
pub(crate) fn backfill_legacy_threads_into_es(tx: &Transaction<'_>) -> StoreResult<()> {
    let desk_raw: Option<String> = tx
        .query_row(
            "SELECT value FROM kv_meta WHERE key = 'workbench.sessions.v1'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let desk_sessions: serde_json::Map<String, Value> = desk_raw
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .and_then(|v| v.get("sessions").and_then(Value::as_object).cloned())
        .unwrap_or_default();

    let mut rows_data: Vec<(String, String, String, i32)> = Vec::new();
    {
        let mut stmt = tx.prepare("SELECT id, title, status, turn_count FROM threads")?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
        for item in rows {
            rows_data.push(item?);
        }
    }

    let now = now_utc();
    for (tid, thread_title, status, turn_count) in rows_data {
        let stream_id = thread_stream_id(&tid);
        let already: i64 = tx.query_row(
            "SELECT COUNT(1) FROM domain_events WHERE stream_id = ?1",
            params![&stream_id],
            |r| r.get(0),
        )?;
        if already > 0 {
            continue;
        }

        let desk_entry = desk_sessions.get(&tid).and_then(Value::as_object);
        let desk_title = desk_entry
            .and_then(|o| o.get("title"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let effective_title = desk_title.unwrap_or(&thread_title).to_string();
        let title_locked = desk_title.is_some()
            && !crate::decider::is_default_placeholder_title(&effective_title);
        let lifecycle = desk_entry
            .and_then(|o| o.get("state"))
            .and_then(Value::as_str)
            .map(ThreadLifecycle::parse_str)
            .unwrap_or(ThreadLifecycle::Active);
        let removed_at = desk_entry
            .and_then(|o| o.get("removed"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let paused = desk_entry
            .and_then(|o| o.get("paused"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let queue: Vec<QueuedPromptItem> = desk_entry
            .and_then(|o| o.get("queue"))
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();

        let ev = ThreadDomainEvent::ThreadMigrated {
            thread_id: tid.clone(),
            title: effective_title.clone(),
            title_locked,
            lifecycle,
            removed_at,
            queue: queue.clone(),
            paused,
            status: status.clone(),
            turn_count,
            forked_turn: 0,
        };
        let mut agg = ThreadAggregate::default();
        evolve(&mut agg, &ev);

        let payload_str = serde_json::to_string(&ev)?;
        let snap_str = serde_json::to_string(&agg)?;
        tx.execute(
            "INSERT INTO domain_events (stream_id, stream_version, event_type, payload_json, command_id, created_at)
             VALUES (?1, 1, 'thread.migrated', ?2, '', ?3)",
            params![&stream_id, &payload_str, &now],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO domain_snapshots (stream_id, version, state_json, updated_at)
             VALUES (?1, 1, ?2, ?3)",
            params![&stream_id, &snap_str, &now],
        )?;
        project_aggregate_to_threads_tx(tx, &agg, &now)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::Thread;

    #[test]
    fn backup_before_v14_migration_and_smooth_legacy_data_migration() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("legacy.db");

        // Build a genuine pre-v14 legacy SQLite DB (migrations 1..=13) with a thread + desk session in trash.
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
            conn.execute_batch(
                "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
            )
            .unwrap();
            for m in crate::migrations::MIGRATIONS {
                if m.version >= 14 {
                    break;
                }
                conn.execute_batch(m.sql).unwrap();
                conn.execute(
                    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, '2026-01-01T00:00:00Z')",
                    params![m.version, m.name],
                )
                .unwrap();
            }
            conn.execute(
                "INSERT INTO threads (id, worktree_id, repo_id, title, provider, status, turn_count, created_at, updated_at)
                 VALUES ('th_old', 'wt1', 'r1', 'OpenAI Codex · main', 'codex', 'idle', 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
            let legacy_desk = json!({
                "sessions": {
                    "th_old": {
                        "title": "Legacy Custom Title",
                        "state": "trash",
                        "removed": 1700001234,
                        "paused": true,
                        "queue": [{ "id": "q1", "text": "queued follow up", "sending": false }]
                    }
                },
                "retention": 30,
                "jobs": {},
                "power": "auto",
                "version": 5,
                "folders": []
            });
            conn.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES ('workbench.sessions.v1', ?1, '2026-01-01T00:00:00Z')",
                params![legacy_desk.to_string()],
            )
            .unwrap();
        }

        // Open with Store::open -> must create pre-cqrs-es backup file AND smoothly migrate legacy thread into ES + projection!
        let store = Store::open(&db_path).unwrap();
        let backup_meta = store.get_meta("cqrs.last_migration_backup").unwrap();
        assert!(
            std::path::Path::new(&backup_meta).is_file(),
            "expected pre-migration backup file to exist at {backup_meta}"
        );

        let th = store.get_thread("th_old").unwrap();
        assert_eq!(th.title, "Legacy Custom Title");
        assert_eq!(th.lifecycle, "trashed");
        assert!(th.title_locked);
        assert_eq!(th.state_version, 1);

        let agg = store.load_thread_aggregate("th_old").unwrap();
        assert_eq!(agg.lifecycle, ThreadLifecycle::Trashed);
        assert_eq!(agg.removed_at, 1700001234);
        assert!(agg.paused);
        assert_eq!(agg.queue.len(), 1);
        assert_eq!(agg.queue[0].text, "queued follow up");

        // Rebuilding projection from raw domain_events matches identically
        let rebuilt = store.rebuild_thread_projection_from_events("th_old").unwrap();
        assert_eq!(rebuilt, agg);
    }

    #[test]
    fn idempotent_command_receipts_and_outbox_lease_reclaim_dead_letter() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_thread(Thread {
                id: "th_es".into(),
                worktree_id: "wt1".into(),
                repo_id: "r1".into(),
                target_id: "local".into(),
                title: "OpenAI Codex · main".into(),
                provider: "codex".into(),
                status: "idle".into(),
                policy: "auto".into(),
                ..Default::default()
            })
            .unwrap();

        // Execute trash command with explicit command_id
        let out1 = store
            .execute_thread_command(
                "th_es",
                Some("cmd_trash_1"),
                ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Trashed,
                    confirm: true,
                    now_ts: 1000,
                },
            )
            .unwrap();
        assert!(!out1.idempotent_hit);
        assert_eq!(out1.aggregate.lifecycle, ThreadLifecycle::Trashed);

        // Replay same command_id -> idempotent hit, zero duplicate events
        let out2 = store
            .execute_thread_command(
                "th_es",
                Some("cmd_trash_1"),
                ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Trashed,
                    confirm: true,
                    now_ts: 1000,
                },
            )
            .unwrap();
        assert!(out2.idempotent_hit);
        assert!(out2.appended_events.is_empty());

        // Outbox job was atomically created -> claim with worker-A (lease expires at base+10)
        let base = Utc::now().timestamp() + 1;
        let claimed_a = store.claim_outbox_jobs("worker-a", base, 10, 10).unwrap();
        assert_eq!(claimed_a.len(), 1);
        let job_id = claimed_a[0].id.clone();
        assert_eq!(claimed_a[0].topic, "thread.trashed.cleanup");
        assert_eq!(claimed_a[0].lease_owner, "worker-a");

        // Before lease expires (base+5), worker-B gets nothing
        assert!(store.claim_outbox_jobs("worker-b", base + 5, 10, 10).unwrap().is_empty());

        // After lease expires (base+15), worker-B reclaims the expired lease!
        let claimed_b = store.claim_outbox_jobs("worker-b", base + 15, 10, 10).unwrap();
        assert_eq!(claimed_b.len(), 1);
        assert_eq!(claimed_b[0].id, job_id);
        assert_eq!(claimed_b[0].lease_owner, "worker-b");

        // Enqueue a custom 2-attempt job and drive it to dead_letter
        store
            .enqueue_outbox_job("obx_dlq_test", "test.fail", &json!({"x":1}), 2)
            .unwrap();
        let mut t = base + 30;
        for attempt in 1..=2 {
            let jobs = store.claim_outbox_jobs("w1", t, 5, 10).unwrap();
            let target = jobs.iter().find(|j| j.id == "obx_dlq_test").unwrap();
            let updated = store
                .fail_outbox_job(&target.id, "w1", "simulated timeout", t, 5)
                .unwrap();
            assert_eq!(updated.attempts, attempt);
            if attempt == 1 {
                assert_eq!(updated.status, "pending");
                t += 10;
            } else {
                assert_eq!(updated.status, "dead_letter");
                assert!(!updated.dead_lettered_at.is_empty());
            }
        }
        let dlq = store.list_dead_letter_outbox_jobs(20).unwrap();
        assert!(dlq.iter().any(|j| j.id == "obx_dlq_test"));

        // Retry dead-letter brings it back to pending and can be completed
        assert!(store.retry_dead_letter_outbox_job("obx_dlq_test").unwrap());
        let jobs_after = store
            .claim_outbox_jobs("w2", Utc::now().timestamp() + 5, 10, 10)
            .unwrap();
        assert!(jobs_after.iter().any(|j| j.id == "obx_dlq_test"));
        assert!(store.complete_outbox_job("obx_dlq_test", "w2").unwrap());
        assert!(store.list_dead_letter_outbox_jobs(20).unwrap().is_empty());
    }

    #[test]
    fn p1_57_counterexample_stale_worker_cannot_complete_pending_or_fail_reclaimed_lease() {
        let store = Store::open_in_memory().unwrap();
        let base = Utc::now().timestamp() + 10;
        store
            .enqueue_outbox_job("obx_p1_57", "thread.trashed.cleanup", &json!({"threadId": "th1"}), 5)
            .unwrap();

        // 1. Completing a pending job without holding a lease MUST fail (returns false).
        assert!(
            !store.complete_outbox_job("obx_p1_57", "worker-a").unwrap(),
            "P1-57: unleased pending job MUST NOT be completable"
        );

        // 2. Worker A claims lease (epoch 1) -> lease expires -> Worker B reclaims lease (epoch 2).
        let a_jobs = store.claim_outbox_jobs("worker-a", base, 10, 10).unwrap();
        assert_eq!(a_jobs.len(), 1);
        assert_eq!(a_jobs[0].lease_epoch, 1);
        let b_jobs = store.claim_outbox_jobs("worker-b", base + 20, 30, 10).unwrap();
        assert_eq!(b_jobs.len(), 1);
        assert_eq!(b_jobs[0].lease_owner, "worker-b");
        assert_eq!(b_jobs[0].lease_epoch, 2);

        // 3. Stale Worker A's late complete AND late fail MUST NOT mutate Worker B's active lease!
        assert!(
            !store
                .complete_outbox_job_with_epoch("obx_p1_57", "worker-a", a_jobs[0].lease_epoch)
                .unwrap(),
            "P1-57: stale worker A complete with epoch 1 must return false"
        );
        let stale_fail = store.fail_outbox_job_with_epoch(
            "obx_p1_57",
            "worker-a",
            a_jobs[0].lease_epoch,
            "late error",
            base + 21,
            5,
        );
        assert!(
            stale_fail.is_err(),
            "P1-57: stale worker A must be rejected when trying to fail B's active lease"
        );
        let after = store.get_outbox_job("obx_p1_57").unwrap().unwrap();
        assert_eq!(after.status, "leased");
        assert_eq!(after.lease_owner, "worker-b");
        assert_eq!(after.lease_epoch, 2);

        // 4. Worker B with epoch 2 CAN complete cleanly; stale epoch 1 still fails.
        assert!(
            store
                .complete_outbox_job_with_epoch("obx_p1_57", "worker-b", b_jobs[0].lease_epoch)
                .unwrap()
        );
    }

    #[test]
    fn p1_56_topic_whitelist_leaves_unknown_topics_untouched_and_supports_uncertain_state() {
        let store = Store::open_in_memory().unwrap();
        let base = Utc::now().timestamp() + 10;
        store
            .enqueue_outbox_job("obx_known", "thread.trashed.cleanup", &json!({"threadId": "t1"}), 5)
            .unwrap();
        store
            .enqueue_outbox_job("obx_future", "bi.export.v2", &json!({"reportId": "r1"}), 5)
            .unwrap();

        let claimed = store
            .claim_outbox_jobs_for_topics(
                "old-worker",
                &["thread.trashed.cleanup", "thread.purged.cleanup"],
                base,
                30,
                10,
            )
            .unwrap();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].id, "obx_known");

        // Unknown future topic stays untouched in pending state (attempts = 0, lease_epoch = 0).
        let future = store.get_outbox_job("obx_future").unwrap().unwrap();
        assert_eq!(future.status, "pending");
        assert_eq!(future.attempts, 0);
        assert_eq!(future.lease_epoch, 0);

        // Uncertain write transition is fenced by epoch and never auto-reclaimed.
        assert!(
            store
                .mark_outbox_job_uncertain(
                    "obx_known",
                    "old-worker",
                    claimed[0].lease_epoch,
                    "eff_1",
                    "disconnect before ack"
                )
                .unwrap()
        );
        let unc = store.get_outbox_job("obx_known").unwrap().unwrap();
        assert_eq!(unc.status, "uncertain");
        assert_eq!(unc.effect_id, "eff_1");
        assert!(
            store
                .claim_outbox_jobs_for_topics("old-worker", &["thread.trashed.cleanup"], base + 999, 30, 10)
                .unwrap()
                .is_empty(),
            "uncertain outbox jobs must never be automatically replayed"
        );
    }

    #[test]
    fn t01_scoped_command_receipts_enforce_subject_isolation_replay_and_conflict() {
        let store = Store::open_in_memory().unwrap();
        let d1 = canonical_json_digest(&json!({"b": 2, "a": 1}));
        let d1_reordered = canonical_json_digest(&json!({"a": 1, "b": 2}));
        let d2 = canonical_json_digest(&json!({"a": 1, "b": 999}));
        assert_eq!(d1, d1_reordered);
        assert_ne!(d1, d2);

        let r1 = store
            .record_scoped_command_receipt(
                "device:dev-a",
                "cmd-1",
                "thread.prompt",
                "accepted",
                &json!({"threadId": "th_1"}),
                &d1,
                3,
                "",
                Some(1),
                &json!({"turn": 1, "accepted": true}),
            )
            .unwrap();
        assert_eq!(r1, ScopedReceiptAdmission::Fresh);

        // Same subject + same digest -> Replay with original turn = 1.
        let r2 = store
            .check_scoped_command_receipt("device:dev-a", "cmd-1", "thread.prompt", &d1)
            .unwrap();
        match r2 {
            ScopedReceiptAdmission::Replay(rec) => {
                assert_eq!(rec.turn, Some(1));
                assert_eq!(rec.status, "accepted");
            }
            other => panic!("expected Replay, got {other:?}"),
        }

        // Same subject + different digest -> Conflict.
        let r3 = store
            .check_scoped_command_receipt("device:dev-a", "cmd-1", "thread.prompt", &d2)
            .unwrap();
        assert!(matches!(r3, ScopedReceiptAdmission::Conflict(_)));

        // Different subject CANNOT see dev-a's receipt.
        assert!(store
            .lookup_scoped_command_receipt("device:dev-b", "cmd-1")
            .unwrap()
            .is_none());

        // Transition accepted -> completed preserves original turn = 1.
        assert!(store
            .update_scoped_command_receipt_status("device:dev-a", "cmd-1", "completed", None, None)
            .unwrap());
        let updated = store
            .lookup_scoped_command_receipt("device:dev-a", "cmd-1")
            .unwrap()
            .unwrap();
        assert_eq!(updated.status, "completed");
        assert_eq!(updated.turn, Some(1));
    }
}
