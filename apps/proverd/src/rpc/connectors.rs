//! Connector requests stay on the selected checkout. A missing selector must
//! never become "whichever PR is open" or a different forge on write.
use super::{DaemonHandles, GitManager, RpcError, RpcServer};
use rover_orchestrator::{
    create_pull_request, fetch_ci_failure_logs, fetch_external_issues, fetch_pr_review_comments,
    fetch_pr_status, reply_pr_comment, CreatePrOptions,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn required<'a>(raw: &'a Value, name: &str) -> Result<&'a str, RpcError> {
    raw.get(name)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| RpcError::invalid_params(format!("{name} is required")))
}

fn optional<'a>(raw: &'a Value, name: &str) -> Result<Option<&'a str>, RpcError> {
    match raw.get(name) {
        Some(v) if !v.is_string() => {
            Err(RpcError::invalid_params(format!("{name} must be a string")))
        }
        v => Ok(v.and_then(Value::as_str)),
    }
}

fn confirm(raw: &Value) -> Result<(), RpcError> {
    if raw.get("confirmed").and_then(Value::as_bool) != Some(true) {
        return Err(RpcError::permission_denied(
            "Publishing requires explicit confirmation",
        ));
    }
    Ok(())
}

fn checkout_root(path: &Path) -> Result<PathBuf, RpcError> {
    // A removed checkout must not let gh/glab rediscover a parent repository.
    if !path.is_absolute()
        || path.symlink_metadata().map_or(true, |m| !m.is_dir())
        || path
            .join(".git")
            .symlink_metadata()
            .map_or(true, |m| !(m.is_file() || m.is_dir()))
    {
        return Err(RpcError::invalid_params("Git checkout unavailable"));
    }
    Ok(path.to_owned())
}

fn root(git: &GitManager, raw: &Value) -> Result<PathBuf, RpcError> {
    let wt = git
        .git_worktree(required(raw, "worktreeId")?)
        .map_err(|_| RpcError::not_found("Git checkout not found"))?;
    if wt.status != "ready" {
        return Err(RpcError::invalid_params("Git checkout is not ready"));
    }
    checkout_root(Path::new(&wt.path))
}

pub(super) fn register(server: &Arc<RpcServer>, h: &DaemonHandles) {
    server.register_method("connectors.listIssues", move |ctx, raw| async move {
        let provider = required(&raw, "provider")?;
        let repo = ctx
            .server
            .store
            .get_repository(required(&raw, "repoId")?)
            .map_err(|_| RpcError::not_found("repository not found"))?;
        let limit = raw
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(20)
            .clamp(1, 50) as usize;
        if provider != "linear" {
            if !matches!(repo.kind.as_str(), "" | "git" | "worktree") {
                return Err(RpcError::invalid_params("Git repository required"));
            }
            checkout_root(Path::new(&repo.path))?;
        }
        let issues = fetch_external_issues(provider, Path::new(&repo.path), limit)
            .await
            .map_err(RpcError::internal)?;
        Ok(json!({"issues":issues}))
    });

    let git = h.git.clone();
    server.register_method("connectors.createPr", move |_, raw| {
        let git = git.clone();
        async move {
            confirm(&raw)?;
            let provider = required(&raw, "provider")?.to_owned();
            let root = root(&git, &raw)?;
            let branch = required(&raw, "expectedBranch")?;
            if git
                .workflow_branch(&root, false)
                .await
                .is_none_or(|(current, _)| current != branch)
            {
                return Err(RpcError::invalid_params(
                    "Branch changed. Refresh the checkout and re-confirm.",
                ));
            }
            let opts: CreatePrOptions = serde_json::from_value(raw)
                .map_err(|_| RpcError::invalid_params("Invalid PR details"))?;
            let url = create_pull_request(&provider, &root, &opts)
                .await
                .map_err(RpcError::internal)?;
            Ok(json!({"url":url}))
        }
    });

    let git = h.git.clone();
    server.register_method("connectors.pullPrComments", move |_, raw| {
        let git = git.clone();
        async move {
            if optional(&raw, "provider")?.is_some_and(|p| p != "github") {
                return Err(RpcError::invalid_params(
                    "Inline review retrieval requires GitHub",
                ));
            }
            let comments =
                fetch_pr_review_comments(&root(&git, &raw)?, required(&raw, "prNumber")?)
                    .await
                    .map_err(RpcError::internal)?;
            Ok(json!({"comments":comments}))
        }
    });

    let git = h.git.clone();
    server.register_method("connectors.getPrStatus", move |_, raw| {
        let git = git.clone();
        async move {
            let provider = optional(&raw, "provider")?.unwrap_or("github");
            match fetch_pr_status(provider, &root(&git, &raw)?, optional(&raw, "prNumber")?).await {
                Ok(pr) => Ok(json!({"pr":pr})),
                Err(err) => Ok(json!({"pr":Value::Null,"warning":err})),
            }
        }
    });
    let git = h.git.clone();
    server.register_method("connectors.getCiFailureLogs", move |_, raw| {
        let git = git.clone();
        async move {
            let provider = optional(&raw, "provider")?.unwrap_or("github");
            let (id, logs, truncated) = fetch_ci_failure_logs(
                provider,
                &root(&git, &raw)?,
                Some(required(&raw, "runId")?),
                optional(&raw, "checkName")?,
            )
            .await
            .map_err(RpcError::internal)?;
            Ok(json!({"runId":id,"logs":logs,"truncated":truncated}))
        }
    });
    let git = h.git.clone();
    server.register_method("connectors.replyPrComment", move |_, raw| {
        let git = git.clone();
        async move {
            confirm(&raw)?;
            let comment_id = raw
                .get("commentId")
                .map(|_| required(&raw, "commentId"))
                .transpose()?;
            let url = reply_pr_comment(
                required(&raw, "provider")?,
                &root(&git, &raw)?,
                required(&raw, "prNumber")?,
                comment_id,
                required(&raw, "body")?,
            )
            .await
            .map_err(RpcError::internal)?;
            Ok(json!({"posted":true,"url":url}))
        }
    });
}
