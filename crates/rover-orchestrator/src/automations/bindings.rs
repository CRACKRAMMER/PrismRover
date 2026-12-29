//! A desk schedule uses its source session as an explicit, host-approved
//! receiver. A policy/model/profile change needs a new local confirmation.
use super::*;
use rover_agent::{AgentManager, CreateThreadOptions};
use rover_protocol::{Thread,Worktree};
use rover_store::canonical_json_digest;
use serde_json::json;

impl DeskSchedule {
    fn source(&self, agent:&AgentManager) -> Result<(Thread,Worktree,String),String> {
        let src=agent.get_thread(&self.thread_id).map_err(|_|"choose an available source session")?;
        let mut wt=agent.git.get_worktree(&src.worktree_id).map_err(|_|"source checkout unavailable")?;
        if src.repo_id!=wt.repo_id || src.worktree_id!=wt.id || src.repo_id.is_empty()
            || matches!(src.lifecycle.as_str(),"archived"|"trashed")
            || src.policy=="turbo" || src.role_id.starts_with("delegate:") || src.role_id.starts_with("consult:")
            || !src.side_chat_parent_id.is_empty()
            || !agent.store.load_thread_aggregate(&src.id).is_ok_and(|a|a.lifecycle==ThreadLifecycle::Active) {
            return Err("choose an independent, active session without full access".into());
        }
        let receiver=agent.automation_receiver(&src).map_err(|e|e.to_string())?;
        if self.mode == "tree" {
            wt.branch = receiver["checkoutBranch"].as_str()
                .filter(|s| !s.is_empty() && !s.starts_with("HEAD @ "))
                .ok_or("select a local Git branch before scheduling an isolated checkout")?.to_owned();
        }
        let binding=canonical_json_digest(&json!([src.id,receiver,wt.created_at,wt.path,wt.branch,wt.target_id]));
        Ok((src,wt,binding))
    }

    /// A preview contains no prompt, path, account configuration or authority.
    pub fn review_target(agent: &AgentManager, thread_id: String, mode: String) -> Result<String, String> {
        if !matches!(mode.as_str(), "session" | "reuse" | "tree") {
            return Err("invalid schedule mode".into());
        }
        let preview = Self { thread_id, mode, ..Self::default() };
        let (_, _, binding) = preview.source(agent)?;
        Ok(binding)
    }

    pub(super) fn bind(&mut self,agent:&AgentManager)->Result<(),String>{
        let (src,wt,pin)=self.source(agent)?;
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
        let (th,wt,pin)=self.source(agent)?;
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

