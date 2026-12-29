//! One host-side binding for cron, checkout events, connectors and webhooks.
//! Resolve the selected target without side effects when arming. At dispatch
//! check the same identity again, including the backing profile and driver.
use crate::workflows::calendar::Source;
use rover_agent::{AgentManager, CreateThreadOptions};
use rover_protocol::{AutomationTrigger as Trigger, BotConfig, Thread, Worktree};
use rover_store::{canonical_json_digest, StoreError, ThreadLifecycle};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc};

struct Delivery {
    thread: Thread,
    bot: Option<BotConfig>,
    checkout: Option<Worktree>,
    digest: String,
}

fn independent(agent: &AgentManager, th: &Thread) -> Result<(), String> {
    if matches!(th.lifecycle.as_str(), "archived" | "trashed")
        || !th.side_chat_parent_id.is_empty()
        || th.role_id.starts_with("delegate:")
        || th.role_id.starts_with("consult:")
        || !agent
            .store
            .load_thread_aggregate(&th.id)
            .is_ok_and(|a| a.lifecycle == ThreadLifecycle::Active)
    {
        return Err("choose an independent active session".into());
    }
    Ok(())
}

fn create_options(t: &Trigger, worktree_id: String) -> CreateThreadOptions {
    CreateThreadOptions {
        worktree_id,
        title: format!("[Auto] {}", t.name),
        provider: t.provider.clone(),
        profile_id: t.profile_id.clone(),
        model: t.model.clone(),
        instance_id: t.instance_id.clone(),
        reasoning_effort: t.reasoning_effort.clone(),
        policy: "auto".into(),
        ..Default::default()
    }
}

fn inspect(agent: &AgentManager, t: &Trigger) -> Result<Delivery, String> {
    if t.max_budget_usd.is_some() {
        return Err("review the unsupported USD budget on the host".into());
    }
    let owner = t.owner_id.trim();
    let bot = if owner.is_empty() || owner == t.repo_id || owner == t.thread_id {
        None
    } else {
        let b = agent
            .store
            .get_bot(owner.strip_prefix("bot:").unwrap_or(owner))
            .map_err(|e| match e {
                StoreError::NotFound => "choose an existing bot",
                _ => "cannot verify selected bot",
            })?;
        if !b.enabled || (!t.repo_id.is_empty() && b.repo_id != t.repo_id) || t.mode != "reuse" {
            return Err("bot disabled or destination changed".into());
        }
        Some(b)
    };
    let th = match t.mode.as_str() {
        "reuse" => {
            if let Some(b) = &bot {
                let preview = agent.preview_bot_thread(b).map_err(|e| e.to_string())?;
                if b.thread_id.is_empty() {
                    if !t.thread_id.is_empty() {
                        return Err("bot conversation changed".into());
                    }
                    preview
                } else {
                    let existing = agent
                        .get_thread(&b.thread_id)
                        .map_err(|_| "bot session unavailable")?;
                    independent(agent, &existing)?;
                    if (existing.role_id != preview.role_id && existing.role_id != b.id)
                        || existing.repo_id != preview.repo_id
                        || existing.worktree_id != preview.worktree_id
                        || existing.provider != preview.provider
                        || existing.policy != preview.policy
                        || existing.model != preview.model
                        || existing.profile_id != preview.profile_id
                    {
                        return Err("open the bot to review its changed settings".into());
                    }
                    existing
                }
            } else {
                let current = agent
                    .get_thread(&t.thread_id)
                    .map_err(|_| "select an available conversation")?;
                independent(agent, &current)?;
                if current.role_id.starts_with("bot:") || current.repo_id.is_empty() {
                    return Err(
                        "choose the bot itself or an independent project conversation".into(),
                    );
                }
                current
            }
        }
        "session" | "tree" => {
            if !t.thread_id.is_empty() {
                return Err("an independent run must not reuse a conversation".into());
            }
            agent
                .automation_preview(create_options(t, t.worktree_id.clone()))
                .map_err(|e| e.to_string())?
        }
        _ => return Err("choose how the automation should run".into()),
    };
    if (!t.thread_id.is_empty() && th.id != t.thread_id)
        || (!t.worktree_id.is_empty() && th.worktree_id != t.worktree_id)
        || (!t.repo_id.is_empty() && th.repo_id != t.repo_id)
        || (!t.provider.is_empty() && th.provider != t.provider)
        || (!t.profile_id.is_empty() && th.profile_id != t.profile_id)
        || (!t.instance_id.is_empty() && th.instance_id != t.instance_id)
        || (!t.reasoning_effort.is_empty() && th.reasoning_effort != t.reasoning_effort)
        || (!t.model.is_empty() && th.model != t.model)
    {
        return Err("automation and receiver settings disagree".into());
    }
    let mut checkout =
        if bot.is_some() && th.repo_id.is_empty() && th.worktree_id == "wt_rover_main" {
            None
        } else {
            let wt = agent
                .git
                .get_worktree(&th.worktree_id)
                .map_err(|_| "checkout unavailable")?;
            if wt.repo_id != th.repo_id
                || agent.store.get_repository(&wt.repo_id).is_err()
                || wt.status != "ready"
                || !matches!(wt.target_id.as_str(), "" | "local")
                || (t.mode == "tree" && (!wt.git_enabled() || wt.branch.is_empty()))
            {
                return Err("choose a ready, matching local checkout".into());
            }
            Some(wt)
        };
    let recipient = agent.automation_receiver(&th).map_err(|e| e.to_string())?;
    if let Some(wt) = checkout.as_mut().filter(|_| t.mode == "tree") {
        wt.branch = recipient["checkoutBranch"]
            .as_str()
            .filter(|s| !s.is_empty() && !s.starts_with("HEAD @ "))
            .ok_or("select a local Git branch")?
            .to_owned();
    }
    let digest = canonical_json_digest(&json!([
        recipient,
        t.mode,
        t.thread_id,
        bot.as_ref()
            .map(|b| (&b.id, &b.system_prompt, &b.base_branch)),
        checkout
            .as_ref()
            .map(|w| (&w.path, &w.created_at, &w.branch, &w.target_id))
    ]));
    Ok(Delivery {
        thread: th,
        bot,
        checkout,
        digest,
    })
}

pub(crate) fn clock(t: &Trigger) -> Source {
    Source::Cron {
        expression: t.schedule_or_pattern.clone(),
        zone: "UTC".into(),
    }
}

pub(crate) async fn observe(agent: &AgentManager, t: &Trigger) -> Result<String, String> {
    let wt = agent
        .git
        .get_worktree(&t.worktree_id)
        .map_err(|_| "choose a local checkout")?;
    let root = Path::new(&wt.path);
    if wt.repo_id != t.repo_id
        || !root.is_absolute()
        || !root.is_dir()
        || !matches!(wt.target_id.as_str(), "" | "local")
        || root.canonicalize().ok().as_deref() != Some(root)
    {
        return Err("the selected checkout is no longer available".into());
    }
    if t.trigger_kind == "git_hook" {
        if !wt.git_enabled()
            || !matches!(
                t.schedule_or_pattern.as_str(),
                "" | "HEAD" | "commit" | "post-commit"
            )
        {
            return Err("choose an attached Git branch for commit changes".into());
        }
        let (branch, head) = agent
            .git
            .workflow_branch(root, true)
            .await
            .ok_or("a Git branch is required")?;
        if branch != wt.branch || head.is_empty() {
            return Err("selected branch changed".into());
        }
        return Ok(head);
    }
    let file = t.schedule_or_pattern.clone();
    let dir = root.to_owned();
    tokio::task::spawn_blocking(move || rover_git::watch_mark::file_mark(&dir, &file))
        .await
        .map_err(|_| "cannot inspect selected file")?
}

/// The host derives all receiver fields. Credential details and checkout paths
/// never go into the API response or client-generated trigger definition.
pub async fn bind_trigger(agent: &AgentManager, t: &mut Trigger, now: i64) -> Result<(), String> {
    if t.mode.is_empty() {
        t.mode = "reuse".into();
    }
    if t.mode != "reuse" && t.worktree_id.is_empty() && !t.repo_id.is_empty() {
        t.worktree_id = agent
            .store
            .list_worktrees(&t.repo_id, false)
            .map_err(|_| "checkout unavailable")?
            .into_iter()
            .find(|w| w.is_main)
            .ok_or("main checkout unavailable")?
            .id;
    }
    let delivery = inspect(agent, t)?;
    t.provider = delivery.thread.provider;
    t.model = delivery.thread.model;
    t.profile_id = delivery.thread.profile_id;
    t.instance_id = delivery.thread.instance_id;
    t.reasoning_effort = delivery.thread.reasoning_effort;
    t.repo_id = delivery.thread.repo_id;
    t.worktree_id = delivery.thread.worktree_id;
    t.receiver_digest = delivery.digest;
    t.target_status = "bound".into();
    t.next_due = 0;
    t.source_cursor.clear();
    match t.trigger_kind.as_str() {
        "cron" => {
            t.next_due = clock(t)
                .upcoming(now - now.rem_euclid(60) - 1)?
                .first()
                .ok_or("no available UTC occurrence")?
                .utc;
        }
        "git_hook" | "file_watch" => {
            t.source_cursor = observe(agent, t).await?;
        }
        "ci_failure" | "pr_review" => {
            if delivery.checkout.is_none()
                || (!t.schedule_or_pattern.is_empty()
                    && !t.schedule_or_pattern.parse::<u32>().is_ok_and(|n| n != 0))
            {
                return Err(
                    "choose a checkout and an optional positive pull request number".into(),
                );
            }
        }
        "linear_issue" if delivery.checkout.is_some() && t.schedule_or_pattern.is_empty() => {}
        "webhook" => {}
        _ => return Err("unsupported automation source".into()),
    }
    Ok(())
}

fn verified(agent: &AgentManager, t: &Trigger) -> Result<Delivery, String> {
    if !t.enabled || t.target_status != "bound" || t.receiver_digest.is_empty() {
        return Err("automation disabled or requires binding".into());
    }
    let d = inspect(agent, t)?;
    if t.receiver_digest != d.digest {
        return Err("review the changed agent or workspace".into());
    }
    Ok(d)
}

pub async fn resolve_trigger_target_thread(
    agent: &Arc<AgentManager>,
    t: &Trigger,
    now: i64,
) -> Result<String, String> {
    let d = verified(agent, t)?;
    if t.mode == "reuse" {
        if let Some(bot) = d.bot.filter(|b| b.thread_id.is_empty()) {
            return agent
                .ensure_bot_thread(&bot)
                .map(|th| th.id)
                .map_err(|e| e.to_string());
        }
        return Ok(d.thread.id);
    }
    let wt = d.checkout.ok_or("no target checkout")?;
    let worktree_id = if t.mode == "tree" {
        let slug = crate::automations::sanitize_schedule_slug(&t.name);
        let nonce = crate::automations::rand_hex(5);
        agent
            .git
            .create_worktree(rover_git::CreateWorktreeOptions {
                repo_id: wt.repo_id,
                branch: format!("wt/auto-{slug}-{now}-{nonce}"),
                base_branch: wt.branch,
                name: format!("auto-{slug}-{nonce}"),
                target_id: wt.target_id,
                run_setup: false,
                trust_setup: false,
            })
            .await
            .map_err(|_| "could not create automation worktree")?
            .id
    } else {
        wt.id
    };
    let _reservation = agent.store.claim_trigger(t).map_err(|e| e.to_string())?;
    verified(agent, t)?;
    agent
        .create_thread(create_options(t, worktree_id))
        .map(|th| th.id)
        .map_err(|e| e.to_string())
}

pub(crate) fn delivery_pin(
    agent: &AgentManager,
    t: &Trigger,
    th: &Thread,
) -> Result<Value, String> {
    let expected = verified(agent, t)?.thread;
    let mut preview = agent
        .automation_receiver(&expected)
        .map_err(|e| e.to_string())?;
    let actual = agent.automation_receiver(th).map_err(|e| e.to_string())?;
    if t.mode == "tree" {
        // The checkout is deliberately new. Its actual branch must still
        // match the linked checkout we just provisioned.
        let wt = agent
            .git
            .get_worktree(&th.worktree_id)
            .map_err(|_| "checkout unavailable")?;
        if wt.is_main || wt.repo_id != expected.repo_id || actual["checkoutBranch"] != wt.branch {
            return Err("workspace_changed: generated checkout changed".into());
        }
        for key in ["worktreeId", "checkout", "checkoutBranch"] {
            preview[key] = actual[key].clone();
        }
    }
    if (t.mode == "reuse" && expected.id != th.id) || preview != actual {
        return Err("receiver_drifted: review automation binding".into());
    }
    Ok(actual)
}
