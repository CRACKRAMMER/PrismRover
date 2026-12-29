//! Authorization and crash boundaries for delayed sends. The queue identity
//! belongs to the initiating subject. It never changes on background dispatch.
use crate::{
    canonical_json_digest, PromptReceipt, QueuedPromptItem, Store, StoreError, StoreResult,
    ThreadCommand,
};
use rusqlite::{Connection, OptionalExtension, Transaction};
use serde_json::{json, Value};

/// Terminal result of a provider's in-turn steering request. A timeout, EOF
/// or cancellation after the first write must never trigger a second prompt.
pub enum SteerResult {
    Delivered { turn: i32 },
    Unsupported,
    Uncertain,
    Blocked,
}

impl Store {
    /// Read/check/claim must refer to the same aggregate revision. A queued
    /// edit, withdrawal and reinsert can reuse an item ID and revision.
    pub fn claim_steer(
        &self,
        thread: &str,
        version: i64,
        candidate: &QueuedPromptItem,
    ) -> StoreResult<QueuedPromptItem> {
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        let state = crate::cqrs::load_aggregate_tx(&tx, thread)?;
        if state.version != version || state.queue.first() != Some(candidate) {
            return Err(StoreError::Invalid("stale steering candidate".into()));
        }
        let command = ThreadCommand::ClaimHeadQueuedPrompt {
            expected_item_id: Some(candidate.id.clone()),
            expected_revision: Some(candidate.revision),
        };
        let outcome = Self::execute_thread_command_tx(&tx, thread, None, command)
            .map_err(StoreError::Invalid)?;
        let claim = outcome.aggregate.queue.into_iter().next()
            .filter(|q| q.id == candidate.id && q.sending)
            .ok_or_else(|| StoreError::Invalid("steering claim lost".into()))?;
        tx.commit()?;
        Ok(claim)
    }

    pub fn settle_steer(
        &self,
        thread: &str,
        claim: &QueuedPromptItem,
        result: SteerResult,
    ) -> StoreResult<Option<rover_protocol::StoredEvent>> {
        use rover_protocol::{ThreadEvent, ThreadEventNotification, EVENT_THREAD_EVENT};
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        let state = crate::cqrs::load_aggregate_tx(&tx, thread)?;
        let head = state
            .queue
            .first()
            .filter(|q| {
                q.id == claim.id
                    && q.revision == claim.revision
                    && q.sending
                    && q.state == "sending"
            })
            .ok_or_else(|| StoreError::Invalid("stale steering receipt".into()))?;
        let release = |state: &str, why: &str| ThreadCommand::ReleaseClaimedPrompt {
            id: head.id.clone(),
            next_state: state.into(),
            block_reason: why.into(),
        };
        let mut published = None;
        let command = match result {
            SteerResult::Delivered { turn } => {
                let current: i32 = tx.query_row(
                    "SELECT turn_count FROM threads WHERE id=?1",
                    [thread],
                    |r| r.get(0),
                )?;
                if current != turn {
                    return Err(StoreError::Invalid("stale steering turn".into()));
                }
                let request = request_id(thread, head);
                let notice = ThreadEventNotification {
                    event: ThreadEvent {
                        id: format!("tev_{}", &request[6..30]),
                        event_id: 0,
                        thread_id: thread.into(),
                        turn,
                        kind: "user_message".into(),
                        timestamp: crate::now_utc(),
                        payload: json!({"text":head.text,"steered":true,"mode":"execute"}),
                    },
                };
                published = Some(Self::append_tx(
                    &tx,
                    &format!("thread:{thread}"),
                    EVENT_THREAD_EVENT,
                    &notice,
                    None,
                )?);
                ThreadCommand::CompleteClaimedPrompt {
                    id: head.id.clone(),
                }
            }
            SteerResult::Unsupported => release("queued", ""),
            SteerResult::Uncertain => release("uncertain", "steer_unconfirmed"),
            SteerResult::Blocked => release("blocked", "receiver_drifted"),
        };
        Store::execute_thread_command_tx(&tx, thread, None, command)
            .map_err(StoreError::Invalid)?;
        tx.commit()?;
        Ok(published)
    }
}

fn invalid() -> StoreError {
    StoreError::Invalid("permission_changed: review the sender and queue again".into())
}

pub(crate) fn device_revision(db: &Connection, subject: &str) -> StoreResult<u64> {
    if subject == "local" {
        return Ok(0);
    }
    let id = subject.strip_prefix("device:").ok_or_else(invalid)?;
    db.query_row(
        "SELECT e.revision FROM paired_devices d JOIN queue_device_epochs e ON e.device=d.id
        WHERE d.id=?1 AND d.access='control'",
        [id],
        |row| row.get(0),
    )
    .optional()?
    .ok_or_else(invalid)
}

pub fn request_id(thread_id: &str, item: &QueuedPromptItem) -> String {
    let input = json!([thread_id, item.id, item.revision, item.target_snapshot]);
    format!("queue:{}", canonical_json_digest(&input))
}

impl Store {
    pub fn queue_access_revision(&self, subject: &str) -> StoreResult<u64> {
        device_revision(&self.lock_conn(), subject)
    }

    /// All old claims must be accounted for. Ambiguous pre-upgrade deliveries
    /// require review. Never send them twice and never leave 'sending' forever.
    pub(crate) fn recover_claims(tx: &Transaction<'_>) -> StoreResult<()> {
        let ids = {
            let mut stmt =
                tx.prepare("SELECT id FROM threads WHERE queue_json NOT IN ('[]','null','')")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        for tid in ids {
            let state = crate::cqrs::load_aggregate_tx(tx, &tid)?;
            for item in state
                .queue
                .into_iter()
                .filter(|i| i.sending || i.state == "sending")
            {
                let legacy_id = format!("queue:{}:{}:r{}", tid, item.id, item.revision);
                let uid = request_id(&tid, &item);
                let delivered=tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM thread_events e
                    JOIN command_receipt_ledger r ON r.command_id=json_extract(e.payload_json,'$.requestId')
                        AND r.turn=e.turn AND r.command_type='thread.prompt' AND json_extract(r.target_json,'$.threadId')=e.thread_id
                    WHERE e.thread_id=?1 AND e.kind='user_message' AND r.command_id IN (?2,?3)
                        AND json_extract(e.payload_json,'$.text')=?4)",
                    rusqlite::params![tid,legacy_id,uid,item.text], |r|r.get::<_,bool>(0))?;
                let command = if delivered {
                    ThreadCommand::CompleteClaimedPrompt { id: item.id }
                } else {
                    ThreadCommand::ReleaseClaimedPrompt {
                        id: item.id,
                        next_state: "uncertain".into(),
                        block_reason: "delivery_unconfirmed".into(),
                    }
                };
                Self::execute_thread_command_tx(tx, &tid, None, command)
                    .map_err(StoreError::Invalid)?;
                if !delivered {
                    Self::execute_thread_command_tx(
                        tx,
                        &tid,
                        None,
                        ThreadCommand::SetQueuePaused { paused: true },
                    )
                    .map_err(StoreError::Invalid)?;
                }
            }
        }
        Ok(())
    }
}

/// Called in the same SQLite transaction as the user event, turn and receipt.
pub(crate) fn accept_claim(
    tx: &Transaction<'_>,
    thread_id: &str,
    receipt: &PromptReceipt<'_>,
) -> StoreResult<()> {
    if let Some(subject) = receipt.subject.strip_prefix("interrupt:")
        .or_else(|| receipt.subject.strip_prefix("parallel:"))
        .or_else(|| receipt.subject.strip_prefix("delegation:"))
        .or_else(|| receipt.subject.strip_prefix("swarm:"))
    {
        if device_revision(tx, subject)? != receipt.auth_epoch {
            return Err(invalid());
        }
        return Ok(());
    }
    let Some(subject) = receipt.subject.strip_prefix("queue:") else {
        return Ok(());
    };
    let state = crate::cqrs::load_aggregate_tx(tx, thread_id)?;
    let item = state
        .queue
        .first()
        .filter(|q| q.sending && q.state == "sending")
        .ok_or_else(invalid)?;
    let target = item.target_snapshot.as_ref().ok_or_else(invalid)?;
    if receipt.command_id != request_id(thread_id, item)
        || target["subject"] != subject
        || target["accessRevision"].as_u64() != Some(receipt.auth_epoch)
        || device_revision(tx, subject)? != receipt.auth_epoch
    {
        return Err(invalid());
    }
    Store::execute_thread_command_tx(
        tx,
        thread_id,
        None,
        ThreadCommand::CompleteClaimedPrompt {
            id: item.id.clone(),
        },
    )
    .map_err(StoreError::Invalid)?;
    Ok(())
}

pub(crate) fn validate_origin(
    tx: &Transaction<'_>,
    target: &Value,
    subject: &str,
) -> StoreResult<()> {
    if target["subject"] != subject
        || target["accessRevision"].as_u64() != Some(device_revision(tx, subject)?)
    {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ScopedReceiptAdmission;
    use rover_protocol::{PairedDevice, Thread, ThreadEvent, ThreadEventNotification};

    fn claim(db: &Store, id: &str, subject: &str) -> (Thread, QueuedPromptItem) {
        let rev = db.queue_access_revision(subject).unwrap();
        let mut th = Thread {
            id: id.into(),
            status: "idle".into(),
            ..Default::default()
        };
        db.accept_new_thread(&mut th, None).unwrap();
        db.execute_thread_command(id,None,ThreadCommand::EnqueuePrompt{
            id:"q".into(), text:"from queue".into(),
            prompt:Some(json!({"threadId":id,"text":"from queue","_targetSnapshot":{"subject":subject,"accessRevision":rev}}))
        }).unwrap();
        let agg = db
            .execute_thread_command(
                id,
                None,
                ThreadCommand::ClaimHeadQueuedPrompt {
                    expected_item_id: Some("q".into()),
                    expected_revision: Some(1),
                },
            )
            .unwrap()
            .aggregate;
        (db.get_thread(id).unwrap(), agg.queue[0].clone())
    }

    fn accept(db: &Store, th: &mut Thread, item: &QueuedPromptItem) -> StoreResult<()> {
        let id = request_id(&th.id, item);
        let target = item.target_snapshot.as_ref().unwrap();
        let subject = format!("queue:{}", target["subject"].as_str().unwrap());
        let r = PromptReceipt {
            subject: &subject,
            command_id: &id,
            node_id: "test",
            input_digest: "only this prompt",
            auth_epoch: target["accessRevision"].as_u64().unwrap(),
        };
        let n = ThreadEventNotification {
            event: ThreadEvent {
                thread_id: th.id.clone(),
                event_id: 0,
                id: "posted".into(),
                turn: 1,
                timestamp: "2026-01-01T00:00:00Z".into(),
                kind: "user_message".into(),
                payload: json!({"text":item.text,"requestId":id}),
            },
        };
        assert!(matches!(
            db.accept_prompt(th, &n, Some(r))?.0,
            ScopedReceiptAdmission::Fresh
        ));
        Ok(())
    }

    #[test]
    fn steering_commits_one_message_with_the_queue_and_cannot_release_a_newer_claim() {
        let db = Store::open_in_memory().unwrap();
        let (th, claimed) = claim(&db, "steered", "local");
        db.lock_conn()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_steer BEFORE INSERT ON thread_events
             BEGIN SELECT RAISE(ABORT,'disk unavailable');END;",
            )
            .unwrap();
        assert!(db
            .settle_steer(
                &th.id,
                &claimed,
                SteerResult::Delivered {
                    turn: th.turn_count
                }
            )
            .is_err());
        assert_eq!(db.load_thread_aggregate(&th.id).unwrap().queue[0], claimed);
        db.lock_conn()
            .execute_batch("DROP TRIGGER fail_steer;")
            .unwrap();
        db.settle_steer(&th.id, &claimed, SteerResult::Unsupported)
            .unwrap();
        let before = db.load_thread_aggregate(&th.id).unwrap();
        let candidate = &before.queue[0];
        assert!(db.claim_steer(&th.id, before.version - 1, candidate).is_err());
        let mut wrong = candidate.clone();
        wrong.text = "other".into();
        assert!(db.claim_steer(&th.id, before.version, &wrong).is_err());
        let next = db.claim_steer(&th.id, before.version, candidate).unwrap();
        assert!(db.claim_steer(&th.id, before.version, candidate).is_err());
        assert!(db
            .settle_steer(&th.id, &claimed, SteerResult::Uncertain)
            .is_err());
        assert!(db
            .settle_steer(
                &th.id,
                &next,
                SteerResult::Delivered {
                    turn: th.turn_count + 1
                }
            )
            .is_err());
        db.settle_steer(
            &th.id,
            &next,
            SteerResult::Delivered {
                turn: th.turn_count,
            },
        )
        .unwrap();
        assert!(db
            .settle_steer(
                &th.id,
                &next,
                SteerResult::Delivered {
                    turn: th.turn_count
                }
            )
            .is_err());
        assert!(db.load_thread_aggregate(&th.id).unwrap().queue.is_empty());
        assert_eq!(db.list_thread_events(&th.id, 0, 20).unwrap().len(), 1);
    }

    #[test]
    fn transactional_queue_claim_recovers_after_failed_bubble_without_sticking_or_resending() {
        let db = Store::open_in_memory().unwrap();
        let (mut a, first) = claim(&db, "a", "local");
        let (mut b, second) = claim(&db, "b", "local");
        db.lock_conn()
            .execute_batch(
                "CREATE TEMP TRIGGER fail_turn BEFORE INSERT ON thread_events
            BEGIN SELECT RAISE(ABORT,'fake disk unavailable');END;",
            )
            .unwrap();
        let failure = accept(&db, &mut a, &first).unwrap_err();
        assert!(
            failure.to_string().contains("fake disk unavailable"),
            "{failure}"
        );
        assert_eq!(db.load_thread_aggregate("a").unwrap().queue[0], first);
        assert!(db
            .lookup_scoped_command_receipt("queue:local", &request_id("a", &first))
            .unwrap()
            .is_none());
        db.lock_conn()
            .execute_batch("DROP TRIGGER fail_turn;")
            .unwrap();
        accept(&db, &mut b, &second).unwrap();
        assert!(db.load_thread_aggregate("b").unwrap().queue.is_empty());
        db.mark_orphan_ptys_exited().unwrap();
        let recovered = db.load_thread_aggregate("a").unwrap();
        assert_eq!(recovered.queue[0].state, "uncertain");
        assert!(!recovered.queue[0].sending);
        assert!(recovered.paused);
        db.mark_orphan_ptys_exited().unwrap();
        assert_eq!(db.load_thread_aggregate("a").unwrap(), recovered);
        assert!(db.load_thread_aggregate("b").unwrap().queue.is_empty());
        assert_eq!(db.get_thread("b").unwrap().turn_count, 1);
    }
    #[test]
    fn delayed_parallel_launch_rechecks_the_initiator_in_the_prompt_transaction() {
        check_delayed_launch("parallel:device:tablet");
        check_delayed_launch("swarm:device:tablet");
    }

    fn check_delayed_launch(subject: &str) {
        let db = Store::open_in_memory().unwrap();
        db.save_device(&PairedDevice {
            id: "tablet".into(), name: "Tablet".into(), access: "control".into(),
            digest: "fake".into(), fingerprint: "test".into(),
        }).unwrap();
        let mut th = Thread { id: "parallel".into(), status:"idle".into(), ..Default::default() };
        db.upsert_thread(th.clone()).unwrap();
        let epoch = || db.queue_access_revision("device:tablet").unwrap();
        let launch = |th: &mut Thread, auth_epoch| db.accept_prompt(th, &ThreadEventNotification {
            event: ThreadEvent {
                thread_id: th.id.clone(), event_id: 0, id: "parallel-launch".into(), turn: 1,
                timestamp: crate::now_utc(), kind: "user_message".into(), payload: json!({"mode":"race"}),
            }
        }, Some(PromptReceipt {
            subject, command_id: "race-a", node_id:"test", input_digest:"same",auth_epoch,
        }));
        let initial = epoch();
        for access in ["view", "control"] {
            assert!(db.change_device_access("tablet",access).unwrap());
            assert!(launch(&mut th,initial).is_err());
            assert!(db.lookup_scoped_command_receipt(subject,"race-a").unwrap().is_none());
            assert_eq!(db.get_thread(&th.id).unwrap().turn_count,0);
        }
        let mut stale = th.clone();
        stale.reasoning_effort = "high".into();
        assert!(launch(&mut stale,epoch()).is_err());
        assert!(db.lookup_scoped_command_receipt(subject,"race-a").unwrap().is_none());
        assert!(launch(&mut th,epoch()).is_ok());
    }

    #[test]
    fn stale_actor_cannot_dispatch_even_after_regrant_or_repair() {
        let db = Store::open_in_memory().unwrap();
        let device = PairedDevice {
            id: "tablet".into(),
            name: "Tablet".into(),
            access: "control".into(),
            digest: "fake".into(),
            fingerprint: "dev".into(),
        };
        db.save_device(&device).unwrap();
        let (mut th, item) = claim(&db, "permission", "device:tablet");
        for access in ["view", "control", "revoke"] {
            assert!(db.change_device_access("tablet", access).unwrap());
            assert!(accept(&db, &mut th, &item).is_err());
        }
        db.save_device(&device).unwrap();
        assert!(accept(&db, &mut th, &item).is_err());
        assert_eq!(db.get_thread(&th.id).unwrap().turn_count, 0);
        assert_eq!(db.load_thread_aggregate(&th.id).unwrap().queue[0], item);
    }
}
