//! A visible decision must refer to the same turn as the blocked operation.
//! The event and its effect commit together. Raw tool arguments and answers
//! never become part of the decision in history or the resolution broadcast.
use super::*;
use rover_protocol::QuestionRequest;

pub const REQUEST_LIFETIME: std::time::Duration = std::time::Duration::from_secs(300);

/// Computed by the daemon from the authenticated connection. No user input
/// can select a different caller, authorization epoch or command ledger.
pub struct DecisionCaller {
    pub subject: String,
    pub access_revision: u64,
    pub intent: Option<DecisionIntent>,
}

pub struct DecisionIntent {
    pub id: String,
    pub digest: String,
    pub thread_id: String,
    pub worktree_id: String,
    pub turn: i32,
    pub created_at: String,
}

impl DecisionCaller {
    fn verify(
        &self,
        tx: &Transaction<'_>,
        turn: i32,
        change: &DecisionChange<'_>,
    ) -> StoreResult<()> {
        if crate::queue::device_revision(tx, &self.subject)? != self.access_revision {
            return Err(StoreError::Invalid("decision authority changed".into()));
        }
        let (tid, worktree, created, lifetime) = match change {
            DecisionChange::Permission(p) => {
                if self.subject != "local" && p.decision == "allow_always" {
                    return Err(StoreError::Invalid("one-time approval required".into()));
                }
                (&p.thread_id, &p.worktree_id, &p.created_at, true)
            }
            DecisionChange::Question { request: q, .. } => (
                &q.thread_id,
                &q.worktree_id,
                &q.created_at,
                q.source != "grill_me",
            ),
        };
        if self.intent.as_ref().is_some_and(|input| {
            input.thread_id != *tid
                || input.worktree_id != *worktree
                || input.created_at != *created
                || input.turn != turn
        }) || !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND worktree_id=?2 AND turn_count=?3)",
            params![tid, worktree, turn],
            |row| row.get::<_, bool>(0),
        )? {
            return Err(StoreError::Invalid("decision target changed".into()));
        }
        if lifetime
            && chrono::DateTime::parse_from_rfc3339(created)
                .map(|time| {
                    chrono::Utc::now().signed_duration_since(time)
                        >= chrono::Duration::seconds(REQUEST_LIFETIME.as_secs() as i64)
                })
                .unwrap_or(true)
        {
            return Err(StoreError::Invalid("decision expired".into()));
        }
        Ok(())
    }
}

pub struct QuestionReply {
    pub text: String,
    pub planning: bool,
    pub interview: bool,
    pub target: Value,
}

pub enum DecisionChange<'a> {
    Permission(&'a PermissionRequest),
    Question {
        request: &'a QuestionRequest,
        skipped: bool,
        reply: Option<QuestionReply>,
    },
}

fn approval_category(action: &str) -> &'static str {
    match action {
        "shell" | "shell_command" => "shell",
        "file_write" => "file_write",
        "file_delete" => "file_delete",
        "mcp_tool" => "mcp_tool",
        "git_push" => "git_push",
        "plugin_tool" => "plugin_tool",
        "plugin_read" => "plugin_read",
        "browser_use" => "browser_use",
        "computer_use" => "computer_use",
        "host_automation" => "host_automation",
        "verification" => "verification",
        _ => "other",
    }
}

pub fn question_result(q: &QuestionRequest) -> Value {
    json!({
        "id": q.id, "threadId":q.thread_id, "worktreeId":q.worktree_id,
        "nodeId":q.node_id, "source":q.source, "stepIndex":q.step_index, "totalSteps":q.total_steps,
        "questions":[], "status":q.status, "createdAt":q.created_at,"answeredAt":q.answered_at
    })
}

pub fn approval_result(p: &PermissionRequest) -> Value {
    json!({
        "id":p.id,"threadId":p.thread_id,"worktreeId":p.worktree_id,
        "nodeId":p.node_id,"actionKind":approval_category(&p.action_kind),"title":"",
        "source":p.source,"status":p.status,"decision":p.decision,
        "createdAt":p.created_at,"resolvedAt":p.resolved_at
    })
}

impl Store {
    pub fn commit_decision(
        &self,
        turn: i32,
        change: DecisionChange<'_>,
        caller: Option<&DecisionCaller>,
    ) -> StoreResult<StoredEvent> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        if let Some(caller) = caller {
            caller.verify(&tx, turn, &change)?;
        }
        let (thread_id, worktree_id, id, kind, method, mut payload) = match change {
            DecisionChange::Permission(p) => {
                if !matches!(
                    (p.status.as_str(), p.decision.as_str()),
                    ("approved", "allow_once" | "allow_always") | ("denied", "deny")
                ) || !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM permissions
                        WHERE id=?1 AND thread_id=?2 AND worktree_id=?3 AND created_at=?4 AND status='pending')",
                    params![p.id, p.thread_id, p.worktree_id, p.created_at],
                    |row| row.get::<_, bool>(0),
                )? {
                    return Err(StoreError::Invalid("approval is no longer pending".into()));
                }
                Self::write_permission(&tx, p.clone())?;
                (
                    &p.thread_id,
                    &p.worktree_id,
                    &p.id,
                    "permission_resolved",
                    rover_protocol::METHOD_PERMISSION_RESOLVE,
                    json!({"permission":approval_result(p)}),
                )
            }
            DecisionChange::Question {
                request: q,
                skipped,
                reply,
            } => {
                if !matches!(q.status.as_str(), "answered" | "cancelled" | "timed_out")
                    || (skipped && q.status != "cancelled")
                    || (reply.is_some() && q.status != "answered")
                {
                    return Err(StoreError::Invalid("invalid question outcome".into()));
                }
                if let Some(reply) = reply {
                    let thread = Self::read_thread(&tx, &q.thread_id)?;
                    if thread.turn_count != turn || thread.worktree_id != q.worktree_id {
                        return Err(StoreError::Invalid("question recipient changed".into()));
                    }
                    Self::queue_question_reply_tx(&tx, &thread, &q.id, reply)?;
                }
                (
                    &q.thread_id,
                    &q.worktree_id,
                    &q.id,
                    "question_resolved",
                    rover_protocol::METHOD_QUESTION_ANSWER,
                    json!({"question":question_result(q),"skipped":skipped}),
                )
            }
        };
        if let Some(caller) = caller {
            payload["handledBy"] = json!(if caller.subject == "local" {
                "host"
            } else {
                "device"
            });
        }
        let notice = ThreadEventNotification {
            event: ThreadEvent {
                id: format!("decision_{kind}_{id}"),
                event_id: 0,
                thread_id: thread_id.clone(),
                turn,
                kind: kind.into(),
                timestamp: now_utc(),
                payload,
            },
        };
        let event = Self::append_tx(
            &tx,
            &format!("thread:{thread_id}"),
            EVENT_THREAD_EVENT,
            &notice,
            None,
        )?;
        if let Some(caller) = caller {
            if let Some(input) = &caller.intent {
                // Include the cursor assigned by this transaction, never a
                // synthetic event or the original answer and approval input.
                let mut result = notice.event.payload.clone();
                result["committedEvent"] = json!({
                    "id":notice.event.id,
                    "eventId":event.event_id,
                    "timestamp":notice.event.timestamp
                });
                let target = json!({"threadId":thread_id,"worktreeId":worktree_id,"createdAt":input.created_at});
                if !matches!(
                    Self::record_receipt_tx(
                        &tx,
                        &caller.subject,
                        &input.id,
                        method,
                        "completed",
                        &target,
                        &input.digest,
                        caller.access_revision,
                        id,
                        Some(turn),
                        &result,
                    )?,
                    crate::ScopedReceiptAdmission::Fresh
                ) {
                    return Err(StoreError::Invalid("decision conflict".into()));
                }
            }
        }
        tx.commit()?;
        Ok(event)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{PairedDevice, Thread};

    #[test]
    fn preexisting_device_approval_expires_on_downgrade_even_after_control_returns() {
        let db = Store::open_in_memory().unwrap();
        let thread = Thread {
            id: "pending".into(),
            worktree_id: "wt".into(),
            status: "working".into(),
            turn_count: 4,
            ..Default::default()
        };
        db.upsert_thread(thread.clone()).unwrap();
        let mut device = PairedDevice {
            id: "phone".into(),
            access: "control".into(),
            name: "test".into(),
            fingerprint: "test".into(),
            digest: "test".into(),
        };
        db.save_device(&device).unwrap();
        let mut caller = DecisionCaller {
            subject: "device:phone".into(),
            access_revision: db.queue_access_revision("device:phone").unwrap(),
            intent: None,
        };
        let mut permission = PermissionRequest {
            id: "req".into(),
            thread_id: thread.id.clone(),
            worktree_id: thread.worktree_id.clone(),
            status: "pending".into(),
            created_at: now_utc(),
            ..Default::default()
        };
        db.begin_permission(&thread, permission.clone()).unwrap();
        permission.status = "approved".into();
        permission.decision = "allow_once".into();
        let apply = |actor: &DecisionCaller| {
            db.commit_decision(4, DecisionChange::Permission(&permission), Some(actor))
        };
        device.access = "view".into();
        db.save_device(&device).unwrap();
        assert!(apply(&caller).is_err());
        device.access = "control".into();
        db.save_device(&device).unwrap();
        assert!(apply(&caller).is_err());
        assert_eq!(db.list_permissions("", "pending").unwrap().len(), 1);
        caller.access_revision = db.queue_access_revision("device:phone").unwrap();
        apply(&caller).unwrap();
        assert!(apply(&caller).is_err());
    }

    #[test]
    fn an_expired_or_invalid_waiter_cannot_commit_even_before_timer_cleanup() {
        let db = Store::open_in_memory().unwrap();
        let thread = Thread {
            id: "pending".into(),
            worktree_id: "wt".into(),
            status: "working".into(),
            ..Default::default()
        };
        db.upsert_thread(thread.clone()).unwrap();
        let caller = DecisionCaller {
            subject: "local".into(),
            access_revision: 0,
            intent: None,
        };
        for date in ["2001-01-01T00:00:00Z", "not a timestamp"] {
            let mut permission = PermissionRequest {
                id: date.into(),
                thread_id: thread.id.clone(),
                worktree_id: thread.worktree_id.clone(),
                status: "pending".into(),
                created_at: date.into(),
                ..Default::default()
            };
            db.begin_permission(&thread, permission.clone()).unwrap();
            permission.status = "approved".into();
            permission.decision = "allow_once".into();
            assert!(db
                .commit_decision(0, DecisionChange::Permission(&permission), Some(&caller))
                .is_err());
        }
        assert_eq!(db.list_permissions("", "pending").unwrap().len(), 2);
    }
}
