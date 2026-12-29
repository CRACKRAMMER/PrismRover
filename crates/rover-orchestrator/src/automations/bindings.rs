//! A desk schedule uses its source session as an explicit, host-approved
//! receiver. A policy/model/profile change needs a new local confirmation.
use super::*;
use rover_agent::{AgentManager, CreateThreadOptions};
use rover_protocol::{Thread,Worktree};
use rover_store::canonical_json_digest;
use serde_json::json;

struct Source {
    thread: Thread,
    checkout: Worktree,
    binding: String,
    profile_revision: String,
    instance_revision: String,
}

impl DeskSchedule {
    fn source(&self, agent:&AgentManager) -> Result<Source,String> {
        let src=agent.get_thread(&self.thread_id).map_err(|_|"choose an available source session")?;
        let mut wt=agent.git.get_worktree(&src.worktree_id).map_err(|_|"source checkout unavailable")?;
        if src.repo_id!=wt.repo_id || src.worktree_id!=wt.id || src.repo_id.is_empty()
            || matches!(src.lifecycle.as_str(),"archived"|"trashed")
            || src.policy=="turbo" || src.role_id.starts_with("delegate:") || src.role_id.starts_with("consult:")
            || !src.side_chat_parent_id.is_empty()
            || !agent.store.load_thread_aggregate(&src.id).is_ok_and(|a|a.lifecycle==ThreadLifecycle::Active) {
            return Err("choose an independent, active session without full access".into());
        }
        let snapshot = agent.automation_snapshot(&src).map_err(|e| e.to_string())?;
        let receiver = snapshot.pin;
        if self.mode == "tree" {
            wt.branch = receiver["checkoutBranch"].as_str()
                .filter(|s| !s.is_empty() && !s.starts_with("HEAD @ "))
                .ok_or("select a local Git branch before scheduling an isolated checkout")?.to_owned();
        }
        let binding=canonical_json_digest(&json!([src.id,receiver,wt.created_at,wt.path,wt.branch,wt.target_id]));
        Ok(Source {
            thread: src,
            checkout: wt,
            binding,
            profile_revision: snapshot.profile_revision,
            instance_revision: snapshot.instance_revision,
        })
    }

    /// Kept for callers that only need the original opaque pin.
    pub fn review_target(agent: &AgentManager, thread_id: String, mode: String) -> Result<String, String> {
        Self::review_snapshot(agent, thread_id, mode).map(|snapshot| snapshot.receiver_hash)
    }

    /// Both the pin and the display revisions come from the same read, even
    /// when the provider list and the preview arrive in reverse order.
    pub fn review_snapshot(
        agent: &AgentManager,
        thread_id: String,
        mode: String,
    ) -> Result<ScheduleReview, String> {
        if !matches!(mode.as_str(), "session" | "reuse" | "tree") {
            return Err("invalid schedule mode".into());
        }
        let preview = Self { thread_id, mode, ..Self::default() };
        let Source { thread, checkout, binding, profile_revision, instance_revision } = preview.source(agent)?;
        Ok(ScheduleReview {
            receiver_hash: binding,
            schedule_destination: ScheduleDestination {
                thread_id: thread.id,
                repo_id: thread.repo_id,
                worktree_id: checkout.id,
                branch: checkout.branch,
                created_at: checkout.created_at,
                provider: thread.provider,
                profile_id: thread.profile_id,
                profile_revision,
                instance_id: thread.instance_id,
                instance_revision,
                model: thread.model,
                reasoning_effort: thread.reasoning_effort,
                policy: thread.policy,
            },
        })
    }

    pub(super) fn bind(&mut self,agent:&AgentManager)->Result<(),String>{
        let Source { thread: src, checkout: wt, binding: pin, .. } = self.source(agent)?;
        if (!self.repo_id.is_empty() && self.repo_id!=wt.repo_id)
            || (!self.worktree_id.is_empty() && self.worktree_id!=wt.id)
            || (!self.provider.is_empty() && self.provider!=src.provider)
            || (!self.model.is_empty() && self.model!=src.model)
            || (!self.profile_id.is_empty() && self.profile_id!=src.profile_id)
            || (!self.instance_id.is_empty() && self.instance_id!=src.instance_id)
            || (!self.reasoning_effort.is_empty() && self.reasoning_effort!=src.reasoning_effort)
        {
            return Err("schedule target changed. Reselect the source session".into());
        }
        self.binding=pin;
        self.repo_id=wt.repo_id;
        self.worktree_id=wt.id;
        self.provider=src.provider;
        self.profile_id=src.profile_id;
        self.model=src.model;
        self.instance_id=src.instance_id;
        self.reasoning_effort=src.reasoning_effort;
        self.target_status="bound".into();
        Ok(())
    }

    pub(super) fn verify(&self,agent:&AgentManager)->Result<(Thread,Worktree),String>{
        let Source { thread: th, checkout: wt, binding: pin, .. } = self.source(agent)?;
        if self.binding!=pin || self.target_status!="bound" || self.worktree_id!=wt.id
            || self.repo_id!=wt.repo_id || self.provider!=th.provider || self.profile_id!=th.profile_id
            || self.model!=th.model || self.instance_id!=th.instance_id || self.reasoning_effort!=th.reasoning_effort {
            return Err("session, account, checkout or permissions changed. Review the schedule".into());
        }
        Ok((th,wt))
    }

    pub(super) fn new_thread(&self,source:&Thread,worktree_id:String)->CreateThreadOptions{
        CreateThreadOptions {
            worktree_id,
            title:format!("[Scheduled] {}",self.name),
            provider:self.provider.clone(),
            profile_id:self.profile_id.clone(),
            instance_id:self.instance_id.clone(),
            model:self.model.clone(),
            reasoning_effort:self.reasoning_effort.clone(),
            policy:source.policy.clone(),
            ..Default::default()
        }
    }
}

