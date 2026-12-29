//! Registers all 35 Ecosystem Absorption v2 JSON-RPC methods onto `RpcServer`
//! and constructs the real `DurableWorkflowEngine` step executor.

mod artifacts;
mod workflow_start;
mod steps;
mod schedule;
pub use schedule::schedule_hook;
use crate::rpc::{submission_key, DaemonHandles};
use chrono::{Duration as ChronoDuration, Utc};
use rover_agent::peer_handoff::PeerThreadHandoffBundle;
use rover_agent::speech::SpeechDictationConfig;
use rover_agent::{CreateThreadOptions, PromptOptions};
use rover_git::review_tour::{build_review_stop_prompt, build_review_tour};
use rover_git::space_cleanup::{
    analyze_repo_worktrees_space, CleanupRuntimeContext, ReviewedCleanup,
};
use rover_git::{CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager};
use rover_net::RpcServer;
use rover_orchestrator::workflows::{
    DurableWorkflowEngine, SignalDeliveryInput, StepExecutionOutput, StepExecutorFn,
    UpsertWorkflowInput, WorkflowStepSpec,
};
use rover_protocol::RpcError;
use rover_store::Store;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

struct OwnedWorkflowTurn {
    agent: Arc<rover_agent::AgentManager>,
    thread_id: String,
    turn:i32,
    armed:bool,
}

impl Drop for OwnedWorkflowTurn {
    fn drop(&mut self){
        if self.armed { self.agent.cancel_expected_turn(&self.thread_id,self.turn); }
    }
}

fn workflow_target(agent:&rover_agent::AgentManager,spec:&WorkflowStepSpec)->Result<String,String>{
    if spec.provider.trim().is_empty(){return Err("choose an agent for this workflow".into());}
    let mut profile_id=spec.profile_id.clone();
    let mut revision=String::new();
    if !spec.instance_id.is_empty(){
        let inst=agent.store.get_provider_instance(&spec.instance_id).map_err(|_| "workflow instance unavailable")?;
        if !inst.enabled || inst.driver!=spec.provider || (!profile_id.is_empty() && !inst.api_profile_id.is_empty()
            && inst.api_profile_id!=profile_id) {return Err("workflow instance no longer matches".into());}
        revision=inst.updated_at;
        if profile_id.is_empty(){profile_id=inst.api_profile_id;}
    }
    if spec.provider=="api" && profile_id.is_empty(){return Err("select a specific API profile for the workflow".into());}
    if !profile_id.is_empty(){
        let profile=agent.profiles.get_raw(&profile_id).ok_or("workflow profile unavailable")?;
        revision.push('/');
        revision.push_str(&profile.updated_at);
    }
    Ok(revision)
}

pub fn build_durable_workflow_engine(
    store: Arc<Store>,
    git: Arc<GitManager>,
    agent: Arc<rover_agent::AgentManager>,
) -> Arc<DurableWorkflowEngine> {
    let store_exec = store.clone();
    let executor: StepExecutorFn = Arc::new(move |run, spec, ctx| {
        let store = store_exec.clone();
        let git = git.clone();
        let agent = agent.clone();
        Box::pin(async move {
            schedule::recheck(&agent, &run, &ctx).await?;
            if rover_orchestrator::workflows::graph::action(&spec).is_some() {
                return steps::execute(&agent,&run,&spec,&ctx).await;
            }
            match spec.kind.as_str() {
                "worktree_create" => {
                    let repo_id = if run.repo_id.is_empty() {
                        return Err("workflow run missing repoId for worktree_create".into());
                    } else {
                        run.repo_id.clone()
                    };
                    let branch = if spec.branch.trim().is_empty() {
                        format!("wt/{}",run.id)
                    } else {
                        spec.branch.trim().to_string()
                    };
                    let wt = git
                        .create_worktree(CreateWorktreeOptions {
                            repo_id,
                            branch: branch.clone(),
                            base_branch: spec.base_branch.clone(),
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
                            "checkout": git.delivery_checkout(&wt).map_err(|_|"cannot verify new checkout")?,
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
                    if workflow_target(&agent,&spec)? != spec.target_revision {
                        return Err("workflow agent configuration changed; review and save the workflow".into());
                    }
                    let provider = spec.provider.clone();
                    let thread = agent
                        .create_thread(CreateThreadOptions {
                            worktree_id: wt.id.clone(),
                            title: format!("[Workflow] {}", spec.title),
                            provider,
                            model: spec.model.trim().to_string(),
                            profile_id: spec.profile_id.clone(),
                            instance_id: spec.instance_id.clone(),
                            view_mode: "chat".into(),
                            policy: "auto".into(),
                            reasoning_effort: spec.reasoning_effort.clone(),
                            role_id: String::new(),
                            parent_thread_id: String::new(),
                        })
                        .map_err(|e| e.to_string())?;
                    let prompt_text = if spec.prompt.trim().is_empty() {
                        spec.title.clone()
                    } else {
                        spec.prompt.clone()
                    };
                    let req_id = format!("wf:{}:{}:{}", run.id, spec.id, run.active_attempt);
                    let accepted = agent
                        .prompt_with_receipt(
                            PromptOptions {
                                grill_me: false,
                                thread_id: thread.id.clone(),
                                text: prompt_text,
                                mode: "execute".into(),
                                attachments: Vec::new(),
                                trigger_provenance: format!("workflow:{}", run.id),
                            },
                            Some(&req_id),
                            Some("local"),
                            None,
                            0,
                        )
                        .map_err(|e| e.to_string())?;
                    // P1-38: Wait for real terminal completion of the bound turn before advancing
                    // to verification steps (never treat async `accepted` as step completion!).
                    let mut owned=OwnedWorkflowTurn{agent:agent.clone(),thread_id:thread.id.clone(),turn:accepted.turn,armed:true};
                    let artifact = agent
                        .wait_for_turn_terminal(
                            &thread.id,
                            accepted.turn,
                            std::time::Duration::from_secs(600),
                        )
                        .await?;
                    owned.armed = false;
                    let mut output = json!({
                        "threadId": thread.id,
                        "turn": accepted.turn,
                        "completed": true,
                        "artifactRevision": artifact.revision,
                        "outputEventId": artifact.event_id,
                        "outputTurn": artifact.turn,
                    });
                    artifacts::capture(&git, &run, &mut output).await?;
                    Ok(StepExecutionOutput { output, worktree_id: None })
                }
                "shell_verify" => {
                    artifacts::verify(&agent, &git, &run, async {
                        if spec.flow.is_some() {
                            steps::verify(&agent, &git, &spec, &run.worktree_id).await
                        } else {
                            steps::verify_legacy(&agent, &git, &spec, &run.worktree_id).await
                        }
                    }).await
                }
                "git_commit" => {
                    if run.worktree_id.is_empty() {
                        return Err("git_commit step requires an active worktreeId".into());
                    }
                    let previous=store.list_durable_workflow_steps(&run.id).map_err(|_|"review journal unavailable")?
                        .into_iter().find(|s|s.step_index+1==run.current_step && s.step_kind=="human_signal" && s.status=="completed")
                        .ok_or("a review is required before committing")?;
                    let review:Value=serde_json::from_str(&previous.output_json).map_err(|_|"invalid review")?;
                    let approved:rover_protocol::CommitReview=serde_json::from_value(review["approvedCommit"].clone())
                        .map_err(|_| "a reviewed branch, HEAD and staged changes are required")?;
                    let lease=crate::rpc::assert_checkout_idle_for_worktree(
                        &git,
                        &store,
                        &agent,
                        &run.worktree_id,
                        "workflow git_commit",
                    )
                    .map_err(|e| e.message)?;
                    let msg = if spec.commit_message.trim().is_empty() {
                        format!("chore(workflow): {}", spec.title)
                    } else {
                        spec.commit_message.trim().to_string()
                    };
                    let res = git
                        .commit_reviewed(CommitOptions {
                            worktree_id: run.worktree_id.clone(),
                            message: msg,
                            amend: false,
                            expected_index_tree: approved.index_tree.clone(),
                        }, approved, &lease)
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

fn is_catastrophic_workflow_shell(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    let normalized: String = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    let destructive_root_rm = (normalized.contains("rm -rf /")
        || normalized.contains("rm -fr /")
        || normalized.contains("rm -rf /*")
        || normalized.contains("rm -fr /*"))
        && !normalized.contains("rm -rf /tmp/");
    destructive_root_rm
        || normalized.contains(":(){")
        || normalized.contains("mkfs.")
        || normalized.contains("dd if=/dev/")
        || ((normalized.contains("curl ") || normalized.contains("wget "))
            && (normalized.contains("| sh")
                || normalized.contains("| bash")
                || normalized.contains("|sh")
                || normalized.contains("|bash")))
}

fn collect_cleanup_ctx(server:&RpcServer,h:&DaemonHandles)->Result<CleanupRuntimeContext,RpcError>{
    let failure = |e:rover_store::StoreError| RpcError::internal(e.to_string());
    let mut ctx = CleanupRuntimeContext {
        active_workflow_worktree_ids: server.store.list_active_workflow_worktree_ids().map_err(failure)?,
        queued_worktree_ids: server.store.queued_worktree_ids().map_err(failure)?,
        ..Default::default()
    };
    for th in server.store.list_threads("","").map_err(failure)? {
        if matches!(th.status.as_str(),"working"|"blocked") || h.agent.is_thread_running(&th.id) {
            ctx.active_thread_worktree_ids.insert(th.worktree_id);
        }
    }
    let terminals=server.pty.list("");
    if terminals.iter().any(|item|item.status=="running") {
        let trees=server.store.list_worktrees("",false).map_err(failure)?;
        for terminal in terminals.iter().filter(|item|item.status=="running") {
            ctx.active_pty_worktree_ids.insert(terminal.worktree_id.clone());
            if terminal.target_id.is_empty() || terminal.target_id=="local" {
                if let Ok(path)=Path::new(&terminal.cwd).canonicalize(){
                    for tree in &trees {
                        if path.starts_with(&tree.path) {ctx.active_pty_worktree_ids.insert(tree.id.clone());}
                    }
                }
            }
        }
    }
    Ok(ctx)
}

async fn drive_workflow(
    h: Arc<DaemonHandles>,run_id:String,
    job: impl std::future::Future<Output=Result<rover_orchestrator::workflows::DurableWorkflowRunView,RpcError>>
        + Send + 'static,
)->Result<Value,RpcError>{
    let bus=h.agent.bus.clone();
    let handle=tokio::spawn(async move{
        let view=job.await?;
        let message=serde_json::to_value(view).map_err(|e|RpcError::internal(e.to_string()))?;
        bus.publish_ephemeral(rover_protocol::EVENT_WORKFLOW_UPDATED,&message);
        Ok::<Value,RpcError>(message)
    });
    match tokio::time::timeout(std::time::Duration::from_millis(300),handle).await{
        Ok(outcome)=>outcome.map_err(|_|RpcError::internal("workflow executor stopped"))?,
        Err(_)=>{
            let view=h.workflows.get_run_view(&run_id).map_err(RpcError::internal)?;
            let message=serde_json::to_value(view).map_err(|e|RpcError::internal(e.to_string()))?;
            h.agent.bus.publish_ephemeral(rover_protocol::EVENT_WORKFLOW_UPDATED,&message);
            Ok(message)
        }
    }
}

pub fn register_ecosystem_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    schedule::register(server,&h);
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
                let runtime_ctx = collect_cleanup_ctx(&ctx.server, &h)?;
                let mut reports = Vec::new();
                for repo in repos {
                    let wts = ctx
                        .server
                        .store
                        .list_worktrees(&repo.id, false)
                        .map_err(|e|RpcError::internal(e.to_string()))?;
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
                let checkout_guard=crate::rpc::assert_checkout_idle_for_worktree(
                    &h.git,
                    &ctx.server.store,
                    &h.agent,
                    wt_id,
                    "cleaning up",
                )?;
                checkout_guard.require_no_local_terminal().map_err(|err| RpcError::conflict(err.to_string()))?;
                let review: ReviewedCleanup = serde_json::from_value(raw.clone())
                    .map_err(|_|RpcError::invalid_params("A cleanup mode and current preview revision are required."))?;
                let runtime_ctx = collect_cleanup_ctx(&ctx.server, &h)?;
                let result = h.git.execute_reviewed_cleanup(wt_id,runtime_ctx,review,checkout_guard)
                    .await.map_err(RpcError::conflict)?;
                serde_json::to_value(result).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }

    // ── 3. AI Vault Cross-Agent FTS5 Search ─────────────────────────────────
    {
        let h = h.clone();
        server.register_method("vault.search", move |ctx, raw| {
            let visibility = if ctx.conn.local {
                rover_store::VaultVisibility::Host
            } else {
                rover_store::VaultVisibility::Workspace
            };
            let h = h.clone();
            async move {
                let query = raw.get("query").and_then(Value::as_str).unwrap_or("");
                rover_store::validate_vault_query(query).map_err(RpcError::invalid_params)?;
                let query = query.to_owned();
                let source_kind = raw
                    .get("sourceKind")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(20) as usize;
                let idx = h.agent.vault_indexer.clone();
                let hits = tokio::task::spawn_blocking(move || {
                    idx.search_visible(&query, source_kind.as_deref(), limit, visibility)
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
        server.register_method("vault.stats", move |ctx, _| {
            let idx = h.agent.vault_indexer.clone();
            let visibility = if ctx.conn.local {
                rover_store::VaultVisibility::Host
            } else {
                rover_store::VaultVisibility::Workspace
            };
            async move {
                let stats = tokio::task::spawn_blocking(move || idx.visible_stats(visibility))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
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
                    .unwrap_or(false);
                if include_git && !ctx.conn.local {
                    return Err(RpcError::permission_denied("Export Git changes on the source host."));
                }
                let th = ctx
                    .server
                    .store
                    .get_thread(&thread_id)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let git = h.git.clone();
                let checkout = if include_git {
                    let guard = crate::rpc::assert_checkout_idle_for_worktree(
                        &git, &ctx.server.store, &h.agent, &th.worktree_id, "thread.handoffExport",
                    )?;
                    let wt = git.git_worktree(&th.worktree_id)
                        .map_err(|_| RpcError::invalid_params("Choose a Git worktree."))?;
                    if wt.repo_id != th.repo_id {
                        return Err(RpcError::conflict("The source project changed."));
                    }
                    Some((wt, guard))
                } else { None };
                let source_node = ctx.server.options_snapshot().node_name;
                let running = h.agent.is_thread_running(&thread_id);
                let coord = h.agent.peer_handoff.clone();
                // A draining lease is also a state change, even though no
                // bundle is returned. Only send an invalidation, never a bundle.
                let bus = h.agent.bus.clone();
                let bundle = tokio::task::spawn_blocking(move || {
                    let result = coord.export_bundle(
                        &thread_id,
                        &source_node,
                        &target_node,
                        checkout.as_ref().map(|(wt, _)| (git.as_ref(), wt)),
                        running,
                    );
                    if result.is_ok() || running {
                        bus.publish_ephemeral(
                            rover_protocol::EVENT_THREAD_HANDOFF_CHANGED,
                            &json!({ "threadId": thread_id }),
                        );
                    }
                    result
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
                // A digest protects against corruption. Authority to create
                // a checkout must be checked separately at the receiver.
                let guard = if bundle.git_bundle.is_some() {
                    if !ctx.conn.local {
                        return Err(RpcError::permission_denied("Confirm file transfers on the destination host."));
                    }
                    if raw.get("confirmGit").and_then(Value::as_str) != Some(&bundle.checksum_sha256) {
                        return Err(RpcError::invalid_params("Review the bundle and confirm a new checkout."));
                    }
                    Some(crate::rpc::assert_checkout_idle_for_worktree(
                        &h.git, &ctx.server.store, &h.agent, &worktree_id, "thread.handoffImport",
                    )?)
                } else { None };
                let coord = h.agent.peer_handoff.clone();
                let git = h.git.clone();
                let res = tokio::task::spawn_blocking(move || {
                    coord.import_bundle(
                        &repo_id,
                        &worktree_id,
                        guard.as_ref().map(|_| (git.as_ref(), &wt)),
                        &bundle,
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::invalid_params)?;
                if !res.replayed {
                    h.agent.broadcast_thread_state(&res.thread.id);
                    h.agent.history_imported(&res.thread.id);
                }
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
                let st = h.agent.peer_handoff.status(thread_id).map_err(RpcError::conflict)?;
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
                let locked_at=raw.get("lockedAt").and_then(Value::as_str).unwrap_or("");
                let st = h.agent.peer_handoff
                    .settle(thread_id, locked_at, mark_done)
                    .map_err(RpcError::conflict)?;
                h.agent.bus.publish_ephemeral(
                    rover_protocol::EVENT_THREAD_HANDOFF_CHANGED,
                    &json!({ "threadId": thread_id }),
                );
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
                        grill_me: false,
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
                #[derive(serde::Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Patch {
                    managed_envs_enabled: Option<bool>,
                    api_auto_failover: Option<bool>,
                    default_cooldown_secs: Option<u64>,
                }
                let patch: Patch = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("invalid rate limit policy"))?;
                let saved = h.agent.rate_limits.update_config(|cfg| {
                    if let Some(enabled) = patch.managed_envs_enabled {
                        cfg.managed_envs_enabled = enabled;
                    }
                    if let Some(enabled) = patch.api_auto_failover {
                        cfg.api_auto_failover = enabled;
                    }
                    if let Some(seconds) = patch.default_cooldown_secs {
                        cfg.default_cooldown_secs = seconds;
                    }
                }).map_err(|_| RpcError::internal("could not save rate limit policy"))?;
                if patch.managed_envs_enabled.is_some() {
                    rover_agent::invalidate_model_cache();
                    h.agent.publish_providers_updated("managed_environments", false, "");
                }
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
                let updated_at = raw.get("expectedUpdatedAt")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| RpcError::invalid_params("expectedUpdatedAt is required"))?;
                let cleared = ctx.server.store.clear_env_cooldown_if_current(target_key, Some(updated_at))
                    .map_err(|_| RpcError::internal("could not clear cooldown"))?;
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
        server.register_method("workflow.preview",move |_,raw|{
           let h=h.clone();
           async move{
              let mut specs:Vec<WorkflowStepSpec>=serde_json::from_value(raw["steps"].clone()).map_err(|_|RpcError::invalid_params("invalid graph"))?;
              if specs.len()>32 || raw.to_string().len()>262144{return Err(RpcError::invalid_params("workflow is too large"));}
              steps::prepare(&h.agent,&mut specs).map_err(RpcError::invalid_params)?;
              let empty=json!({});
              rover_orchestrator::workflows::graph::preview(&specs,raw.get("samples").unwrap_or(&empty)).map_err(RpcError::invalid_params)
           }
        });
    }
    {
        let h=h.clone();
        server.register_method("workflow.upsert", move |_, raw| {
            let h = h.clone();
            async move {
                let expected=raw.get("expectedVersion").and_then(Value::as_i64).unwrap_or(0);
                let mut input: UpsertWorkflowInput = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(format!("invalid workflow: {e}")))?;
                if input.steps.iter().any(|s|s.flow.is_some()) && (input.repo_id.trim().is_empty() || h.git.list_worktrees(&input.repo_id).map_err(|_|RpcError::invalid_params("unknown project"))?.is_empty()){
                    return Err(RpcError::invalid_params("choose an active project before publishing"));
                }
                steps::prepare(&h.agent,&mut input.steps).map_err(RpcError::invalid_params)?;
                let saved = h
                    .workflows
                    .upsert_version(input,Some(expected))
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
                let version=raw.get("expectedVersion").and_then(Value::as_i64).filter(|v| *v>0)
                    .ok_or_else(||RpcError::invalid_params("select a workflow version before deleting"))?;
                let deleted=h.agent.store.delete_workflow_version(id,version)
                    .map_err(|_|RpcError::internal("cannot delete the workflow"))?;
                if !deleted {return Err(RpcError::conflict("workflow changed; refresh before deleting"));}
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.start", move |ctx, raw| {
            workflow_start::start(h.clone(),ctx,raw)
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.pending", move |_, _| {
            let h = h.clone();
            async move {
                h.agent.store.pending_workflow_requests()
                    .map_err(|_| RpcError::internal("workflow inbox unavailable"))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.activity", move |_, _| {
            let h = h.clone();
            async move {
                tokio::task::spawn_blocking(move || h.agent.store.workflow_activity())
                    .await
                    .map_err(|_| RpcError::internal("workflow activity unavailable"))?
                    .map_err(|_| RpcError::internal("workflow activity unavailable"))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("workflow.runs", move |_, raw| {
            let h = h.clone();
            async move {
                let wf_id = raw.get("workflowId").and_then(Value::as_str);
                if let Some(raw_id) = raw.get("runId") {
                    let id = raw_id.as_str().filter(|s| !s.is_empty() && s.len() <= 128)
                        .ok_or_else(|| RpcError::invalid_params("expected a runId"))?;
                    let view = h.workflows.get_run_view(id)
                        .map_err(|_| RpcError::invalid_params("workflow run unavailable"))?;
                    if raw.get("workflowId").is_some() && wf_id != Some(view.run.workflow_id.as_str()) {
                        return Err(RpcError::invalid_params("workflow run does not match"));
                    }
                    return Ok(json!({ "runs": [view] }));
                }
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
            let epoch = ctx.server.auth_epoch();
            async move {
                // An invalid optional binding must never become an unbound
                // decision, even for clients which may omit it altogether.
                let run_id = submission_key(&raw, "runId")?
                    .ok_or_else(|| RpcError::invalid_params("runId is required"))?;
                let request_id = submission_key(&raw, "requestId")?.map(str::to_owned);
                let step_id = submission_key(&raw, "stepId")?.map(str::to_owned);
                let decision_id = submission_key(&raw, "decisionId")?.map(str::to_owned);
                if raw.get("commandId").is_some() {
                    return Err(RpcError::invalid_params("workflow.signal uses decisionId"));
                }
                // P0-09: `approved` MUST be an explicit JSON boolean; missing/null/string/number
                // MUST reject with InvalidParams and NEVER default to `true`.
                let approved = raw
                    .get("approved")
                    .and_then(Value::as_bool)
                    .ok_or_else(|| {
                        RpcError::invalid_params(
                            "approved must be an explicit boolean (true or false)",
                        )
                    })?;
                let response = match raw.get("response") {
                    None => String::new(),
                    Some(Value::String(text)) => text.clone(),
                    Some(_) => return Err(RpcError::invalid_params("response must be a string")),
                };
                let attempt=raw.get("attempt").map(|v|v.as_i64().and_then(|n|i32::try_from(n).ok())
                    .filter(|n| *n>0).ok_or_else(||RpcError::invalid_params("invalid attempt"))).transpose()?;
                let expected_revision = raw
                    .get("expectedRevision")
                    .and_then(Value::as_i64);
                let actor = if ctx.conn.local {
                    "local".to_string()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                if request_id.is_none() || expected_revision.is_none() || response.len()>16384 {
                    return Err(RpcError::invalid_params("requestId and expectedRevision are required; use a short response"));
                }
                let view=h.workflows.get_run_view(run_id).map_err(RpcError::invalid_params)?;
                // Bind a replay to the original reviewed tree even after the run has
                // advanced. Never compare an old decision to a subsequent approval.
                if raw.get("expectedIndexTree").is_some() {
                    return Err(RpcError::invalid_params("review the branch, HEAD and staged files in an updated client"));
                }
                let approved_commit:Option<rover_protocol::CommitReview>=raw.get("expected").cloned()
                    .map(serde_json::from_value).transpose()
                    .map_err(|_|RpcError::invalid_params("invalid reviewed branch, HEAD or index"))?;
                if view.run.status=="waiting_signal" && request_id.as_deref()==Some(&view.run.active_request_id) {
                    if approved && view.steps.iter().any(|s|
                        s.step_index==view.run.current_step+1 && s.step_kind=="git_commit") {
                        let expected=approved_commit.as_ref()
                            .ok_or_else(||RpcError::invalid_params("review and stage the files to commit first"))?;
                        let status=h.git.status_with_index_tree(&view.run.worktree_id,true).await
                            .map_err(|_|RpcError::conflict("cannot verify staged changes"))?;
                        if !expected.matches(&status) {
                            return Err(RpcError::conflict("the branch, HEAD or staged files changed; refresh the review"));
                        }
                    } else if approved_commit.is_some(){
                        return Err(RpcError::invalid_params("unexpected commit approval"));
                    }
                }
                let input=SignalDeliveryInput {
                    run_id:run_id.to_string(), approved, response_text:response, request_id,
                    step_id,attempt,expected_revision,decision_id,actor,approved_commit,
                };
                let engine=h.workflows.clone();
                drive_workflow(h,run_id.to_owned(),async move{
                    // Git review and the detached task boundary both yield. A
                    // stale controller must not consume the pending decision.
                    if !ctx.conn.is_active_access() || !ctx.conn.can_control()
                        || (!ctx.conn.local && ctx.server.auth_epoch() != epoch)
                    {
                        return Err(RpcError::permission_denied("workflow authorization changed"));
                    }
                    engine.deliver_signal_checked(input).await.map_err(|e|
                        RpcError::with_data(rover_protocol::ERR_CODE_CONFLICT,e.message,e.details))
                }).await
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
                // An app's readOnlyHint and client-supplied approval flags
                // cannot grant permissions. Validate before showing a prompt.
                let published = h.agent.mcp_apps
                    .prepare_scoped_tool_call(thread_id, item_id, tool, &args)
                    .map_err(RpcError::permission_denied)?;
                if h.agent.turn_is_read_only(thread_id) {
                    return Err(RpcError::permission_denied("turn is read-only"));
                }
                {
                    let (cmd_summary, desc) =
                        rover_agent::mcp_apps::McpAppBridge::format_approval_details(
                            &published.server_id,
                            tool,
                            &args,
                        );
                    let title = format!("MCP App · {}:{}", published.server_id, tool);
                    let (allowed, why) = h
                        .agent
                        .request_external_approval(
                            thread_id,
                            "mcp_tool",
                            &title,
                            &cmd_summary,
                            "",
                            &desc,
                        )
                        .await;
                    if !allowed {
                        return Err(RpcError::permission_denied(format!(
                            "MCP App tool '{}' denied: {why}",
                            tool.trim()
                        )));
                    }
                }
                let res = h
                    .agent
                    .mcp_apps
                    .execute_approved_tool(thread_id, item_id, tool, args)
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
        server.register_method("speech.getConfig", move |ctx, _| {
            let h = h.clone();
            async move {
                Ok(h.agent.speech.client_config(ctx.conn.local,ctx.conn.can_control()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("speech.setConfig", move |_, raw| {
            let h = h.clone();
            async move {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Edit {
                    config_revision: Option<String>,
                    expected_profile_updated_at: Option<String>,
                    #[serde(flatten)]
                    config: SpeechDictationConfig,
                }
                let edit: Edit = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("invalid dictation settings"))?;
                let speech = &h.agent.speech;
                let saved = speech.update_config(
                    edit.config,
                    edit.config_revision.as_deref(),
                    edit.expected_profile_updated_at.as_deref(),
                ).map_err(RpcError::invalid_params)?;
                Ok(speech.saved_config(&saved))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("speech.transcribe", move |ctx, raw| {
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
                if raw.get("profileId").is_some() {
                    return Err(RpcError::invalid_params("use the configured transcription destination"));
                }
                let revision=raw.get("destinationRevision").and_then(Value::as_str)
                    .ok_or_else(||RpcError::invalid_params("refresh transcription settings"))?;
                let epoch=ctx.server.auth_epoch();
                let res = h
                    .agent
                    .speech
                    .transcribe_audio(audio_b64, mime, revision)
                    .await
                    .map_err(RpcError::invalid_params)?;
                if epoch!=ctx.server.auth_epoch() || !ctx.conn.can_control(){
                   return Err(RpcError::permission_denied("transcription access changed"));
                }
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
