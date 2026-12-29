//! A human decision may arrive long after an agent finished. The verifier
//! must inspect that output, not whatever happens to occupy the checkout now.
use super::WorkflowStepSpec;
use rover_agent::AgentManager;
use rover_git::GitManager;
use rover_store::DurableWorkflowRunRecord as Run;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;

const CHANGED: &str =
    "Agent output or checkout changed. Review the artifact and restart this workflow.";
const MISSING: &str = "Cannot confirm the workflow artifact. Review the output before restarting.";

async fn checkout_revision(git: &GitManager, workspace: &str) -> Result<String, String> {
    let tree = git.get_worktree(workspace).map_err(|_| MISSING)?;
    let checkout = git.delivery_checkout(&tree).map_err(|_| MISSING)?;
    // The bounded scanner includes HEAD, index, tracked edits, deletions and
    // untracked file contents. A partial scan cannot attest the entire input.
    let files = git.source_snapshot(&tree).await.map_err(|_| MISSING)?;
    if files.skipped != 0 {
        return Err(MISSING.into());
    }
    if git.delivery_checkout(&tree).map_err(|_| MISSING)? != checkout {
        return Err(CHANGED.into());
    }
    Ok(rover_store::canonical_json_digest(&json!([
        checkout,
        files.stamp
    ])))
}

pub(super) async fn capture(git: &GitManager, run: &Run, result: &mut Value) -> Result<(), String> {
    let definition: Vec<WorkflowStepSpec> =
        serde_json::from_str(&run.frozen_steps_json).map_err(|_| MISSING)?;
    let later = definition
        .get((run.current_step + 1) as usize..)
        .ok_or(MISSING)?;
    if later
        .iter()
        .take_while(|s| !matches!(s.kind.as_str(), "worktree_create" | "git_commit"))
        .any(|s| s.kind == "shell_verify")
    {
        result["checkoutRevision"] = json!(checkout_revision(git, &run.worktree_id).await?);
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    thread_id: String,
    turn: i32,
    artifact_revision: String,
    output_event_id: i64,
    output_turn: i32,
    checkout_revision: String,
    completed: bool,
}

async fn recheck(
    agent: &AgentManager,
    git: &GitManager,
    run: &Run,
    expected: &Evidence,
) -> Result<(), String> {
    if !expected.completed
        || expected.turn <= 0
        || checkout_revision(git, &run.worktree_id).await? != expected.checkout_revision
    {
        return Err(CHANGED.into());
    }
    let th = agent
        .store
        .get_thread(&expected.thread_id)
        .map_err(|_| MISSING)?;
    if th.worktree_id != run.worktree_id
        || th.repo_id != run.repo_id
        || !matches!(th.lifecycle.as_str(), "" | "active")
    {
        return Err(CHANGED.into());
    }
    let artifact = agent
        .wait_for_turn_terminal(&th.id, expected.turn, Duration::ZERO)
        .await
        .map_err(|_| CHANGED)?;
    if artifact.revision != expected.artifact_revision
        || artifact.turn != expected.output_turn
        || artifact.event_id != expected.output_event_id
    {
        return Err(CHANGED.into());
    }
    Ok(())
}

pub(super) async fn verify<T>(
    agent: &AgentManager,
    git: &GitManager,
    run: &Run,
    check: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    // Only trust the host journal. User-supplied workflow context can contain
    // arbitrary keys, even one matching a step that was skipped.
    let steps = agent
        .store
        .list_durable_workflow_steps(&run.id)
        .map_err(|_| MISSING)?;
    let producer = steps.iter().rev().find(|s| {
        s.step_index < run.current_step
            && s.status == "completed"
            && matches!(
                s.step_kind.as_str(),
                "agent_prompt" | "worktree_create" | "git_commit"
            )
    });
    let Some(entry) = producer.filter(|p| p.step_kind == "agent_prompt") else {
        return check.await;
    };
    let evidence: Evidence = serde_json::from_str(&entry.output_json).map_err(|_| MISSING)?;
    recheck(agent, git, run, &evidence).await?;
    let result = check.await?;
    recheck(agent, git, run, &evidence).await?;
    Ok(result)
}
