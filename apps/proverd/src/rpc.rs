//! Registers ALL PrismRover v1/v1.4 AND v2 JSON-RPC methods onto `RpcServer`.

use rover_agent::{
    discover_providers, list_agent_commands, list_provider_models, AgentManager,
    CreateThreadOptions, HandoffOptions, InlineCommentInput, PromptOptions, UpsertProfileInput,
};
use rover_git::{
    load_project_config, load_repo_memories_from_disk, run_verification_gates,
    write_repo_memory_to_disk, CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager,
    PushOptions,
};
use rover_net::RpcServer;
use rover_orchestrator::{
    aggregate_needs_you, build_session_dag, create_pull_request, fetch_external_issues,
    fetch_pr_review_comments, CreatePrOptions, DeskEditRequest, OrchestratorDesk,
    RacingOrchestrator, StartRacingOptions,
};
use rover_protocol::{
    AutomationTrigger, FolderLink, HistoryMessage, OrchestratorTask, PairedDevice, RepoMemoryEntry,
    RpcError, SshTargetConfig, Thread,
};
use rover_ssh::{
    discover_listening_ports, wake_and_wait, BootstrapOptions, RemoteServiceAction, SshManager,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;

pub struct DaemonHandles {
    pub instance_id: String,
    pub desktop_managed: bool,
    pub desktop_build: String,
    pub git: Arc<GitManager>,
    pub ssh: Arc<SshManager>,
    pub agent: Arc<AgentManager>,
    pub desk: Arc<OrchestratorDesk>,
    pub racing: Arc<RacingOrchestrator>,
    pub shutdown_tx: watch::Sender<bool>,
}

pub fn register_all_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    // ========================================================================
    // Engine Lifecycle & Upgrade Management (smoke-engine & upgrade-engine)
    // ========================================================================
    {
        let h = h.clone();
        server.register_method("engine.status", move |ctx, _| {
            let h = h.clone();
            async move {
                let core = ctx.server.engine.status().await;
                let busy = h.agent.has_active_work()
                    || h.git.has_work()
                    || ctx.server.pty.active_count() > 0
                    || ctx.server.engine.busy().await;
                let scheduled = h.desk.has_enabled_schedules();
                Ok(json!({
                    "managed": h.desktop_managed,
                    "instance": h.instance_id,
                    "build": h.desktop_build,
                    "desktopBuild": h.desktop_build,
                    "busy": busy,
                    "remote": false,
                    "scheduled": scheduled,
                    "core": core,
                }))
            }
        });
    }

    {
        let h = h.clone();
        server.register_method("engine.quit", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let inst = raw.get("instance").and_then(Value::as_str).unwrap_or("");
                if !inst.is_empty() && inst != h.instance_id {
                    return Err(RpcError::conflict("instance mismatch"));
                }
                let force = raw.get("force").and_then(Value::as_bool).unwrap_or(false);
                let upgrade = raw.get("upgrade").and_then(Value::as_bool).unwrap_or(false);
                let busy = h.agent.has_active_work()
                    || h.git.has_work()
                    || ctx.server.pty.active_count() > 0
                    || ctx.server.engine.busy().await;
                let scheduled = h.desk.has_enabled_schedules();
                if !force && (busy || (scheduled && !upgrade)) {
                    return Err(RpcError::conflict("work is still active"));
                }
                let tx = h.shutdown_tx.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    let _ = tx.send(true);
                });
                Ok(json!({ "accepted": true }))
            }
        });
    }

    // ========================================================================
    // Repositories, Worktrees, Git & Filesystem
    // ========================================================================
    {
        let git = h.git.clone();
        server.register_method("repo.list", move |_, _| {
            let git = git.clone();
            async move {
                let repos = git
                    .list_repositories()
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "repositories": repos }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("repo.add", move |_, raw| {
            let git = git.clone();
            async move {
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let name = raw.get("name").and_then(Value::as_str).unwrap_or("");
                let kind = raw.get("kind").and_then(Value::as_str).unwrap_or("");
                let repo = git
                    .open_workspace(path, name, kind)
                    .await
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "repository": repo }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("repo.remove", move |_, raw| {
            let git = git.clone();
            async move {
                let id = raw
                    .get("repoId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("repoId required"))?;
                let removed = git
                    .remove_repository(id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "removed": removed }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("worktree.list", move |ctx, raw| {
            let git = git.clone();
            async move {
                let repo_id = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                let worktrees = git
                    .list_worktrees(repo_id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let folder_links = ctx
                    .server
                    .store
                    .folder_links(repo_id)
                    .unwrap_or_default();
                Ok(json!({ "worktrees": worktrees, "folderLinks": folder_links }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("worktree.create", move |_, raw| {
            let git = git.clone();
            async move {
                let opts = CreateWorktreeOptions {
                    repo_id: raw.get("repoId").and_then(Value::as_str).unwrap_or("").into(),
                    name: raw.get("name").and_then(Value::as_str).unwrap_or("").into(),
                    branch: raw.get("branch").and_then(Value::as_str).unwrap_or("").into(),
                    base_branch: raw.get("baseBranch").and_then(Value::as_str).unwrap_or("").into(),
                    target_id: raw.get("targetId").and_then(Value::as_str).unwrap_or("local").into(),
                    run_setup: raw.get("runSetup").and_then(Value::as_bool).unwrap_or(true),
                };
                let wt = git
                    .create_worktree(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "worktree": wt }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("worktree.remove", move |_, raw| {
            let git = git.clone();
            async move {
                let id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("worktreeId required"))?;
                let force = raw.get("force").and_then(Value::as_bool).unwrap_or(false);
                let del_branch = raw
                    .get("deleteBranch")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let removed = git
                    .remove_worktree(id, force, del_branch)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "removed": removed }))
            }
        });
    }
    {
        server.register_method("worktree.linkFolder", move |ctx, raw| async move {
            let link: FolderLink = serde_json::from_value(raw.clone())
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let remove = raw.get("remove").and_then(Value::as_bool).unwrap_or(false);
            ctx.server
                .store
                .change_folder(&link, remove)
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let links = ctx
                .server
                .store
                .folder_links(&link.repo_id)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "links": links }))
        });
    }

    // Git review & Hunk actions
    {
        let git = h.git.clone();
        server.register_method("git.status", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("worktreeId required"))?;
                let st = git
                    .status(wid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(st).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.diff", move |_, raw| {
            let git = git.clone();
            async move {
                let opts = DiffOptions {
                    worktree_id: raw.get("worktreeId").and_then(Value::as_str).unwrap_or("").into(),
                    base_ref: raw.get("baseRef").and_then(Value::as_str).unwrap_or("").into(),
                    staged: raw.get("staged").and_then(Value::as_bool).unwrap_or(false),
                    path: raw.get("path").and_then(Value::as_str).unwrap_or("").into(),
                    ignore_whitespace: raw
                        .get("ignoreWhitespace")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    include_images: raw
                        .get("includeImages")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                };
                let diff = git
                    .diff(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(diff).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.stage", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let patch = raw.get("patch").and_then(Value::as_str).unwrap_or("");
                if !patch.trim().is_empty() {
                    git.apply_patch_stage(wid, patch)
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "staged": true }));
                }
                let all = raw.get("all").and_then(Value::as_bool).unwrap_or(false);
                let paths: Vec<String> = raw
                    .get("paths")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                git.stage(wid, &paths, all)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true, "staged": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.unstage", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let patch = raw.get("patch").and_then(Value::as_str).unwrap_or("");
                if !patch.trim().is_empty() {
                    git.apply_patch_unstage(wid, patch)
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "unstaged": true }));
                }
                let all = raw.get("all").and_then(Value::as_bool).unwrap_or(false);
                let paths: Vec<String> = raw
                    .get("paths")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                git.unstage(wid, &paths, all)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true, "unstaged": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.discard", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let patch = raw.get("patch").and_then(Value::as_str).unwrap_or("");
                let paths: Vec<String> = raw
                    .get("paths")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                git.discard_changes(wid, &paths, patch)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "discarded": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.stageHunk", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let idx = raw.get("hunkIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                git.stage_hunk(wid, path, idx)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.unstageHunk", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let idx = raw.get("hunkIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                git.unstage_hunk(wid, path, idx)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.discardHunk", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let idx = raw.get("hunkIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                git.discard_hunk(wid, path, idx)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "ok": true }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.commit", move |_, raw| {
            let git = git.clone();
            async move {
                let op_id = raw
                    .get("operationId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let opts = CommitOptions {
                    worktree_id: raw.get("worktreeId").and_then(Value::as_str).unwrap_or("").into(),
                    message: raw.get("message").and_then(Value::as_str).unwrap_or("").into(),
                    amend: raw.get("amend").and_then(Value::as_bool).unwrap_or(false),
                    expected_index_tree: raw
                        .get("expectedIndexTree")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .into(),
                };
                let git_c = git.clone();
                git.run_operation(&op_id, &raw, move || async move {
                    let res = git_c.commit(opts).await?;
                    Ok(serde_json::to_value(res).unwrap_or_else(|_| json!({})))
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.draftCommit", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let message = git
                    .draft_commit_message(wid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "message": message }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.push", move |_, raw| {
            let git = git.clone();
            async move {
                let opts = PushOptions {
                    worktree_id: raw.get("worktreeId").and_then(Value::as_str).unwrap_or("").into(),
                    remote: raw.get("remote").and_then(Value::as_str).unwrap_or("origin").into(),
                    branch: raw.get("branch").and_then(Value::as_str).unwrap_or("").into(),
                    set_upstream: raw.get("setUpstream").and_then(Value::as_bool).unwrap_or(false),
                    force_with_lease: raw
                        .get("forceWithLease")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                };
                let res = git
                    .push(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("git.branches", move |_, raw| {
            let git = git.clone();
            async move {
                let rid = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                let branches = git
                    .list_branches(rid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "branches": branches }))
            }
        });
    }

    // Filesystem
    {
        let git = h.git.clone();
        server.register_method("fs.listTree", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let entries = git
                    .list_tree(wid, path)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "entries": entries }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.searchFiles", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let q = raw.get("query").and_then(Value::as_str).unwrap_or("");
                let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(50) as usize;
                let files = git
                    .search_files(wid, q, limit)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "files": files }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.readFile", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let res = git
                    .read_file(wid, path)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.writeFile", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let content = raw.get("content").and_then(Value::as_str).unwrap_or("");
                let encoding = raw.get("encoding").and_then(Value::as_str).unwrap_or("utf8");
                let res = git
                    .write_file(wid, path, content, encoding, false)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.createFile", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let content = raw.get("content").and_then(Value::as_str).unwrap_or("");
                let res = git
                    .write_file(wid, path, content, "utf8", true)
                    .map_err(|e| RpcError::conflict(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // Checkpoints
    {
        let git = h.git.clone();
        server.register_method("checkpoint.list", move |_, raw| {
            let git = git.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let checkpoints = git
                    .list_checkpoints(tid)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "checkpoints": checkpoints }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("checkpoint.diff", move |_, raw| {
            let git = git.clone();
            async move {
                let cid = raw.get("checkpointId").and_then(Value::as_str).unwrap_or("");
                let diff = git
                    .diff_checkpoint(cid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(diff).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("checkpoint.preview", move |_, raw| {
            let git = git.clone();
            async move {
                let cid = raw.get("checkpointId").and_then(Value::as_str).unwrap_or("");
                let prev = git
                    .preview_rollback(cid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(prev).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("checkpoint.rollback", move |_, raw| {
            let git = git.clone();
            async move {
                let cid = raw.get("checkpointId").and_then(Value::as_str).unwrap_or("");
                let cp = git
                    .rollback_checkpoint(cid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let restored_turn = cp.turn;
                Ok(json!({ "checkpoint": cp, "restoredTurn": restored_turn }))
            }
        });
    }

    // ========================================================================
    // SSH, Port Forwarding, Auto-Discovery & WOL
    // ========================================================================
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.listTargets", move |_, _| {
            let ssh = ssh.clone();
            async move {
                let targets = ssh
                    .list_targets()
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "targets": targets }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.upsertTarget", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let target: SshTargetConfig = serde_json::from_value(
                    raw.get("target").cloned().unwrap_or(raw),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let saved = ssh
                    .upsert_target(target)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "target": saved }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.deleteTarget", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw
                    .get("targetId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("targetId required"))?;
                let deleted = ssh
                    .delete_target(id)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.connect", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw
                    .get("targetId")
                    .or_else(|| raw.get("host"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("targetId required"))?;
                let target = ssh
                    .connect(id)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "target": target }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.bootstrap", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let opts: BootstrapOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let res = ssh
                    .bootstrap(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.remoteService", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw.get("targetId").and_then(Value::as_str).unwrap_or("");
                let action = match raw.get("action").and_then(Value::as_str).unwrap_or("status") {
                    "start" => RemoteServiceAction::Start,
                    "stop" => RemoteServiceAction::Stop,
                    "upgrade" => RemoteServiceAction::Upgrade,
                    "clean" => RemoteServiceAction::Clean,
                    _ => RemoteServiceAction::Status,
                };
                let status = ssh
                    .remote_service(id, action)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "status": status.trim() }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("ssh.openPty", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw.get("targetId").and_then(Value::as_str).unwrap_or("");
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let cols = raw.get("cols").and_then(Value::as_u64).unwrap_or(120) as u16;
                let rows = raw.get("rows").and_then(Value::as_u64).unwrap_or(36) as u16;
                let handle = ssh
                    .open_remote_pty(id, wid, cols, rows)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "session": handle.metadata() }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("port.forward", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let target_id = raw.get("targetId").and_then(Value::as_str).unwrap_or("local");
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let rhost = raw.get("remoteHost").and_then(Value::as_str).unwrap_or("127.0.0.1");
                let rport = raw.get("remotePort").and_then(Value::as_u64).unwrap_or(0) as u16;
                let lport = raw.get("localPort").and_then(Value::as_u64).unwrap_or(0) as u16;
                let label = raw.get("label").and_then(Value::as_str).unwrap_or("");
                let pf = if target_id == "local" || target_id.is_empty() {
                    ssh.ports()
                        .create_local_forward(wid, rhost, rport, lport, label, false)
                        .await
                        .map_err(RpcError::internal)?
                } else {
                    ssh.forward_remote_port(target_id, wid, rhost, rport, lport, label)
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                };
                Ok(json!({ "forward": pf }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("port.list", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                Ok(json!({ "forwards": ssh.ports().list(wid) }))
            }
        });
    }
    {
        let ssh = h.ssh.clone();
        server.register_method("port.remove", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw
                    .get("forwardId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                Ok(json!({ "removed": ssh.ports().remove(id) }))
            }
        });
    }
    {
        server.register_method("port.discover", move |_, _| async move {
            let ports = discover_listening_ports(&[7420]);
            Ok(json!({ "ports": ports }))
        });
    }
    {
        server.register_method("wol.wake", move |_, raw| async move {
            let mac = raw
                .get("mac")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("mac address is required"))?;
            let broadcast = raw.get("broadcastAddr").and_then(Value::as_str);
            let port = raw.get("port").and_then(Value::as_u64).unwrap_or(9) as u16;
            let probe = raw.get("probeAddr").and_then(Value::as_str).unwrap_or("");
            let timeout = raw.get("timeoutSec").and_then(Value::as_u64).unwrap_or(30);
            let elapsed_ms = wake_and_wait(mac, broadcast, port, probe, Duration::from_secs(timeout))
                .await
                .map_err(RpcError::internal)?;
            Ok(json!({ "awake": true, "elapsedMs": elapsed_ms }))
        });
    }

    // ========================================================================
    // API Profiles, Providers, Threads, Permissions, Questions & Desk
    // ========================================================================
    {
        let agent = h.agent.clone();
        server.register_method("provider.listProfiles", move |_, _| {
            let agent = agent.clone();
            async move { Ok(json!({ "profiles": agent.profiles.list() })) }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.upsertProfile", move |_, raw| {
            let agent = agent.clone();
            async move {
                let input: UpsertProfileInput = serde_json::from_value(
                    raw.get("profile").cloned().unwrap_or(raw),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let profile = agent
                    .profiles
                    .upsert(input)
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "profile": profile }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.deleteProfile", move |_, raw| {
            let agent = agent.clone();
            async move {
                let id = raw
                    .get("profileId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("profileId required"))?;
                let deleted = agent
                    .profiles
                    .delete(id)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.listProviders", move |_, _| {
            let agent = agent.clone();
            async move {
                let providers = discover_providers(&agent.product, &agent.profiles);
                Ok(json!({ "providers": providers }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.listModels", move |_, raw| {
            let agent = agent.clone();
            async move {
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("api");
                let models = list_provider_models(provider, &agent.profiles);
                Ok(json!({ "models": models }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("agent.listCommands", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("");
                let path = git
                    .get_worktree(wid)
                    .map(|w| w.path)
                    .unwrap_or_else(|_| ".".to_string());
                let commands = list_agent_commands(Path::new(&path), provider);
                Ok(json!({ "commands": commands }))
            }
        });
    }

    {
        let agent = h.agent.clone();
        server.register_method("thread.create", move |_, raw| {
            let agent = agent.clone();
            async move {
                let opts: CreateThreadOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let thread = agent
                    .create_thread(opts)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        let desk = h.desk.clone();
        server.register_method("thread.list", move |_, raw| {
            let agent = agent.clone();
            let desk = desk.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let rid = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                let threads = agent
                    .list_threads(wid, rid)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({
                    "threads": threads,
                    "desk": desk.snapshot(),
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.get", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let thread = agent
                    .get_thread(tid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let events = agent
                    .thread_events(tid, 0, 1000)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let checkpoints = ctx
                    .server
                    .store
                    .list_checkpoints(tid)
                    .unwrap_or_default();
                let pending_permissions = ctx
                    .server
                    .store
                    .list_permissions(tid, "pending")
                    .unwrap_or_default();
                let pending_questions: Vec<_> = agent
                    .list_pending_questions()
                    .into_iter()
                    .filter(|q| q.thread_id == tid)
                    .collect();
                Ok(json!({
                    "thread": thread,
                    "events": events,
                    "checkpoints": checkpoints,
                    "pendingPermissions": pending_permissions,
                    "pendingQuestions": pending_questions,
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.events", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let after = raw.get("afterEventId").and_then(Value::as_i64).unwrap_or(0);
                let limit = raw.get("limit").and_then(Value::as_i64).unwrap_or(200) as i32;
                let events = agent
                    .thread_events(tid, after, limit)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "events": events }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.prompt", move |_, raw| {
            let agent = agent.clone();
            async move {
                let opts: PromptOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let thread = agent
                    .prompt(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let turn = thread.turn_count;
                Ok(json!({ "turn": turn, "accepted": true, "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.cancel", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let cancelled = agent
                    .cancel_turn(tid)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "cancelled": cancelled }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.setViewMode", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let mode = raw.get("viewMode").and_then(Value::as_str).unwrap_or("chat");
                let thread = agent
                    .set_view_mode(tid, mode)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.setPolicy", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let policy = raw.get("policy").and_then(Value::as_str).unwrap_or("auto");
                let thread = agent
                    .set_policy(tid, policy)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.handoff", move |_, raw| {
            let agent = agent.clone();
            async move {
                let opts: HandoffOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let thread = agent
                    .handoff(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.fork", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let parent_id = raw
                    .get("threadId")
                    .or_else(|| raw.get("parentThreadId"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let message_id = raw
                    .get("messageId")
                    .or_else(|| raw.get("eventId"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("messageId required"))?;
                let parent = agent
                    .get_thread(parent_id)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let mut child = Thread {
                    id: format!("th_{:012x}", rand::random::<u64>()),
                    worktree_id: parent.worktree_id.clone(),
                    repo_id: parent.repo_id.clone(),
                    target_id: parent.target_id.clone(),
                    title: raw
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&parent.title)
                        .to_string(),
                    provider: parent.provider,
                    role_id: parent.role_id,
                    profile_id: parent.profile_id,
                    model: parent.model,
                    status: "idle".into(),
                    view_mode: "chat".into(),
                    policy: parent.policy,
                    ..Default::default()
                };
                ctx.server
                    .store
                    .fork_conversation(&mut child, parent_id, message_id)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "thread": child }))
            }
        });
    }
    {
        server.register_method("thread.import", move |ctx, raw| async move {
            let wid = raw
                .get("worktreeId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("worktreeId required"))?;
            let items: Vec<HistoryMessage> = serde_json::from_value(
                raw.get("messages").cloned().unwrap_or_else(|| json!([])),
            )
            .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let mut child = Thread {
                id: format!("th_{:012x}", rand::random::<u64>()),
                worktree_id: wid.to_string(),
                repo_id: raw.get("repoId").and_then(Value::as_str).unwrap_or("").into(),
                target_id: "local".into(),
                title: raw.get("title").and_then(Value::as_str).unwrap_or("Imported").into(),
                provider: raw.get("provider").and_then(Value::as_str).unwrap_or("api").into(),
                status: "idle".into(),
                view_mode: "chat".into(),
                policy: "auto".into(),
                ..Default::default()
            };
            ctx.server
                .store
                .import_conversation(&mut child, &items)
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            Ok(json!({ "thread": child }))
        });
    }

    {
        let agent = h.agent.clone();
        server.register_method("review.sendInlineComments", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let comments: Vec<InlineCommentInput> = serde_json::from_value(
                    raw.get("comments").cloned().unwrap_or_else(|| json!([])),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let thread = agent
                    .send_inline_comments(tid, comments)
                    .await
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        server.register_method("permission.list", move |ctx, raw| async move {
            let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let status = raw.get("status").and_then(Value::as_str).unwrap_or("pending");
            let permissions = ctx
                .server
                .store
                .list_permissions(tid, status)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "permissions": permissions }))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("permission.resolve", move |_, raw| {
            let agent = agent.clone();
            async move {
                let pid = raw.get("permissionId").and_then(Value::as_str).unwrap_or("");
                let decision = raw.get("decision").and_then(Value::as_str).unwrap_or("deny");
                let reason = raw.get("reason").and_then(Value::as_str).unwrap_or("");
                let perm = agent
                    .resolve_permission(pid, decision, reason)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                Ok(json!({ "permission": perm }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("question.list", move |_, _| {
            let agent = agent.clone();
            async move { Ok(json!({ "questions": agent.list_pending_questions() })) }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("question.answer", move |_, raw| {
            let agent = agent.clone();
            async move {
                let qid = raw.get("questionId").and_then(Value::as_str).unwrap_or("");
                let answers: HashMap<String, Vec<String>> = serde_json::from_value(
                    raw.get("answers").cloned().unwrap_or_else(|| json!({})),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let q = agent
                    .answer_question(qid, answers)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                Ok(json!({ "question": q }))
            }
        });
    }

    // Desk, Appearance, References & Pairing
    {
        let desk = h.desk.clone();
        server.register_method("desk.edit", move |_, raw| {
            let desk = desk.clone();
            async move {
                let req: DeskEditRequest = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let state = desk.edit(req).map_err(RpcError::invalid_params)?;
                Ok(json!({ "ok": true, "desk": state }))
            }
        });
    }
    {
        server.register_method("appearance.get", move |ctx, _| async move {
            let raw = ctx.server.store.get_meta("rover.appearance").unwrap_or_else(|_| "{}".into());
            let val: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
            Ok(val)
        });
    }
    {
        server.register_method("appearance.save", move |ctx, raw| async move {
            let encoded = serde_json::to_string(&raw).unwrap_or_else(|_| "{}".into());
            ctx.server
                .store
                .set_meta("rover.appearance", &encoded)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(raw)
        });
    }
    {
        server.register_method("reference.preview", move |ctx, raw| async move {
            let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let before = raw.get("before").and_then(Value::as_i64).unwrap_or(0);
            let event = raw.get("event").and_then(Value::as_str).unwrap_or("");
            let msgs = ctx
                .server
                .store
                .reference_messages(tid, before, event)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "messages": msgs }))
        });
    }
    {
        server.register_method("pair.list", move |ctx, _| async move {
            let devices = ctx
                .server
                .store
                .devices()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "devices": devices }))
        });
    }
    {
        server.register_method("pair.update", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let dev = PairedDevice {
                id: raw.get("id").and_then(Value::as_str).unwrap_or("").into(),
                name: raw.get("name").and_then(Value::as_str).unwrap_or("").into(),
                digest: raw.get("digest").and_then(Value::as_str).unwrap_or("").into(),
                fingerprint: raw.get("fingerprint").and_then(Value::as_str).unwrap_or("").into(),
                access: raw.get("access").and_then(Value::as_str).unwrap_or("view").into(),
            };
            ctx.server
                .store
                .save_device(&dev)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            ctx.server.device_changed(&dev.id);
            Ok(json!({ "ok": true }))
        });
    }

    // ========================================================================
    // Rust v2 RPC Methods (Context Engine, Telemetry, Needs You, Verification,
    // Parallel Racing, Session DAG, Repo Memory, Tasks, Automations, Connectors)
    // ========================================================================
    {
        let agent = h.agent.clone();
        server.register_method("context.status", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let st = agent
                    .context_status(tid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                serde_json::to_value(st).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let agent = h.agent.clone();
        let git = h.git.clone();
        server.register_method("review.exportAuditBundle", move |ctx, raw| {
            let agent = agent.clone();
            let git = git.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let thread = agent
                    .get_thread(tid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&thread.worktree_id);
                let events = agent.thread_events(tid, 0, 500).unwrap_or_default();
                let checkpoints = ctx.server.store.list_checkpoints(tid).unwrap_or_default();
                let reports = ctx
                    .server
                    .store
                    .list_verification_reports(tid)
                    .unwrap_or_default();
                let diff = git
                    .diff(DiffOptions {
                        worktree_id: wid.to_string(),
                        ..Default::default()
                    })
                    .await
                    .ok();
                let mut md = format!(
                    "# PrismRover Audit Bundle: {}\n\n- **Thread**: `{}`\n- **Provider / Model**: `{}` / `{}`\n- **Status**: `{}` | **Policy**: `{}`\n- **Tokens**: in={} (cached={}) out={} | **Est. Cost**: ${:.4}\n\n## Verification Reports ({})\n",
                    thread.title,
                    thread.id,
                    thread.provider,
                    thread.model,
                    thread.status,
                    thread.policy,
                    thread.input_tokens,
                    thread.cached_input_tokens,
                    thread.output_tokens,
                    thread.estimated_cost_usd.unwrap_or(0.0),
                    reports.len(),
                );
                for rep in &reports {
                    md.push_str(&format!(
                        "- Turn {} (auto-fix round {}): **{}**\n",
                        rep.turn,
                        rep.auto_fix_round,
                        if rep.passed { "PASSED" } else { "FAILED" }
                    ));
                    for c in &rep.checks {
                        md.push_str(&format!(
                            "  - `{}` (`{}`): {} ({}ms)\n",
                            c.name,
                            c.command,
                            if c.passed { "PASS" } else { "FAIL" },
                            c.duration_ms
                        ));
                    }
                }
                md.push_str(&format!("\n## Checkpoints ({})\n", checkpoints.len()));
                for cp in &checkpoints {
                    md.push_str(&format!(
                        "- Turn {} `{}` (+{} -{}): {}\n",
                        cp.turn, cp.git_ref, cp.additions, cp.deletions, cp.summary
                    ));
                }
                md.push_str(&format!("\n## Timeline Events ({})\n", events.len()));
                for ev in &events {
                    let preview = serde_json::to_string(&ev.payload).unwrap_or_default();
                    let short = if preview.len() > 240 {
                        format!("{}...", &preview[..240])
                    } else {
                        preview
                    };
                    md.push_str(&format!("- [turn {}] `{}`: {}\n", ev.turn, ev.kind, short));
                }
                if let Some(d) = diff {
                    md.push_str(&format!(
                        "\n## Working Tree Diff ({} files, +{} -{})\n",
                        d.files.len(),
                        d.total_additions,
                        d.total_deletions
                    ));
                    for f in &d.files {
                        md.push_str(&format!("### `{}` (+{} -{})\n", f.path, f.additions, f.deletions));
                        if !f.raw_patch.is_empty() {
                            md.push_str("```diff\n");
                            md.push_str(&f.raw_patch);
                            md.push_str("\n```\n");
                        }
                    }
                }
                let file_name = format!("prismrover-audit-{}.md", thread.id);
                Ok(json!({ "markdown": md, "fileName": file_name }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("context.compact", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let reason = raw.get("reason").and_then(Value::as_str).unwrap_or("manual");
                let rec = agent
                    .compact_context(tid, reason)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "record": rec, "compaction": rec }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        let make_usage = move |ctx: rover_net::RpcContext, raw: Value, agent: Arc<AgentManager>| async move {
            let since = raw.get("since").and_then(Value::as_str).unwrap_or("");
            let budget = agent.cfg.lock().expect("cfg").telemetry.daily_budget_usd;
            let summary = ctx
                .server
                .store
                .usage_summary(since, budget)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "totalInputTokens": summary.total_input_tokens,
                "totalCachedInputTokens": summary.total_cached_input_tokens,
                "totalOutputTokens": summary.total_output_tokens,
                "cacheHitRate": summary.cache_hit_rate,
                "totalEstimatedCostUsd": summary.total_cost_usd,
                "dailyEstimatedCostUsd": summary.total_cost_usd,
                "dailyBudgetUsd": summary.daily_budget_usd.unwrap_or(0.0),
                "budgetExceeded": summary.budget_exceeded,
                "entries": [],
            }))
        };
        let a1 = agent.clone();
        server.register_method("telemetry.usage", move |ctx, raw| make_usage(ctx, raw, a1.clone()));
        server.register_method("usage.summary", move |ctx, raw| make_usage(ctx, raw, agent.clone()));
    }
    {
        let agent = h.agent.clone();
        let update_budget = move |raw: Value, agent: Arc<AgentManager>| async move {
            let mut cfg = agent.cfg.lock().expect("cfg").clone();
            if let Some(b) = raw.get("dailyBudgetUsd") {
                cfg.telemetry.daily_budget_usd = b.as_f64().filter(|v| *v > 0.0);
            }
            if let Some(p) = raw.get("pauseOnBudgetExceeded").and_then(Value::as_bool) {
                cfg.telemetry.pause_on_budget_exceeded = p;
            }
            if let Some(cid) = raw.get("compactionProfileId").and_then(Value::as_str) {
                cfg.telemetry.compaction_profile_id = cid.to_string();
            }
            if let Some(jid) = raw.get("judgeProfileId").and_then(Value::as_str) {
                cfg.telemetry.judge_profile_id = jid.to_string();
            }
            agent.update_config(cfg.clone());
            let mut val = serde_json::to_value(&cfg.telemetry).unwrap_or_else(|_| json!({}));
            if let Some(obj) = val.as_object_mut() {
                obj.insert("saved".into(), json!(true));
            }
            Ok(val)
        };
        let a1 = agent.clone();
        server.register_method("telemetry.updateBudget", move |_, raw| update_budget(raw, a1.clone()));
        server.register_method("usage.setBudget", move |_, raw| update_budget(raw, agent.clone()));
    }
    {
        let agent = h.agent.clone();
        server.register_method("policy.getRules", move |_, _| {
            let agent = agent.clone();
            async move {
                let cfg = agent.cfg.lock().expect("cfg").clone();
                Ok(json!({
                    "rules": {
                        "allowCommands": cfg.policy.allow_commands,
                        "denyCommands": cfg.policy.deny_commands,
                        "protectedPaths": cfg.policy.protected_paths,
                        "secretScanEnabled": cfg.policy.secret_scan,
                        "maxAutoFixRetries": 2,
                        "dailyBudgetUsd": cfg.telemetry.daily_budget_usd.unwrap_or(0.0),
                        "compactionProfileId": cfg.telemetry.compaction_profile_id,
                        "judgeProfileId": cfg.telemetry.judge_profile_id,
                    }
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("policy.setRules", move |_, raw| {
            let agent = agent.clone();
            async move {
                let rules = raw.get("rules").unwrap_or(&raw);
                let mut cfg = agent.cfg.lock().expect("cfg").clone();
                if let Some(v) = rules.get("allowCommands").and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok()) {
                    cfg.policy.allow_commands = v;
                }
                if let Some(v) = rules.get("denyCommands").and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok()) {
                    cfg.policy.deny_commands = v;
                }
                if let Some(v) = rules.get("protectedPaths").and_then(|v| serde_json::from_value::<Vec<String>>(v.clone()).ok()) {
                    cfg.policy.protected_paths = v;
                }
                if let Some(b) = rules.get("secretScanEnabled").and_then(Value::as_bool) {
                    cfg.policy.secret_scan = b;
                }
                if let Some(b) = rules.get("dailyBudgetUsd").and_then(Value::as_f64) {
                    cfg.telemetry.daily_budget_usd = if b > 0.0 { Some(b) } else { None };
                }
                if let Some(s) = rules.get("compactionProfileId").and_then(Value::as_str) {
                    cfg.telemetry.compaction_profile_id = s.to_string();
                }
                if let Some(s) = rules.get("judgeProfileId").and_then(Value::as_str) {
                    cfg.telemetry.judge_profile_id = s.to_string();
                }
                agent.update_config(cfg.clone());
                Ok(json!({
                    "rules": {
                        "allowCommands": cfg.policy.allow_commands,
                        "denyCommands": cfg.policy.deny_commands,
                        "protectedPaths": cfg.policy.protected_paths,
                        "secretScanEnabled": cfg.policy.secret_scan,
                        "maxAutoFixRetries": rules.get("maxAutoFixRetries").and_then(Value::as_u64).unwrap_or(2),
                        "dailyBudgetUsd": cfg.telemetry.daily_budget_usd.unwrap_or(0.0),
                        "compactionProfileId": cfg.telemetry.compaction_profile_id,
                        "judgeProfileId": cfg.telemetry.judge_profile_id,
                    }
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("needsYou.list", move |_, _| {
            let agent = agent.clone();
            async move { Ok(json!({ "items": aggregate_needs_you(&agent) })) }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("verification.run", move |ctx, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let wt = git
                    .get_worktree(wid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let pcfg = load_project_config(Path::new(&wt.path))
                    .ok()
                    .flatten()
                    .and_then(|c| c.verification)
                    .ok_or_else(|| RpcError::invalid_params("no verification checks in prover.yaml"))?;
                let rep = run_verification_gates(Path::new(&wt.path), &wt.id, tid, 0, 0, &pcfg)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let _ = ctx.server.store.save_verification_report(rep.clone());
                Ok(json!({ "report": rep }))
            }
        });
    }
    {
        server.register_method("verification.list", move |ctx, raw| async move {
            let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let reports = ctx
                .server
                .store
                .list_verification_reports(tid)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "reports": reports }))
        });
    }

    // Parallel Racing + Auto Judge
    {
        let racing = h.racing.clone();
        server.register_method("racing.start", move |_, raw| {
            let racing = racing.clone();
            async move {
                let opts: StartRacingOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let session = racing.start(opts).await.map_err(RpcError::invalid_params)?;
                Ok(json!({ "session": session }))
            }
        });
    }
    {
        let racing = h.racing.clone();
        server.register_method("racing.judge", move |_, raw| {
            let racing = racing.clone();
            async move {
                let sid = raw.get("sessionId").and_then(Value::as_str).unwrap_or("");
                let session = racing.judge(sid).await.map_err(RpcError::internal)?;
                Ok(json!({ "session": session }))
            }
        });
    }
    {
        let racing = h.racing.clone();
        server.register_method("racing.adopt", move |_, raw| {
            let racing = racing.clone();
            async move {
                let sid = raw.get("sessionId").and_then(Value::as_str).unwrap_or("");
                let wid = raw.get("winnerThreadId").and_then(Value::as_str).unwrap_or("");
                let clean = raw
                    .get("cleanupLosers")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let session = racing
                    .adopt(sid, wid, clean)
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "session": session }))
            }
        });
    }
    {
        let racing = h.racing.clone();
        let list_fn = move |raw: Value, racing: Arc<RacingOrchestrator>| async move {
            let rid = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let sessions = racing.list(rid).map_err(RpcError::internal)?;
            let single = if !id.is_empty() {
                sessions.iter().find(|s| s.id == id).cloned()
            } else {
                sessions.first().cloned()
            };
            Ok(json!({ "sessions": sessions, "session": single }))
        };
        let r1 = racing.clone();
        server.register_method("racing.list", move |_, raw| list_fn(raw, r1.clone()));
        server.register_method("racing.get", move |_, raw| list_fn(raw, racing.clone()));
    }

    // Session DAG
    {
        server.register_method("dag.get", move |ctx, raw| async move {
            let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let dag = build_session_dag(&ctx.server.store, tid).map_err(RpcError::internal)?;
            serde_json::to_value(dag).map_err(|e| RpcError::internal(e.to_string()))
        });
    }
    {
        server.register_method("dag.tree", move |ctx, raw| async move {
            let repo_id = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
            let threads = ctx
                .server
                .store
                .list_threads("", repo_id)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let stored_edges = ctx
                .server
                .store
                .list_dag_edges("")
                .unwrap_or_default();
            let mut edges: Vec<Value> = stored_edges
                .iter()
                .map(|e| {
                    json!({
                        "id": e.id,
                        "parentThreadId": e.parent_thread_id,
                        "childThreadId": e.child_thread_id,
                        "relation": if e.label.is_empty() { "fork" } else { e.label.as_str() },
                        "createdAt": e.created_at,
                    })
                })
                .collect();
            let mut nodes = Vec::new();
            for th in &threads {
                nodes.push(json!({
                    "id": th.id,
                    "kind": "thread",
                    "threadId": th.id,
                    "label": th.title,
                    "status": th.status,
                    "provider": th.provider,
                    "additions": th.additions,
                    "deletions": th.deletions,
                    "createdAt": th.created_at,
                }));
                if !th.parent_thread_id.is_empty()
                    && !stored_edges.iter().any(|e| e.parent_thread_id == th.parent_thread_id && e.child_thread_id == th.id)
                {
                    edges.push(json!({
                        "id": format!("edge_{}_{}", th.parent_thread_id, th.id),
                        "parentThreadId": th.parent_thread_id,
                        "childThreadId": th.id,
                        "relation": "sub_worker",
                        "createdAt": th.created_at,
                    }));
                }
                for cp in ctx.server.store.list_checkpoints(&th.id).unwrap_or_default() {
                    nodes.push(json!({
                        "id": cp.id,
                        "kind": "checkpoint",
                        "threadId": th.id,
                        "turn": cp.turn,
                        "label": if cp.summary.is_empty() { format!("Turn {}", cp.turn) } else { cp.summary },
                        "additions": cp.additions,
                        "deletions": cp.deletions,
                        "createdAt": cp.created_at,
                    }));
                }
            }
            Ok(json!({ "nodes": nodes, "edges": edges }))
        });
    }

    // Repo Memory (.prover/memory/)
    {
        let git = h.git.clone();
        server.register_method("memory.list", move |ctx, raw| {
            let git = git.clone();
            async move {
                let rid = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                if let Ok(repo) = ctx.server.store.get_repository(rid) {
                    if let Ok(disk) = load_repo_memories_from_disk(Path::new(&repo.path), rid) {
                        for m in &disk {
                            let _ = ctx.server.store.upsert_repo_memory(m.clone());
                        }
                    }
                }
                let _ = git;
                let memories = ctx
                    .server
                    .store
                    .list_repo_memories(rid)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "memories": memories }))
            }
        });
    }
    {
        server.register_method("memory.upsert", move |ctx, raw| async move {
            let entry: RepoMemoryEntry = serde_json::from_value(
                raw.get("memory").cloned().unwrap_or(raw),
            )
            .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            if let Ok(repo) = ctx.server.store.get_repository(&entry.repo_id) {
                let _ = write_repo_memory_to_disk(Path::new(&repo.path), &entry);
            }
            ctx.server
                .store
                .upsert_repo_memory(entry.clone())
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "memory": entry }))
        });
    }
    {
        server.register_method("memory.delete", move |ctx, raw| async move {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let deleted = ctx
                .server
                .store
                .delete_repo_memory(id)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "deleted": deleted }))
        });
    }

    // Bot/Role Tasks & Event-Driven Automations
    {
        let list_tasks = move |ctx: rover_net::RpcContext, raw: Value| async move {
            let owner = raw
                .get("ownerId")
                .or_else(|| raw.get("roleId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let tasks = ctx
                .server
                .store
                .list_orchestrator_tasks(owner)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "tasks": tasks }))
        };
        server.register_method("task.list", list_tasks);
        server.register_method("orchestrator.listTasks", list_tasks);
    }
    {
        let upsert_task = move |ctx: rover_net::RpcContext, raw: Value| async move {
            let task: OrchestratorTask = serde_json::from_value(
                raw.get("task").cloned().unwrap_or(raw),
            )
            .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            ctx.server
                .store
                .upsert_orchestrator_task(task.clone())
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "task": task }))
        };
        server.register_method("task.upsert", upsert_task);
        server.register_method("orchestrator.upsertTask", upsert_task);
    }
    {
        server.register_method("automation.listTriggers", move |ctx, raw| async move {
            let owner = raw.get("ownerId").and_then(Value::as_str).unwrap_or("");
            let triggers = ctx
                .server
                .store
                .list_automation_triggers(owner)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "triggers": triggers }))
        });
    }
    {
        server.register_method("automation.upsertTrigger", move |ctx, raw| async move {
            let trigger: AutomationTrigger = serde_json::from_value(
                raw.get("trigger").cloned().unwrap_or(raw),
            )
            .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            ctx.server
                .store
                .upsert_automation_trigger(&trigger)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "trigger": trigger }))
        });
    }
    {
        server.register_method("automation.deleteTrigger", move |ctx, raw| async move {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let deleted = ctx
                .server
                .store
                .delete_automation_trigger(id)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "deleted": deleted }))
        });
    }

    // Issue & PR Connectors
    {
        server.register_method("connectors.listIssues", move |ctx, raw| async move {
            let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("github");
            let rid = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
            let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
            let repo_path = ctx
                .server
                .store
                .get_repository(rid)
                .map(|r| r.path)
                .unwrap_or_else(|_| ".".to_string());
            let issues = fetch_external_issues(provider, Path::new(&repo_path), limit)
                .await
                .map_err(RpcError::internal)?;
            Ok(json!({ "issues": issues }))
        });
    }
    {
        let git = h.git.clone();
        server.register_method("connectors.createPr", move |_, raw| {
            let git = git.clone();
            async move {
                let provider = raw
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or("github")
                    .to_string();
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let opts: CreatePrOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let wt = git
                    .get_worktree(&wid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let url = create_pull_request(&provider, Path::new(&wt.path), &opts)
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "url": url }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("connectors.pullPrComments", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let pr_num = raw.get("prNumber").and_then(Value::as_str).unwrap_or("");
                let wt = git
                    .get_worktree(wid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let comments = fetch_pr_review_comments(Path::new(&wt.path), pr_num)
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "comments": comments }))
            }
        });
    }
}
