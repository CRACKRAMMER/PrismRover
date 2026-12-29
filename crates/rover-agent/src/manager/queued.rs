use super::{AgentError, AgentManager, AgentResult, PromptAccepted, PromptOptions};
use rover_protocol::Thread;
use rover_store::{canonical_json_digest, QueuedPromptItem};
use serde_json::{json, Value};
use std::sync::Arc;

#[cfg(test)]
mod interrupt_tests;

fn checkout_changed() -> AgentError {
    AgentError::InvalidParams("workspace_changed: check the workspace and branch before sending".into())
}

fn changed() -> AgentError {
    AgentError::InvalidParams("receiver_drifted: check the model, account and permissions".into())
}

/// The local schedule editor also needs to verify the labels it is showing.
/// These revisions travel beside the pin, never in the persisted queue digest.
pub struct ReceiverSnapshot {
    pub pin: Value,
    pub profile_revision: String,
    pub instance_revision: String,
}

impl AgentManager {
    // Only an opaque revision goes into the queue. The deployment endpoint,
    // instance configuration, command and environment never leave the host.
    pub fn queue_snapshot(&self, th: &Thread, subject: &str) -> AgentResult<Value> {
        self.receiver_snapshot(th, subject).map(|snapshot| snapshot.pin)
    }

    fn receiver_snapshot(&self, th: &Thread, subject: &str) -> AgentResult<ReceiverSnapshot> {
        let access = self.store.queue_access_revision(subject)?;
        let profile = if th.profile_id.is_empty() {
            None
        } else {
            let p = self.profiles.get_raw(&th.profile_id).ok_or_else(changed)?;
            Some((p.updated_at, p.model, p.protocol, p.base_url))
        };
        let instance = if th.instance_id.is_empty() {
            None
        } else {
            let p = self
                .store
                .get_provider_instance(&th.instance_id)
                .map_err(|_| changed())?;
            if !p.enabled {
                return Err(changed());
            }
            Some(p.updated_at)
        };
        let driver = self
            .list_custom_providers()
            .into_iter()
            .find(|p| p.id == th.provider);
        let override_path = self.list_cli_overrides().remove(&th.provider);
        let deployment = canonical_json_digest(&json!([profile, instance, driver, override_path]));
        let mut pin=json!({
            "subject":subject,"accessRevision":access,"deployment":deployment,
            "repoId":th.repo_id,"worktreeId":th.worktree_id,"provider":th.provider,
            "model":th.model,"policy":th.policy,"profileId":th.profile_id,
            "instanceId":th.instance_id,"effort":th.reasoning_effort,
            "role":th.role_id,"targetId":th.target_id
        });
        if !th.repo_id.is_empty() {
            let wt = self.resolve_worktree_or_virtual(th).map_err(|_| checkout_changed())?;
            let (checkout, branch) = self.git.delivery_checkout(&wt).map_err(|_| checkout_changed())?;
            pin["checkout"] = json!(checkout);
            pin["checkoutBranch"] = json!(branch);
        }
        if let Some(bot)=self.bound_bot(th)?{
            pin["bot"]=json!(canonical_json_digest(&json!([
                bot.id,bot.name,bot.created_at,bot.system_prompt,bot.base_branch,bot.policy,
                bot.provider,bot.model,bot.profile_id
            ])));
        }
        if crate::is_delegated_child(th,&th.parent_thread_id) {
            let (origin,binding)=self.delegation_origin(th).map_err(|_|changed())?;
            pin["relayOrigin"]=json!(origin);
            pin["relayBinding"]=json!(binding);
        }
        Ok(ReceiverSnapshot {
            pin,
            profile_revision: profile.map(|p| p.0).unwrap_or_default(),
            instance_revision: instance.unwrap_or_default(),
        })
    }

    pub fn prompt_claimed(
        self: &Arc<Self>,
        tid: &str,
        item: &QueuedPromptItem,
    ) -> AgentResult<PromptAccepted> {
        let pin = item.target_snapshot.as_ref().ok_or_else(changed)?;
        let subject = pin["subject"].as_str().ok_or_else(changed)?;
        let epoch = pin["accessRevision"].as_u64().ok_or_else(changed)?;
        let mut opts: PromptOptions =
            serde_json::from_value(item.prompt.clone().ok_or_else(changed)?)
                .map_err(|_| AgentError::InvalidParams("malformed queue entry".into()))?;
        if opts.thread_id != tid {
            return Err(changed());
        }
        opts.text.clone_from(&item.text);
        let request = rover_store::queue::request_id(tid, item);
        self.prompt_bound(
            opts,
            Some(&request),
            Some(&format!("queue:{subject}")),
            None,
            epoch,
            Some(Gate::Queued(pin)),
        )
    }

    pub(super) fn check_queued_receiver(&self, th: &Thread, pin: &Value) -> AgentResult<()> {
        let subject = pin["subject"].as_str().ok_or_else(changed)?;
        let current = self.queue_snapshot(th, subject)?;
        if current["accessRevision"] != pin["accessRevision"] {
            return Err(AgentError::InvalidParams(
                "permission_changed: sender authority changed".into(),
            ));
        }
        if current["checkout"] != pin["checkout"] || current["checkoutBranch"] != pin["checkoutBranch"] {
            return Err(checkout_changed());
        }
        if current != *pin {
            return Err(changed());
        }
        Ok(())
    }
}

pub(super) enum Gate<'a> {
    Swarm { member_turn: i64, through: i64, pin: Option<&'a Value> },
    Interactive(&'a Value),
    Queued(&'a Value),
    Interrupt { pin: &'a Value, turn: i32 },
}

struct Interrupt<'a> {
    manager: &'a AgentManager,
    id: String,
}
impl Drop for Interrupt<'_> {
    fn drop(&mut self) {
        if let Ok(mut busy) = self.manager.interrupting.lock() {
            busy.remove(&self.id);
        }
        self.manager.queue_ready.notify_one();
    }
}

impl AgentManager {
    /// Optional on legacy requests. Compare against the very same snapshot
    /// used for pinning so a change in flight cannot retarget the prompt.
    pub fn verify_expected_receiver(th: &Thread, expected: &Value) -> AgentResult<()> {
        let actual = json!({
            "worktreeId": th.worktree_id, "provider": th.provider, "model": th.model,
            "instanceId": th.instance_id, "profileId": th.profile_id,
            "roleId": th.role_id, "policy": th.policy, "reasoningEffort": th.reasoning_effort,
            "sideChatParentId": th.side_chat_parent_id,
        });
        if *expected != actual {
            return Err(changed());
        }
        Ok(())
    }

    pub(super) fn validate_gate(&self, th: &Thread, gate: Option<Gate<'_>>) -> AgentResult<()> {
        let pending = self
            .interrupting
            .lock()
            .map_err(|_| changed())?
            .contains(&th.id);
        match gate {
            Some(Gate::Interrupt { pin, turn }) => {
                if !pending || turn != th.turn_count {
                    return Err(changed());
                }
                self.check_queued_receiver(th, pin)
            }
            _ if pending => Err(AgentError::InvalidParams(
                "thread already has an active turn: interrupt pending".into(),
            )),
            Some(Gate::Interactive(receiver)) => Self::verify_expected_receiver(th, receiver),
            Some(Gate::Swarm { .. }) if !th.role_id.starts_with("swarm:") || th.status == "blocked" => Err(changed()),
            Some(Gate::Swarm { pin: None, .. }) => Ok(()),
            Some(Gate::Swarm { pin: Some(pin), .. } | Gate::Queued(pin)) => self.check_queued_receiver(th, pin),
            None => Ok(()),
        }
    }

    /// Confirm the destination under the same admission lock as handoff and promotion.
    pub fn prompt_from_client(
        self: &Arc<Self>,
        opts: PromptOptions,
        request_id: Option<&str>,
        subject: &str,
        input_digest: &str,
        auth_epoch: u64,
        receiver: Option<&Value>,
    ) -> AgentResult<PromptAccepted> {
        self.prompt_bound(
            opts, request_id, Some(subject), Some(input_digest), auth_epoch,
            receiver.map(Gate::Interactive),
        )
    }

    /// Validate the replacement before stopping anything. Reserve exactly one
    /// live turn so cancellation cannot race a normal send or a queue drain.
    pub async fn interrupt_and_send(
        self: &Arc<Self>,
        opts: PromptOptions,
        expected: i32,
        request_id: &str,
        subject: &str,
        expected_receiver: Option<&Value>,
    ) -> AgentResult<PromptAccepted> {
        if request_id.trim().is_empty()
            || request_id.len() > 128
            || opts.text.trim().is_empty()
            || expected < 1
        {
            return Err(AgentError::InvalidParams(
                "expected turn, request ID and replacement message required".into(),
            ));
        }
        let id = opts.thread_id.clone();
        let digest = canonical_json_digest(&json!(["interrupt", expected, &opts]));
        let actor = format!("interrupt:{subject}");
        let (_lease, pin) = {
            let _admit = self.admission.lock().map_err(|_| changed())?;
            let th = self.get_thread(&id)?;
            match self.store.check_scoped_command_receipt(
                &actor,
                request_id,
                "thread.prompt",
                &digest,
            )? {
                rover_store::ScopedReceiptAdmission::Replay(r) => {
                    return Ok(PromptAccepted {
                        turn: r.turn.unwrap_or_default(),
                        thread: th,
                        status: r.status,
                        idempotent_replay: true,
                    })
                }
                rover_store::ScopedReceiptAdmission::Conflict(_) => {
                    return Err(AgentError::CommandConflict(
                        "different interrupt with the same id".into(),
                    ))
                }
                rover_store::ScopedReceiptAdmission::Fresh => {}
            }
            if let Some(receiver) = expected_receiver {
                Self::verify_expected_receiver(&th, receiver)?;
            }
            if th.turn_count != expected
                || th.status != "working"
                || !self.is_thread_running(&id)
                || !matches!(th.lifecycle.as_str(), "active" | "")
                || self
                    .list_pending_questions()
                    .iter()
                    .any(|q| q.thread_id == id)
                || !self.store.list_permissions(&id, "pending")?.is_empty()
            {
                return Err(AgentError::InvalidParams(
                    "the original turn is no longer interruptible".into(),
                ));
            }
            self.peer_handoff
                .check_writable(&id)
                .map_err(AgentError::InvalidParams)?;
            self.validate_prompt_runtime(&th, &opts)?;
            self.resolve_attachments_as(&th, &opts.attachments, Some(subject))?;
            let cfg = self.cfg.lock().map_err(|_| changed())?.clone();
            if cfg.telemetry.pause_on_budget_exceeded
                && super::check_daily_budget_exceeded(&self.store, cfg.telemetry.daily_budget_usd)
            {
                return Err(AgentError::BudgetExceeded("daily limit reached".into()));
            }
            let pin = self.queue_snapshot(&th, subject)?;
            if !self
                .interrupting
                .lock()
                .map_err(|_| changed())?
                .insert(id.clone())
            {
                return Err(AgentError::CommandConflict(
                    "another interrupt is already in progress".into(),
                ));
            }
            (
                Interrupt {
                    manager: self,
                    id: id.clone(),
                },
                pin,
            )
        };
        if !self.cancel_bound_and_wait(&id, Some(expected)).await? {
            return Err(AgentError::InvalidParams(
                "the original turn already ended".into(),
            ));
        }
        self.prompt_bound(
            opts,
            Some(request_id),
            Some(&actor),
            Some(&digest),
            pin["accessRevision"].as_u64().ok_or_else(changed)?,
            Some(Gate::Interrupt {
                pin: &pin,
                turn: expected,
            }),
        )
    }
}


impl AgentManager {
    /// Validate a scheduled receiver without opening a thread, consulting a
    /// different default, or exposing the endpoint to a paired client.
    pub fn automation_receiver(&self, th: &Thread) -> AgentResult<Value> {
        self.batch_receiver(th, "local")
    }

    pub fn automation_snapshot(&self, th: &Thread) -> AgentResult<ReceiverSnapshot> {
        self.checked_snapshot(th, "local")
    }

    pub(super) fn batch_receiver(&self, th: &Thread, subject: &str) -> AgentResult<Value> {
        self.checked_snapshot(th, subject).map(|snapshot| snapshot.pin)
    }

    fn checked_snapshot(&self, th: &Thread, subject: &str) -> AgentResult<ReceiverSnapshot> {
        if !matches!(th.provider.as_str(),"api" | "cursor")
            && !super::BUILTIN_CLI_OVERRIDE_IDS.contains(&th.provider.as_str())
            && !self.list_custom_providers().iter().any(|c| c.id == th.provider)
        {
            return Err(AgentError::InvalidParams("select a supported automation agent".into()));
        }
        if th.provider=="agy" || th.provider=="api" && th.profile_id.is_empty() {
            return Err(AgentError::InvalidParams("select an available automation profile".into()));
        }
        self.checked_instance(&th.provider,&th.instance_id,&th.profile_id)?;
        self.receiver_snapshot(th, subject)
    }

    /// Only the checkout is expected to differ from the source. Preserve the
    /// pre-copy deployment and actor revision through the admission transaction.
    pub fn prompt_candidate(
        self: &Arc<Self>, opts: PromptOptions, pin: &Value, request_id: &str,
    ) -> AgentResult<PromptAccepted> {
        let subject = pin["subject"].as_str().ok_or_else(changed)?;
        let revision = pin["accessRevision"].as_u64().ok_or_else(changed)?;
        self.prompt_bound(
            opts, Some(request_id), Some(&format!("parallel:{subject}")), None,
            revision, Some(Gate::Queued(pin)),
        )
    }

    pub(crate) fn prompt_delegated(
        self: &Arc<Self>, opts: PromptOptions, pin: &Value,
    ) -> AgentResult<Thread> {
        let subject = pin["subject"].as_str().ok_or_else(changed)?;
        let revision = pin["accessRevision"].as_u64().ok_or_else(changed)?;
        let id = format!("delegation_{}", super::rand_hex(12));
        self.prompt_bound(
            opts, Some(&id), Some(&format!("delegation:{subject}")), None,
            revision, Some(Gate::Queued(pin)),
        ).map(|accepted| accepted.thread)
    }

    pub fn automation_preview(&self,opts:super::CreateThreadOptions)->AgentResult<Thread>{
        if opts.provider.is_empty() || (opts.provider=="api" && opts.profile_id.is_empty() && opts.instance_id.is_empty()) {
            return Err(AgentError::InvalidParams("select a valid automation provider and profile".into()));
        }
        let th=self.prepare_thread(opts)?;
        self.automation_receiver(&th)?;
        Ok(th)
    }

    pub fn prompt_scheduled(
        self:&Arc<Self>, opts: PromptOptions, request_id:&str, pin:&Value,
    )->AgentResult<PromptAccepted>{
        self.prompt_bound(opts,Some(request_id),Some("local"),None,0,Some(Gate::Queued(pin)))
    }
}

