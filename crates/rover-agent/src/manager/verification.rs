//! A verification continuation is owned by the initiating turn. It cannot
//! acquire a different recipient, extend its budget or change its check list.
use super::*;
use rover_protocol::{ProverProjectConfig, VerificationProjectConfig};
use std::time::Duration;

pub(super) enum TurnStep {
    Done(bool),
    Retry(i32, String),
}

pub(super) struct VerificationChain {
    pub(super) root: i32,
    /// Explicit destination approved by the caller, even without verification.
    pub(super) admission_pin: Option<Value>,
    path: String,
    rules: PolicyRuleSet,
    plan: Option<VerificationProjectConfig>,
    limit: i32,
    receiver: Option<Value>,
}

impl AgentManager {
    pub(super) fn turn_matches(&self, current: &Thread, expected: i32) -> bool {
        if current.turn_count == expected {
            return true;
        }
        matches!(current.turn_count.checked_sub(expected), Some(1..=3))
            && self
                .store
                .verification_origin(&current.id, current.turn_count)
                .ok()
                .flatten()
                == Some(expected)
    }
}

impl VerificationChain {
    pub(super) fn capture(
        agent: &AgentManager,
        thread: &Thread,
        root: i32,
        workspace: &Worktree,
        project: Option<ProverProjectConfig>,
        host: &DaemonConfig,
        subject: &str,
    ) -> Self {
        let rules = crate::policy::effective_rules(
            &host.policy,
            project.as_ref().and_then(|v| v.policy.as_ref()),
        );
        let plan = project
            .and_then(|p| p.verification)
            .filter(|c| workspace.git_enabled() && c.run_after_turn && !c.checks.is_empty());
        let limit = plan
            .as_ref()
            .map_or(0, |p| p.max_auto_fix_rounds.clamp(0, 3))
            .min(i32::from(host.policy.max_auto_fix_retries));
        let receiver = plan
            .as_ref()
            .and_then(|_| agent.queue_snapshot(thread, subject).ok());
        Self {
            root,
            admission_pin: None,
            limit,
            rules,
            plan,
            receiver,
            path: workspace.path.clone(),
        }
    }

    pub(super) fn enabled(&self) -> bool {
        self.plan.is_some()
    }

    fn current(&self, agent: &AgentManager, th: &Thread) -> Result<Thread, String> {
        let live = agent
            .store
            .get_thread(&th.id)
            .map_err(|_| "Session unavailable")?;
        if live.turn_count != th.turn_count
            || live.status != "working"
            || !live.pty_session_id.is_empty()
            || !matches!(live.lifecycle.as_str(), "" | "active")
            || !agent.turn_matches(&live, self.root)
            || agent.turn_is_read_only(&th.id)
        {
            return Err("Verification stopped because the active turn changed.".into());
        }
        agent.peer_handoff.check_writable(&th.id)?;
        let receiver = self
            .receiver
            .as_ref()
            .ok_or("Cannot verify the original recipient. Review this turn manually.")?;
        agent
            .check_queued_receiver(&live, receiver)
            .map_err(|_| "Verification recipient or sender access changed.")?;
        let path = Path::new(&self.path);
        let actual = agent
            .resolve_worktree_or_virtual(&live)
            .map_err(|_| "Verification checkout unavailable")?;
        let cfg = load_project_config(path)?.and_then(|p| p.verification);
        if actual.path != self.path
            || !actual.git_enabled()
            || cfg != self.plan
            || agent.effective_policy_for_worktree(path)? != self.rules
        {
            return Err(
                "Verification commands, workspace or policy changed. Review the checks again."
                    .into(),
            );
        }
        Ok(live)
    }

    fn allowed_rounds(&self, agent: &AgentManager) -> i32 {
        self.limit.min(i32::from(
            agent.cfg.lock().expect("cfg").policy.max_auto_fix_retries,
        ))
    }

    pub(super) fn check_retry(&self, agent: &AgentManager, th: &Thread) -> Result<(), String> {
        self.current(agent, th)?;
        agent
            .validate_gate(th, None)
            .map_err(|_| "Verification interrupted")?;
        agent
            .resolve_thread_instance_runtime(th)
            .map_err(|_| "Automatic fix recipient unavailable")?;
        if th.turn_count.saturating_sub(self.root).max(1) > self.allowed_rounds(agent) {
            return Err("Automatic fix limit reached.".into());
        }
        let budget = agent.cfg.lock().expect("cfg").telemetry.clone();
        if budget.pause_on_budget_exceeded
            && check_daily_budget_exceeded(&agent.store, budget.daily_budget_usd)
        {
            return Err("Automatic fix paused. Daily budget reached or unavailable.".into());
        }
        Ok(())
    }

    // A paired device may lose control while a child process is running.
    // Dropping the process future tears down its entire process group.
    async fn revoked(&self, agent: &AgentManager) {
        let Some(pin) = self.receiver.as_ref() else {
            return;
        };
        let Some(subject) = pin["subject"].as_str() else {
            return;
        };
        if subject == "local" {
            std::future::pending::<()>().await;
        }
        loop {
            let epoch = agent.store.queue_access_revision(subject).ok();
            if epoch.is_none() || epoch != pin["accessRevision"].as_u64() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    pub(super) async fn verify(
        &self,
        agent: &AgentManager,
        th: &Thread,
        wt: &Worktree,
        approve: &ApprovalGateFn,
    ) -> Result<Option<TurnStep>, String> {
        let Some(mut plan) = self.plan.clone() else {
            return Ok(None);
        };
        let round = th
            .turn_count
            .checked_sub(self.root)
            .ok_or("Invalid verification turn")?;
        self.current(agent, th)?;
        plan.max_auto_fix_rounds = (self.allowed_rounds(agent) - round).max(0);
        let run = async {
            approve_verification(&th.policy, &self.rules, &plan, approve).await?;
            self.current(agent, th)?;
            let task = agent.git.check_project(wt, &th.id, th.turn_count, round, &plan);
            tokio::time::timeout(Duration::from_secs(600), task)
                .await
                .map_err(|_| "Project verification timed out")?
                .map_err(|_| "Could not run project verification checks".to_string())
        };
        let mut report = tokio::select! {
            biased;
            _=self.revoked(agent)=>return Err("Verification access changed".into()),
            result=run=>result?,
        };
        self.current(agent, th)?;
        crate::redact_verification(&mut report);
        agent
            .store
            .save_verification_report(report.clone())
            .map_err(|_| "Could not save verification result")?;
        agent
            .bus
            .publish_durable(
                &format!("thread:{}", th.id),
                EVENT_VERIFICATION_UPDATED,
                &report,
            )
            .map_err(|_| "Could not publish verification result")?;
        if report.passed {
            agent.publish_needs_you();
            return Ok(None);
        }
        let text = format_verification_failure_prompt(&report);
        agent.emit_thread_event(
            &th.id,
            th.turn_count,
            "verification_failed",
            json!({"report":report,"suggestedPrompt":text}),
        );
        let limit = self.allowed_rounds(agent);
        if round >= limit || plan.max_auto_fix_rounds == 0 {
            return Err(
                "Required verification checks failed. Review the results before continuing.".into(),
            );
        }

        let _admission = agent.admission.lock().expect("turn admission poisoned");
        self.check_retry(agent, th)?;
        let mut thread = th.clone();
        // Keep an unset model selector unset across the chain. Inference
        // metadata must never switch subsequent calls to another deployment.
        if self.receiver.as_ref().is_some_and(|v| v["model"] == "") {
            thread.model.clear();
        }
        let turn = th
            .turn_count
            .checked_add(1)
            .ok_or("Turn counter exhausted")?;
        if turn - self.root > self.allowed_rounds(agent) {
            return Err("Automatic fix limit reached.".into());
        }
        let notification = ThreadEventNotification {
            event: ThreadEvent {
                id: format!("tev_{}", rand_hex(8)),
                event_id: 0,
                thread_id: th.id.clone(),
                turn,
                kind: "user_message".into(),
                timestamp: Utc::now().to_rfc3339(),
                payload: json!({"text":text,"mode":"auto_fix","verificationFor":self.root,
                "triggerProvenance":format!("Verification Auto-Fix (attempt {}/{limit})",round+1)}),
            },
        };
        match agent.bus.accept_prompt(&mut thread, &notification, None)? {
            ScopedReceiptAdmission::Fresh => {}
            _ => return Err("Automatic fix admission changed".into()),
        }
        agent.publish_thread_updated(&thread);
        Ok(Some(TurnStep::Retry(turn, text)))
    }
}
