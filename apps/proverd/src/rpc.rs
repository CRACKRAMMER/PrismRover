//! Registers ALL PrismRover v1/v1.4 AND v2 JSON-RPC methods onto `RpcServer`.

use crate::rover_hub::{
    build_context_hub, build_rover_overview, execute_rover_meta_tool, mirror_global_memory,
    remove_global_memory_file,
};
use rover_agent::{
    compute_input_stamp, invalidate_model_cache, is_rover_write_tool, list_agent_commands,
    load_disk_status_cache, normalize_policy, AgentManager, CreateThreadOptions,
    CustomProviderConfig, HandoffOptions, InlineCommentInput, PromptOptions, UpsertProfileInput,
    ACTION_MCP_TOOL, POLICY_AUTO, POLICY_TURBO,
};
use rover_crypto::DeviceVault;
use rover_git::{
    load_project_config, load_repo_memories_from_disk, run_verification_gates,
    write_repo_memory_to_disk, CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager,
    PushOptions,
};
use rover_net::{store_peer_authorizer, CoordClient, CoordInviteInfo, HostP2pEngine, RpcServer};
use rover_orchestrator::{
    aggregate_needs_you, build_session_dag, create_pull_request, fetch_external_issues,
    fetch_pr_review_comments, CreatePrOptions, DeskEditRequest, OrchestratorDesk,
    RacingOrchestrator, StartRacingOptions,
};
use rover_platform::Host as PlatformHost;
use rover_protocol::{
    AutomationTrigger, BotConfig, FolderLink, GlobalMemoryEntry, HistoryMessage, OrchestratorTask,
    PairedDevice, ProviderInstance, RepoMemoryEntry, RpcError, SshTargetConfig, Thread,
};
use rover_ssh::{
    discover_listening_ports, wake_and_wait, BootstrapOptions, PortForwardManager,
    RemoteServiceAction, SshManager,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::watch;
use webrtc::ice_transport::ice_server::RTCIceServer;

pub struct DaemonHandles {
    pub instance_id: String,
    pub desktop_managed: bool,
    pub desktop_build: String,
    pub vault: Arc<DeviceVault>,
    pub platform_host: Arc<PlatformHost>,
    pub coord_client: Arc<RwLock<Option<Arc<CoordClient>>>>,
    pub p2p_engine: Arc<RwLock<Option<Arc<HostP2pEngine>>>>,
    pub ports: Arc<PortForwardManager>,
    pub git: Arc<GitManager>,
    pub ssh: Arc<SshManager>,
    pub agent: Arc<AgentManager>,
    pub desk: Arc<OrchestratorDesk>,
    pub racing: Arc<RacingOrchestrator>,
    pub workflows: Arc<rover_orchestrator::workflows::DurableWorkflowEngine>,
    pub shutdown_tx: watch::Sender<bool>,
    pub shutdown_rx: watch::Receiver<bool>,
}

fn assert_checkout_idle_for_worktree(
    git: &GitManager,
    store: &rover_store::Store,
    agent: &AgentManager,
    worktree_id: &str,
    operation: &str,
) -> Result<(), RpcError> {
    let running = agent.running_thread_ids();
    if running.is_empty() {
        return Ok(());
    }
    let Ok(target_wt) = git.get_worktree(worktree_id) else {
        return Ok(());
    };
    let all_wts = git.list_worktrees("").unwrap_or_default();
    let wt_paths: std::collections::HashMap<String, String> = all_wts
        .into_iter()
        .map(|w| (w.id, w.path))
        .collect();
    let active_threads: Vec<rover_git::CheckoutBusyThread> = store
        .list_threads("", "")
        .unwrap_or_default()
        .into_iter()
        .filter(|th| running.contains(&th.id))
        .filter_map(|th| {
            let path = wt_paths.get(&th.worktree_id)?.clone();
            Some(rover_git::CheckoutBusyThread {
                id: th.id,
                title: th.title,
                worktree_path: path,
            })
        })
        .collect();
    let busy = rover_git::find_busy_threads_in_checkout(&target_wt.path, &active_threads);
    if !busy.is_empty() {
        return Err(RpcError::invalid_params(rover_git::describe_busy_checkout(
            operation, &busy,
        )));
    }
    Ok(())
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
                let active_turns = h.agent.active_turn_count();
                let active_ptys = ctx.server.pty.active_count();
                let active_git = h.git.has_work();
                let active_automation = ctx.server.engine.busy().await;
                let busy = active_turns > 0 || active_git || active_ptys > 0 || active_automation;
                let scheduled = h.desk.has_enabled_schedules();
                Ok(json!({
                    "managed": h.desktop_managed,
                    "instance": h.instance_id,
                    "build": h.desktop_build,
                    "desktopBuild": h.desktop_build,
                    "busy": busy,
                    "activeTurns": active_turns,
                    "activePtys": active_ptys,
                    "activeGit": active_git,
                    "activeAutomation": active_automation,
                    "remote": ctx.server.remote_enabled(),
                    "scheduled": scheduled,
                    "core": core,
                }))
            }
        });
    }
    {
        server.register_method("engine.setRemote", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            if !ctx.server.product.features.remote_access {
                return Err(RpcError::permission_denied("remote access disabled by product profile"));
            }
            let enabled = raw.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            ctx.server.set_remote_enabled(enabled);
            let _ = ctx
                .server
                .store
                .set_meta("rover.remote_enabled", if enabled { "1" } else { "0" });
            Ok(json!({ "remote": enabled }))
        });
    }
    {
        let h = h.clone();
        server.register_method("engine.coordinate", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let url = raw
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .trim_end_matches('/')
                    .to_string();
                if url.is_empty() || (!url.starts_with("https://") && !url.starts_with("http://127.0.0.1") && !url.starts_with("http://localhost")) {
                    return Err(RpcError::invalid_params("valid HTTPS coordinator URL required"));
                }
                let pairing_token = raw.get("token").and_then(Value::as_str).unwrap_or("").trim().to_string();
                let bearer = raw.get("bearer").and_then(Value::as_str).unwrap_or("").trim().to_string();
                let opts = ctx.server.options_snapshot();
                let identity = h.vault.identity_summary().map_err(RpcError::internal)?;
                let client = Arc::new(CoordClient::new(url.clone(), opts.node_id.clone(), h.vault.clone()));
                let reg_body = json!({
                    "alias": opts.node_name,
                    "role": "host",
                    "ed25519Pubkey": identity.ed25519_pubkey,
                    "dtlsFingerprint": identity.dtls_fingerprint,
                    "dtlsExpiresAt": identity.dtls_expires_at,
                    "advertisedEndpoints": opts.advertised_endpoints,
                    "pairingToken": pairing_token,
                });
                let reg_resp = client
                    .request_bearer("POST", "/api/v1/devices/register", &bearer, Some(&reg_body))
                    .await
                    .map_err(RpcError::internal)?;
                let device_id = reg_resp
                    .pointer("/device/deviceId")
                    .or_else(|| reg_resp.pointer("/device/device_id"))
                    .and_then(Value::as_str)
                    .unwrap_or(&opts.node_id)
                    .to_string();
                let stun_host = url::Url::parse(&url)
                    .ok()
                    .and_then(|u| u.host_str().map(str::to_string))
                    .unwrap_or_default();
                let stun_endpoints = if !stun_host.is_empty() {
                    vec![format!("stun:{stun_host}:3478")]
                } else {
                    Vec::new()
                };
                let signed_client = Arc::new(CoordClient::new(url.clone(), device_id.clone(), h.vault.clone()));
                *h.coord_client.write().expect("coord lock") = Some(signed_client.clone());
                let ice: Vec<RTCIceServer> = stun_endpoints
                    .iter()
                    .map(|u| RTCIceServer {
                        urls: vec![u.clone()],
                        ..Default::default()
                    })
                    .collect();
                let ports_res = h.ports.clone();
                if let Ok(p2p) = HostP2pEngine::new(
                    h.vault.clone(),
                    ctx.server.clone(),
                    ctx.server.pty.clone(),
                    ice,
                    Some(Arc::new(move |id| ports_res.resolve_target(id))),
                    Some(store_peer_authorizer(ctx.server.store.clone())),
                ) {
                    *h.p2p_engine.write().expect("p2p lock") = Some(p2p.clone());
                    let sd = h.shutdown_rx.clone();
                    tokio::spawn(async move {
                        let _ = signed_client.run_signaling_loop(p2p, sd).await;
                    });
                }
                ctx.server.set_coord_info(Some(CoordInviteInfo {
                    coord_url: url.clone(),
                    device_id: device_id.clone(),
                    stun_endpoints: stun_endpoints.clone(),
                }));
                ctx.server.update_network_meta(
                    identity.dtls_fingerprint,
                    opts.advertised_endpoints,
                    true,
                );
                Ok(json!({
                    "coordUrl": url,
                    "deviceId": device_id,
                    "stunEndpoints": stun_endpoints,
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
                if force {
                    h.agent.cancel_all();
                    ctx.server.pty.close_all();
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
                if let Ok(wts) = git.list_worktrees(&repo.id) {
                    for w in wts {
                        let _ = git.watch_worktree(&w.id);
                    }
                }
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
        server.register_method("repo.trustSetup", move |_, raw| {
            let git = git.clone();
            async move {
                let repo_id = raw
                    .get("repoId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("repoId required"))?;
                let sha256 = raw.get("sha256").and_then(Value::as_str).unwrap_or("");
                let worktree_id = raw.get("worktreeId").and_then(Value::as_str);
                let (trusted_sha, setup_logs) = git
                    .trust_repo_setup(repo_id, sha256, worktree_id)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({
                    "trusted": true,
                    "sha256": trusted_sha,
                    "setupLogs": setup_logs,
                }))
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
                let run_setup = raw
                    .get("runSetupCommands")
                    .or_else(|| raw.get("runSetup"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let trust_setup = raw
                    .get("trustSetup")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let opts = CreateWorktreeOptions {
                    repo_id: raw.get("repoId").and_then(Value::as_str).unwrap_or("").into(),
                    name: raw.get("name").and_then(Value::as_str).unwrap_or("").into(),
                    branch: raw.get("branch").and_then(Value::as_str).unwrap_or("").into(),
                    base_branch: raw.get("baseBranch").and_then(Value::as_str).unwrap_or("").into(),
                    target_id: raw.get("targetId").and_then(Value::as_str).unwrap_or("local").into(),
                    run_setup,
                    trust_setup,
                };
                let res = git
                    .create_worktree_detailed(opts)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let _ = git.watch_worktree(&res.worktree.id);
                Ok(json!({
                    "worktree": res.worktree,
                    "setupLogs": res.setup_logs,
                    "setupTrustRequired": res.setup_trust_required,
                }))
            }
        });
    }
    {
        let git = h.git.clone();
        let agent = h.agent.clone();
        server.register_method("worktree.remove", move |ctx, raw| {
            let git = git.clone();
            let agent = agent.clone();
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
                assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    id,
                    "remove worktree",
                )?;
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
        let agent = h.agent.clone();
        server.register_method("git.discard", move |ctx, raw| {
            let git = git.clone();
            let agent = agent.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let patch = raw.get("patch").and_then(Value::as_str).unwrap_or("");
                let paths: Vec<String> = raw
                    .get("paths")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                    .unwrap_or_default();
                assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    wid,
                    "discard working-tree changes",
                )?;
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
        let agent = h.agent.clone();
        server.register_method("git.discardHunk", move |ctx, raw| {
            let git = git.clone();
            let agent = agent.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let idx = raw.get("hunkIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
                assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    wid,
                    "discarding hunks in",
                )?;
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
        server.register_method("git.operation", move |ctx, raw| async move {
            let op_id = raw
                .get("operationId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if op_id.is_empty() {
                return Err(RpcError::invalid_params("operationId required"));
            }
            let key = format!("git.operation.{op_id}");
            let raw_meta = ctx
                .server
                .store
                .get_meta(&key)
                .map_err(|_| RpcError::not_found(format!("operation {op_id} not found")))?;
            let val: Value = serde_json::from_str(&raw_meta)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "state": val.get("state").and_then(Value::as_str).unwrap_or("failed"),
                "result": val.get("result").cloned().unwrap_or(Value::Null),
                "error": val.get("error").and_then(Value::as_str).unwrap_or(""),
            }))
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
                let wt_root = git
                    .get_worktree(wid)
                    .map(|w| std::path::PathBuf::from(w.path))
                    .ok();
                let paths = git
                    .search_files(wid, q, limit)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let files: Vec<Value> = paths
                    .into_iter()
                    .map(|p| {
                        let size = wt_root
                            .as_ref()
                            .and_then(|r| std::fs::metadata(r.join(&p)).ok())
                            .map(|m| m.len())
                            .unwrap_or(0);
                        json!({ "path": p, "size": size })
                    })
                    .collect();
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
                let encoding = raw
                    .get("encoding")
                    .and_then(Value::as_str)
                    .unwrap_or("utf-8");
                let revision = raw
                    .get("expectedRevision")
                    .map(|v| {
                        v.as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| RpcError::invalid_params("invalid expectedRevision"))
                    })
                    .transpose()?;
                let res = git
                    .write_checked(wid, path, content, encoding, revision)
                    .map_err(|e| match e {
                        rover_git::GitError::Conflict(_) => RpcError::conflict(e.to_string()),
                        _ => RpcError::internal(e.to_string()),
                    })?;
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
                let encoding = raw.get("encoding").and_then(Value::as_str).unwrap_or("utf-8");
                let res = git
                    .write_file(wid, path, content, encoding, true)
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
        let agent = h.agent.clone();
        server.register_method("checkpoint.rollback", move |ctx, raw| {
            let git = git.clone();
            let agent = agent.clone();
            async move {
                let cid = raw.get("checkpointId").and_then(Value::as_str).unwrap_or("");
                if let Some(cp_meta) = ctx
                    .server
                    .store
                    .list_checkpoints("")
                    .ok()
                    .and_then(|list| list.into_iter().find(|c| c.id == cid))
                {
                    assert_checkout_idle_for_worktree(
                        &git,
                        &ctx.server.store,
                        &agent,
                        &cp_meta.worktree_id,
                        "rollback checkpoint",
                    )?;
                }
                let cp = git
                    .rollback_checkpoint(cid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let restored_turn = cp.turn;
                agent
                    .mcp_apps
                    .on_checkpoint_rollback(&cp.thread_id, restored_turn as i64);
                Ok(json!({ "checkpoint": cp, "restoredTurn": restored_turn }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("checkpoint.create", move |_, raw| {
            let git = git.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let summary = raw
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or("Manual checkpoint");
                let turn = raw.get("turn").and_then(Value::as_i64).unwrap_or(0) as i32;
                let cp = git
                    .create_checkpoint(tid, wid, turn, summary)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "checkpoint": cp }))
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
        server.register_method("ssh.manageRemote", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw.get("targetId").and_then(Value::as_str).unwrap_or("");
                let action_str = raw.get("action").and_then(Value::as_str).unwrap_or("status");
                let action = match action_str {
                    "start" => RemoteServiceAction::Start,
                    "stop" => RemoteServiceAction::Stop,
                    "upgrade" => RemoteServiceAction::Upgrade,
                    "clean" => RemoteServiceAction::Clean,
                    _ => RemoteServiceAction::Status,
                };
                match ssh.remote_service(id, action).await {
                    Ok(out) => {
                        let trimmed = out.trim().to_string();
                        let running = trimmed.contains("running") || trimmed.contains("active");
                        Ok(json!({
                            "targetId": id,
                            "action": action_str,
                            "ok": true,
                            "running": running,
                            "output": trimmed,
                        }))
                    }
                    Err(e) => Ok(json!({
                        "targetId": id,
                        "action": action_str,
                        "ok": false,
                        "running": false,
                        "output": e.to_string(),
                    })),
                }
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
        let ssh = h.ssh.clone();
        server.register_method("port.unforward", move |_, raw| {
            let ssh = ssh.clone();
            async move {
                let id = raw
                    .get("id")
                    .or_else(|| raw.get("forwardId"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                Ok(json!({ "closed": ssh.ports().remove(id) }))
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
                let _ = agent.list_provider_instances("api");
                invalidate_model_cache();
                agent.publish_providers_updated("profile_upsert", false, "");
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
                if deleted {
                    let _ = agent.list_provider_instances("api");
                    invalidate_model_cache();
                    agent.publish_providers_updated("profile_delete", false, "");
                }
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.listInstances", move |_, raw| {
            let agent = agent.clone();
            async move {
                let driver = raw.get("driver").and_then(Value::as_str).unwrap_or("");
                let instances = agent.list_provider_instances(driver);
                Ok(json!({ "instances": instances }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.upsertInstance", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let inst: ProviderInstance = serde_json::from_value(
                    raw.get("instance").cloned().unwrap_or(raw),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let (saved, catalog_only) = agent
                    .upsert_provider_instance(inst)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "instance": saved, "catalogOnly": catalog_only }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.deleteInstance", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let id = raw
                    .get("instanceId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("instanceId required"))?;
                let deleted = agent
                    .delete_provider_instance(id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.testProfile", move |_, raw| {
            let agent = agent.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let protocol = raw.get("protocol").and_then(Value::as_str).unwrap_or("");
                let base_url = raw.get("baseUrl").and_then(Value::as_str).unwrap_or("");
                let api_key = raw.get("apiKey").and_then(Value::as_str).unwrap_or("");
                let model = raw.get("model").and_then(Value::as_str).unwrap_or("");
                Ok(agent
                    .test_api_profile(id, protocol, base_url, api_key, model)
                    .await)
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.probeProfileModels", move |_, raw| {
            let agent = agent.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let protocol = raw.get("protocol").and_then(Value::as_str).unwrap_or("");
                let base_url = raw.get("baseUrl").and_then(Value::as_str).unwrap_or("");
                let api_key = raw.get("apiKey").and_then(Value::as_str).unwrap_or("");
                let res = agent
                    .probe_api_profile_models(id, protocol, base_url, api_key)
                    .await;
                Ok(serde_json::to_value(res).unwrap_or_else(|_| json!({ "ok": false, "models": [] })))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.listProviders", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let refresh = raw.get("refresh").and_then(Value::as_bool).unwrap_or(false);
                let instances = agent.list_provider_instances("");
                let data_dir = agent.data_dir_path();
                let current_stamp =
                    compute_input_stamp(Some(&data_dir), &instances, &agent.profiles.list(), &[]);
                let (builtin_list, stale) = if !refresh {
                    if let Some(cached) = load_disk_status_cache(&data_dir)
                        .filter(|c| !c.providers.is_empty())
                    {
                        let is_stale = cached.stamp != current_stamp;
                        if is_stale {
                            let agent_bg = agent.clone();
                            tokio::task::spawn_blocking(move || {
                                let _ = agent_bg.refresh_disk_status_cache(false);
                                agent_bg.publish_providers_updated("cache_refresh", true, "");
                            });
                        }
                        (cached.providers, is_stale)
                    } else {
                        (agent.refresh_disk_status_cache(false), false)
                    }
                } else {
                    (agent.refresh_disk_status_cache(true), false)
                };
                let mut providers: Vec<Value> = builtin_list
                    .into_iter()
                    .filter_map(|p| serde_json::to_value(p).ok())
                    .collect();
                for custom in agent.list_custom_providers() {
                    let res = rover_platform::cli_env::resolve_binary(&custom.command, None, false);
                    providers.push(json!({
                        "id": custom.id,
                        "label": custom.label,
                        "protocol": custom.protocol,
                        "available": res.path.is_some(),
                        "custom": true,
                        "supportsModel": !custom.model_flag.is_empty() || !custom.models.is_empty(),
                        "supportsPolicy": custom.protocol == "acp",
                        "supportsMcp": custom.protocol == "acp",
                        "path": res.path.unwrap_or_default(),
                        "resolutionSource": res.source,
                        "probeDiagnostic": res.diagnostic,
                        "config": custom,
                    }));
                }
                Ok(json!({
                    "providers": providers,
                    "instances": instances,
                    "stale": stale,
                    "canManage": ctx.conn.local,
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.probeDoctor", move |_, raw| {
            let agent = agent.clone();
            async move {
                let refresh = raw.get("refresh").and_then(Value::as_bool).unwrap_or(false);
                let report = tokio::task::spawn_blocking(move || agent.probe_doctor(refresh))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(report).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.setCliOverride", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let provider_id = raw
                    .get("providerId")
                    .or_else(|| raw.get("id"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("providerId required"))?;
                let path = raw.get("path").and_then(Value::as_str).unwrap_or("");
                let overrides = agent
                    .set_cli_override(provider_id, path)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "saved": true, "overrides": overrides }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.saveProvider", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let cfg: CustomProviderConfig = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                agent
                    .save_custom_provider(cfg)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                invalidate_model_cache();
                agent.publish_providers_updated("custom_provider_save", false, "");
                Ok(json!({ "saved": true }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.deleteProvider", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let id = raw
                    .get("id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("id required"))?;
                let deleted = agent
                    .delete_custom_provider(id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                if deleted {
                    invalidate_model_cache();
                    agent.publish_providers_updated("custom_provider_delete", false, "");
                }
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("agent.listModels", move |_, raw| {
            let agent = agent.clone();
            async move {
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("api");
                let instance_id = raw.get("instanceId").and_then(Value::as_str).unwrap_or("");
                let refresh = raw.get("refresh").and_then(Value::as_bool).unwrap_or(false);
                let catalog = agent
                    .discover_models_stamped(provider, instance_id, refresh)
                    .await;
                Ok(json!({
                    "models": catalog.models,
                    "currentModel": catalog.current_model,
                    "currentReasoningEffort": catalog.current_reasoning_effort,
                    "source": catalog.source,
                }))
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
        let desk = h.desk.clone();
        server.register_method("thread.prompt", move |ctx, raw| {
            let agent = agent.clone();
            let desk = desk.clone();
            async move {
                let opts: PromptOptions = serde_json::from_value(raw.clone())
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let id = raw.get("requestId").and_then(Value::as_str);
                if raw.get("requestId").is_some()
                    || raw.get("expectedNodeId").is_some()
                    || raw.get("expectedWorktreeId").is_some()
                {
                    let th = agent
                        .get_thread(&opts.thread_id)
                        .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                    if id.is_none()
                        || raw["expectedNodeId"] != ctx.server.node_info().id
                        || raw["expectedWorktreeId"] != th.worktree_id
                        || desk
                            .snapshot()
                            .sessions
                            .get(&opts.thread_id)
                            .and_then(|s| s.get("state"))
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.is_empty())
                    {
                        return Err(RpcError::conflict(
                            "queued prompt target no longer available",
                        ));
                    }
                }
                let thread = agent
                    .prompt_once(opts, id)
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
                    .cancel_and_wait(tid)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "cancelled": cancelled }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.handoffToTerminal", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let (session, command) = agent
                    .handoff_to_terminal(tid)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "session": session, "command": command }))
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
        server.register_method("thread.restart", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let preserve = raw
                    .get("preserveSummary")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let thread = agent
                    .restart_thread(tid, preserve)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let plat = h.platform_host.clone();
        server.register_method("extension.access", move |ctx, raw| {
            let plat = plat.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let tool_name = raw.get("tool").and_then(Value::as_str).unwrap_or("");
                let action = raw.get("action").and_then(Value::as_str).unwrap_or("");
                let meta_key = format!("rover.ext.access.{tid}");
                let mut remembered: HashMap<String, String> = ctx
                    .server
                    .store
                    .get_meta(&meta_key)
                    .ok()
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
                if !tool_name.is_empty() && !action.is_empty() {
                    if action == "remember" {
                        remembered.insert(tool_name.to_string(), "remembered".to_string());
                    } else if action == "revoke" {
                        remembered.remove(tool_name);
                    }
                    let _ = ctx.server.store.set_meta(
                        &meta_key,
                        &serde_json::to_string(&remembered).unwrap_or_else(|_| "{}".into()),
                    );
                }
                let mut items = Vec::new();
                for svc in &plat.product().services {
                    let mode = remembered
                        .get(&svc.id)
                        .cloned()
                        .unwrap_or_else(|| "ask".to_string());
                    items.push(json!({
                        "tool": svc.id,
                        "permission": "service",
                        "risk": "medium",
                        "mode": mode,
                    }));
                }
                Ok(Value::Array(items))
            }
        });
    }
    {
        let plat = h.platform_host.clone();
        let git = h.git.clone();
        server.register_method("extension.call", move |_, raw| {
            let plat = plat.clone();
            let git = git.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let tool_id = raw
                    .get("tool")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("tool required"))?;
                let args = raw.get("args").cloned().unwrap_or_else(|| json!({}));
                let wt = git
                    .get_worktree(wid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                let scope = rover_platform::Scope {
                    workspace: wt.id.clone(),
                    thread: raw.get("threadId").and_then(Value::as_str).unwrap_or("").into(),
                    root: wt.path.clone(),
                    context: None,
                };
                let (svc_id, method) = tool_id.split_once('.').unwrap_or((tool_id, "call"));
                let svc = plat
                    .product()
                    .services
                    .iter()
                    .find(|s| s.id == svc_id)
                    .cloned()
                    .ok_or_else(|| RpcError::not_found(format!("service {svc_id} not registered")))?;
                let args_map = args.as_object().cloned().unwrap_or_default();
                plat.invoke_service(&scope, &svc, method, &args_map, Duration::from_secs(30))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))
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
        server.register_method("thread.fork", move |_, raw| {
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
                    .and_then(Value::as_str);
                let side_chat = raw.get("sideChat").and_then(Value::as_bool).unwrap_or(false);
                let title = raw.get("title").and_then(Value::as_str);
                let child = agent
                    .fork_thread(parent_id, message_id, side_chat, title)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "thread": child }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.promote", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let thread = agent
                    .promote_side_chat(tid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        let desk = h.desk.clone();
        server.register_method("thread.rename", move |_, raw| {
            let agent = agent.clone();
            let desk = desk.clone();
            async move {
                let tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let title = raw
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("title required"))?;
                let thread = agent
                    .rename_thread(tid, title)
                    .map_err(|e| match e {
                        rover_agent::AgentError::InvalidParams(m) => RpcError::invalid_params(m),
                        rover_agent::AgentError::NotFound(m) => RpcError::not_found(m),
                        other => RpcError::internal(other.to_string()),
                    })?;
                if desk.snapshot().sessions.contains_key(tid) {
                    let _ = desk.edit(DeskEditRequest {
                        action: "rename".into(),
                        thread_id: tid.into(),
                        text: thread.title.clone(),
                        ..Default::default()
                    });
                }
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        server.register_method("session.listExternal", move |_, raw| async move {
            let worktree_path = raw
                .get("worktreePath")
                .and_then(Value::as_str)
                .map(str::to_string);
            let provider = raw
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_string);
            let limit = raw.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize;
            let sessions = tokio::task::spawn_blocking(move || {
                rover_agent::session_adopt::list_external_sessions(
                    worktree_path.as_deref(),
                    provider.as_deref(),
                    limit,
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "sessions": sessions }))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("session.adoptExternal", move |_, raw| {
            let agent = agent.clone();
            async move {
                let provider = raw
                    .get("provider")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("provider required"))?
                    .to_string();
                let external_session_id = raw
                    .get("externalSessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let file_path = raw
                    .get("filePath")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let worktree_id = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("worktreeId required"))?
                    .to_string();
                let title = raw.get("title").and_then(Value::as_str).map(str::to_string);
                let (thread, imported_messages) = tokio::task::spawn_blocking(move || {
                    rover_agent::session_adopt::adopt_external_session(
                        &agent,
                        &provider,
                        &external_session_id,
                        file_path.as_deref(),
                        &worktree_id,
                        title.as_deref(),
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({
                    "thread": thread,
                    "importedMessages": imported_messages,
                }))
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
        server.register_method("permission.request", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local daemon only"));
                }
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let tool = raw.get("toolName").and_then(Value::as_str).unwrap_or("tool");
                let input = raw.get("input").cloned().unwrap_or_else(|| json!({}));
                let reason = raw.get("reason").and_then(Value::as_str).unwrap_or("");
                let cmd_str = input.get("command").and_then(Value::as_str).unwrap_or("");
                let path_str = input
                    .get("file_path")
                    .or_else(|| input.get("path"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let action_kind = if !cmd_str.is_empty() || tool.to_lowercase().contains("bash") || tool.to_lowercase().contains("exec") {
                    "shell_command"
                } else if !path_str.is_empty() || tool.to_lowercase().contains("edit") || tool.to_lowercase().contains("write") {
                    "file_write"
                } else {
                    "mcp_tool"
                };
                let title = if !cmd_str.is_empty() {
                    format!("{tool} · {}", cmd_str.chars().take(60).collect::<String>())
                } else if !path_str.is_empty() {
                    format!("{tool} · {path_str}")
                } else {
                    format!("Approve {tool}")
                };
                let (allowed, why) = agent
                    .request_external_approval(tid, action_kind, &title, cmd_str, path_str, reason)
                    .await;
                Ok(json!({ "allowed": allowed, "reason": why }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("question.ask", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local daemon only"));
                }
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let title = raw.get("title").and_then(Value::as_str).unwrap_or("Question");
                let questions: Vec<rover_protocol::QuestionItem> = serde_json::from_value(
                    raw.get("questions").cloned().unwrap_or_else(|| json!([])),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let answers = agent
                    .ask_question_and_wait(tid, title, questions)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "answers": answers }))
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
        let agent = h.agent.clone();
        server.register_method("desk.edit", move |_, raw| {
            let desk = desk.clone();
            let agent = agent.clone();
            async move {
                let req: DeskEditRequest = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                if req.action == "interrupt" && !req.thread_id.is_empty() {
                    let _ = agent.cancel_turn(&req.thread_id);
                    tokio::time::sleep(Duration::from_millis(120)).await;
                    if let Some(prompt_val) = req.prompt.clone() {
                        if let Ok(mut opts) = serde_json::from_value::<PromptOptions>(prompt_val) {
                            if opts.thread_id.is_empty() {
                                opts.thread_id = req.thread_id.clone();
                            }
                            let _ = agent.prompt(opts).await;
                        }
                    }
                    return Ok(json!({ "ok": true, "desk": desk.snapshot() }));
                }
                let state = desk.edit(req).map_err(RpcError::invalid_params)?;
                Ok(json!({ "ok": true, "desk": state }))
            }
        });
    }
    {
        server.register_method("appearance.get", move |ctx, _| async move {
            let raw = ctx
                .server
                .store
                .get_meta("rover.appearance.v2")
                .or_else(|_| ctx.server.store.get_meta("rover.appearance"))
                .unwrap_or_else(|_| "{}".into());
            let parsed: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
            let rev = parsed
                .get("revision")
                .and_then(Value::as_str)
                .unwrap_or("0")
                .to_string();
            let value = parsed
                .get("value")
                .cloned()
                .unwrap_or_else(|| parsed.clone());
            let devices = parsed.get("devices").cloned().unwrap_or_else(|| json!({}));
            let writable = ctx.conn.local
                || devices
                    .get(ctx.conn.paired_id())
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            Ok(json!({
                "revision": rev,
                "value": value,
                "devices": devices,
                "writable": writable,
            }))
        });
    }
    {
        server.register_method("appearance.configure", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let prev_raw = ctx
                .server
                .store
                .get_meta("rover.appearance.v2")
                .unwrap_or_else(|_| "{}".into());
            let mut doc: Value = serde_json::from_str(&prev_raw).unwrap_or_else(|_| json!({}));
            let list: Vec<String> = raw
                .get("devices")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default();
            let mut map = serde_json::Map::new();
            for d in list {
                map.insert(d, Value::Bool(true));
            }
            let next_rev = format!("{}", chrono::Utc::now().timestamp_millis());
            doc["revision"] = json!(next_rev);
            doc["devices"] = Value::Object(map.clone());
            if doc.get("value").is_none() {
                doc["value"] = json!({});
            }
            ctx.server
                .store
                .set_meta("rover.appearance.v2", &serde_json::to_string(&doc).unwrap_or_default())
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "revision": next_rev,
                "value": doc["value"],
                "devices": Value::Object(map),
                "writable": true,
            }))
        });
    }
    {
        server.register_method("appearance.save", move |ctx, raw| async move {
            let prev_raw = ctx
                .server
                .store
                .get_meta("rover.appearance.v2")
                .unwrap_or_else(|_| "{}".into());
            let mut doc: Value = serde_json::from_str(&prev_raw).unwrap_or_else(|_| json!({}));
            let devices = doc.get("devices").cloned().unwrap_or_else(|| json!({}));
            let writable = ctx.conn.local
                || devices
                    .get(ctx.conn.paired_id())
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
            if !writable {
                return Err(RpcError::permission_denied("device cannot write appearance"));
            }
            let value = raw.get("value").cloned().unwrap_or(raw);
            let next_rev = format!("{}", chrono::Utc::now().timestamp_millis());
            doc["revision"] = json!(next_rev);
            doc["value"] = value.clone();
            doc["devices"] = devices.clone();
            let encoded = serde_json::to_string(&doc).unwrap_or_else(|_| "{}".into());
            ctx.server
                .store
                .set_meta("rover.appearance.v2", &encoded)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "revision": next_rev,
                "value": value,
                "devices": devices,
                "writable": true,
            }))
        });
    }
    {
        server.register_method("device.invite", move |ctx, _| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let (code, image) = ctx.server.create_pairing_invite();
            Ok(json!({ "code": code, "image": image }))
        });
    }
    {
        server.register_method("device.list", move |ctx, _| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let devices: Vec<Value> = ctx
                .server
                .store
                .devices()
                .map_err(|e| RpcError::internal(e.to_string()))?
                .into_iter()
                .map(|d| json!({ "id": d.id, "name": d.name, "access": d.access }))
                .collect();
            let endpoints = ctx.server.options_snapshot().advertised_endpoints;
            Ok(json!({ "devices": devices, "endpoints": endpoints }))
        });
    }
    {
        server.register_method("device.setAccess", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let id = raw
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("id required"))?;
            let access = raw
                .get("access")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("access required"))?;
            if !matches!(access, "control" | "view" | "revoke") {
                return Err(RpcError::invalid_params("access must be control, view, or revoke"));
            }
            let existing = ctx
                .server
                .store
                .devices()
                .map_err(|e| RpcError::internal(e.to_string()))?
                .into_iter()
                .find(|d| d.id == id);
            let mut dev = existing.unwrap_or(PairedDevice {
                id: id.to_string(),
                name: String::new(),
                digest: String::new(),
                fingerprint: String::new(),
                access: access.to_string(),
            });
            dev.access = access.to_string();
            ctx.server
                .store
                .save_device(&dev)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            ctx.server.device_changed(id);
            Ok(json!({ "updated": true }))
        });
    }
    // Coordinator proxy methods (`coord.*`)
    {
        let h = h.clone();
        server.register_method("coord.auth.citadel", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                let token = raw.get("token").and_then(Value::as_str).unwrap_or("");
                client
                    .request_bearer("POST", "/api/v1/auth/citadel", token, Some(&raw))
                    .await
                    .map_err(RpcError::internal)
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("coord.device.register", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                client
                    .request_signed("POST", "/api/v1/devices/register", Some(&raw))
                    .await
                    .map_err(RpcError::internal)
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("coord.device.list", move |ctx, _| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                client
                    .request_signed("GET", "/api/v1/devices", None)
                    .await
                    .map_err(RpcError::internal)
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("coord.device.revoke", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let dev_id = raw
                    .get("deviceId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("deviceId required"))?;
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                let path = format!("/api/v1/admin/devices/{dev_id}/revoke");
                let _ = client
                    .request_signed("POST", &path, Some(&json!({})))
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "revoked": true }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("coord.token.create", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                client
                    .request_signed("POST", "/api/v1/admin/tokens", Some(&raw))
                    .await
                    .map_err(RpcError::internal)
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("coord.notify.blind", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let event_type = raw
                    .get("eventType")
                    .and_then(Value::as_str)
                    .unwrap_or("approval_waiting");
                let client = h
                    .coord_client
                    .read()
                    .expect("coord lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("coordinator not configured"))?;
                client
                    .send_blind_notify(event_type)
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({ "delivered": true }))
            }
        });
    }
    for (sig_method, sig_kind) in [
        ("coord.signal.offer", "offer"),
        ("coord.signal.answer", "answer"),
        ("coord.signal.ice", "ice"),
    ] {
        let h = h.clone();
        server.register_method(sig_method, move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local desktop only"));
                }
                let p2p = h
                    .p2p_engine
                    .read()
                    .expect("p2p lock")
                    .clone()
                    .ok_or_else(|| RpcError::invalid_params("P2P engine not enabled"))?;
                let target = raw
                    .get("targetDeviceId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("targetDeviceId required"))?;
                match sig_kind {
                    "offer" => {
                        let sdp = raw.get("sdp").and_then(Value::as_str).unwrap_or("").to_string();
                        let pinned = raw
                            .get("dtlsFingerprint")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let answer = p2p
                            .handle_offer(target, pinned, sdp, |_| {})
                            .await
                            .map_err(|e| RpcError::internal(e.to_string()))?;
                        Ok(json!({ "accepted": true, "sdp": answer }))
                    }
                    "ice" => {
                        let cand_str = raw.get("candidate").and_then(Value::as_str).unwrap_or("");
                        let cand = webrtc::ice_transport::ice_candidate::RTCIceCandidateInit {
                            candidate: cand_str.to_string(),
                            ..Default::default()
                        };
                        p2p.add_remote_ice_candidate(target, cand)
                            .await
                            .map_err(|e| RpcError::internal(e.to_string()))?;
                        Ok(json!({ "accepted": true }))
                    }
                    _ => Ok(json!({ "accepted": true })),
                }
            }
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
                        "computerUseEnabled": cfg.policy.computer_use_enabled,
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
        server.register_method("policy.setRules", move |ctx, raw| {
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
                if let Some(b) = rules.get("computerUseEnabled").and_then(Value::as_bool) {
                    cfg.policy.computer_use_enabled = b;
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
                ctx.server
                    .engine
                    .set_computer_use_enabled(cfg.policy.computer_use_enabled);
                agent.update_config(cfg.clone());
                Ok(json!({
                    "rules": {
                        "allowCommands": cfg.policy.allow_commands,
                        "denyCommands": cfg.policy.deny_commands,
                        "protectedPaths": cfg.policy.protected_paths,
                        "secretScanEnabled": cfg.policy.secret_scan,
                        "computerUseEnabled": cfg.policy.computer_use_enabled,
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
            let owner = raw
                .get("ownerId")
                .or_else(|| raw.get("repoId"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let triggers = ctx
                .server
                .store
                .list_automation_triggers(owner)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let wire: Vec<Value> = triggers
                .into_iter()
                .map(|t| {
                    json!({
                        "id": t.id,
                        "ownerId": t.owner_id,
                        "repoId": t.owner_id,
                        "name": t.name,
                        "triggerKind": t.trigger_kind,
                        "kind": t.trigger_kind,
                        "scheduleOrPattern": t.schedule_or_pattern,
                        "spec": t.schedule_or_pattern,
                        "prompt": t.prompt,
                        "provider": "codex",
                        "enabled": t.enabled,
                        "maxBudgetUsd": t.max_budget_usd,
                        "lastRunAt": t.last_run_at,
                        "lastStatus": t.last_status,
                        "createdAt": t.last_run_at,
                    })
                })
                .collect();
            Ok(json!({ "triggers": wire }))
        });
    }
    {
        server.register_method("automation.upsertTrigger", move |ctx, raw| async move {
            let p = raw.get("trigger").unwrap_or(&raw);
            let name = p
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            let prompt = p
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() || prompt.is_empty() {
                return Err(RpcError::invalid_params("trigger name and prompt are required"));
            }
            let id = p
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("trg_{}", chrono::Utc::now().timestamp_millis()));
            let owner_id = p
                .get("ownerId")
                .or_else(|| p.get("repoId"))
                .or_else(|| p.get("roleId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let trigger_kind = p
                .get("triggerKind")
                .or_else(|| p.get("kind"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or("cron")
                .to_string();
            let schedule_or_pattern = p
                .get("scheduleOrPattern")
                .or_else(|| p.get("spec"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let trigger = AutomationTrigger {
                id,
                owner_id,
                name,
                trigger_kind,
                schedule_or_pattern,
                prompt,
                enabled: p.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                max_budget_usd: p
                    .get("maxBudgetUsd")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                last_run_at: p
                    .get("lastRunAt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                last_status: p
                    .get("lastStatus")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            };
            ctx.server
                .store
                .upsert_automation_trigger(&trigger)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({
                "trigger": {
                    "id": trigger.id,
                    "ownerId": trigger.owner_id,
                    "repoId": trigger.owner_id,
                    "name": trigger.name,
                    "triggerKind": trigger.trigger_kind,
                    "kind": trigger.trigger_kind,
                    "scheduleOrPattern": trigger.schedule_or_pattern,
                    "spec": trigger.schedule_or_pattern,
                    "prompt": trigger.prompt,
                    "provider": p.get("provider").and_then(Value::as_str).unwrap_or("codex"),
                    "enabled": trigger.enabled,
                    "lastRunAt": trigger.last_run_at,
                    "lastStatus": trigger.last_status,
                    "createdAt": chrono::Utc::now().to_rfc3339(),
                }
            }))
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
    {
        // Local-only bridge invoked by `prover mcp` so Claude Code, Codex, and ACP
        // agents can execute authorized Browser Use v2 / Computer Use v2 actions.
        server.register_method("automation.agentTool", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local MCP bridge only"));
            }
            let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let tool = raw.get("tool").and_then(Value::as_str).unwrap_or("");
            let args = raw.get("args").cloned().unwrap_or_else(|| json!({}));
            let output = ctx
                .server
                .engine
                .run_agent_tool(thread_id, tool, args)
                .await
                .map_err(RpcError::internal)?;
            Ok(json!({ "output": output }))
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

    // ========================================================================
    // First-Class Bots & Rover Chief-of-Staff Unified Context Hub
    // ========================================================================
    {
        server.register_method("bot.list", move |ctx, _| async move {
            let bots = ctx
                .server
                .store
                .list_bots()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "bots": bots }))
        });
    }
    {
        server.register_method("bot.upsert", move |ctx, raw| async move {
            let payload = raw.get("bot").unwrap_or(&raw);
            let name = payload
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            if name.is_empty() {
                return Err(RpcError::invalid_params("bot name is required"));
            }
            let now = chrono::Utc::now().to_rfc3339();
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("bot_{}", chrono::Utc::now().timestamp_millis()));
            let existing = ctx.server.store.get_bot(&id).ok();
            let bot = BotConfig {
                id,
                name,
                description: payload
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.description.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                icon: payload
                    .get("icon")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.icon.as_str())
                            .unwrap_or("bot")
                    })
                    .to_string(),
                system_prompt: payload
                    .get("systemPrompt")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.system_prompt.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                repo_id: payload
                    .get("repoId")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.repo_id.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                base_branch: payload
                    .get("baseBranch")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.base_branch.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                provider: payload
                    .get("provider")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.provider.as_str())
                            .unwrap_or("codex")
                    })
                    .to_string(),
                model: payload
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.model.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                profile_id: payload
                    .get("profileId")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.profile_id.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                policy: normalize_policy(
                    payload
                        .get("policy")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| {
                            existing
                                .as_ref()
                                .map(|b| b.policy.as_str())
                                .unwrap_or(POLICY_AUTO)
                        }),
                )
                .to_string(),
                schedule_every: payload
                    .get("scheduleEvery")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.schedule_every.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                trigger_kind: payload
                    .get("triggerKind")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.trigger_kind.as_str())
                            .unwrap_or("")
                    })
                    .to_string(),
                enabled: payload
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or_else(|| existing.as_ref().map(|b| b.enabled).unwrap_or(true)),
                thread_id: payload
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        existing
                            .as_ref()
                            .map(|b| b.thread_id.clone())
                            .unwrap_or_default()
                    }),
                created_at: existing
                    .as_ref()
                    .map(|b| b.created_at.clone())
                    .unwrap_or_else(|| now.clone()),
                updated_at: now,
            };
            ctx.server
                .store
                .upsert_bot(bot.clone())
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "bot": bot }))
        });
    }
    {
        server.register_method("bot.delete", move |ctx, raw| async move {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
            let deleted = ctx
                .server
                .store
                .delete_bot(id)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "deleted": deleted }))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("bot.run", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let prompt = raw.get("prompt").and_then(Value::as_str).unwrap_or("").trim();
                let mut bot = ctx
                    .server
                    .store
                    .get_bot(id)
                    .map_err(|_| RpcError::not_found(format!("bot {id} not found")))?;
                let th = agent
                    .ensure_bot_thread(&bot)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                if bot.thread_id != th.id {
                    bot.thread_id = th.id.clone();
                    bot.updated_at = chrono::Utc::now().to_rfc3339();
                    let _ = ctx.server.store.upsert_bot(bot.clone());
                }
                let final_thread = if !prompt.is_empty() {
                    agent
                        .prompt(PromptOptions {
                            thread_id: th.id.clone(),
                            text: prompt.to_string(),
                            mode: "execute".into(),
                            trigger_provenance: format!("Bot · {}", bot.name),
                            attachments: Vec::new(),
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?
                } else {
                    th
                };
                Ok(json!({ "bot": bot, "thread": final_thread }))
            }
        });
    }
    {
        let h_ov = h.clone();
        server.register_method("rover.overview", move |ctx, _| {
            let h_ov = h_ov.clone();
            async move { Ok(build_rover_overview(&h_ov, &ctx.server.store)) }
        });
    }
    {
        server.register_method("rover.contextHub", move |ctx, _| async move {
            Ok(build_context_hub(&ctx.server.store))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.memory.upsert", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let payload = raw.get("memory").unwrap_or(&raw);
                let title = payload
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let content = payload
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if title.is_empty() || content.is_empty() {
                    return Err(RpcError::invalid_params("title and content are required"));
                }
                let id = payload
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("gmem_{}", chrono::Utc::now().timestamp_millis()));
                let entry = GlobalMemoryEntry {
                    id,
                    title,
                    category: payload
                        .get("category")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("preference")
                        .to_string(),
                    content,
                    pinned: payload
                        .get("pinned")
                        .and_then(Value::as_bool)
                        .unwrap_or(true),
                    source: payload
                        .get("source")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("user")
                        .to_string(),
                    updated_at: chrono::Utc::now().to_rfc3339(),
                };
                ctx.server
                    .store
                    .upsert_global_memory(entry.clone())
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                mirror_global_memory(&agent.rover_memory_dir(), &entry);
                Ok(json!({ "memory": entry }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.memory.delete", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let deleted = ctx
                    .server
                    .store
                    .delete_global_memory(id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                if deleted {
                    remove_global_memory_file(&agent.rover_memory_dir(), id);
                }
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.thread", move |_, raw| {
            let agent = agent.clone();
            async move {
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("");
                let model = raw.get("model").and_then(Value::as_str).unwrap_or("");
                let profile_id = raw.get("profileId").and_then(Value::as_str).unwrap_or("");
                let th = agent
                    .ensure_rover_thread(provider, model, profile_id)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "thread": th }))
            }
        });
    }
    {
        // Local-only bridge invoked by `prover mcp` so Claude Code, Codex, and ACP
        // agents can execute Rover Chief-of-Staff Meta-Tools (write tools approval-gated).
        let h_meta = h.clone();
        server.register_method("rover.metaTool", move |ctx, raw| {
            let h_meta = h_meta.clone();
            async move {
                if !ctx.conn.local {
                    return Err(RpcError::permission_denied("local MCP bridge only"));
                }
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let tool = raw.get("tool").and_then(Value::as_str).unwrap_or("");
                let args = raw.get("args").cloned().unwrap_or_else(|| json!({}));
                if is_rover_write_tool(tool) {
                    let policy = ctx
                        .server
                        .store
                        .get_thread(thread_id)
                        .map(|t| t.policy)
                        .unwrap_or_else(|_| POLICY_AUTO.to_string());
                    if normalize_policy(&policy) != POLICY_TURBO {
                        let preview = serde_json::to_string(&args).unwrap_or_default();
                        let (allowed, reason) = h_meta
                            .agent
                            .request_external_approval(
                                thread_id,
                                ACTION_MCP_TOOL,
                                &format!("Rover · {tool}"),
                                tool,
                                "",
                                &preview,
                            )
                            .await;
                        if !allowed {
                            return Err(RpcError::permission_denied(format!(
                                "Rover action denied: {reason}"
                            )));
                        }
                    }
                }
                let output =
                    execute_rover_meta_tool(&h_meta, &ctx.server.store, thread_id, tool, args)
                        .await
                        .map_err(RpcError::internal)?;
                Ok(json!({ "output": output }))
            }
        });
    }

    crate::ecosystem_rpc::register_ecosystem_methods(server, h);
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_agent::{AgentManager, ProfileStore};
    use rover_git::{DaemonConfig, GitManager};
    use rover_net::{EventBus, RpcServer, ServerOptions};
    use rover_orchestrator::{OrchestratorDesk, RacingOrchestrator};
    use rover_platform::{Host as PlatformHost, Product};
    use rover_pty::{PtyCallbacks, PtyManager};
    use rover_ssh::{PortForwardManager, SshManager};
    use rover_store::Store;

    #[test]
    fn paired_access_allowlist_has_no_unregistered_ghost_methods() {
        let tmp_dir = std::env::temp_dir().join(format!(
            "proverd-rpc-test-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&tmp_dir);
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(
            1024 * 1024,
            String::new(),
            PtyCallbacks::default(),
        ));
        let bus = Arc::new(EventBus::new(store.clone()));
        let product = Product::embedded_prism_rover();
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp_dir.to_string_lossy().into_owned();
        let vault = Arc::new(DeviceVault::open_host(tmp_dir.clone(), "test-node").unwrap());
        let platform_host =
            Arc::new(PlatformHost::new(product.clone(), tmp_dir.clone()).unwrap());
        let git = Arc::new(GitManager::new(
            store.clone(),
            cfg.clone(),
            product.clone(),
            None,
        ));
        let profiles = Arc::new(ProfileStore::open(Some(&tmp_dir)).unwrap());
        let agent = AgentManager::new(
            store.clone(),
            profiles,
            git.clone(),
            pty.clone(),
            bus.clone(),
            product.clone(),
            cfg,
        );
        let ports = Arc::new(PortForwardManager::new());
        let ssh = Arc::new(SshManager::new(
            store.clone(),
            pty.clone(),
            ports.clone(),
            None,
        ));
        let desk = Arc::new(OrchestratorDesk::load(store.clone()));
        let racing = Arc::new(RacingOrchestrator::new(
            store.clone(),
            git.clone(),
            agent.clone(),
            bus.clone(),
        ));
        let workflows = crate::ecosystem_rpc::build_durable_workflow_engine(
            store.clone(),
            git.clone(),
            agent.clone(),
        );
        let server = RpcServer::new(
            store,
            pty,
            bus,
            product,
            ServerOptions::default(),
        );
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let handles = Arc::new(DaemonHandles {
            instance_id: "inst_test".into(),
            desktop_managed: false,
            desktop_build: "test".into(),
            vault,
            platform_host,
            coord_client: Arc::new(RwLock::new(None)),
            p2p_engine: Arc::new(RwLock::new(None)),
            ports,
            git,
            ssh,
            agent,
            desk,
            racing,
            workflows,
            shutdown_tx,
            shutdown_rx,
        });
        register_all_methods(&server, handles);

        let missing: Vec<&str> = rover_net::access::paired_allowlisted_methods()
            .iter()
            .copied()
            .filter(|m| !server.has_method(m))
            .collect();
        let _ = std::fs::remove_dir_all(&tmp_dir);
        assert!(
            missing.is_empty(),
            "rover_net::access allowlist contains unregistered ghost RPC methods: {missing:?}"
        );
    }
}
