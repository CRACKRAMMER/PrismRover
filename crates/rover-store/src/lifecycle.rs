//! A desk action must never separate its receipt, schedule changes and thread
//! mutation. One writer transaction also fences the retention worker.
use crate::{
    now_utc, ScopedReceiptAdmission, Store, StoreError, StoreResult, ThreadAggregate,
    ThreadCommand, ThreadLifecycle,
};
use rusqlite::{params, Transaction};
use serde_json::{json, Value};

pub struct DeskWrite<'a> {
    subject: &'a str,
    command: &'a str,
    thread_id: &'a str,
    expected: Option<i64>,
    digest: String,
}

impl<'a> DeskWrite<'a> {
    pub fn new(
        subject: &'a str,
        command: &'a str,
        thread_id: &'a str,
        expected: Option<i64>,
        payload: &Value,
    ) -> StoreResult<Self> {
        if subject.trim().is_empty() || command.len() > 256 || command.chars().any(char::is_control)
        {
            return Err(StoreError::Invalid("invalid desk request identity".into()));
        }
        let digest = crate::canonical_json_digest(payload);
        Ok(Self {
            subject,
            command,
            thread_id,
            expected,
            digest,
        })
    }

    fn replay(&self, outcome: ScopedReceiptAdmission) -> StoreResult<bool> {
        match outcome {
            ScopedReceiptAdmission::Fresh => Ok(false),
            ScopedReceiptAdmission::Replay(_) => Ok(true),
            ScopedReceiptAdmission::Conflict(_) => Err(StoreError::Invalid(
                "commandId is already bound to a different request".into(),
            )),
        }
    }

    pub fn is_replay(&self, db: &Store) -> StoreResult<bool> {
        if self.command.is_empty() {
            return Ok(false);
        }
        self.replay(db.check_scoped_command_receipt(
            self.subject,
            self.command,
            "desk.edit",
            &self.digest,
        )?)
    }

    pub fn commit(
        &self,
        db: &Store,
        key: &str,
        value: &str,
        command: Option<ThreadCommand>,
    ) -> StoreResult<bool> {
        let mut conn = db.lock_conn();
        let tx = conn.transaction()?;
        if !self.command.is_empty()
            && self.replay(Store::record_receipt_tx(
                &tx,
                self.subject,
                self.command,
                "desk.edit",
                "completed",
                &json!({"threadId":self.thread_id}),
                &self.digest,
                0,
                "",
                None,
                &json!({"ok":true}),
            )?)?
        {
            return Ok(false);
        }
        if let Some(cmd) = command {
            let (version, status, lifecycle): (i64, String, String) = tx.query_row(
                "SELECT state_version,status,lifecycle FROM threads WHERE id=?1",
                [self.thread_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            if self.expected.is_some_and(|v| v != version) {
                return Err(StoreError::Invalid(
                    "session changed, refresh and retry".into(),
                ));
            }
            // Re-evaluate archive deferral at the commit boundary. A turn may
            // have started or settled since the UI opened the menu.
            let cmd = match cmd {
                ThreadCommand::SetLifecycle {
                    target: ThreadLifecycle::Archived | ThreadLifecycle::Archiving,
                    confirm,
                    now_ts,
                } => ThreadCommand::SetLifecycle {
                    target: if status == "working" {
                        ThreadLifecycle::Archiving
                    } else {
                        ThreadLifecycle::Archived
                    },
                    confirm,
                    now_ts,
                },
                other => other,
            };
            if matches!(
                cmd,
                ThreadCommand::Purge { .. }
                    | ThreadCommand::SetLifecycle {
                        target: ThreadLifecycle::Purged,
                        ..
                    }
            ) && lifecycle != "trashed"
            {
                return Err(StoreError::Invalid(
                    "move this session to trash first".into(),
                ));
            }
            if let ThreadCommand::EnqueuePrompt {
                prompt: Some(raw), ..
            } = &cmd
            {
                crate::queue::validate_origin(&tx, &raw["_targetSnapshot"], self.subject)?;
            }
            if let ThreadCommand::ConfirmQueuedTarget { receiver, .. } = &cmd {
                crate::queue::validate_origin(&tx, receiver, self.subject)?;
            }
            Store::execute_thread_command_tx(&tx, self.thread_id, None, cmd)
                .map_err(StoreError::Invalid)?;
        }
        // A retiring scheduler can still hold an in-memory copy of the desk.
        // Its delayed completion must not overwrite the replacement engine's
        // newer pause, edit or timer slot. A stale write rolls back the receipt
        // and any thread mutation in this same transaction.
        let version: i64 = tx.query_row("SELECT json_extract(?1,'$.version')", [value], |row| {
            row.get(0)
        })?;
        if version < 1
            || tx.execute(
                "INSERT INTO kv_meta(key,value,updated_at)
             SELECT ?1,?2,?3 WHERE ?4=1 OR EXISTS(SELECT 1 FROM kv_meta WHERE key=?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
             WHERE coalesce(json_extract(kv_meta.value,'$.version'),0)=?4-1",
                params![key, value, now_utc(), version],
            )? != 1
        {
            return Err(StoreError::Invalid(
                "desk changed. Refresh and retry".into(),
            ));
        }
        tx.commit()?;
        Ok(true)
    }
}

pub(crate) fn ensure_available(
    tx: &Transaction<'_>,
    id: &str,
    cmd: &ThreadCommand,
) -> StoreResult<()> {
    if matches!(cmd,ThreadCommand::EnqueuePrompt{..} | ThreadCommand::RecordTurnStarted{..}) {
        crate::queries::peer::writable(tx,id)?;
    }
    let archive_after = matches!(
        cmd,
        ThreadCommand::SetLifecycle {
            target: ThreadLifecycle::Archiving,
            ..
        }
    );
    if !matches!(
        cmd,
        ThreadCommand::SetLifecycle {
            target: ThreadLifecycle::Archived
                | ThreadLifecycle::Archiving
                | ThreadLifecycle::Trashed
                | ThreadLifecycle::Purged
                | ThreadLifecycle::Removing,
            ..
        } | ThreadCommand::Purge { .. }
    ) {
        return Ok(());
    }
    let busy = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM threads t WHERE id=?1 AND
            (status='blocked' OR (status='working' AND NOT ?2)
             OR EXISTS(SELECT 1 FROM pty_sessions WHERE id=t.pty_session_id AND status='running'))
            UNION ALL SELECT 1 FROM permissions WHERE thread_id=?1 AND status='pending'
            UNION ALL SELECT 1 FROM threads WHERE parent_thread_id=?1 AND role_id LIKE 'consult:%'
              AND status IN ('working','blocked'))",
        params![id, archive_after],
        |r| r.get::<_, bool>(0),
    )?;
    if busy {
        return Err(StoreError::Invalid(
            "finish active work, terminal, questions or approvals first".into(),
        ));
    }
    Ok(())
}

pub(crate) fn retire_thread(tx: &Transaction<'_>, agg: &ThreadAggregate) -> StoreResult<()> {
    // Do not retain the title, queue payloads or user text in the replay log.
    // Erased envelopes preserve cursor and stream version continuity.
    let erased = crate::ThreadDomainEvent::Erased;
    tx.execute(
        "UPDATE domain_events SET payload_json=?1, event_type=?2, command_id=''
        WHERE stream_id=?3 AND stream_version<?4 AND event_type<>'thread.erased'",
        params![
            serde_json::to_string(&erased)?,
            erased.event_type(),
            crate::thread_stream_id(&agg.thread_id),
            agg.version
        ],
    )?;
    for q in [
        "DELETE FROM events WHERE stream = 'thread:' || ?1",
        "DELETE FROM permissions WHERE thread_id = ?1",
        "DELETE FROM checkpoints WHERE thread_id = ?1",
        "DELETE FROM thread_events WHERE thread_id = ?1",
        "DELETE FROM mcp_app_model_context WHERE thread_id = ?1",
        "DELETE FROM vault_fts WHERE source_kind='thread' AND (thread_id=?1 OR ref_id=?1)",
        "DELETE FROM vault_fts_docs WHERE source_kind='thread' AND (thread_id=?1 OR ref_id=?1)",
        "DELETE FROM verification_reports WHERE thread_id=?1",
        "DELETE FROM dag_edges WHERE parent_thread_id=?1 OR child_thread_id=?1",
        "UPDATE automation_triggers SET enabled=0,target_status='requiresBinding' WHERE thread_id=?1",
        "UPDATE command_receipt_ledger SET result_json='{}' WHERE json_extract(target_json,'$.threadId')=?1",
        "DELETE FROM kv_meta WHERE key = 'restored.' || ?1",
        "DELETE FROM kv_meta WHERE key = 'peer.handoff:' || ?1",
        "DELETE FROM threads WHERE id = ?1",
    ] { tx.execute(q,params![&agg.thread_id])?; }
    Ok(())
}

impl Store {
    pub fn expired_sessions(&self, cutoff: i64) -> StoreResult<Vec<(String, i64)>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare(
            "SELECT id,state_version FROM threads WHERE lifecycle='trashed'
            AND removed_at>0 AND removed_at<=?1 ORDER BY removed_at,id",
        )?;
        let rows = stmt.query_map([cutoff], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn purge_expired_session(&self, id: &str, version: i64, cutoff: i64) -> StoreResult<bool> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let still_due = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND lifecycle='trashed'
            AND removed_at>0 AND removed_at<=?2 AND state_version=?3)",
            params![id, cutoff, version],
            |r| r.get::<_, bool>(0),
        )?;
        if !still_due {
            return Ok(false);
        }
        Self::execute_thread_command_tx(&tx, id, None, ThreadCommand::Purge { confirm: true })
            .map_err(StoreError::Invalid)?;
        tx.commit()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_schedule_write_cannot_consume_a_slot_or_issue_a_receipt() {
        let store = Store::open_in_memory().unwrap();
        let claim = DeskWrite::new(
            "clock:desk",
            "timer-1",
            "",
            None,
            &json!({"action":"job.due"}),
        )
        .unwrap();
        let key = "workbench.sessions.v1";
        let before = json!({"version":4,"enabled":true}).to_string();
        let after = json!({"version":5,"running":true}).to_string();
        store.set_meta(key, &before).unwrap();
        store.lock_conn().execute_batch(
            "CREATE TEMP TRIGGER reject_desk BEFORE UPDATE ON kv_meta BEGIN SELECT RAISE(FAIL,'storage unavailable'); END;"
        ).unwrap();
        assert!(claim.commit(&store, key, &after, None).is_err());
        assert!(!claim.is_replay(&store).unwrap());
        assert_eq!(store.get_meta(key).unwrap(), before);
        store
            .lock_conn()
            .execute_batch("DROP TRIGGER reject_desk")
            .unwrap();
        assert!(claim.commit(&store, key, &after, None).unwrap());
        assert!(!claim.commit(&store, key, &after, None).unwrap());
        assert!(claim.is_replay(&store).unwrap());
        let stale =
            DeskWrite::new("local", "edit-2", "", None, &json!({"action":"job.resume"})).unwrap();
        assert!(stale
            .commit(
                &store,
                key,
                &json!({"version":5,"enabled":true}).to_string(),
                None
            )
            .is_err());
        assert!(!stale.is_replay(&store).unwrap());
        assert_eq!(store.get_meta(key).unwrap(), after);
    }
}
