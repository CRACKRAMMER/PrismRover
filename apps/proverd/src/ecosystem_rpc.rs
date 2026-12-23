//! Registers all 35 Ecosystem Absorption v2 JSON-RPC methods onto `RpcServer`
//! and constructs the real `DurableWorkflowEngine` step executor.

use crate::rpc::DaemonHandles;
use chrono::{Duration as ChronoDuration, Utc};
use rover_agent::peer_handoff::PeerThreadHandoffBundle;
use rover_agent::rate_limit_guard::RateLimitGuardConfig;
use rover_agent::speech::SpeechDictationConfig;
use rover_agent::{CreateThreadOptions, PromptOptions};
use rover_git::review_tour::{build_review_stop_prompt, build_review_tour};
use rover_git::space_cleanup::{
    analyze_repo_worktrees_space, execute_worktree_cleanup, CleanupRuntimeContext,
};
use rover_git::{CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager};
use rover_net::RpcServer;
use rover_orchestrator::workflows::{
    DurableWorkflowEngine, StepExecutionOutput, StepExecutorFn, UpsertWorkflowInput,
};
use rover_protocol::RpcError;
use rover_store::Store;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub fn build_durable_workflow_engine(
    store: Arc<Store>,
    git: Arc<GitManager>,
    agent: Arc<rover_agent::AgentManager>,
) -> Arc<DurableWorkflowEngine> {
    let store_exec = store.clone();
    let executor: StepExecutorFn = Arc::new(move |run, spec, _ctx| {
        let store = store_exec.clone();
        let git = git.clone();
        let agent = agent.clone();
        Box::pin(async move {
            match spec.kind.as_str() {
                "worktree_create" => {
                    let repo_id = if run.repo_id.is_empty() {
                        return Err("workflow run missing repoId for worktree_create".into());
                    } else {
                        run.repo_id.clone()
                    };
                    let branch = if spec.branch.trim().is_empty() {
                        format!("wt/wf-{}", &run.id[..8.min(run.id.len())])
                    } else {
                        spec.branch.trim().to_string()
                    };
                    let wt = git
                        .create_worktree(CreateWorktreeOptions {
                            repo_id,
                            branch: branch.clone(),
                            base_branch: String::new(),
                            name: spec.title.clone(),
                            target_id: "local".into(),
                            run_setup: false,
                            trust_setup: false,
                        })
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(StepExecutionOutput {
                        output: json!({
                            "worktreeId": wt.id,
                            "branch": wt.branch,
                            "path": wt.path,
                        }),
                        worktree_id: Some(wt.id),
                    })
                }
                "agent_prompt" => {
                    if run.worktree_id.is_empty() {
                        return Err("agent_prompt step requires an active worktreeId".into());
                    }
                    let wt = git
                        .get_worktree(&run.worktree_id)
                        .map_err(|e| e.to_string())?;
                    let provider = if spec.provider.trim().is_empty() {
                        "codex".to_string()
                    } else {
                        spec.provider.trim().to_string()
                    };
                    let thread = agent
                        .create_thread(CreateThreadOptions {
                            worktree_id: wt.id.clone(),
                            title: format!("[Workflow] {}", spec.title),
                            provider,
                            model: spec.model.trim().to_string(),
                            profile_id: String::new(),
                            instance_id: String::new(),
                            view_mode: "chat".into(),
                            policy: "auto".into(),
                            reasoning_effort: String::new(),
                            role_id: String::new(),
                            parent_thread_id: String::new(),
                        })
                        .map_err(|e| e.to_string())?;
                    let prompt_text = if spec.prompt.trim().is_empty() {
                        spec.title.clone()
                    } else {
                        spec.prompt.clone()
                    };
                    agent
                        .prompt(PromptOptions {
                            thread_id: thread.id.clone(),
                            text: prompt_text,
                            mode: "execute".into(),
                            attachments: Vec::new(),
                            trigger_provenance: format!("workflow:{}", run.id),
                        })
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(StepExecutionOutput {
                        output: json!({
                            "threadId": thread.id,
                            "dispatched": true,
                        }),
                        worktree_id: None,
                    })
                }
                "shell_verify" => {
                    if run.worktree_id.is_empty() {
                        return Err("shell_verify step requires an active worktreeId".into());
                    }
                    let wt = git
                        .get_worktree(&run.worktree_id)
                        .map_err(|e| e.to_string())?;
                    let cmd = spec.command.trim().to_string();
                    if cmd.is_empty() {
                        return Err("shell_verify step requires non-empty command".into());
                    }
                    let wt_path = PathBuf::from(&wt.path);
                    let mut child_cmd = if cfg!(windows) {
                        let mut c = tokio::process::Command::new("cmd");
                        c.args(["/C", &cmd]);
                        c
                    } else {
                        let mut c = tokio::process::Command::new("sh");
                        c.args(["-lc", &cmd]);
                        c
                    };
                    child_cmd
                        .current_dir(&wt_path)
                        .stdin(std::process::Stdio::null())
                        .stdout(std::process::Stdio::piped())
                        .stderr(std::process::Stdio::piped())
                        .kill_on_drop(true);
                    let child = child_cmd.spawn().map_err(|e| e.to_string())?;
                    let output = tokio::time::timeout(
                        std::time::Duration::from_secs(120),
                        child.wait_with_output(),
                    )
                    .await
                    .map_err(|_| "shell_verify timed out after 120s and was terminated".to_string())?
                    .map_err(|e| e.to_string())?;
                    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
                    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
                    if !output.status.success() {
                        return Err(format!(
                            "shell_verify exited {:?}: {}",
                            output.status.code(),
                            stderr.chars().take(400).collect::<String>()
                        ));
                    }
                    Ok(StepExecutionOutput {
                        output: json!({
                            "exitCode": output.status.code().unwrap_or(0),
                            "stdoutTail": stdout.chars().rev().take(600).collect::<String>().chars().rev().collect::<String>(),
                        }),
                        worktree_id: None,
                    })
                }
                "git_commit" => {
                    if run.worktree_id.is_empty() {
                        return Err("git_commit step requires an active worktreeId".into());
                    }
                    let msg = if spec.commit_message.trim().is_empty() {
                        format!("chore(workflow): {}", spec.title)
                    } else {
                        spec.commit_message.trim().to_string()
                    };
                    let _ = store.get_worktree(&run.worktree_id, false);
                    let _ = git.stage(&run.worktree_id, &[], true).await;
                    let res = git
                        .commit(CommitOptions {
                            worktree_id: run.worktree_id.clone(),
                            message: msg,
                            amend: false,
                            expected_index_tree: String::new(),
                        })
                        .await
                        .map_err(|e| e.to_string())?;
                    Ok(StepExecutionOutput {
                        output: json!({
                            "commitHash": res.commit_sha,
                            "summary": res.summary,
                        }),
                        worktree_id: None,
                    })
                }
                other => Err(format!("unsupported workflow step kind: {other}")),
            }
        })
    });
    DurableWorkflowEngine::new(store, executor)
}

fn collect_cleanup_ctx(server: &RpcServer, h: &DaemonHandles) -> CleanupRuntimeContext {
    let mut ctx = CleanupRuntimeContext::default();
    if let Ok(threads) = server.store.list_threads("", "") {
        for th in threads {
            if !th.worktree_id.is_empty()
                && (th.status == "working"
                    || th.status == "blocked"
                    || h.agent.is_thread_running(&th.id))
            {
                ctx.active_thread_worktree_ids.insert(th.worktree_id);
            }
        }
    }
    for sess in server.pty.list("") {
        if sess.status == "running" && !sess.worktree_id.is_empty() {
            ctx.active_pty_worktree_ids.insert(sess.worktree_id);
        }
    }
    if let Ok(wf_wts) = server.store.list_active_workflow_worktree_ids() {
        ctx.active_workflow_worktree_ids = wf_wts;
    }
    ctx
}

pub fn register_ecosystem_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    // ── 1. Shared MCP Process Pool ──────────────────────────────────────────
    {
        let h = h.clone();
        server.register_method("mcp.poolStatus", move |_, _| {
            let h = h.clone();
            async move {
                let snap = h.agent.mcp_pool.status().await;
                serde_json::to_value(snap).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.poolRestart", move |_, raw| {
            let h = h.clone();
            async move {
                let fp = raw.get("fingerprint").and_then(Value::as_str).unwrap_or("");
                if fp.trim().is_empty() {
                    return Err(RpcError::invalid_params("fingerprint is required"));
                }
                let entry = h
                    .agent
                    .mcp_pool
                    .restart(fp.trim())
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "entry": entry }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.poolEvict", move |_, raw| {
            let h = h.clone();
            async move {
                let fp = raw.get("fingerprint").and_then(Value::as_str).unwrap_or("");
                if fp.trim().is_empty() {
                    return Err(RpcError::invalid_params("fingerprint is required"));
                }
                let evicted = h.agent.mcp_pool.evict(fp.trim()).await;
                Ok(json!({ "evicted": evicted }))
            }
        });
    }

    // ── 2. Worktree Space Analysis & Fail-Closed Cleanup ────────────────────
    {
        let h = h.clone();
        server.register_method("worktree.spaceAnalysis", move |ctx, raw| {
            let h = h.clone();
            async move {
                let repo_id = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
                let repos = if repo_id.is_empty() {
                    ctx.server
                        .store
                        .list_repositories()
                        .map_err(|e| RpcError::internal(e.to_string()))?
                } else {
                    vec![ctx
                        .server
                        .store
                        .get_repository(repo_id)
                        .map_err(|e| RpcError::not_found(e.to_string()))?]
                };
                let runtime_ctx = collect_cleanup_ctx(&ctx.server, &h);
                let mut reports = Vec::new();
                for repo in repos {
                    let wts = ctx
                        .server
                        .store
                        .list_worktrees(&repo.id, false)
                        .unwrap_or_default();
                    let r_id = repo.id.clone();
                    let r_path = PathBuf::from(&repo.path);
                    let def_branch = repo.default_branch.clone();
                    let r_ctx = runtime_ctx.clone();
                    let rep = tokio::task::spawn_blocking(move || {
                        analyze_repo_worktrees_space(&r_id, &r_path, &def_branch, &wts, &r_ctx)
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    reports.push(rep);
                }
                Ok(json!({ "reports": reports }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("worktree.cleanupExecute", move |ctx, raw| {
            let h = h.clone();
            async move {
                let wt_id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mode = raw
                    .get("mode")
                    .and_then(Value::as_str)
                    .unwrap_or("prune_artifacts")
                    .to_string();
                let ack_holds: Vec<String> = raw
                    .get("acknowledgedHolds")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                crate::rpc::assert_checkout_idle_for_worktree(
                    &h.git,
                    &ctx.server.store,
                    &h.agent,
                    wt_id,
                    "cleaning up",
                )?;
                let wt = ctx
                    .server
                    .store
                    .get_worktree(wt_id, false)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let repo = ctx
                    .server
                    .store
                    .get_repository(&wt.repo_id)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let runtime_ctx = collect_cleanup_ctx(&ctx.server, &h);
                let repo_root = PathBuf::from(&repo.path);
                let def_branch = repo.default_branch.clone();
                let wt_clone = wt.clone();
                let result = tokio::task::spawn_blocking(move || {
                    execute_worktree_cleanup(
                        &repo_root,
                        &def_branch,
                        &wt_clone,
                        &mode,
                        &ack_holds,
                        &runtime_ctx,
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::conflict)?;
                if result.removed_worktree {
                    let _ = ctx.server.store.delete_worktree(&wt.id);
                }
                serde_json::to_value(result).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // ── 3. AI Vault Cross-Agent FTS5 Search ─────────────────────────────────
    {
        let h = h.clone();
        server.register_method("vault.search", move |_, raw| {
            let h = h.clone();
            async move {
                let query = raw.get("query").and_then(Value::as_str).unwrap_or("").to_string();
                let source_kind = raw
                    .get("sourceKind")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
                let idx = h.agent.vault_indexer.clone();
                let hits = tokio::task::spawn_blocking(move || {
                    idx.search(&query, source_kind.as_deref(), limit)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::internal)?;
                Ok(json!({ "hits": hits }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("vault.reindex", move |_, raw| {
            let h = h.clone();
            async move {
                let deadline_ms = raw
                    .get("deadlineMs")
                    .and_then(Value::as_u64)
                    .unwrap_or(3_000);
                let force = raw.get("force").and_then(Value::as_bool).unwrap_or(false);
                let idx = h.agent.vault_indexer.clone();
                let res = tokio::task::spawn_blocking(move || idx.run_pass(deadline_ms, force))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(RpcError::internal)?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("vault.stats", move |_, _| {
            let h = h.clone();
            async move {
                let stats = h
                    .agent
                    .vault_indexer
                    .stats()
                    .map_err(RpcError::internal)?;
                serde_json::to_value(stats).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // ── 4. Peer Thread Handoff (Cross-Host Hot Migration) ───────────────────
    {
        let h = h.clone();
        server.register_method("thread.handoffExport", move |ctx, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let target_node = raw
                    .get("targetNode")
                    .and_then(Value::as_str)
                    .unwrap_or("remote-peer")
                    .to_string();
                let include_git = raw
                    .get("includeGitChanges")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let th = ctx
                    .server
                    .store
                    .get_thread(&thread_id)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let wt_path = ctx
                    .server
                    .store
                    .get_worktree(&th.worktree_id, false)
                    .ok()
                    .map(|w| PathBuf::from(w.path));
                let source_node = ctx.server.options_snapshot().node_name;
                let running = h.agent.is_thread_running(&thread_id);
                let store = ctx.server.store.clone();
                let coord = h.agent.peer_handoff.clone();
                let bundle = tokio::task::spawn_blocking(move || {
                    coord.export_bundle(
                        &store,
                        &thread_id,
                        &source_node,
                        &target_node,
                        wt_path.as_deref(),
                        running,
                        include_git,
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::conflict)?;
                Ok(json!({ "bundle": bundle }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("thread.handoffImport", move |ctx, raw| {
            let h = h.clone();
            async move {
                let repo_id = raw
                    .get("repoId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let worktree_id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let bundle_val = raw
                    .get("bundle")
                    .cloned()
                    .ok_or_else(|| RpcError::invalid_params("bundle is required"))?;
                let bundle: PeerThreadHandoffBundle = serde_json::from_value(bundle_val)
                    .map_err(|e| RpcError::invalid_params(format!("invalid bundle: {e}")))?;
                if repo_id.is_empty() || worktree_id.is_empty() {
                    return Err(RpcError::invalid_params(
                        "repoId and worktreeId are required for handoffImport",
                    ));
                }
                let _repo = ctx
                    .server
                    .store
                    .get_repository(&repo_id)
                    .map_err(|e| RpcError::not_found(format!("target repo not found: {e}")))?;
                let wt = ctx
                    .server
                    .store
                    .get_worktree(&worktree_id, false)
                    .map_err(|e| RpcError::not_found(format!("target worktree not found: {e}")))?;
                if wt.repo_id != repo_id {
                    return Err(RpcError::invalid_params(
                        "target worktreeId does not belong to target repoId",
                    ));
                }
                let wt_path = Some(PathBuf::from(wt.path));
                let store = ctx.server.store.clone();
                let coord = h.agent.peer_handoff.clone();
                let res = tokio::task::spawn_blocking(move || {
                    coord.import_bundle(
                        &store,
                        &repo_id,
                        &worktree_id,
                        wt_path.as_deref(),
                        &bundle,
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::invalid_params)?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("thread.handoffStatus", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let st = h.agent.peer_handoff.status(thread_id);
                serde_json::to_value(st).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("thread.handoffAbort", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let mark_done = raw
                    .get("markTransferred")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if mark_done {
                    h.agent.peer_handoff.mark_transferred(thread_id);
                    let st = h.agent.peer_handoff.status(thread_id);
                    return serde_json::to_value(st).map_err(|e| RpcError::internal(e.to_string()));
                }
                let st = h.agent.peer_handoff.abort_handoff(thread_id);
                serde_json::to_value(st).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // ── 5. AI Guided Code Review Tour ───────────────────────────────────────
    {
        let h = h.clone();
        server.register_method("review.buildTour", move |ctx, raw| {
            let h = h.clone();
            async move {
                let worktree_id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let staged = raw.get("staged").and_then(Value::as_bool).unwrap_or(false);
                let wt = ctx
                    .server
                    .store
                    .get_worktree(worktree_id, false)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let diff_res = h
                    .git
                    .diff(DiffOptions {
                        worktree_id: wt.id.clone(),
                        base_ref: String::new(),
                        path: String::new(),
                        staged,
                        ignore_whitespace: false,
                        include_images: false,
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let raw_diff: String = diff_res
                    .files
                    .iter()
                    .map(|f| f.raw_patch.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let head_sha = git_head_sha(Path::new(&wt.path));
                let tour_key =
                    rover_git::review_tour::compute_tour_key(&wt.id, &head_sha, &raw_diff);
                let read_stops = ctx
                    .server
                    .store
                    .list_review_tour_read_stops(&tour_key)
                    .unwrap_or_else(|_| HashSet::new());
                let tour = build_review_tour(&wt.repo_id, &wt.id, &head_sha, &raw_diff, &read_stops);
                serde_json::to_value(tour).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        server.register_method("review.markStopRead", move |ctx, raw| async move {
            let tour_key = raw.get("tourKey").and_then(Value::as_str).unwrap_or("");
            let stop_id = raw.get("stopId").and_then(Value::as_str).unwrap_or("");
            let repo_id = raw.get("repoId").and_then(Value::as_str).unwrap_or("");
            let worktree_id = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
            let head_sha = raw.get("headSha").and_then(Value::as_str).unwrap_or("");
            let read = raw.get("read").and_then(Value::as_bool).unwrap_or(true);
            if tour_key.is_empty() || stop_id.is_empty() {
                return Err(RpcError::invalid_params("tourKey and stopId are required"));
            }
            ctx.server
                .store
                .mark_review_tour_stop_read(tour_key, stop_id, repo_id, worktree_id, head_sha, read)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "tourKey": tour_key, "stopId": stop_id, "read": read }))
        });
    }
    {
        let h = h.clone();
        server.register_method("review.askStop", move |ctx, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let stop_id = raw.get("stopId").and_then(Value::as_str).unwrap_or("");
                let question = raw.get("question").and_then(Value::as_str).unwrap_or("");
                if thread_id.is_empty() || stop_id.is_empty() || question.trim().is_empty() {
                    return Err(RpcError::invalid_params(
                        "threadId, stopId and question are required",
                    ));
                }
                let th = ctx
                    .server
                    .store
                    .get_thread(thread_id)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let wt = ctx
                    .server
                    .store
                    .get_worktree(&th.worktree_id, false)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let diff_res = h
                    .git
                    .diff(DiffOptions {
                        worktree_id: wt.id.clone(),
                        base_ref: String::new(),
                        path: String::new(),
                        staged: false,
                        ignore_whitespace: false,
                        include_images: false,
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let raw_diff: String = diff_res
                    .files
                    .iter()
                    .map(|f| f.raw_patch.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let head_sha = git_head_sha(Path::new(&wt.path));
                let tour = build_review_tour(&wt.repo_id, &wt.id, &head_sha, &raw_diff, &HashSet::new());
                let stop = tour
                    .stops
                    .into_iter()
                    .find(|s| s.stop_id == stop_id)
                    .ok_or_else(|| RpcError::not_found(format!("review stop not found: {stop_id}")))?;
                let prompt_text = build_review_stop_prompt(&stop, question);
                let updated = h
                    .agent
                    .prompt(PromptOptions {
                        thread_id: thread_id.to_string(),
                        text: prompt_text,
                        mode: "execute".into(),
                        attachments: Vec::new(),
                        trigger_provenance: format!("review_tour:{stop_id}"),
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": updated }))
            }
        });
    }

    // ── 6. Safe Passive Rate-Limit Guard & Isolated Envs ────────────────────
    {
        let h = h.clone();
        server.register_method("rateLimit.status", move |_, _| {
            let h = h.clone();
            async move {
                serde_json::to_value(h.agent.rate_limits.status())
                    .map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("rateLimit.setConfig", move |ctx, raw| {
            let h = h.clone();
            async move {
                let current = h.agent.rate_limits.config();
                let next = RateLimitGuardConfig {
                    managed_envs_enabled: raw
                        .get("managedEnvsEnabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(current.managed_envs_enabled),
                    api_auto_failover: raw
                        .get("apiAutoFailover")
                        .and_then(Value::as_bool)
                        .unwrap_or(current.api_auto_failover),
                    default_cooldown_secs: raw
                        .get("defaultCooldownSecs")
                        .and_then(Value::as_u64)
                        .unwrap_or(current.default_cooldown_secs),
                };
                let saved = h
                    .agent
                    .rate_limits
                    .set_config(next)
                    .map_err(RpcError::internal)?;
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_RATE_LIMIT_UPDATED,
                    &serde_json::to_value(h.agent.rate_limits.status()).unwrap_or_else(|_| json!({})),
                );
                Ok(json!({ "config": saved }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("rateLimit.clearCooldown", move |ctx, raw| {
            let h = h.clone();
            async move {
                let target_key = raw.get("targetKey").and_then(Value::as_str).unwrap_or("");
                if target_key.is_empty() {
                    return Err(RpcError::invalid_params("targetKey is required"));
                }
                let cleared = h
                    .agent
                    .rate_limits
                    .clear_cooldown(target_key)
                    .map_err(RpcError::internal)?;
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_RATE_LIMIT_UPDATED,
                    &serde_json::to_value(h.agent.rate_limits.status()).unwrap_or_else(|_| json!({})),
                );
                Ok(json!({ "cleared": cleared }))
            }
        });
    }

    // ── 7. Resource Attribution, Pressure Alerts & Hang Watchdog ────────────
    {
        let h = h.clone();
        server.register_method("diagnostics.telemetry", move |ctx, _| {
            let h = h.clone();
            async move {
                let data_dir = PathBuf::from(h.agent.cfg.lock().expect("cfg lock").data_dir.clone());
                let dismissals = ctx
                    .server
                    .store
                    .list_host_pressure_dismissals()
                    .unwrap_or_default();
                let metrics = ctx.server.telemetry_snapshot();
                let snap = ctx.server.diagnostics.snapshot(metrics, &data_dir, &dismissals);
                serde_json::to_value(snap).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        server.register_method("diagnostics.breadcrumbs", move |ctx, raw| async move {
            let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(64) as usize;
            let entries = ctx.server.diagnostics.breadcrumbs(limit);
            Ok(json!({ "breadcrumbs": entries }))
        });
    }
    {
        server.register_method("diagnostics.dismissPressure", move |ctx, raw| async move {
            let alert_key = raw.get("alertKey").and_then(Value::as_str).unwrap_or("");
            if alert_key.is_empty() {
                return Err(RpcError::invalid_params("alertKey is required"));
            }
            let hours = raw.get("hours").and_then(Value::as_i64).unwrap_or(24);
            let expires_at = if hours <= 0 {
                String::new()
            } else {
                (Utc::now() + ChronoDuration::hours(hours.clamp(1, 24 * 30))).to_rfc3339()
            };
            let rec = ctx
                .server
                .store
                .dismiss_host_pressure(alert_key, &expires_at)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "dismissal": rec }))
        });
    }

    // ── 8. Durable Workflows Engine ─────────────────────────────────────────
    {
        let h = h.clone();
        server.register_method("workflow.list", move |_, _| {
            let h = h.clone();
            async move {
                let workflows = h
                    .workflows
                    .list_workflows()
                    .map_err(RpcError::internal)?;
                Ok(json!({ "workflows": workflows }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.upsert", move |_, raw| {
            let h = h.clone();
            async move {
                let input: UpsertWorkflowInput = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(format!("invalid workflow: {e}")))?;
                let saved = h
                    .workflows
                    .upsert_workflow(input)
                    .map_err(RpcError::invalid_params)?;
                Ok(json!({ "workflow": saved }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.delete", move |_, raw| {
            let h = h.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let deleted = h
                    .workflows
                    .delete_workflow(id)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.start", move |ctx, raw| {
            let h = h.clone();
            async move {
                let wf_id = raw.get("workflowId").and_then(Value::as_str).unwrap_or("");
                let wt_id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let init_ctx = raw.get("context").cloned();
                let view = h
                    .workflows
                    .start_run(wf_id, wt_id, init_ctx)
                    .await
                    .map_err(RpcError::internal)?;
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_WORKFLOW_UPDATED,
                    &serde_json::to_value(&view).unwrap_or_else(|_| json!({})),
                );
                serde_json::to_value(view).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.runs", move |_, raw| {
            let h = h.clone();
            async move {
                let wf_id = raw.get("workflowId").and_then(Value::as_str);
                let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize;
                let runs = h
                    .workflows
                    .list_runs(wf_id, limit)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "runs": runs }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.signal", move |ctx, raw| {
            let h = h.clone();
            async move {
                let run_id = raw.get("runId").and_then(Value::as_str).unwrap_or("");
                let approved = raw.get("approved").and_then(Value::as_bool).unwrap_or(true);
                let response = raw.get("response").and_then(Value::as_str).unwrap_or("");
                let view = h
                    .workflows
                    .deliver_signal(run_id, approved, response)
                    .await
                    .map_err(RpcError::conflict)?;
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_WORKFLOW_UPDATED,
                    &serde_json::to_value(&view).unwrap_or_else(|_| json!({})),
                );
                serde_json::to_value(view).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.cancel", move |ctx, raw| {
            let h = h.clone();
            async move {
                let run_id = raw.get("runId").and_then(Value::as_str).unwrap_or("");
                let view = h
                    .workflows
                    .cancel_run(run_id)
                    .map_err(RpcError::internal)?;
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_WORKFLOW_UPDATED,
                    &serde_json::to_value(&view).unwrap_or_else(|_| json!({})),
                );
                serde_json::to_value(view).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // ── 9. Interactive MCP Apps ─────────────────────────────────────────────
    {
        let h = h.clone();
        server.register_method("mcpApp.readResource", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let item_id = raw.get("itemId").and_then(Value::as_str).unwrap_or("");
                let uri = raw.get("uri").and_then(Value::as_str).unwrap_or("");
                let res = h
                    .agent
                    .mcp_apps
                    .read_resource(thread_id, item_id, uri)
                    .await
                    .map_err(RpcError::invalid_params)?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcpApp.callTool", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let item_id = raw.get("itemId").and_then(Value::as_str).unwrap_or("");
                let tool = raw.get("name").and_then(Value::as_str).unwrap_or("");
                let args = raw.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let user_approved = raw
                    .get("userApproved")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let res = h
                    .agent
                    .mcp_apps
                    .call_scoped_tool(thread_id, item_id, tool, args, user_approved)
                    .await
                    .map_err(RpcError::permission_denied)?;
                Ok(json!({ "result": res }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcpApp.updateModelContext", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let item_id = raw.get("itemId").and_then(Value::as_str).unwrap_or("");
                let server_name = raw.get("server").and_then(Value::as_str).unwrap_or("");
                let tool = raw.get("tool").and_then(Value::as_str).unwrap_or("");
                let text = raw.get("text").and_then(Value::as_str).unwrap_or("");
                let turn_seq = raw.get("turnSeq").and_then(Value::as_i64).unwrap_or(0);
                if thread_id.is_empty() || item_id.is_empty() {
                    return Err(RpcError::invalid_params("threadId and itemId are required"));
                }
                h.agent
                    .mcp_apps
                    .update_model_context(thread_id, item_id, server_name, tool, text, turn_seq)
                    .map_err(RpcError::invalid_params)?;
                let entries = h
                    .agent
                    .mcp_apps
                    .list_context(thread_id)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "entries": entries }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcpApp.listContext", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let entries = h
                    .agent
                    .mcp_apps
                    .list_context(thread_id)
                    .map_err(RpcError::internal)?;
                Ok(json!({ "entries": entries }))
            }
        });
    }

    // ── 10. Hybrid Speech Dictation ─────────────────────────────────────────
    {
        let h = h.clone();
        server.register_method("speech.getConfig", move |_, _| {
            let h = h.clone();
            async move {
                serde_json::to_value(h.agent.speech.config())
                    .map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("speech.setConfig", move |_, raw| {
            let h = h.clone();
            async move {
                let cfg: SpeechDictationConfig = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(format!("invalid speech config: {e}")))?;
                let saved = h
                    .agent
                    .speech
                    .set_config(cfg)
                    .map_err(RpcError::internal)?;
                serde_json::to_value(saved).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("speech.transcribe", move |_, raw| {
            let h = h.clone();
            async move {
                let audio_b64 = raw
                    .get("audioBase64")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let mime = raw
                    .get("mimeType")
                    .and_then(Value::as_str)
                    .unwrap_or("audio/webm");
                let profile_id = raw.get("profileId").and_then(Value::as_str);
                let res = h
                    .agent
                    .speech
                    .transcribe_audio(audio_b64, mime, profile_id)
                    .await
                    .map_err(RpcError::invalid_params)?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
}

fn git_head_sha(dir: &Path) -> String {
    std::process::Command::new("git")
        .current_dir(dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}
