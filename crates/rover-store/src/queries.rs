use crate::{bool_to_i64, now_utc, Store, StoreError, StoreResult};
use chrono::{Duration, SecondsFormat, Utc};
use rover_protocol::{
    Checkpoint, FolderLink, HistoryMessage, PairedDevice, PermissionRequest, PtySession,
    ReferenceMessage, Repository, SharedDirectoryLink, SshTargetConfig, StoredEvent, Thread,
    ThreadEvent, ThreadEventNotification, VerificationCheckOutcome, VerificationReport, Worktree,
    EVENT_THREAD_EVENT,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;

/// Counts for the workbench summary. Listing these resources would also
/// materialize memory bodies, bot prompts and entire trigger configurations.
pub struct WorkbenchCounts {
    pub bots: usize,
    pub triggers: usize,
    pub global_memories: usize,
    pub repo_memories: usize,
}

/// Terminal message and its durable event cursor, read from a single row.
#[derive(Debug, PartialEq)]
pub enum TurnArtifact {
    Reply { event_id: i64, text: String },
    Failed(String),
}

mod chat_history;
mod utility;
pub use utility::UtilityDialogue;
mod imports;
pub(crate) mod peer;
pub use chat_history::{ChatWindow,CompactionGuard};
mod requests;
mod decisions;
pub use decisions::{approval_result, question_result, DecisionCaller, DecisionChange, DecisionIntent, REQUEST_LIFETIME, QuestionReply};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ForkMessage {
    pub turn: i32,
    pub kind: String,
    pub text: String,
}

pub struct PromptReceipt<'a> {
    pub subject: &'a str,
    pub command_id: &'a str,
    pub node_id: &'a str,
    pub input_digest: &'a str,
    pub auth_epoch: u64,
}

impl Store {
    // ========================================================================
    // Event Sourcing (lastEventId Catch-Up)
    // ========================================================================

    pub fn append_event<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
    ) -> StoreResult<StoredEvent> {
        self.append_with_thread(stream, method, payload, None)
    }

    /// The original turn and payload must come from the same row, even after
    /// thousands of events. Replaying a receipt never starts a new turn.
    pub fn accepted_prompt(&self, tid: &str, request_id: &str) -> StoreResult<Option<(i32, Value)>> {
        let row: Option<(i32, String)> = self.lock_conn().query_row(
            "SELECT turn, payload_json FROM thread_events
             WHERE thread_id=?1 AND kind='user_message' AND json_extract(payload_json,'$.requestId')=?2
             ORDER BY event_id, rowid LIMIT 1",
            params![tid, request_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).optional()?;
        row.map(|(turn, payload)| Ok((turn, serde_json::from_str(&payload)?))).transpose()
    }

    pub fn append_with_thread<T: Serialize>(
        &self,
        stream: &str,
        method: &str,
        payload: &T,
        thread: Option<Thread>,
    ) -> StoreResult<StoredEvent> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let event = Self::append_tx(&tx, stream, method, payload, thread)?;
        tx.commit()?;
        Ok(event)
    }

    /// Creation, version 1 and its idempotency result become visible together.
    /// A racing retry sees the original thread even if it proposed a new ID.
    pub fn accept_new_thread(
        &self,
        th: &mut Thread,
        receipt: Option<PromptReceipt<'_>>,
    ) -> StoreResult<crate::ScopedReceiptAdmission> {
        self.accept_new_thread_with_source(th, receipt, None).map(|(outcome,_)|outcome)
    }

    pub fn accept_new_thread_with_source(
        &self,
        th:&mut Thread,
        receipt:Option<PromptReceipt<'_>>,
        source: Option<crate::groups::NewThreadSource<'_>>,
    ) -> StoreResult<(crate::ScopedReceiptAdmission,Option<i64>)> {
        use crate::{ScopedReceiptAdmission, ThreadCommand};
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if th.id.trim().is_empty() || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 UNION ALL
                SELECT 1 FROM domain_events WHERE stream_id=?2)",
            params![th.id, crate::thread_stream_id(&th.id)], |r| r.get::<_, bool>(0),
        )? {
            return Err(StoreError::Invalid("new thread requires a fresh ID".into()));
        }
        upsert_thread_tx(&tx, th.clone())?;
        Self::execute_thread_command_tx(&tx, &th.id, None, ThreadCommand::Create {
            thread_id: th.id.clone(), title: th.title.clone(),
            title_locked: th.title_locked, forked_turn: 0,
        }).map_err(StoreError::Invalid)?;
        let fresh = Self::read_thread(&tx, &th.id)?;
        if let Some(r) = receipt {
            if r.subject.trim().is_empty() || r.command_id.trim().is_empty() {
                return Err(StoreError::Invalid("missing thread receipt identity".into()));
            }
            let outcome = Self::record_receipt_tx(
                &tx, r.subject, r.command_id, "thread.create", "completed",
                &json!({"nodeId":r.node_id, "repoId":th.repo_id, "worktreeId":th.worktree_id, "threadId":th.id}),
                r.input_digest, r.auth_epoch, "", None, &json!({"thread":fresh}),
            )?;
            if !matches!(outcome, ScopedReceiptAdmission::Fresh) {
                // Drop rolls back this attempt, including the domain projection.
                return Ok((outcome,None));
            }
        }
        let group=source.map(|s|crate::groups::from_thread(&tx,&fresh,s)).transpose()?.flatten();
        tx.commit()?;
        *th = fresh;
        Ok((ScopedReceiptAdmission::Fresh,group))
    }

    fn verification_origin_in(conn: &rusqlite::Connection, tid:&str, turn:i32) -> StoreResult<Option<i32>> {
        let root=conn.query_row(
            "SELECT json_extract(payload_json,'$.verificationFor') FROM thread_events
              WHERE thread_id=?1 AND turn=?2 AND kind='user_message'
                AND json_extract(payload_json,'$.mode')='auto_fix'
              ORDER BY event_id DESC LIMIT 1",
            params![tid,turn], |row|row.get::<_,Option<i32>>(0),
        ).optional()?.flatten();
        Ok(root.filter(|&n| n>0 && matches!(turn.checked_sub(n),Some(1..=3))))
    }

    /// Only the host creates verificationFor. A new human turn with another
    /// request or an arbitrary client-supplied mode is never a continuation.
    pub fn verification_origin(&self,tid:&str,turn:i32)->StoreResult<Option<i32>> {
        Self::verification_origin_in(&self.lock_conn(),tid,turn)
    }

    /// The command receipt, domain snapshot, user bubble and replay cursor are
    /// one commit. A failed INSERT must not consume the retry id or start a turn.
    pub fn accept_prompt(
        &self,
        th: &mut Thread,
        notification: &ThreadEventNotification,
        receipt: Option<PromptReceipt<'_>>,
    ) -> StoreResult<(crate::ScopedReceiptAdmission, Option<StoredEvent>)> {
        use crate::{ScopedReceiptAdmission, ThreadCommand};
        let ev = &notification.event;
        if ev.thread_id != th.id || ev.kind != "user_message" || th.turn_count.checked_add(1) != Some(ev.turn) {
            return Err(StoreError::Invalid("invalid prompt envelope".into()));
        }
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if let Some(r) = receipt {
            let admission = Self::record_receipt_tx(
                &tx, r.subject, r.command_id, "thread.prompt", "accepted",
                &json!({"nodeId":r.node_id,"repoId":th.repo_id,"worktreeId":th.worktree_id,"threadId":th.id}),
                r.input_digest, r.auth_epoch, "", Some(ev.turn),
                &json!({"turn":ev.turn,"accepted":true,"threadId":th.id,"commandId":r.command_id}),
            )?;
            if !matches!(admission, ScopedReceiptAdmission::Fresh) {
                return Ok((admission, None));
            }
            crate::queue::accept_claim(&tx,&th.id,&r)?;
        }
        let active = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND lifecycle IN ('','active') AND turn_count=?2
             AND worktree_id=?3 AND provider=?4 AND model=?5 AND profile_id=?6 AND policy=?7
             AND instance_id=?8 AND role_id=?9 AND side_chat_parent_id=?10 AND reasoning_effort=?11)",
            params![th.id, th.turn_count, th.worktree_id, th.provider, th.model, th.profile_id, th.policy,
                th.instance_id, th.role_id, th.side_chat_parent_id, th.reasoning_effort],
            |r| r.get::<_, bool>(0),
        )?;
        if !active {
            return Err(StoreError::Invalid("session is no longer active or changed before admission".into()));
        }
        crate::swarm::runtime::admit(&tx, th, ev.payload.get("swarmCursor"))?;
        let mut next = th.clone();
        if let Some(source) = ev.payload.get("verificationFor") {
            let root = source.as_i64().and_then(|n| i32::try_from(n).ok())
                .ok_or_else(|| StoreError::Invalid("invalid auto-fix origin".into()))?;
            let current = Self::read_thread(&tx, &th.id)?;
            if root <= 0 || ev.payload["mode"] != "auto_fix" || current.status != "working"
                || !matches!(ev.turn.checked_sub(root), Some(1..=3))
                || (th.turn_count != root
                    && Self::verification_origin_in(&tx, &th.id, th.turn_count)? != Some(root))
            {
                return Err(StoreError::Invalid("stale verification continuation".into()));
            }
            // One transaction completes the prior turn, opens its continuation,
            // and stores the user-visible record. The root owns the receipt.
            Self::execute_thread_command_tx(&tx, &th.id, None,
                ThreadCommand::RecordTurnCompleted {
                    turn:th.turn_count, status:"idle".into(), is_plan:false,
                }).map_err(StoreError::Invalid)?;
        } else {
            Self::execute_thread_command_tx(&tx, &th.id, None, ThreadCommand::AutoTitle {
                prompt_text: ev.payload["text"].as_str().unwrap_or_default().to_owned(), proposed_title: None,
            }).map_err(StoreError::Invalid)?;
        }
        let state = Self::execute_thread_command_tx(&tx, &th.id, None,
            ThreadCommand::RecordTurnStarted { turn: ev.turn }).map_err(StoreError::Invalid)?.aggregate;
        if state.lifecycle != crate::ThreadLifecycle::Active {
            return Err(StoreError::Invalid("restore this session before sending".into()));
        }
        if !state.title.is_empty() { next.title = state.title; }
        next.title_locked = state.title_locked;
        next.state_version = state.version;
        next.turn_count = ev.turn;
        next.status = "working".into();
        next.updated_at = ev.timestamp.clone();
        let stored = Self::append_tx(&tx, &format!("thread:{}", th.id), EVENT_THREAD_EVENT,
            notification, Some(next.clone()))?;
        tx.commit()?;
        *th = next;
        Ok((ScopedReceiptAdmission::Fresh, Some(stored)))
    }

    pub(crate) fn append_tx<T: Serialize>(
        tx: &Transaction<'_>,
        stream: &str,
        method: &str,
        payload: &T,
        thread: Option<Thread>,
    ) -> StoreResult<StoredEvent> {
        if stream.starts_with("thread:") && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM domain_events WHERE stream_id=?1 AND event_type='thread.purged')",
            [stream], |r| r.get::<_,bool>(0))? {
            return Err(StoreError::Invalid("session permanently deleted".into()));
        }
        let payload_val = serde_json::to_value(payload)?;
        let raw = serde_json::to_string(&payload_val)?;
        let ts = now_utc();

        if let Some(th) = thread {
            upsert_thread_exec(tx, th)?;
        }
        tx.execute(
            "INSERT INTO events (stream, method, payload, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![stream, method, raw, ts],
        )?;
        let id = tx.last_insert_rowid();

        // Keep replay log and thread projection atomically visible together.
        if method == EVENT_THREAD_EVENT {
            if let Ok(notif) = serde_json::from_value::<ThreadEventNotification>(payload_val.clone())
            {
                let ev = notif.event;
                let ev_payload = serde_json::to_string(&ev.payload)?;
                let ev_ts = if ev.timestamp.is_empty() {
                    ts.clone()
                } else {
                    ev.timestamp
                };
                tx.execute(
                    "INSERT INTO thread_events (id, event_id, thread_id, turn, kind, payload_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![ev.id, id, ev.thread_id, ev.turn, ev.kind, ev_payload, ev_ts],
                )?;
            }
        }

        Ok(StoredEvent {
            event_id: id,
            stream: stream.to_string(),
            method: method.to_string(),
            payload: payload_val,
            created_at: ts,
        })
    }

    pub fn list_events_after(
        &self,
        last_event_id: i64,
        limit: i32,
    ) -> StoreResult<(Vec<StoredEvent>, bool)> {
        let lim = if limit <= 0 || limit > 1000 { 200 } else { limit } as i64;
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT event_id, stream, method, payload, created_at FROM events WHERE event_id > ?1 ORDER BY event_id ASC LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![last_event_id, lim + 1])?;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let payload_str: String = row.get(3)?;
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or(Value::Null);
            events.push(StoredEvent {
                event_id: row.get(0)?,
                stream: row.get(1)?,
                method: row.get(2)?,
                payload,
                created_at: row.get(4)?,
            });
        }
        let has_more = (events.len() as i64) > lim;
        if has_more {
            events.truncate(lim as usize);
        }
        Ok((events, has_more))
    }

    pub fn latest_event_id(&self) -> StoreResult<i64> {
        let conn = self.lock_conn();
        let id: Option<i64> = conn.query_row("SELECT MAX(event_id) FROM events", [], |r| r.get(0))?;
        Ok(id.unwrap_or(0))
    }

    pub fn oldest_event_id(&self) -> StoreResult<i64> {
        let conn = self.lock_conn();
        let id: Option<i64> = conn.query_row("SELECT MIN(event_id) FROM events", [], |r| r.get(0))?;
        Ok(id.unwrap_or(0))
    }

    /// Atomically returns `(oldest_event_id, latest_event_id)` under a single SQLite lock.
    pub fn event_id_bounds(&self) -> StoreResult<(i64, i64)> {
        let conn = self.lock_conn();
        let (min_id, max_id): (Option<i64>, Option<i64>) = conn.query_row(
            "SELECT MIN(event_id), MAX(event_id) FROM events",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok((min_id.unwrap_or(0), max_id.unwrap_or(0)))
    }

    /// Scans durable events strictly after `last_event_id` under a single consistent lock,
    /// filtering rows through `is_visible` while bounding both returned visible events (`limit`)
    /// and total raw rows scanned (`max_scan`).
    ///
    /// Returns `(visible_events, scanned_through, has_more, oldest_event_id, latest_event_id)`.
    pub fn list_events_after_filtered<F>(
        &self,
        last_event_id: i64,
        limit: i32,
        max_scan: i32,
        mut is_visible: F,
    ) -> StoreResult<(Vec<StoredEvent>, i64, bool, i64, i64)>
    where
        F: FnMut(&StoredEvent) -> bool,
    {
        let lim = if limit <= 0 || limit > 1000 { 200 } else { limit } as usize;
        let scan_cap = if max_scan <= 0 {
            lim
        } else {
            max_scan.clamp(1, 2000) as usize
        };
        let conn = self.lock_conn();
        let (min_id, max_id): (Option<i64>, Option<i64>) = conn.query_row(
            "SELECT MIN(event_id), MAX(event_id) FROM events",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let oldest = min_id.unwrap_or(0);
        let latest = max_id.unwrap_or(0);
        let start_cursor = if last_event_id < 0 {
            0
        } else {
            last_event_id.min(latest)
        };

        let mut stmt = conn.prepare(
            "SELECT event_id, stream, method, payload, created_at FROM events WHERE event_id > ?1 ORDER BY event_id ASC LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![start_cursor, (scan_cap as i64) + 1])?;
        let mut events = Vec::new();
        let mut scanned_through = start_cursor;
        let mut bytes = 0usize;
        let mut scanned_count = 0usize;
        let mut has_more = false;

        while let Some(row) = rows.next()? {
            if events.len() >= lim || scanned_count >= scan_cap {
                has_more = true;
                break;
            }
            let payload_str: String = row.get(3)?;
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or(Value::Null);
            let ev = StoredEvent {
                event_id: row.get(0)?,
                stream: row.get(1)?,
                method: row.get(2)?,
                payload,
                created_at: row.get(4)?,
            };
            let visible = is_visible(&ev);
            if visible {
                // Leave the first over-budget visible event for the next
                // page. Never skip it by advancing the raw replay cursor.
                let size = payload_str.len() + ev.stream.len() + ev.method.len() + 128;
                if !events.is_empty() && bytes + size > 2 << 20 {
                    has_more = true;
                    break;
                }
                bytes += size;
            }
            scanned_through = ev.event_id;
            scanned_count += 1;
            if visible {
                events.push(ev);
            }
        }
        Ok((events, scanned_through, has_more, oldest, latest))
    }

    /// Deletes rows from `events` that are BOTH older than `retain_days` AND beyond
    /// the newest `retain_rows` rows.
    pub fn prune_old_events(&self, retain_rows: i64, retain_days: i64) -> StoreResult<usize> {
        let keep_rows = retain_rows.max(0);
        let keep_days = retain_days.max(0);
        let cutoff = (Utc::now() - Duration::days(keep_days))
            .to_rfc3339_opts(SecondsFormat::Nanos, true);

        let conn = self.lock_conn();
        if keep_rows == 0 {
            let deleted = conn.execute("DELETE FROM events WHERE created_at < ?1", params![cutoff])?;
            return Ok(deleted);
        }

        let boundary_id: Option<i64> = conn
            .query_row(
                "SELECT event_id FROM events ORDER BY event_id DESC LIMIT 1 OFFSET ?1",
                params![keep_rows - 1],
                |r| r.get(0),
            )
            .optional()?;
        let Some(cutoff_event_id) = boundary_id else {
            return Ok(0);
        };

        let deleted = conn.execute(
            "DELETE FROM events WHERE event_id < ?1 AND created_at < ?2",
            params![cutoff_event_id, cutoff],
        )?;
        Ok(deleted)
    }

    /// Returns the latest verification report per thread, keeping only threads whose
    /// most recent report failed (`passed = 0`).
    pub fn latest_failed_verifications_by_thread(&self) -> StoreResult<Vec<VerificationReport>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare(
            "SELECT id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at, candidate_revision
             FROM (
               SELECT id, worktree_id, thread_id, turn, passed, auto_fix_round, checks_json, created_at, candidate_revision,
                      ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY created_at DESC, id DESC) AS rn
               FROM verification_reports
             )
             WHERE rn = 1 AND passed = 0
             ORDER BY created_at DESC, id DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let passed: i64 = r.get(4)?;
            let checks: String = r.get(6)?;
            Ok(VerificationReport {
                candidate_revision: r.get(8)?,
                id: r.get(0)?,
                worktree_id: r.get(1)?,
                thread_id: r.get(2)?,
                turn: r.get(3)?,
                passed: passed != 0,
                auto_fix_round: r.get(5)?,
                checks: serde_json::from_str::<Vec<VerificationCheckOutcome>>(&checks)
                    .unwrap_or_default(),
                created_at: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Key-Value Metadata
    // ========================================================================

    pub fn set_meta(&self, key: &str, value: &str) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO kv_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now_utc()],
        )?;
        Ok(())
    }

    /// Commit an entire verified catalog at once, including source pins and
    /// fallback version. A stale UI or a second daemon cannot win by accident.
    pub fn compare_and_set_meta(&self,key:&str,previous:Option<&str>,next:&str)->StoreResult<bool>{
        let conn=self.lock_conn();
        let written=match previous{
            Some(old)=>conn.execute("UPDATE kv_meta SET value=?1,updated_at=?2 WHERE key=?3 AND value=?4",
                params![next,now_utc(),key,old])?,
            None=>conn.execute("INSERT OR IGNORE INTO kv_meta(key,value,updated_at) VALUES(?1,?2,?3)",
                params![key,next,now_utc()])?,
        };
        Ok(written==1)
    }

    pub fn get_meta(&self, key: &str) -> StoreResult<String> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT value FROM kv_meta WHERE key = ?1",
            params![key],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    // ========================================================================
    // Repositories & Worktrees
    // ========================================================================

    pub fn upsert_repository(&self, mut repo: Repository) -> StoreResult<()> {
        if repo.added_at.is_empty() {
            repo.added_at = now_utc();
        }
        if repo.kind.is_empty() {
            repo.kind = "git".to_string();
        }
        if repo.kind == "git" && repo.default_branch.is_empty() {
            repo.default_branch = "main".to_string();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO repositories (id, name, path, default_branch, remote_url, added_at, kind)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               path = excluded.path,
               default_branch = excluded.default_branch,
               remote_url = excluded.remote_url,
               kind = excluded.kind",
            params![
                repo.id,
                repo.name,
                repo.path,
                repo.default_branch,
                repo.remote_url,
                repo.added_at,
                repo.kind
            ],
        )?;
        Ok(())
    }

    pub fn list_repositories(&self) -> StoreResult<Vec<Repository>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, path, default_branch, remote_url, added_at, kind FROM repositories ORDER BY added_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Repository {
                id: r.get(0)?,
                name: r.get(1)?,
                path: r.get(2)?,
                default_branch: r.get(3)?,
                remote_url: r.get(4)?,
                added_at: r.get(5)?,
                kind: r.get(6)?,
                config: None,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn get_repository(&self, id: &str) -> StoreResult<Repository> {
        let conn = self.lock_conn();
        conn.query_row(
            "SELECT id, name, path, default_branch, remote_url, added_at, kind FROM repositories WHERE id = ?1",
            params![id],
            |r| {
                Ok(Repository {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    path: r.get(2)?,
                    default_branch: r.get(3)?,
                    remote_url: r.get(4)?,
                    added_at: r.get(5)?,
                    kind: r.get(6)?,
                    config: None,
                })
            },
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn delete_repository(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM repositories WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    pub fn upsert_worktree(&self, mut wt: Worktree) -> StoreResult<()> {
        if wt.created_at.is_empty() {
            wt.created_at = now_utc();
        }
        if wt.target_id.is_empty() {
            wt.target_id = "local".to_string();
        }
        if wt.status.is_empty() {
            wt.status = "ready".to_string();
        }
        Self::write_worktree(&self.lock_conn(), &wt)
    }

    fn write_worktree(conn: &rusqlite::Connection, wt: &Worktree) -> StoreResult<()> {
        let links_json = if wt.shared_links.is_empty() {
            "[]".to_string()
        } else {
            serde_json::to_string(&wt.shared_links)?
        };
        conn.execute(
            "INSERT INTO worktrees (id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               branch = excluded.branch,
               base_branch = excluded.base_branch,
               path = excluded.path,
               target_id = excluded.target_id,
               is_main = excluded.is_main,
               shared_links_json = excluded.shared_links_json,
               status = excluded.status",
            params![
                wt.id,
                wt.repo_id,
                wt.name,
                wt.branch,
                wt.base_branch,
                wt.path,
                wt.target_id,
                bool_to_i64(wt.is_main),
                links_json,
                wt.status,
                wt.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_worktrees(
        &self,
        repo_id: &str,
        terminal_enabled: bool,
    ) -> StoreResult<Vec<Worktree>> {
        let conn = self.lock_read_conn();
        let mut out = Vec::new();
        if repo_id.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT w.id, w.repo_id, w.name, w.branch, w.base_branch, w.path, w.target_id,
                        w.is_main, w.shared_links_json, w.status, w.created_at, r.kind
                 FROM worktrees w
                 LEFT JOIN repositories r ON r.id = w.repo_id
                 ORDER BY w.is_main DESC, w.created_at ASC",
            )?;
            for row in stmt.query_map([], |r| map_worktree_row(r, terminal_enabled))? {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT w.id, w.repo_id, w.name, w.branch, w.base_branch, w.path, w.target_id,
                        w.is_main, w.shared_links_json, w.status, w.created_at, r.kind
                 FROM worktrees w
                 LEFT JOIN repositories r ON r.id = w.repo_id
                 WHERE w.repo_id = ?1
                 ORDER BY w.is_main DESC, w.created_at ASC",
            )?;
            for row in stmt.query_map(params![repo_id], |r| map_worktree_row(r, terminal_enabled))? {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn get_worktree(&self, id: &str, terminal_enabled: bool) -> StoreResult<Worktree> {
        let conn = self.lock_read_conn();
        conn.query_row(
            "SELECT w.id, w.repo_id, w.name, w.branch, w.base_branch, w.path, w.target_id,
                    w.is_main, w.shared_links_json, w.status, w.created_at, r.kind
             FROM worktrees w
             LEFT JOIN repositories r ON r.id = w.repo_id
             WHERE w.id = ?1",
            params![id],
            |r| map_worktree_row(r, terminal_enabled),
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn count_worktrees(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let count: i64 = conn.query_row("SELECT COUNT(1) FROM worktrees", [], |r| r.get(0))?;
        Ok(count as i32)
    }

    pub fn delete_worktree(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM worktrees WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // SSH Targets
    // ========================================================================

    pub fn upsert_ssh_target(&self, mut t: SshTargetConfig) -> StoreResult<()> {
        if t.port <= 0 {
            t.port = 22;
        }
        if t.source.is_empty() {
            t.source = "manual".to_string();
        }
        if t.remote_bin_path.is_empty() {
            t.remote_bin_path = "~/.prover/bin/proverd".to_string();
        }
        if t.updated_at.is_empty() {
            t.updated_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO ssh_targets (id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               host = excluded.host,
               hostname = excluded.hostname,
               user_name = excluded.user_name,
               port = excluded.port,
               identity_file = excluded.identity_file,
               proxy_jump = excluded.proxy_jump,
               control_master = excluded.control_master,
               auto_bootstrap = excluded.auto_bootstrap,
               remote_bin_path = excluded.remote_bin_path,
               source = excluded.source,
               updated_at = excluded.updated_at",
            params![
                t.id,
                t.name,
                t.host,
                t.hostname,
                t.user,
                t.port,
                t.identity_file,
                t.proxy_jump,
                bool_to_i64(t.control_master),
                bool_to_i64(t.auto_bootstrap),
                t.remote_bin_path,
                t.source,
                t.updated_at
            ],
        )?;
        Ok(())
    }

    pub fn list_ssh_targets(&self) -> StoreResult<Vec<SshTargetConfig>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at
             FROM ssh_targets ORDER BY name ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let cm: i64 = r.get(8)?;
            let ab: i64 = r.get(9)?;
            Ok(SshTargetConfig {
                id: r.get(0)?,
                name: r.get(1)?,
                host: r.get(2)?,
                hostname: r.get(3)?,
                user: r.get(4)?,
                port: r.get(5)?,
                identity_file: r.get(6)?,
                proxy_jump: r.get(7)?,
                control_master: cm != 0,
                auto_bootstrap: ab != 0,
                remote_bin_path: r.get(10)?,
                source: r.get(11)?,
                status: "offline".to_string(),
                updated_at: r.get(12)?,
                ..Default::default()
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn delete_ssh_target(&self, id: &str) -> StoreResult<bool> {
        let conn = self.lock_conn();
        let n = conn.execute("DELETE FROM ssh_targets WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // ========================================================================
    // PTY Sessions
    // ========================================================================

    pub fn save_pty_session(&self, sess: &PtySession) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO pty_sessions (id, worktree_id, target_id, title, shell, cwd, cols, rows, pid, status, exit_code, created_at, exited_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
               title = excluded.title,
               cols = excluded.cols,
               rows = excluded.rows,
               pid = excluded.pid,
               status = excluded.status,
               exit_code = excluded.exit_code,
               exited_at = excluded.exited_at
         WHERE pty_sessions.status != 'exited' OR excluded.status = 'exited'",
            params![
                sess.id,
                sess.worktree_id,
                sess.target_id,
                sess.title,
                sess.shell,
                sess.cwd,
                sess.cols,
                sess.rows,
                sess.pid,
                sess.status,
                sess.exit_code,
                sess.created_at,
                sess.exited_at
            ],
        )?;
        Ok(())
    }

    pub fn mark_orphan_ptys_exited(&self) -> StoreResult<()> {
        let mut db = self.lock_conn();
        let conn = db.transaction()?;
        let now = now_utc();
        // Only called after acquiring the exclusive daemon lock. In-memory
        // waiters die with the old process, so an old decision cannot execute.
        conn.execute(
            "UPDATE permissions SET status='denied', decision='deny', reason='daemon restarted', resolved_at=?1 WHERE status='pending'",
            params![&now],
        )?;
        conn.execute(
            "UPDATE pty_sessions SET status = 'exited', exited_at = ?1 WHERE status = 'running'",
            params![&now],
        )?;
        Self::recover_claims(&conn)?;
        let interrupted = {
            let mut stmt=conn.prepare("SELECT t.id,t.turn_count,t.status FROM threads t
                LEFT JOIN domain_snapshots s ON s.stream_id='thread:'||t.id
                WHERE t.status IN ('working','blocked') OR t.lifecycle='archiving'
                OR (json_valid(s.state_json) AND json_extract(s.state_json,'$.status') IN ('working','blocked'))")?;
            let pending = stmt.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i32>(1)?,r.get::<_,String>(2)?)))?;
            pending.collect::<Result<Vec<_>,_>>()?
        };
        for (id, turn, status) in interrupted {
            let status=if matches!(status.as_str(),"working"|"blocked") {"idle".into()}else{status};
            Self::execute_thread_command_tx(&conn,&id,None,crate::ThreadCommand::RecordTurnCompleted {
                turn,status,is_plan:false,
            }).map_err(StoreError::Invalid)?;
        }
        // Recover threads that were mid-turn or bound to a dead PTY before restart so
        // prompts never route to an orphaned queue and raw_cli never attaches dead PTYs.
        conn.execute(
            "UPDATE threads SET status = 'idle', updated_at = ?1 WHERE status IN ('working', 'blocked')",
            params![&now],
        )?;
        conn.execute(
            "UPDATE threads SET pty_session_id = '', view_mode = 'chat', updated_at = ?1 WHERE pty_session_id != '' OR view_mode = 'raw_cli'",
            params![&now],
        )?;
        conn.commit()?;
        Ok(())
    }

    // ========================================================================
    // Threads, Thread Events, Permissions & Checkpoints
    // ========================================================================

    pub fn upsert_thread(&self, th: Thread) -> StoreResult<()> {
        let conn = self.lock_conn();
        upsert_thread_exec(&conn, th)
    }

    pub fn bot_conversation_ids(&self,id:&str,home:&str)->StoreResult<Vec<String>>{
        let conn=self.lock_read_conn();
        let mut stmt=conn.prepare("SELECT id FROM threads WHERE role_id=?1 OR id=?2")?;
        let rows=stmt.query_map(params![format!("bot:{id}"),home],|row|row.get(0))?;
        Ok(rows.collect::<Result<_,_>>()?)
    }

    /// Do not leave a newly created conversation behind if another caller
    /// bound or edited the bot before this transaction acquired the write lock.
    pub fn bind_new_bot_thread(&self, bot:&rover_protocol::BotConfig, th:Thread)->StoreResult<()> {
        if !bot.thread_id.is_empty() || th.id.is_empty() || th.role_id!=format!("bot:{}",bot.id)
            || th.repo_id!=bot.repo_id {
            return Err(StoreError::Invalid("invalid bot binding".into()));
        }
        let mut conn=self.lock_conn();
        let tx=conn.transaction()?;
        if tx.execute(
            "UPDATE bots SET thread_id=?1,updated_at=?2 WHERE id=?3 AND updated_at=?4 AND thread_id='' AND enabled=1 AND NOT EXISTS (SELECT 1 FROM threads WHERE id=?1)",
            params![th.id,crate::now_utc(),bot.id,bot.updated_at],
        )?!=1 {
            return Err(StoreError::Invalid("bot binding changed".into()));
        }
        upsert_thread_exec(&tx,th.clone())?;
        Self::execute_thread_command_tx(&tx,&th.id,None,crate::ThreadCommand::Create{
            thread_id:th.id.clone(),title:th.title,title_locked:th.title_locked,forked_turn:0
        }).map_err(StoreError::Invalid)?;
        tx.commit()?;
        Ok(())
    }

    /// Patch only the runtime columns. A concurrent archive/rename/queue edit
    /// must never be reverted by a singleton or bot configuration refresh.
    pub fn update_idle_runtime(&self,th:&Thread)->StoreResult<Thread>{
        self.commit_idle_runtime(th, None).map(|(updated,_)|updated)
    }

    /// A failed context boundary must leave the old native binding intact.
    pub fn commit_idle_runtime(&self,th:&Thread,change:Option<ThreadEventNotification>)->StoreResult<(Thread,Option<StoredEvent>)>{
        let mut lock=self.lock_conn();
        let conn=lock.transaction()?;
        peer::writable(&conn,&th.id)?;
        // Native runtimes capture their policy at admission. A parent cannot promise
        // a different ceiling until its dependent runtimes finish. Check in the same
        // transaction as the write, including bot/role configuration refreshes.
        // UNION (not UNION ALL) terminates even for a damaged cyclic parent chain.
        if conn.query_row(
            "WITH RECURSIVE dependents(id) AS (
                SELECT id FROM threads WHERE id=?1 AND policy!=?2
                UNION
                SELECT t.id FROM threads t JOIN dependents d ON t.parent_thread_id=d.id
                WHERE t.role_id GLOB 'delegate:*' OR t.role_id GLOB 'consult:*' OR t.role_id GLOB 'swarm:*'
            )
            SELECT EXISTS (
                SELECT 1 FROM dependents d JOIN threads t ON d.id=t.id
                WHERE d.id!=?1 AND (t.status IN ('working','blocked') OR t.pty_session_id!=''
                  OR EXISTS (SELECT 1 FROM permissions p WHERE p.thread_id=d.id AND p.status='pending'))
            )", params![th.id, th.policy], |r| r.get::<_,bool>(0),
        )? {
            return Err(StoreError::Invalid(
                "Finish or stop active delegated agents before changing access".into()
            ));
        }
        if conn.execute(
            "UPDATE threads SET provider=?1,profile_id=?2,model=?3,policy=?4,
                    codex_thread_id=?5,claude_session_id=?6,instance_id=?7,reasoning_effort=?8,updated_at=?9,
                    role_id=?13,status=?14
             WHERE id=?10 AND state_version=?11 AND turn_count=?12 AND status!='working'
                   AND lifecycle IN ('active','') AND pty_session_id=''",
            params![th.provider,th.profile_id,th.model,th.policy,th.codex_thread_id,th.claude_session_id,
                th.instance_id,th.reasoning_effort,crate::now_utc(),th.id,th.state_version,th.turn_count,th.role_id,th.status],
        )?!=1 {
            return Err(StoreError::Invalid("session changed. Refresh and retry".into()));
        }
        let saved = Self::read_thread(&conn,&th.id)?;
        let event = if let Some(notification)=change {
            let ev=&notification.event;
            if ev.thread_id!=th.id || ev.turn!=th.turn_count || !matches!(ev.kind.as_str(),"context_rebuilt"|"handoff") {
                return Err(StoreError::Invalid("invalid runtime context change".into()));
            }
            Some(Self::append_tx(&conn,&format!("thread:{}",th.id),EVENT_THREAD_EVENT,&notification,None)?)
        } else {None};
        conn.commit()?;
        Ok((saved,event))
    }

    /// A read may discover a stale PTY or an orphaned turn. Never write back
    /// a stale whole Thread here: another client can already be on a newer turn.
    pub fn repair_thread_runtime(
        &self, previous: &Thread, clear_pty: bool, clear_working: bool,
    ) -> StoreResult<Thread> {
        let mut lock = self.lock_conn();
        let conn = lock.transaction()?;
        let changed = conn.execute(
            "UPDATE threads SET
                pty_session_id=CASE WHEN ?1 THEN '' ELSE pty_session_id END,
                view_mode=CASE WHEN ?1 AND view_mode='raw_cli' THEN 'chat' ELSE view_mode END,
                status=CASE WHEN ?2 AND status='working' THEN 'idle' ELSE status END,
                updated_at=?3
             WHERE id=?4 AND turn_count=?5 AND status=?6 AND pty_session_id=?7
               AND view_mode=?8 AND updated_at=?9 AND state_version=?10",
            params![clear_pty,clear_working,now_utc(),previous.id,previous.turn_count,previous.status,
                previous.pty_session_id,previous.view_mode,previous.updated_at,previous.state_version],
        )?;
        let th=Self::read_thread(&conn,&previous.id)?;
        if changed==1 && clear_working && previous.status=="working" {
            crate::swarm::runtime::settle(&conn,&th)?;
        }
        conn.commit()?;
        Ok(th)
    }

    /// Update the runtime projection and the lifecycle aggregate together.
    /// A late callback is never allowed to finish a later turn.
    pub fn finish_thread_turn(&self, th: Thread, is_plan: bool) -> StoreResult<Thread> {
        let mut conn=self.lock_conn();
        let tx=conn.transaction()?;
        let current=Self::read_thread(&tx,&th.id)?;
        if current.turn_count!=th.turn_count || matches!(th.status.as_str(), "working" | "") {
            return Err(StoreError::Invalid("stale turn completion".into()));
        }
        let id=th.id.clone();
        crate::swarm::runtime::settle(&tx,&th)?;
        let cmd=crate::ThreadCommand::RecordTurnCompleted {
            turn:th.turn_count, status:th.status.clone(), is_plan,
        };
        upsert_thread_exec(&tx,th)?;
        Self::execute_thread_command_tx(&tx,&id,None,cmd).map_err(StoreError::Invalid)?;
        let th=Self::read_thread(&tx,&id)?;
        tx.commit()?;
        Ok(th)
    }

    /// Independent revision: progress events must not invalidate a sidebar edit,
    /// and a delayed runtime upsert must never undo another device's mark.
    pub fn set_thread_done(
        &self,
        id: &str,
        done: bool,
        expected: i64,
    ) -> StoreResult<(rover_protocol::ThreadMark, Option<StoredEvent>)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        peer::writable(&tx, id)?;
        let current = Self::read_thread(&tx, id)?;
        if id == "rover_main"
            || rover_protocol::delegation_role_for(&current.role_id, &current.parent_thread_id)
            || !matches!(current.lifecycle.as_str(), "" | "active")
        {
            return Err(StoreError::Invalid("session is not active".into()));
        }
        if current.done_revision != expected || !(0..9_007_199_254_740_991).contains(&expected) {
            return Err(StoreError::Invalid("session mark changed".into()));
        }
        let mut mark = rover_protocol::ThreadMark {
            thread_id: id.to_owned(),
            marked_done: done,
            done_revision: expected,
        };
        if current.marked_done == done {
            return Ok((mark, None));
        }
        if tx.execute(
            "UPDATE threads SET marked_done=?2, done_revision=done_revision+1 WHERE id=?1 AND done_revision=?3",
            params![id, done, expected],
        )? != 1 {
            return Err(StoreError::Invalid("session mark changed".into()));
        }
        mark.done_revision += 1;
        let event = Self::append_tx(
            &tx,
            &format!("thread:{id}"),
            rover_protocol::EVENT_THREAD_MARK_CHANGED,
            &mark,
            None,
        )?;
        tx.commit()?;
        Ok((mark, Some(event)))
    }

    pub fn get_thread(&self, id: &str) -> StoreResult<Thread> {
        Self::read_thread(&self.lock_conn(), id)
    }

    fn read_thread(conn: &rusqlite::Connection, id: &str) -> StoreResult<Thread> {
        conn.query_row(
            &format!("{THREAD_COLUMNS} FROM threads WHERE id = ?1"),
            params![id],
            scan_thread,
        )
        .optional()?
        .ok_or(StoreError::NotFound)
    }

    pub fn list_threads(&self, worktree_id: &str, repo_id: &str) -> StoreResult<Vec<Thread>> {
        let conn = self.lock_conn();
        let mut query = format!("{THREAD_COLUMNS} FROM threads");
        let mut clauses = Vec::new();
        let mut bind_vals: Vec<String> = Vec::new();
        if !worktree_id.is_empty() {
            clauses.push(format!("worktree_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(worktree_id.to_string());
        }
        if !repo_id.is_empty() {
            clauses.push(format!("repo_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(repo_id.to_string());
        }
        if !clauses.is_empty() {
            query.push_str(" WHERE ");
            query.push_str(&clauses.join(" AND "));
        }
        query.push_str(" ORDER BY updated_at DESC");

        let mut stmt = conn.prepare(&query)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), scan_thread)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn workbench_counts(&self) -> StoreResult<WorkbenchCounts> {
        let db = self.lock_read_conn();
        Ok(db.query_row(
            "SELECT (SELECT COUNT(*) FROM bots),
                    (SELECT COUNT(*) FROM automation_triggers),
                    (SELECT COUNT(*) FROM global_memories),
                    (SELECT COUNT(*) FROM repo_memories)",
            [],
            |row| Ok(WorkbenchCounts {
                bots: row.get(0)?,
                triggers: row.get(1)?,
                global_memories: row.get(2)?,
                repo_memories: row.get(3)?,
            }),
        )?)
    }

    /// Counts for the global assistant. Exclude archived and trashed
    /// conversations without materializing session metadata or bot prompts.
    pub fn rover_chat_counts(&self) -> StoreResult<(i64, i64, i64)> {
        Ok(self.lock_read_conn().query_row(
            "SELECT COUNT(*), COUNT(*) FILTER (WHERE status='blocked'), (SELECT COUNT(*) FROM bots)
             FROM threads WHERE lifecycle IN ('','active') AND id != 'rover_main'",
            [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?)
    }

    pub fn count_threads_by_status(&self) -> StoreResult<(i32, i32)> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare("SELECT status, COUNT(1) FROM threads GROUP BY status")?;
        let mut rows = stmt.query([])?;
        let mut active = 0i32;
        let mut blocked = 0i32;
        while let Some(row) = rows.next()? {
            let status: String = row.get(0)?;
            let cnt: i64 = row.get(1)?;
            match status.as_str() {
                "working" => active += cnt as i32,
                "blocked" => blocked += cnt as i32,
                _ => {}
            }
        }
        Ok((active, blocked))
    }

    pub fn append_thread_event(&self, mut ev: ThreadEvent) -> StoreResult<()> {
        if ev.timestamp.is_empty() {
            ev.timestamp = now_utc();
        }
        let payload_str = if ev.payload.is_null() {
            "{}".to_string()
        } else {
            serde_json::to_string(&ev.payload)?
        };
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO thread_events (id, event_id, thread_id, turn, kind, payload_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                ev.id,
                ev.event_id,
                ev.thread_id,
                ev.turn,
                ev.kind,
                payload_str,
                ev.timestamp
            ],
        )?;
        Ok(())
    }

    pub fn list_thread_events(
        &self,
        thread_id: &str,
        after_event_id: i64,
        limit: i32,
    ) -> StoreResult<Vec<ThreadEvent>> {
        self.read_thread_page(thread_id, after_event_id, limit, usize::MAX)
            .map(|(events, _)| events)
    }

    /// RPC history pages target 512 KiB, with room for one large event.
    /// Internal history consumers retain their explicit row-count contract.
    pub fn thread_event_page(
        &self,
        thread_id: &str,
        after_event_id: i64,
        limit: i32,
    ) -> StoreResult<(Vec<ThreadEvent>, bool)> {
        self.read_thread_page(thread_id, after_event_id, limit, 512 << 10)
    }

    fn read_thread_page(
        &self,
        thread_id: &str,
        after_event_id: i64,
        limit: i32,
        target: usize,
    ) -> StoreResult<(Vec<ThreadEvent>, bool)> {
        let lim = if limit <= 0 || limit > 1000 { 200 } else { limit } as i64;
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, event_id, thread_id, turn, kind, payload_json, created_at
             FROM thread_events
             WHERE thread_id = ?1 AND event_id > ?2
             ORDER BY event_id ASC, rowid ASC
             LIMIT ?3",
        )?;
        let mut rows = stmt.query(params![thread_id, after_event_id, lim + 1])?;
        let mut out = Vec::new();
        let mut bytes = 0usize;
        while let Some(row) = rows.next()? {
            if out.len() == lim as usize {
                return Ok((out, true));
            }
            let payload_str: String = row.get(5)?;
            bytes += payload_str.len() + thread_id.len() + 256;
            if !out.is_empty() && bytes > target {
                return Ok((out, true));
            }
            let payload: Value = serde_json::from_str(&payload_str).unwrap_or_else(|_| json!({}));
            out.push(ThreadEvent {
                id: row.get(0)?,
                event_id: row.get(1)?,
                thread_id: row.get(2)?,
                turn: row.get(3)?,
                kind: row.get(4)?,
                payload,
                timestamp: row.get(6)?,
            });
        }
        Ok((out, false))
    }

    /// Only the latest submitted review in this exact conversation. Pending
    /// UI drafts, other attachments and the rest of the transcript stay private.
    pub fn latest_diff_comments(&self, thread_id: &str) -> StoreResult<Vec<Value>> {
        let conn = self.lock_conn();
        let latest: Option<(i32, String)> = conn.query_row(
            "SELECT turn, json_extract(payload_json,'$.attachments') FROM thread_events
             WHERE thread_id=?1 AND kind='user_message'
             AND EXISTS (SELECT 1 FROM json_each(payload_json,'$.attachments') a
                WHERE a.type='object' AND json_extract(a.value,'$.type')='diff_comment')
             ORDER BY event_id DESC, rowid DESC LIMIT 1",
            [thread_id], |r| Ok((r.get(0)?, r.get(1)?))
        ).optional()?;
        drop(conn);
        let Some((turn, raw)) = latest else { return Ok(Vec::new()) };
        let items: Vec<Value> = serde_json::from_str(&raw)?;
        Ok(items.into_iter().filter(|item|item["type"]=="diff_comment").take(30)
            .map(|item|json!({
                "turn":turn, "label":item["label"], "path":item["path"],
                "lineStart":item["lineStart"], "lineEnd":item["lineEnd"],
                "snippet":item["snippet"], "comment":item["content"],
            })).collect())
    }

    pub fn recent_conversation(&self, thread_id: &str) -> StoreResult<Vec<ThreadEvent>> {
        self.conversation_window(thread_id, 12)
    }

    /// Select the newest dialogue rather than the first page of the event log.
    /// Tool traffic must never displace the latest user messages. An informational
    /// context_rebuilt notice without a summary is not a compaction boundary.
    pub fn conversation_window(&self, thread_id: &str, limit: i32) -> StoreResult<Vec<ThreadEvent>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, event_id, turn, kind, payload_json, created_at FROM thread_events
             WHERE thread_id = ?1 AND (kind IN ('user_message', 'assistant_message', 'handoff')
               OR (kind IN ('context_compacted', 'context_rebuilt')
               AND json_valid(payload_json) AND json_type(payload_json,'$.summaryMarkdown') = 'text'
               AND length(trim(json_extract(payload_json, '$.summaryMarkdown'),char(9,10,13,32))) > 0))
             ORDER BY event_id DESC, rowid DESC LIMIT ?2",
        )?;
        let mut rows = stmt.query(params![thread_id, limit.clamp(1, 1000)])?;
        let mut out = Vec::new();
        while let Some(row) = rows.next()? {
            let kind: String = row.get(3)?;
            let boundary = matches!(kind.as_str(), "context_compacted" | "context_rebuilt");
            out.push(ThreadEvent {
                id: row.get(0)?,
                event_id: row.get(1)?,
                thread_id: thread_id.to_string(),
                turn: row.get(2)?,
                kind,
                timestamp: row.get(5)?,
                payload: serde_json::from_str(&row.get::<_, String>(4)?)?,
            });
            if boundary {
                break;
            }
        }
        out.reverse();
        Ok(out)
    }

    pub fn assistant_message_through(&self, tid: &str, turn: i32) -> StoreResult<Option<String>> {
        Ok(self.lock_conn().query_row(
            "SELECT id FROM thread_events
             WHERE thread_id=?1 AND turn > 0 AND turn <= ?2 AND kind='assistant_message'
               AND length(trim(json_extract(payload_json, '$.text'), char(9,10,13,32))) > 0
             ORDER BY event_id DESC, rowid DESC LIMIT 1",
            params![tid, turn],
            |r| r.get(0),
        ).optional()?)
    }

    /// Read completion evidence for exactly the dispatched turn. A later turn
    /// cannot turn a failed automation into a successful one.
    pub fn turn_outcome(&self, tid: &str, turn: i32) -> StoreResult<(bool, Option<String>)> {
        let (text, error) = self.turn_reply(tid, turn)?;
        Ok((text.is_some(), error))
    }

    pub fn turn_reply(&self, tid: &str, turn: i32) -> StoreResult<(Option<String>, Option<String>)> {
        Ok(match self.turn_artifact(tid, turn)? {
            Some(TurnArtifact::Reply { text, .. }) => (Some(text), None),
            Some(TurnArtifact::Failed(message)) => (None, Some(message)),
            None => (None, None),
        })
    }

    /// Return the newest assistant message or the turn's error from one snapshot.
    /// Context compaction, tool traffic and later turns must not change this result.
    pub fn turn_artifact(&self, tid: &str, turn: i32) -> StoreResult<Option<TurnArtifact>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT kind, payload_json, event_id FROM thread_events
             WHERE thread_id = ?1 AND turn = ?2 AND kind IN ('assistant_message','error')
             ORDER BY kind='error' DESC, event_id DESC, rowid DESC LIMIT 1",
        )?;
        let mut rows = stmt.query(params![tid, turn])?;
        let Some(row) = rows.next()? else { return Ok(None) };
        let payload: Value = serde_json::from_str(&row.get::<_, String>(1)?)?;
        if row.get::<_, String>(0)? == "error" {
            let msg = payload["message"].as_str().filter(|s| !s.trim().is_empty())
                .unwrap_or("agent turn failed");
            Ok(Some(TurnArtifact::Failed(msg.to_owned())))
        } else {
            let event_id = row.get(2)?;
            Ok(payload["text"].as_str().map(|s| TurnArtifact::Reply {
                event_id,
                text: s.to_owned(),
            }))
        }
    }

    pub fn mark_waiting(&self, id:&str, turn:i32)->StoreResult<Thread> {
        let conn=self.lock_conn();
        if conn.execute("UPDATE threads SET status='blocked',updated_at=?1 WHERE id=?2 AND turn_count=?3
                AND lifecycle IN ('','active','archiving')",params![now_utc(),id,turn])? != 1 {
            return Err(StoreError::Invalid("request belongs to an inactive session".into()));
        }
        Self::read_thread(&conn,id)
    }

    pub fn upsert_permission(&self, p: PermissionRequest) -> StoreResult<()> {
        Self::write_permission(&self.lock_conn(),p)
    }

    fn write_permission(conn:&rusqlite::Connection,mut p: PermissionRequest) -> StoreResult<()> {
        if p.created_at.is_empty() {
            p.created_at = now_utc();
        }
        if p.status.is_empty() {
            p.status = "pending".to_string();
        }
        if !p.thread_id.is_empty() && conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND lifecycle NOT IN ('','active','archiving')
               UNION ALL SELECT 1 FROM domain_events WHERE stream_id='thread:'||?1 AND event_type='thread.purged')",
            params![p.thread_id],|r|r.get::<_,bool>(0))? {
            return Err(StoreError::Invalid("approval belongs to an inactive session".into()));
        }
        conn.execute(
            "INSERT INTO permissions (id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at, single_use, risk_level)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
             ON CONFLICT(id) DO UPDATE SET
               status = excluded.status,
               decision = excluded.decision,
               reason = excluded.reason,
               resolved_at = excluded.resolved_at",
            params![
                p.id,
                p.thread_id,
                p.worktree_id,
                p.node_id,
                p.action_kind,
                p.title,
                p.description,
                p.command,
                p.file_path,
                p.diff_preview,
                p.tool_name,
                p.source,
                p.status,
                p.decision,
                p.reason,
                p.created_at,
                p.resolved_at,
                p.single,
                p.risk_level
            ],
        )?;
        Ok(())
    }

    /// A permissions block is not evidence that the provider rate limited
    /// this thread. Inspect only the latest error of the current turn.
    pub fn quota_blocked_threads(&self) -> StoreResult<std::collections::HashSet<String>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare(
            "SELECT t.id FROM threads t WHERE t.status='blocked'
             AND t.lifecycle IN ('','active')
             AND (SELECT CASE WHEN json_valid(e.payload_json) THEN json_type(e.payload_json,'$.quotaExhausted') END
                  FROM thread_events e WHERE e.thread_id=t.id AND e.turn=t.turn_count AND e.kind='error'
                  ORDER BY e.event_id DESC,e.rowid DESC LIMIT 1)='true'",
        )?;
        let items=stmt.query_map([],|r|r.get(0))?;
        Ok(items.collect::<Result<_,_>>()?)
    }

    pub fn list_permissions(
        &self,
        thread_id: &str,
        status: &str,
    ) -> StoreResult<Vec<PermissionRequest>> {
        let conn = self.lock_conn();
        let mut query = String::from(
            "SELECT id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at, single_use, risk_level FROM permissions",
        );
        let mut clauses = Vec::new();
        let mut bind_vals: Vec<String> = Vec::new();
        if !thread_id.is_empty() {
            clauses.push(format!("thread_id = ?{}", bind_vals.len() + 1));
            bind_vals.push(thread_id.to_string());
        }
        if status == "resolved" {
            // The RPC filter includes both outcomes plus legacy records.
            clauses.push("status IN ('approved', 'denied', 'allowed', 'resolved')".into());
        } else if !status.is_empty() && status != "all" {
            clauses.push(format!("status = ?{}", bind_vals.len() + 1));
            bind_vals.push(status.to_string());
        }
        if !clauses.is_empty() {
            query.push_str(" WHERE ");
            query.push_str(&clauses.join(" AND "));
        }
        query.push_str(" ORDER BY created_at ASC");

        let mut stmt = conn.prepare(&query)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(bind_vals.iter()), |r| {
            Ok(PermissionRequest {
                single: r.get(17)?,
                id: r.get(0)?,
                thread_id: r.get(1)?,
                worktree_id: r.get(2)?,
                node_id: r.get(3)?,
                action_kind: r.get(4)?,
                title: r.get(5)?,
                description: r.get(6)?,
                command: r.get(7)?,
                file_path: r.get(8)?,
                diff_preview: r.get(9)?,
                tool_name: r.get(10)?,
                source: r.get(11)?,
                status: r.get(12)?,
                decision: r.get(13)?,
                reason: r.get(14)?,
                risk_level: r.get(18)?,
                created_at: r.get(15)?,
                resolved_at: r.get(16)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn count_pending_permissions(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let count: i64 = conn.query_row(
            "SELECT COUNT(1) FROM permissions WHERE status = 'pending'",
            [],
            |r| r.get(0),
        )?;
        Ok(count as i32)
    }

    pub fn save_checkpoint(&self, mut cp: Checkpoint) -> StoreResult<()> {
        if cp.created_at.is_empty() {
            cp.created_at = now_utc();
        }
        let conn = self.lock_conn();
        conn.execute(
            "INSERT INTO checkpoints (id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
             ON CONFLICT(id) DO UPDATE SET
               commit_sha = excluded.commit_sha,
               summary = excluded.summary,
               files_changed = excluded.files_changed,
               additions = excluded.additions,
               deletions = excluded.deletions",
            params![
                cp.id,
                cp.thread_id,
                cp.worktree_id,
                cp.turn,
                cp.git_ref,
                cp.commit_sha,
                cp.summary,
                cp.files_changed,
                cp.additions,
                cp.deletions,
                cp.created_at
            ],
        )?;
        Ok(())
    }

    pub fn list_checkpoints(&self, thread_id: &str) -> StoreResult<Vec<Checkpoint>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at
             FROM checkpoints WHERE thread_id = ?1 ORDER BY turn ASC",
        )?;
        let rows = stmt.query_map(params![thread_id], scan_checkpoint)?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Paired Devices & Remote Listener Port
    // ========================================================================

    /// The event writer rechecks the authenticated peer on every delivery.
    /// Use a point lookup, not a table scan over unrelated pairing records.
    pub fn paired_device(&self, id: &str) -> StoreResult<Option<PairedDevice>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, name, digest, fingerprint, access FROM paired_devices WHERE id=?1",
        )?;
        Ok(stmt.query_row([id], |row| Ok(PairedDevice {
            id: row.get(0)?,
            name: row.get(1)?,
            digest: row.get(2)?,
            fingerprint: row.get(3)?,
            access: row.get(4)?,
        })).optional()?)
    }

    pub fn devices(&self) -> StoreResult<Vec<PairedDevice>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT id, name, digest, fingerprint, access FROM paired_devices ORDER BY id",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PairedDevice {
                id: r.get(0)?,
                name: r.get(1)?,
                digest: r.get(2)?,
                fingerprint: r.get(3)?,
                access: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    /// Role edits cannot create devices or reinsert a record after concurrent revocation.
    pub fn change_device_access(&self, id: &str, access: &str) -> StoreResult<bool> {
        self.change_device_access_if(id, access, None)
    }

    /// Apply a decision to the role the user actually reviewed. Older clients
    /// can omit expected, but an explicit stale value never alters a pairing.
    pub fn change_device_access_if(
        &self,
        id: &str,
        access: &str,
        expected: Option<&str>,
    ) -> StoreResult<bool> {
        if id.trim().is_empty() {
            return Ok(false);
        }
        let conn = self.lock_conn();
        let changed = match access {
            "revoke" => conn.execute(
                "DELETE FROM paired_devices WHERE id=?1 AND (?2 IS NULL OR access=?2)",
                params![id, expected],
            )?,
            "control" | "view" => conn.execute(
                "UPDATE paired_devices SET access=?2 WHERE id=?1 AND (?3 IS NULL OR access=?3)",
                params![id, access, expected],
            )?,
            _ => return Ok(false),
        };
        Ok(changed == 1)
    }

    /// A reconnect may recover its own pending device, never create a second
    /// request for a known key, alter a decision, or take over a QR pairing.
    pub fn request_ssh_device(&self, id: &str, digest: &str) -> StoreResult<Option<(String,String)>> {
        let conn = self.lock_conn();
        let mut rows = conn.prepare("SELECT id,access FROM paired_devices WHERE digest=?1 LIMIT 2")?;
        let matches = rows.query_map([digest], |row| Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if !matches.is_empty() {
            return Ok(match matches.as_slice(){
                [d] if d.0.starts_with("ssh_") && matches!(d.1.as_str(), "pending"|"view"|"control") => Some(d.clone()),
                _ => None,
            });
        }
        let created = conn.execute(
            "INSERT INTO paired_devices (id,name,digest,fingerprint,access)
             SELECT ?1,'SSH',?2,'','pending' WHERE
             (SELECT COUNT(*) FROM paired_devices WHERE name='SSH' AND access='pending') < 16
             ON CONFLICT DO NOTHING",
            params![id,digest],
        )?;
        Ok((created==1).then(||(id.to_string(),"pending".to_string())))
    }

    pub fn save_device(&self, d: &PairedDevice) -> StoreResult<()> {
        let conn = self.lock_conn();
        if d.access == "revoke" {
            conn.execute("DELETE FROM paired_devices WHERE id = ?1", params![d.id])?;
            return Ok(());
        }
        conn.execute(
            "INSERT INTO paired_devices (id, name, digest, fingerprint, access) VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(id) DO UPDATE SET access = excluded.access",
            params![d.id, d.name, d.digest, d.fingerprint, d.access],
        )?;
        Ok(())
    }

    pub fn remote_port(&self) -> StoreResult<i32> {
        let conn = self.lock_conn();
        let port: Option<i32> = conn
            .query_row("SELECT port FROM remote_listener LIMIT 1", [], |r| r.get(0))
            .optional()?;
        Ok(port.unwrap_or(0))
    }

    pub fn remember_remote_port(&self, port: i32) -> StoreResult<()> {
        let conn = self.lock_conn();
        conn.execute(
            "INSERT OR IGNORE INTO remote_listener (port) VALUES (?1)",
            params![port],
        )?;
        Ok(())
    }

    // ========================================================================
    // SaveDesk & Reference Messages
    // ========================================================================

    pub fn reference_messages(
        &self,
        thread_id: &str,
        before_event_id: i64,
        single_event_id: &str,
    ) -> StoreResult<Vec<ReferenceMessage>> {
        if !single_event_id.is_empty() {
            return self.selected_reference_messages(thread_id, &[single_event_id.to_string()]);
        }
        self.query_reference_messages(thread_id, before_event_id, None)
    }

    pub fn selected_reference_messages(
        &self,
        thread_id: &str,
        ids: &[String],
    ) -> StoreResult<Vec<ReferenceMessage>> {
        if ids.is_empty() || ids.len() > 30 {
            return Err(StoreError::Invalid(
                "invalid conversation selection".to_string(),
            ));
        }
        let encoded = serde_json::to_string(ids)?;
        self.query_reference_messages(thread_id, 0, Some(&encoded))
    }

    fn query_reference_messages(
        &self,
        thread_id: &str,
        before_event_id: i64,
        ids_json: Option<&str>,
    ) -> StoreResult<Vec<ReferenceMessage>> {
        let conn = self.lock_conn();
        let mut q = String::from(
            "SELECT id, event_id, turn, kind, json_extract(payload_json, '$.text') FROM thread_events
             WHERE thread_id = ?1 AND kind IN ('user_message', 'assistant_message')
             AND json_type(payload_json, '$.text') = 'text'
             AND length(trim(json_extract(payload_json, '$.text'))) > 0",
        );
        let mut args: Vec<rusqlite::types::Value> = vec![thread_id.to_string().into()];
        if before_event_id != 0 {
            q.push_str(&format!(" AND event_id < ?{}", args.len() + 1));
            args.push(before_event_id.into());
        }
        if let Some(ids) = ids_json {
            q.push_str(&format!(
                " AND id IN (SELECT value FROM json_each(?{}))",
                args.len() + 1
            ));
            args.push(ids.to_string().into());
        }
        q.push_str(" ORDER BY event_id DESC LIMIT 30");

        let mut stmt = conn.prepare(&q)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args), |r| {
            Ok(ReferenceMessage {
                id: r.get(0)?,
                event_id: r.get(1)?,
                turn: r.get(2)?,
                kind: r.get(3)?,
                text: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    // ========================================================================
    // Folder Links (v8)
    // ========================================================================

    pub fn change_folder(&self, link: &FolderLink, remove: bool) -> StoreResult<()> {
        let conn = self.lock_conn();
        if remove {
            conn.execute(
                "DELETE FROM folder_links WHERE repo_id = ?1 AND ifnull(thread_id, '') = ?2 AND target_id = ?3",
                params![link.repo_id, link.thread_id, link.target_id],
            )?;
            return Ok(());
        }
        let n = conn.execute(
            "INSERT OR IGNORE INTO folder_links(repo_id, thread_id, target_id)
             SELECT ?1, nullif(?2, ''), id FROM worktrees WHERE id = ?3 AND repo_id <> ?4
             AND (?5 = '' OR EXISTS(SELECT 1 FROM threads WHERE id = ?6 AND repo_id = ?7))
             AND NOT EXISTS(SELECT 1 FROM folder_links WHERE repo_id = ?8 AND target_id = ?9 AND thread_id IS NULL)",
            params![
                link.repo_id,
                link.thread_id,
                link.target_id,
                link.repo_id,
                link.thread_id,
                link.thread_id,
                link.repo_id,
                link.repo_id,
                link.target_id
            ],
        )?;
        if n == 0 {
            return Err(StoreError::Invalid(
                "invalid or duplicate folder link".to_string(),
            ));
        }
        Ok(())
    }

    pub fn folder_links(&self, repo_id: &str) -> StoreResult<Vec<FolderLink>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT repo_id, ifnull(thread_id, ''), target_id FROM folder_links WHERE ?1 = '' OR repo_id = ?2 ORDER BY rowid",
        )?;
        let rows = stmt.query_map(params![repo_id, repo_id], |r| {
            Ok(FolderLink {
                repo_id: r.get(0)?,
                thread_id: r.get(1)?,
                target_id: r.get(2)?,
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn thread_folders(&self, thread_id: &str) -> StoreResult<Vec<String>> {
        let paths: Vec<String> = {
            let conn = self.lock_conn();
            let mut stmt = conn.prepare(
                "SELECT w.path FROM threads t
                 JOIN folder_links l ON l.repo_id = t.repo_id
                 JOIN worktrees w ON w.id = l.target_id
                 WHERE t.id = ?1 AND (l.thread_id IS NULL OR l.thread_id = t.id)
                 GROUP BY w.path ORDER BY min(l.rowid)",
            )?;
            let rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
            let mut list = Vec::new();
            for item in rows {
                list.push(item?);
            }
            list
        };
        let mut valid = Vec::new();
        for p in paths {
            let path = Path::new(&p);
            if path.is_absolute() {
                if let Ok(real) = std::fs::canonicalize(path) {
                    if real == path && real.is_dir() {
                        valid.push(real.to_string_lossy().into_owned());
                    }
                }
            }
        }
        Ok(valid)
    }

    // ========================================================================
    // Fork & Import Conversations
    // ========================================================================

    pub fn fork_conversation(
        &self,
        child: &mut Thread,
        parent_thread_id: &str,
        message_event_id: &str,
    ) -> StoreResult<()> {
        self.fork_at(child, parent_thread_id, Some(message_event_id))
    }

    /// The copied messages, side link, title, DAG and version 1 must commit together.
    /// A parent with no visible assistant message has zero inherited turns.
    pub fn fork_at(
        &self,
        child: &mut Thread,
        parent_thread_id: &str,
        anchor: Option<&str>,
    ) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if child.id.trim().is_empty() || tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 UNION ALL
                    SELECT 1 FROM domain_events WHERE stream_id=?2)",
            params![child.id, crate::thread_stream_id(&child.id)], |r| r.get::<_, bool>(0)
        )? {
            return Err(StoreError::Invalid("fork requires a fresh thread id".into()));
        }
        let parent = Self::read_thread(&tx, parent_thread_id)?;
        if parent.worktree_id != child.worktree_id || parent.repo_id != child.repo_id
            || matches!(parent.lifecycle.as_str(),"removing"|"trashed")
            || (!child.side_chat_parent_id.is_empty() && child.side_chat_parent_id != parent_thread_id)
            || (anchor.is_none() && child.side_chat_parent_id.is_empty()) {
            return Err(StoreError::Invalid("invalid fork parent".into()));
        }
        let message_event_id = anchor.unwrap_or_default();
        let (end_rowid, turn_count): (i64, i32) = if anchor.is_some() { tx
            .query_row(
                "SELECT e.rowid, e.turn FROM thread_events e JOIN threads t ON t.id = e.thread_id
                 WHERE e.thread_id = ?1 AND e.id = ?2 AND t.worktree_id = ?3 AND e.kind = 'assistant_message'
                 AND e.turn > 0 AND length(trim(json_extract(e.payload_json, '$.text'))) > 0",
                params![parent_thread_id, message_event_id, child.worktree_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(StoreError::NotFound)?
        } else { (0, 0) };

        child.turn_count = turn_count;
        child.forked_turn = turn_count;
        child.parent_thread_id = parent_thread_id.to_string();
        if child.side_chat_parent_id.is_empty() && !child.title_locked {
            child.title = format!("↳ {} · {}", child.turn_count, child.title);
        }
        upsert_thread_tx(&tx, child.clone())?;
        Self::execute_thread_command_tx(&tx, &child.id, None, crate::ThreadCommand::Create {
            thread_id: child.id.clone(),
            title: child.title.clone(),
            title_locked: child.title_locked,
            forked_turn: child.forked_turn,
        }).map_err(StoreError::Invalid)?;

        tx.execute(
            "INSERT INTO thread_events(id, event_id, thread_id, turn, kind, payload_json, created_at)
             SELECT 'evt_' || lower(hex(randomblob(12))), event_id, ?1, turn, kind,
               CASE WHEN id = ?2 THEN json_set(payload_json, '$.forkedFrom', ?3) ELSE payload_json END,
               created_at
             FROM thread_events
             WHERE thread_id = ?4 AND rowid <= ?5 AND turn <= ?6 AND kind IN ('user_message', 'assistant_message')
             ORDER BY event_id, rowid",
            params![
                child.id,
                message_event_id,
                parent_thread_id,
                parent_thread_id,
                end_rowid,
                child.turn_count
            ],
        )?;

        tx.execute(
            "INSERT OR IGNORE INTO dag_edges(id, parent_thread_id, parent_turn, child_thread_id, checkpoint_id, label, created_at)
             VALUES ('dag_' || lower(hex(randomblob(8))), ?1, ?2, ?3, '', ?4, ?5)",
            params![
                parent_thread_id,
                child.turn_count,
                child.id,
                child.title,
                now_utc()
            ],
        )?;

        let fresh = Self::read_thread(&tx, &child.id)?;
        tx.commit()?;
        *child = fresh;
        Ok(())
    }

    /// Promotion is monotonic. Runtime upserts must never restore a removed link.
    pub fn promote_side_chat(&self, id: &str) -> StoreResult<Thread> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let current = Self::read_thread(&tx, id)?;
        if current.side_chat_parent_id.is_empty() {
            return Ok(current);
        }
        if !matches!(current.lifecycle.as_str(), ""|"active") {
            return Err(StoreError::Invalid("restore this side chat before promoting it".into()));
        }
        tx.execute(
            "UPDATE threads SET side_chat_parent_id='', updated_at=?1 WHERE id=?2",
            params![now_utc(),id],
        )?;
        if !current.title_locked {
            if let Some(title) = current.title.strip_prefix("Side Chat · ") {
                Self::execute_thread_command_tx(&tx, id, None, crate::ThreadCommand::Rename {
                    title:format!("↳ {title}"),manual:false,
                }).map_err(StoreError::Invalid)?;
            }
        }
        let promoted = Self::read_thread(&tx,id)?;
        tx.commit()?;
        Ok(promoted)
    }

    pub fn fork_messages(&self, thread_id: &str) -> StoreResult<Vec<ForkMessage>> {
        let conn = self.lock_conn();
        let mut stmt = conn.prepare(
            "SELECT turn, kind, substr(json_extract(payload_json, '$.text'), 1, 32000)
             FROM thread_events
             WHERE thread_id = ?1 AND kind IN ('user_message', 'assistant_message')
             ORDER BY event_id DESC, rowid DESC LIMIT 128",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| {
            Ok(ForkMessage {
                turn: r.get(0)?,
                kind: r.get(1)?,
                text: r.get::<_, Option<String>>(2)?.unwrap_or_default(),
            })
        })?;
        let mut out = Vec::new();
        for item in rows {
            out.push(item?);
        }
        Ok(out)
    }

    pub fn import_conversation(
        &self,
        child: &mut Thread,
        items: &[HistoryMessage],
    ) -> StoreResult<()> {
        self.import_messages(child, items, false)
    }

    /// A local CLI transcript can end with an unanswered user question.
    /// Preserve that actual event without fabricating an assistant reply.
    pub fn import_cli_conversation(&self, child:&mut Thread, items:&[HistoryMessage]) -> StoreResult<()> {
        if child.adopted_source.is_empty() || !matches!(child.provider.as_str(), "codex" | "claude_code") {
            return Err(StoreError::Invalid("expected a CLI transcript".into()));
        }
        self.import_messages(child, items, true)
    }

    fn import_messages(&self, child:&mut Thread, items:&[HistoryMessage], allow_unanswered:bool) -> StoreResult<()> {
        if items.is_empty()
            || items.len() > 256
            || items[0].role != "user"
            || (!allow_unanswered && items[items.len() - 1].role != "assistant")
        {
            return Err(StoreError::Invalid(
                "expected a completed conversation of up to 256 messages".to_string(),
            ));
        }
        let mut total_size = 0usize;
        let mut turns = 0i32;
        for m in items {
            total_size += m.text.len();
            if total_size > 512 * 1024
                || m.text.trim().is_empty()
                || (m.role != "user" && m.role != "assistant")
            {
                return Err(StoreError::Invalid(
                    "invalid conversation text or more than 512 KiB".to_string(),
                ));
            }
            if m.role == "user" {
                turns += 1;
            }
        }
        if child.created_at.is_empty() {
            child.created_at = now_utc();
        }
        child.turn_count = turns;

        let mut entries = Vec::with_capacity(items.len());
        let mut turn = 0i32;
        for (i, m) in items.iter().enumerate() {
            if m.role == "user" {
                turn += 1;
            }
            let mut payload = json!({
                "text": m.text,
                "imported": true,
            });
            if i == items.len() - 1 {
                payload["forkedFrom"] = json!("import");
            }
            entries.push(ThreadEvent {
                id: String::new(),
                event_id: 0,
                thread_id: String::new(),
                turn,
                kind: format!("{}_message", m.role),
                timestamp: String::new(),
                payload,
            });
        }
        self.import_history(child,entries)
    }
}

fn map_worktree_row(r: &rusqlite::Row<'_>, terminal_enabled: bool) -> rusqlite::Result<Worktree> {
    let is_main_int: i64 = r.get(7)?;
    let links_json: String = r.get(8)?;
    let mut kind: String = r.get::<_, Option<String>>(11)?.unwrap_or_default();
    let is_main = is_main_int != 0;
    if kind == "git" && !is_main {
        kind = "worktree".to_string();
    }
    let shared_links: Vec<SharedDirectoryLink> =
        serde_json::from_str(&links_json).unwrap_or_default();
    let mut wt = Worktree {
        capabilities: Vec::new(),
        kind,
        id: r.get(0)?,
        repo_id: r.get(1)?,
        name: r.get(2)?,
        branch: r.get(3)?,
        base_branch: r.get(4)?,
        path: r.get(5)?,
        target_id: r.get(6)?,
        is_main,
        shared_links,
        status: r.get(9)?,
        ahead: 0,
        behind: 0,
        additions: 0,
        deletions: 0,
        created_at: r.get(10)?,
    };
    let mut caps = vec![
        "files".to_string(),
        "chat".to_string(),
        "context".to_string(),
    ];
    if terminal_enabled {
        caps.push("terminal".to_string());
    }
    if wt.git_enabled() {
        caps.push("git".to_string());
        caps.push("checkpoint".to_string());
        caps.push("worktree".to_string());
    }
    wt.capabilities = caps;
    Ok(wt)
}

fn upsert_thread_exec(conn: &rusqlite::Connection, mut th: Thread) -> StoreResult<()> {
    let now = now_utc();
    if th.created_at.is_empty() {
        th.created_at = now.clone();
    }
    if th.updated_at.is_empty() {
        th.updated_at = now;
    }
    // A stale async runtime callback may outlive a permanent deletion. Never
    // recreate a purged thread from that callback.
    if conn.query_row("SELECT EXISTS(SELECT 1 FROM domain_events WHERE stream_id=?1 AND event_type='thread.purged')",
        params![crate::thread_stream_id(&th.id)], |r| r.get::<_, bool>(0))? {
        return Err(StoreError::Invalid("thread has been permanently deleted".into()));
    }
    let lifecycle = if th.lifecycle.is_empty() {
        "active".to_string()
    } else {
        th.lifecycle.clone()
    };
    conn.execute(
        "INSERT INTO threads (id, worktree_id, repo_id, target_id, parent_thread_id, title, provider, role_id, profile_id, instance_id, side_chat_parent_id, adopted_source, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, claude_session_id, turn_count, additions, deletions, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, lifecycle, title_locked, state_version, forked_turn, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33)
         ON CONFLICT(id) DO UPDATE SET
           parent_thread_id = excluded.parent_thread_id,
           title = CASE WHEN threads.state_version > excluded.state_version OR (threads.title_locked != 0 AND excluded.title_locked = 0) THEN threads.title ELSE excluded.title END,
           provider = excluded.provider,
           role_id = excluded.role_id,
           profile_id = excluded.profile_id,
           instance_id = excluded.instance_id,
           adopted_source = excluded.adopted_source,
           model = excluded.model,
           reasoning_effort = excluded.reasoning_effort,
           status = excluded.status,
           view_mode = excluded.view_mode,
           policy = excluded.policy,
           pty_session_id = excluded.pty_session_id,
           codex_thread_id = excluded.codex_thread_id,
           claude_session_id = excluded.claude_session_id,
           turn_count = excluded.turn_count,
           additions = excluded.additions,
           deletions = excluded.deletions,
           input_tokens = excluded.input_tokens,
           cached_input_tokens = excluded.cached_input_tokens,
           output_tokens = excluded.output_tokens,
           estimated_cost_usd = excluded.estimated_cost_usd,
           lifecycle = CASE WHEN ?34 != '' AND excluded.state_version >= threads.state_version THEN excluded.lifecycle ELSE threads.lifecycle END,
           title_locked = CASE WHEN excluded.title_locked != 0 THEN 1 ELSE threads.title_locked END,
           state_version = MAX(threads.state_version, excluded.state_version),
           forked_turn = CASE WHEN excluded.forked_turn > 0 THEN excluded.forked_turn ELSE threads.forked_turn END,
           updated_at = excluded.updated_at",
        params![
            th.id,
            th.worktree_id,
            th.repo_id,
            th.target_id,
            th.parent_thread_id,
            th.title,
            th.provider,
            th.role_id,
            th.profile_id,
            th.instance_id,
            th.side_chat_parent_id,
            th.adopted_source,
            th.model,
            th.reasoning_effort,
            th.status,
            th.view_mode,
            th.policy,
            th.pty_session_id,
            th.codex_thread_id,
            th.claude_session_id,
            th.turn_count,
            th.additions,
            th.deletions,
            th.input_tokens,
            th.cached_input_tokens,
            th.output_tokens,
            th.estimated_cost_usd,
            lifecycle,
            bool_to_i64(th.title_locked),
            th.state_version,
            th.forked_turn,
            th.created_at,
            th.updated_at,
            th.lifecycle
        ],
    )?;
    Ok(())
}

fn upsert_thread_tx(tx: &Transaction<'_>, th: Thread) -> StoreResult<()> {
    upsert_thread_exec(tx, th)
}

pub(crate) const THREAD_COLUMNS: &str = "SELECT id, worktree_id, repo_id, target_id, parent_thread_id, title, provider, role_id, profile_id, instance_id, side_chat_parent_id, adopted_source, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, claude_session_id, turn_count, additions, deletions, input_tokens, cached_input_tokens, output_tokens, estimated_cost_usd, lifecycle, title_locked, state_version, forked_turn, created_at, updated_at, marked_done, done_revision";

pub(crate) fn scan_checkpoint(r: &rusqlite::Row<'_>) -> rusqlite::Result<Checkpoint> {
    Ok(Checkpoint {
        id: r.get(0)?,
        thread_id: r.get(1)?,
        worktree_id: r.get(2)?,
        turn: r.get(3)?,
        git_ref: r.get(4)?,
        commit_sha: r.get(5)?,
        summary: r.get(6)?,
        files_changed: r.get(7)?,
        additions: r.get(8)?,
        deletions: r.get(9)?,
        created_at: r.get(10)?,
    })
}

pub(crate) fn scan_thread(r: &rusqlite::Row<'_>) -> rusqlite::Result<Thread> {
    let title_locked: i64 = r.get(28)?;
    Ok(Thread {
        id: r.get(0)?,
        worktree_id: r.get(1)?,
        repo_id: r.get(2)?,
        target_id: r.get(3)?,
        parent_thread_id: r.get(4)?,
        title: r.get(5)?,
        provider: r.get(6)?,
        role_id: r.get(7)?,
        profile_id: r.get(8)?,
        instance_id: r.get(9)?,
        side_chat_parent_id: r.get(10)?,
        adopted_source: r.get(11)?,
        model: r.get(12)?,
        reasoning_effort: r.get(13)?,
        status: r.get(14)?,
        view_mode: r.get(15)?,
        policy: r.get(16)?,
        pty_session_id: r.get(17)?,
        codex_thread_id: r.get(18)?,
        claude_session_id: r.get(19)?,
        turn_count: r.get(20)?,
        additions: r.get(21)?,
        deletions: r.get(22)?,
        input_tokens: r.get(23)?,
        cached_input_tokens: r.get(24)?,
        output_tokens: r.get(25)?,
        estimated_cost_usd: r.get(26)?,
        lifecycle: r.get(27)?,
        title_locked: title_locked != 0,
        state_version: r.get(29)?,
        forked_turn: r.get(30)?,
        created_at: r.get(31)?,
        updated_at: r.get(32)?,
        marked_done: r.get(33)?,
        done_revision: r.get(34)?,
    })
}

#[cfg(test)]
mod replay_filter_tests {
    use super::*;

    #[test]
    fn done_marker_is_atomic_replayable_and_independent_of_agent_writes() {
        let db = Store::open_in_memory().unwrap();
        let agent = Thread {
            id: "running".into(),
            title: "Chat".into(),
            status: "running".into(),
            state_version: 4,
            ..Default::default()
        };
        db.upsert_thread(agent.clone()).unwrap();
        let before = db.get_thread("running").unwrap();
        db.lock_conn().execute_batch(
            "CREATE TRIGGER lost_write BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'full'); END;"
        ).unwrap();
        assert!(db.set_thread_done("running", true, 0).is_err());
        assert_eq!(db.get_thread("running").unwrap(), before);
        db.lock_conn().execute_batch("DROP TRIGGER lost_write").unwrap();
        let (mark, event) = db.set_thread_done("running", true, 0).unwrap();
        assert_eq!(mark.done_revision, 1);
        assert_eq!(db.get_thread("running").unwrap(), Thread {
            marked_done: true, done_revision: 1, ..before
        });
        assert!(db.set_thread_done("running", true, 1).unwrap().1.is_none());
        db.upsert_thread(Thread { status: "idle".into(), ..agent }).unwrap();
        assert!(db.get_thread("running").unwrap().marked_done);
        assert!(db.set_thread_done("running", false, 0).is_err());
        let (rows, ..) = db.list_events_after_filtered(0, 50, 50, |_| true).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].method, rover_protocol::EVENT_THREAD_MARK_CHANGED);
        assert_eq!(rows[0].event_id, event.unwrap().event_id);
        assert_eq!(rows[0].payload, json!(mark));
        db.set_thread_done("running", false, 1).unwrap();
        assert_eq!(db.get_thread("running").unwrap().done_revision, 2);
        db.lock_conn().execute("UPDATE threads SET lifecycle='archived'", []).unwrap();
        assert!(db.set_thread_done("running", true, 2).is_err());
    }

    #[test]
    fn thread_create_and_receipt_are_atomic_on_failure_and_concurrent_replay() {
        use crate::ScopedReceiptAdmission;
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let receipt = || Some(PromptReceipt { subject:"device:a", command_id:"same", node_id:"node",
            input_digest:"identical", auth_epoch:1 });
        store.lock_conn().execute_batch("CREATE TRIGGER interrupted BEFORE INSERT ON command_receipt_ledger
            BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END;").unwrap();
        let mut th = Thread { id:"attempt".into(), title:"sample".into(), ..Default::default() };
        assert!(store.accept_new_thread(&mut th, receipt()).is_err());
        assert!(store.list_threads("", "").unwrap().is_empty());
        assert_eq!(store.load_thread_aggregate(&th.id).unwrap().version, 0);
        store.lock_conn().execute_batch("DROP TRIGGER interrupted;").unwrap();

        let barrier = std::sync::Barrier::new(6);
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..6).map(|i| {
                let store = store.clone();
                let gate = &barrier;
                let mut candidate = th.clone();
                candidate.id = format!("th_{i}");
                scope.spawn(move || {
                    gate.wait();
                    store.accept_new_thread(&mut candidate, receipt()).unwrap()
                })
            }).collect();
            let outcomes: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
            let rows = store.list_threads("", "").unwrap();
            assert_eq!(rows.len(),1);
            assert_eq!(rows[0].state_version,1);
            assert_eq!(outcomes.iter().filter(|o| matches!(o, ScopedReceiptAdmission::Fresh)).count(),1);
            for replay in outcomes {
                if let ScopedReceiptAdmission::Replay(rec) = replay {
                    assert_eq!(rec.result["thread"],json!(rows[0]));
                } else { assert_eq!(replay,ScopedReceiptAdmission::Fresh); }
            }
        });
    }

    #[test]
    fn restart_denies_orphans_and_preserves_single_use_and_resolved_decisions() {
        let store = Store::open_in_memory().unwrap();
        for (id, status) in [("p1", "pending"), ("p2", "allowed")] {
            store.upsert_permission(PermissionRequest {
                id: id.into(), thread_id: "t".into(), status: status.into(),
                single:true, risk_level:"high".into(), ..Default::default()
            }).unwrap();
        }
        let pending = store.list_permissions("t","pending").unwrap();
        let closed = store.list_permissions("t", "resolved").unwrap();
        assert_eq!(closed.len(), 1);
        assert_eq!(closed[0].id, "p2");
        assert_eq!(pending.len(),1);
        assert!(pending[0].single);
        assert_eq!(pending[0].risk_level,"high");
        for _ in 0..2 {
            store.mark_orphan_ptys_exited().unwrap();
            assert_eq!(store.count_pending_permissions().unwrap(),0);
            assert_eq!(store.list_permissions("t","denied").unwrap()[0].decision,"deny");
            assert_eq!(store.list_permissions("t", "resolved").unwrap().len(), 2);
            assert_eq!(store.list_permissions("t","allowed").unwrap()[0].id,"p2");
        }
    }

    #[test]
    fn short_history_pages_allow_a_single_large_event_and_never_truncate_internal_history() {
        let store = Store::open_in_memory().unwrap();
        let mut thread = Thread { id: "pages".into(), ..Default::default() };
        let messages = [
            HistoryMessage{role:"user".into(),text:"\\".repeat(300_000)},
            HistoryMessage{role:"assistant".into(),text:"tail".into()},
        ];
        store.import_conversation(&mut thread,&messages).unwrap();
        let (head,more)=store.thread_event_page("pages",0,1000).unwrap();
        assert_eq!(head.len(),1);
        assert!(more);
        let (tail,more)=store.thread_event_page("pages",head[0].event_id,1).unwrap();
        assert!(!more);
        assert_eq!(tail[0].payload["text"],"tail");
        assert_eq!(store.list_thread_events("pages",0,1000).unwrap().len(),2);
    }

    #[test]
    fn byte_limited_replay_skips_only_filtered_rows() {
        let store = Store::open_in_memory().unwrap();
        let text = "a".repeat(1100 * 1024);
        let one = store.append_event("public", "thread.event", &json!({"text":text})).unwrap();
        let hidden = store.append_event("private:owner", "thread.event", &json!({"seq":2})).unwrap();
        let three = store.append_event("public", "thread.event", &json!({"text":text})).unwrap();
        let page = |cursor| store.list_events_after_filtered(cursor, 500, 500, |e|e.stream=="public").unwrap();
        let (first, cursor, more, ..) = page(0);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].event_id, one.event_id);
        assert_eq!(cursor, hidden.event_id);
        assert!(more);
        let (next, passed, more, ..) = page(cursor);
        assert_eq!(next.len(),1);
        assert_eq!(passed, three.event_id);
        assert!(!more);
    }

    #[test]
    fn filtered_replay_advances_scanned_through_past_private_events_and_reports_bounds() {
        let store = Store::open(":memory:").unwrap();
        let e1 = store
            .append_event("public", "thread.event", &json!({"seq": 1}))
            .unwrap();
        let e2 = store
            .append_event("private:owner", "thread.event", &json!({"seq": 2, "secret": "top"}))
            .unwrap();
        let e3 = store
            .append_event("public", "thread.event", &json!({"seq": 3}))
            .unwrap();
        let e4 = store
            .append_event("private:owner", "thread.event", &json!({"seq": 4, "secret": "tail"}))
            .unwrap();

        assert_eq!(store.oldest_event_id().unwrap(), e1.event_id);
        assert_eq!(store.event_id_bounds().unwrap(), (e1.event_id, e4.event_id));

        // Restricted consumer skips private stream events, still gets scanned_through == e4.event_id.
        let (visible, scanned_through, has_more, oldest, latest) = store
            .list_events_after_filtered(0, 500, 500, |ev| !ev.stream.starts_with("private:"))
            .unwrap();
        let ids: Vec<i64> = visible.iter().map(|e| e.event_id).collect();
        assert_eq!(ids, vec![e1.event_id, e3.event_id]);
        assert_eq!(scanned_through, e4.event_id);
        assert!(!has_more);
        assert_eq!(oldest, e1.event_id);
        assert_eq!(latest, e4.event_id);

        // Pagination over an all-private scan window still advances scanned_through without stalling.
        let (p1, scan1, more1, _, _) = store
            .list_events_after_filtered(e1.event_id, 500, 1, |ev| !ev.stream.starts_with("private:"))
            .unwrap();
        assert!(p1.is_empty());
        assert_eq!(scan1, e2.event_id);
        assert!(more1);

        let (p2, scan2, more2, _, _) = store
            .list_events_after_filtered(scan1, 500, 10, |ev| !ev.stream.starts_with("private:"))
            .unwrap();
        assert_eq!(p2.iter().map(|e| e.event_id).collect::<Vec<_>>(), vec![e3.event_id]);
        assert_eq!(scan2, e4.event_id);
        assert!(!more2);
    }

    #[test]
    fn filtered_replay_preserves_oldest_event_id_after_pruning() {
        let store = Store::open(":memory:").unwrap();
        for i in 0..10 {
            store
                .append_event("public", "thread.event", &json!({"i": i}))
                .unwrap();
        }
        // Backdate first 5 rows so prune_old_events removes them cleanly.
        {
            let conn = store.lock_conn();
            conn.execute(
                "UPDATE events SET created_at = '2020-01-01T00:00:00Z' WHERE event_id <= 5",
                [],
            )
            .unwrap();
        }
        let pruned = store.prune_old_events(5, 1).unwrap();
        assert_eq!(pruned, 5);
        assert_eq!(store.event_id_bounds().unwrap(), (6, 10));
        let (visible, scanned_through, has_more, oldest, latest) = store
            .list_events_after_filtered(2, 500, 500, |_| true)
            .unwrap();
        assert_eq!(oldest, 6);
        assert_eq!(latest, 10);
        assert_eq!(scanned_through, 10);
        assert!(!has_more);
        assert_eq!(visible.len(), 5);
        assert_eq!(visible[0].event_id, 6);
    }
}
