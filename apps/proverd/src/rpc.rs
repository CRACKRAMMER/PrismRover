//! Registers ALL PrismRover v1/v1.4 AND v2 JSON-RPC methods onto `RpcServer`.

use crate::rover_hub::{
    build_context_hub, build_rover_overview, execute_rover_meta_tool,
};
use rover_agent::{
    compute_input_stamp, invalidate_model_cache, is_rover_write_tool,
    load_disk_status_cache, AgentManager, CreateThreadOptions,
    CustomProviderConfig, HandoffOptions, InlineCommentInput, PromptOptions, UpsertProfileInput,
    ACTION_MCP_TOOL, POLICY_TURBO,
};
use rover_crypto::DeviceVault;
use rover_git::{
    CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager,
    PushOptions,
};
use rover_net::{store_peer_authorizer, CoordClient, CoordInviteInfo, HostP2pEngine, RpcServer};
use rover_orchestrator::{
    build_session_dag, DeskEditRequest, OrchestratorDesk, RacingOrchestrator, StartRacingOptions,
};
use rover_platform::Host as PlatformHost;
use rover_protocol::{
    FolderLink, HistoryMessage, OrchestratorTask,
    ProviderInstance, RepoMemoryEntry, RpcError, SshTargetConfig, Thread,
};
use rover_ssh::{
    wake_and_wait, BootstrapOptions, PortForwardManager,
    RemoteServiceAction, SshManager,
};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::sync::watch;
use webrtc::ice_transport::ice_server::RTCIceServer;

mod bots;
mod catalog;
mod connectors;
mod coordination;
mod decisions;
mod files;
mod references;
mod triggers;
mod settings;
mod submission;
pub(crate) use submission::key as submission_key;
mod verification;
mod withdraw;

fn task_fields(mut raw:Value)->Result<Value,RpcError>{
    let object=raw.as_object_mut().ok_or_else(||RpcError::invalid_params("expected a task object"))?;
    for (old,field) in [("roleId","ownerId"),("sourceRef","externalRef")]{
        if let Some(value)=object.remove(old){
            if object.get(field).is_some_and(|current|current!=&value){
                return Err(RpcError::invalid_params(format!("conflicting {field} and {old}")));
            }
            object.insert(field.to_string(),value);
        }
    }
    Ok(raw)
}
fn task_view(task:OrchestratorTask)->Value{
    let mut record=json!(task);
    record["roleId"]=json!(task.owner_id);
    record["sourceRef"]=json!(task.external_ref);
    record
}

pub struct DaemonHandles {
    pub instance_id: String,
    pub desktop_managed: bool,
    pub desktop_build: String,
    pub vault: Arc<DeviceVault>,
    pub platform_host: Arc<PlatformHost>,
    pub remote: tokio::sync::Mutex<crate::remote::RemoteSession>,
    pub coord_client: Arc<RwLock<Option<Arc<CoordClient>>>>,
    pub p2p_engine: Arc<RwLock<Option<Arc<HostP2pEngine>>>>,
    pub ports: Arc<PortForwardManager>,
    pub git: Arc<GitManager>,
    pub ssh: Arc<SshManager>,
    pub agent: Arc<AgentManager>,
    pub desk: Arc<OrchestratorDesk>,
    pub power: Arc<crate::power::Power>,
    pub racing: Arc<RacingOrchestrator>,
    pub swarm: Arc<rover_orchestrator::SwarmCoordinator>,
    pub workflows: Arc<rover_orchestrator::workflows::DurableWorkflowEngine>,
    pub webhooks: Arc<crate::webhooks::WebhookState>,
    pub shutdown_tx: watch::Sender<bool>,
    pub shutdown_rx: watch::Receiver<bool>,
}

fn checkout_guard_error(operation: &str, reason: &str, detail: impl Into<String>) -> RpcError {
    RpcError::with_data(
        rover_protocol::ERR_CODE_CONFLICT,
        format!("Cannot {operation}: {}", detail.into()),
        json!({
            "retryable": true,
            "reason": reason,
        }),
    )
}

pub(crate) fn verify_checkout_threads_idle(
    git: &GitManager,
    store: &rover_store::Store,
    agent: &AgentManager,
    target_canonical_path: &Path,
    operation: &str,
) -> Result<(), RpcError> {
    let all_wts = git.list_worktrees("").map_err(|e| {
        checkout_guard_error(
            operation,
            "worktree_list_unavailable",
            format!("unable to list worktrees to verify checkout is idle ({e}); retry shortly"),
        )
    })?;
    let all_threads = store.list_threads("", "").map_err(|e| {
        checkout_guard_error(
            operation,
            "thread_list_unavailable",
            format!("unable to list threads to verify checkout is idle ({e}); retry shortly"),
        )
    })?;
    let running = agent.running_thread_ids();
    rover_git::manager::verify_checkout_idle_against_threads(
        target_canonical_path,
        &all_wts,
        &all_threads,
        &running,
        operation,
    )
    .map_err(|(reason, msg)| {
        RpcError::with_data(
            rover_protocol::ERR_CODE_CONFLICT,
            msg,
            json!({
                "retryable": true,
                "reason": reason,
            }),
        )
    })
}

pub(crate) fn assert_checkout_idle_for_worktree(
    git: &GitManager,
    store: &rover_store::Store,
    agent: &AgentManager,
    worktree_id: &str,
    operation: &str,
) -> Result<rover_git::manager::CheckoutExclusiveGuard, RpcError> {
    let guard = git
        .try_acquire_checkout_lease(worktree_id, operation)
        .map_err(|e| match e {
            rover_git::GitError::Conflict(msg) => RpcError::with_data(
                rover_protocol::ERR_CODE_CONFLICT,
                msg,
                json!({
                    "retryable": true,
                    "reason": "checkout_locked",
                }),
            ),
            rover_git::GitError::NotFound(msg) => checkout_guard_error(
                operation,
                "target_worktree_not_found",
                format!("target worktree '{worktree_id}' not found ({msg})"),
            ),
            other => checkout_guard_error(
                operation,
                "target_worktree_unavailable",
                format!("unable to verify target worktree '{worktree_id}' ({other})"),
            ),
        })?;
    verify_checkout_threads_idle(git, store, agent, guard.canonical_path(), operation)?;
    Ok(guard)
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct GitSelection {
    paths: Vec<String>,
    all: bool,
    patch: String,
}

fn git_selection(raw: &Value, allow_all: bool) -> Result<GitSelection, RpcError> {
    let edit: GitSelection = serde_json::from_value(raw.clone())
        .map_err(|_| RpcError::invalid_params("invalid Git selection"))?;
    let selections = u8::from(!edit.paths.is_empty()) + u8::from(edit.all) + u8::from(!edit.patch.trim().is_empty());
    if selections != 1 || (edit.all && !allow_all) || (raw.get("patch").is_some() && edit.patch.trim().is_empty())
        || raw.get("unstage").is_some() {
        return Err(RpcError::invalid_params("choose exactly one explicit Git selection"));
    }
    Ok(edit)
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
                let pending_decisions = h.agent.pending_decision_count();
                let active_ptys = ctx.server.pty.active_count();
                let active_git = h.git.has_work();
                let active_automation = ctx.server.engine.busy().await || h.workflows.active_count()>0
                    || h.agent.has_extension_writes() || h.ports.has_listeners();
                let busy = active_turns > 0 || pending_decisions > 0 || active_git || active_ptys > 0 || active_automation;
                let scheduled = h.desk.has_enabled_schedules();
                Ok(json!({
                    "managed": h.desktop_managed,
                    "instance": h.instance_id,
                    "build": h.desktop_build,
                    "desktopBuild": h.desktop_build,
                    "busy": busy,
                    "activeTurns": active_turns,
                    "pendingDecisions": pending_decisions,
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
        let h = h.clone();
        server.register_method("engine.setRemote", move |ctx, raw| {
            let h = h.clone();
            async move {
                if !ctx.conn.local || !ctx.server.product.features.remote_access {
                    return Err(RpcError::permission_denied("local desktop with remote access only"));
                }
                let mut session = h.remote.lock().await;
                session.toggle(&ctx.server, &h, raw).await
            }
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
                let mut session = h.remote.lock().await;
                if !ctx.server.remote_enabled() || !ctx.server.product.features.remote_access {
                    return Err(RpcError::permission_denied("enable remote access first"));
                }
                if session.signal.is_some() || session.registration.as_ref().is_some_and(|tx| !tx.is_closed()) {
                    return Err(RpcError::invalid_params("coordinator already active or pending"));
                }
                let (tx, mut cancelled) = tokio::sync::oneshot::channel();
                session.registration = Some(tx);
                drop(session);
                let url = raw.get("url").and_then(Value::as_str).unwrap_or("")
                    .trim().trim_end_matches('/').to_string();
                let url = rover_protocol::coord_endpoint::endpoint(&url)
                    .map_err(RpcError::invalid_params)?.as_str().trim_end_matches('/').to_owned();
                let pairing_token = raw.get("token").and_then(Value::as_str).unwrap_or("").trim().to_string();
                let bearer = raw.get("bearer").and_then(Value::as_str).unwrap_or("").trim().to_string();
                let opts = ctx.server.options_snapshot();
                let identity = h.vault.identity_summary().map_err(RpcError::internal)?;
                let client = Arc::new(CoordClient::new(url.clone(), opts.node_id.clone(), h.vault.clone()).map_err(RpcError::invalid_params)?);
                let reg_body = json!({
                    "alias": opts.node_name,
                    "role": "host",
                    "ed25519Pubkey": identity.ed25519_pubkey,
                    "dtlsFingerprint": identity.dtls_fingerprint,
                    "dtlsExpiresAt": identity.dtls_expires_at,
                    "advertisedEndpoints": opts.advertised_endpoints,
                    "pairingToken": pairing_token,
                });
                let stopped = || RpcError::permission_denied("coordinator registration cancelled");
                let reg_resp = tokio::select! {
                    biased;
                    _ = &mut cancelled => return Err(stopped()),
                    res = client.request_bearer("POST", "/api/v1/devices/register", &bearer, Some(&reg_body)) =>
                        res.map_err(RpcError::internal)?,
                };
                let mut session = h.remote.lock().await;
                if !matches!(cancelled.try_recv(), Err(tokio::sync::oneshot::error::TryRecvError::Empty))
                    || !ctx.server.remote_enabled() || *h.shutdown_rx.borrow() {
                    return Err(stopped());
                }
                session.registration.take();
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
                let signed_client = Arc::new(CoordClient::new(url.clone(), device_id.clone(), h.vault.clone()).map_err(RpcError::invalid_params)?);
                let ice: Vec<RTCIceServer> = stun_endpoints
                    .iter()
                    .map(|u| RTCIceServer {
                        urls: vec![u.clone()],
                        ..Default::default()
                    })
                    .collect();
                let ports_res = h.ports.clone();
                let p2p = HostP2pEngine::new(
                    h.vault.clone(),
                    ctx.server.clone(),
                    ctx.server.pty.clone(),
                    ice,
                    Some(Arc::new(move |id| ports_res.resolve_paired(id))),
                    Some(store_peer_authorizer(ctx.server.store.clone())),
                ).map_err(|_| RpcError::internal("WebRTC startup failed"))?;
                *h.coord_client.write().expect("coord lock") = Some(signed_client.clone());
                *h.p2p_engine.write().expect("p2p lock") = Some(p2p.clone());
                let sd = h.shutdown_rx.clone();
                session.signal = Some(tokio::spawn(async move {
                    let _ = signed_client.run_signaling_loop(p2p, sd).await;
                }));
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
                #[derive(serde::Deserialize)]
                struct Shutdown {
                    instance: String,
                    #[serde(default)]
                    force: bool,
                    #[serde(default)]
                    upgrade: bool,
                }
                let Shutdown { instance, force, upgrade } = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("invalid shutdown request"))?;
                if instance.is_empty() || instance != h.instance_id {
                    return Err(RpcError::conflict("instance mismatch"));
                }
                if force && upgrade {
                    return Err(RpcError::invalid_params("upgrade cannot force shutdown"));
                }
                let _admission=ctx.server.reserve_shutdown(force)?;
                let busy = h.agent.has_active_work()
                    || h.workflows.active_count()>0 || h.agent.has_extension_writes() || h.ports.has_listeners()
                    || (upgrade && ctx.server.remote_enabled())
                    || h.git.has_work()
                    || ctx.server.pty.active_count() > 0
                    || ctx.server.engine.busy().await;
                let scheduled = h.desk.has_enabled_schedules();
                if !force && (busy || (scheduled && !upgrade)) {
                    return Err(RpcError::conflict("work is still active"));
                }
                ctx.server.commit_shutdown()?;
                if force {
                    h.ports.close_all();
                    h.agent.cancel_all();
                    ctx.server.pty.close_all();
                    ctx.server.engine.force_stop().await;
                }
                let tx = h.shutdown_tx.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(120)).await;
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
        server.register_method("worktree.create", move |ctx, raw| {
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
                if !ctx.conn.local && (trust_setup || run_setup) {
                    return Err(RpcError::permission_denied("worktree setup requires the local owner"));
                }
                let issue: Option<rover_store::groups::IssueSource> = raw.get("issueSource")
                    .map(|source| serde_json::from_value(source.clone())).transpose()
                    .map_err(|_|RpcError::invalid_params("invalid issue source"))?;
                if issue.as_ref().is_some_and(|s|!s.valid()) {
                    return Err(RpcError::invalid_params("invalid issue key"));
                }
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
                // The checkout is already present. Organization failure is
                // reported separately, never request a second checkout.
                let issue_linked = issue.map(|s|ctx.server.store.bind_issue_checkout(&res.worktree,&s).is_ok());
                let _ = git.watch_worktree(&res.worktree.id);
                Ok(json!({
                    "worktree": res.worktree,
                    "issueLinked": issue_linked,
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
                let checkout_guard = assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    id,
                    "remove worktree",
                )?;
                let removed = git
                    .remove_worktree_with_guard(id, force, del_branch, Some(&checkout_guard))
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
                let st = if raw.get("includeCounts").and_then(Value::as_bool) == Some(true) {
                    git.status_for_overview(wid).await
                }else{
                    git.status(wid).await
                }.map_err(|e| RpcError::internal(e.to_string()))?;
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
                        .unwrap_or(false),
                };
                let expected: Option<rover_protocol::CommitReview> = raw.get("expected").cloned()
                    .map(serde_json::from_value).transpose()
                    .map_err(|_| RpcError::invalid_params("invalid reviewed branch, HEAD or index"))?;
                if expected.is_some() && (!opts.staged || !opts.base_ref.is_empty() || opts.ignore_whitespace) {
                    return Err(RpcError::invalid_params("review the full staged diff against HEAD"));
                }
                let diff = git
                    .review_preview(opts, raw.get("summaryOnly").and_then(Value::as_bool)==Some(true))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                if let Some(review) = expected {
                    let status=git.status(&diff.worktree_id).await
                        .map_err(|_| RpcError::conflict("cannot verify staged changes"))?;
                    if !review.matches(&status) {
                        return Err(RpcError::conflict("the branch, HEAD or staged files changed. Refresh the review."));
                    }
                }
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
                let edit = git_selection(&raw, true)?;
                let paths = edit.paths;
                let patch = &edit.patch;
                let all = edit.all;
                if !patch.trim().is_empty() {
                    git.apply_patch_stage(wid, patch)
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "staged": true }));
                }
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
                let edit = git_selection(&raw, true)?;
                let paths = edit.paths;
                let patch = &edit.patch;
                let all = edit.all;
                if !patch.trim().is_empty() {
                    git.apply_patch_unstage(wid, patch)
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                    return Ok(json!({ "ok": true, "unstaged": true }));
                }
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
                let edit = git_selection(&raw, false)?;
                let paths = edit.paths;
                let patch = &edit.patch;
                let checkout_guard = assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    wid,
                    "discard working-tree changes",
                )?;
                git.discard_changes_with_guard(wid, &paths, patch, Some(&checkout_guard))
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
                let review: rover_git::manager::ReviewedHunk = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("worktreeId, path, hunkIndex and reviewRevision required"))?;
                git.apply_reviewed_hunk(rover_git::manager::HunkAction::Stage, &review, None)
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
                let review: rover_git::manager::ReviewedHunk = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("worktreeId, path, hunkIndex and reviewRevision required"))?;
                git.apply_reviewed_hunk(rover_git::manager::HunkAction::Unstage, &review, None)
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
                let checkout_guard = assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    wid,
                    "discarding hunks in",
                )?;
                let review: rover_git::manager::ReviewedHunk = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("worktreeId, path, hunkIndex and reviewRevision required"))?;
                git.apply_reviewed_hunk(rover_git::manager::HunkAction::Discard, &review, Some(&checkout_guard))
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
                let op_id = raw.get("operationId").and_then(Value::as_str).unwrap_or("");
                let review: rover_git::manager::CommitReview = serde_json::from_value(
                    raw.get("expected").cloned().unwrap_or(Value::Null))
                    .map_err(|_| RpcError::invalid_params("reviewed branch, HEAD and index required"))?;
                let opts = CommitOptions {
                    worktree_id: raw.get("worktreeId").and_then(Value::as_str).unwrap_or("").into(),
                    message: raw.get("message").and_then(Value::as_str).unwrap_or("").into(),
                    amend: raw.get("amend").and_then(Value::as_bool).unwrap_or(false),
                    expected_index_tree: review.index_tree.clone(),
                };
                let git_c = git.clone();
                git.run_operation(op_id, &json!(["git.commit", &raw]), move || async move {
                    let res = git_c.commit_from_review(opts,review).await?;
                    Ok(json!(res))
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
                let op_id = raw.get("operationId").and_then(Value::as_str).unwrap_or("");
                let opts = PushOptions {
                    expected_commit_sha: raw.get("commitSha").and_then(Value::as_str).unwrap_or("").into(),
                    worktree_id: raw.get("worktreeId").and_then(Value::as_str).unwrap_or("").into(),
                    remote: raw.get("remote").and_then(Value::as_str).unwrap_or("origin").into(),
                    branch: raw.get("branch").and_then(Value::as_str).unwrap_or("").into(),
                    set_upstream: raw.get("setUpstream").and_then(Value::as_bool).unwrap_or(false),
                    force_with_lease: raw
                        .get("forceWithLease")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                };
                let git_c=git.clone();
                git.run_operation(op_id, &json!(["git.push", &raw]), move || async move {
                    let res = git_c.push(opts).await?;
                    Ok(json!(res))
                })
                .await
                .map_err(|e|RpcError::internal(e.to_string()))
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
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let path = raw
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let entries = tokio::task::spawn_blocking(move || git.list_tree(&wid, &path))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "entries": entries }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.searchText", move |_, raw| {
            let git = git.clone();
            async move {
                let query = serde_json::from_value::<rover_git::fs::TextQuery>(raw)
                    .map_err(|_| RpcError::invalid_params("invalid text search"))?;
                let result = git.search_text(query).await.map_err(|err| match err {
                    rover_git::GitError::InvalidParams(msg) => RpcError::invalid_params(msg),
                    _ => RpcError::internal("Project search unavailable"),
                })?;
                serde_json::to_value(result).map_err(|_| RpcError::internal("invalid search result"))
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
                let files = tokio::task::spawn_blocking(move || {
                    paths.into_iter().map(|p|{
                        let size = wt_root.as_ref()
                            .and_then(|r| rover_git::open_regular_file(r,&p).ok())
                            .and_then(|f|f.metadata().ok()).map(|m|m.len());
                        if let Some(size)=size { json!({ "path": p, "size": size }) }
                        else { json!({ "path": p }) }
                    }).collect::<Vec<_>>()
                }).await.map_err(|_|RpcError::internal("file search unavailable"))?;
                Ok(json!({ "files": files }))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.readFile", move |_, raw| {
            let git = git.clone();
            async move {
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let path = raw
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let res = tokio::task::spawn_blocking(move || git.read_file(&wid, &path))
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("fs.writeFile", move |_, raw| files::save(git.clone(), raw, false));
    }
    {
        let git = h.git.clone();
        server.register_method("fs.createFile", move |_, raw| files::save(git.clone(), raw, true));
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
                    .checkpoint_preview(cid, raw.get("path").and_then(Value::as_str).unwrap_or(""))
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
                let prev = git.preview_rollback(cid).await.map_err(|e| match e {
                    rover_git::GitError::NotFound(m) => RpcError::not_found(m),
                    rover_git::GitError::InvalidParams(m) => RpcError::invalid_params(m),
                    rover_git::GitError::Conflict(m) => RpcError::conflict(m),
                    other => RpcError::internal(other.to_string()),
                })?;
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
                let req_tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let expected_revision = raw
                    .get("expectedRevision")
                    .map(|v| {
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .ok_or_else(|| {
                                RpcError::invalid_params("expectedRevision must be a non-empty string")
                            })
                    })
                    .transpose()?;
                let truncate_conversation = raw
                    .get("truncateConversation")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);

                let cp_meta = git
                    .get_checkpoint(cid)
                    .map_err(|e| RpcError::not_found(e.to_string()))?;
                if !req_tid.is_empty() && req_tid != cp_meta.thread_id {
                    return Err(RpcError::invalid_params(format!(
                        "checkpoint '{cid}' belongs to thread '{}', not '{req_tid}'",
                        cp_meta.thread_id
                    )));
                }

                let fork_msg_id = if truncate_conversation {
                    ctx.server.store
                        .assistant_message_through(&cp_meta.thread_id, cp_meta.turn)
                        .map_err(|e| RpcError::internal(e.to_string()))?
                } else {
                    None
                };

                let checkout_guard = assert_checkout_idle_for_worktree(
                    &git,
                    &ctx.server.store,
                    &agent,
                    &cp_meta.worktree_id,
                    "rolling back checkpoint in",
                )?;
                let target_canon = checkout_guard.canonical_path().to_path_buf();
                let pre_write_check = || {
                    verify_checkout_threads_idle(
                        &git,
                        &ctx.server.store,
                        &agent,
                        &target_canon,
                        "rolling back checkpoint in",
                    )
                    .map_err(|e| rover_git::GitError::Conflict(e.message))
                };
                let outcome = git
                    .rollback_checkpoint_checked(
                        cid,
                        expected_revision.as_deref(),
                        Some(&checkout_guard),
                        Some(&pre_write_check),
                    )
                    .await
                    .map_err(|e| match e {
                        rover_git::GitError::Conflict(m) => RpcError::conflict(m),
                        rover_git::GitError::NotFound(m) => RpcError::not_found(m),
                        rover_git::GitError::InvalidParams(m) => RpcError::invalid_params(m),
                        other => RpcError::internal(other.to_string()),
                    })?;

                let cp = outcome.checkpoint;
                let restored_turn = cp.turn;
                agent
                    .mcp_apps
                    .on_checkpoint_rollback(&cp.thread_id, restored_turn as i64);

                let restored_thread = fork_msg_id.and_then(|mid| {
                    agent.fork_thread(&cp.thread_id, Some(&mid), false, None).ok()
                });

                let mut resp = json!({
                    "rolledBack": true,
                    "checkpoint": cp,
                    "restoredTurn": restored_turn,
                    "backupRef": outcome.backup_ref,
                });
                if let Some(th) = restored_thread {
                    if let Ok(th_val) = serde_json::to_value(th) {
                        resp["restoredThread"] = th_val;
                    }
                }
                Ok(resp)
            }
        });
    }
    {
        let git = h.git.clone();
        server.register_method("checkpoint.create", move |ctx, raw| {
            let git = git.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let summary = raw
                    .get("summary")
                    .and_then(Value::as_str)
                    .unwrap_or("Manual checkpoint");
                let thread = ctx.server.store.get_thread(tid)
                    .map_err(|_|RpcError::invalid_params("conversation required"))?;
                if thread.worktree_id != wid || wid.is_empty()
                    || !matches!(thread.lifecycle.as_str(), "" | "active") {
                    return Err(RpcError::permission_denied("checkout is not active for this conversation"));
                }
                // Per-turn refs belong to the runner and cannot be overwritten
                // by a caller supplying a historic turn number.
                if raw.get("turn").is_some_and(|v|v.as_i64()!=Some(0))
                    || summary.len()>512 || summary.chars().any(char::is_control) {
                    return Err(RpcError::invalid_params("manual checkpoints use turn zero and a short summary"));
                }
                let turn = 0;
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
                let pin = raw.get("expectedHostKeySha256").and_then(Value::as_str);
                let result=match (raw.get("targetId").or_else(||raw.get("host")).and_then(Value::as_str), raw.get("target")) {
                    (Some(id),None) => ssh.connect_verified(id,pin).await,
                    (None,Some(input))=>{
                        let target:SshTargetConfig=serde_json::from_value(input.clone())
                            .map_err(|e|RpcError::invalid_params(e.to_string()))?;
                        ssh.connect_manual(target,pin).await
                    }
                    _=>return Err(RpcError::invalid_params("provide targetId or target"))
                };
                match result {
                    Ok((target,connection_id))=>Ok(json!({"target":target,"connected":true,
                        "rttMs":target.rtt_ms,"connectionId":connection_id})),
                    Err(rover_ssh::SshError::ConfirmKey(fingerprint))=>Ok(json!({
                        "connected":false,"verifyHostKey":fingerprint
                    })),
                    Err(e)=>Err(RpcError::internal(e.to_string())),
                }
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
                Ok(json!({
                    "targetId":res.target_id, "remoteOs":res.remote_os, "remoteArch":res.remote_arch,
                    "remoteBinPath":res.remote_bin_path, "version":res.remote_version,
                    "uploaded":res.uploaded,"started":res.started,"status":res.status,"logs":[res.status]
                }))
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
                        let running = matches!(trimmed.as_str(),"running"|"managed"|"busy");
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
                let size=|key:&str,default:u16|match raw.get(key){
                    Some(v)=>v.as_u64().filter(|n|(1..=1000).contains(n)).map(|n|n as u16)
                        .ok_or_else(||RpcError::invalid_params("invalid terminal size")),
                    None=>Ok(default)
                };
                let connection=raw.get("connectionId").map(|v|v.as_str()
                    .ok_or_else(||RpcError::invalid_params("invalid SSH connection"))).transpose()?;
                let handle = ssh
                    .open_pty_bound(id,wid,size("cols",120)?,size("rows",36)?,connection)
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "session": handle.metadata() }))
            }
        });
    }
    crate::port_rpc::register(server, &h);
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
        server.register_method("provider.listProfiles", move |ctx, _| {
            let agent = agent.clone();
            async move { Ok(json!({ "profiles": catalog::profiles(agent.profiles.list(), ctx.conn.local), "locked": agent.profiles.is_locked() })) }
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
                agent.forget_provider_limits(&format!("profile:{}", profile.id));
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
                let expected = raw.get("expectedUpdatedAt")
                    .map(|v| v.as_str().ok_or_else(|| RpcError::invalid_params("invalid profile version")))
                    .transpose()?;
                let deleted = agent
                    .profiles
                    .delete_version(id, expected)
                    .map_err(RpcError::internal)?;
                if deleted {
                    let _ = agent.list_provider_instances("api");
                    invalidate_model_cache();
                    agent.forget_provider_limits(&format!("profile:{id}"));
                    agent.publish_providers_updated("profile_delete", false, "");
                }
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("provider.listInstances", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let driver = raw.get("driver").and_then(Value::as_str).unwrap_or("");
                let instances = agent.list_provider_instances(driver);
                Ok(json!({ "instances": catalog::instances(instances, ctx.conn.local) }))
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
                let expected = raw.get("expectedUpdatedAt").map(|v| v.as_str()
                    .ok_or_else(|| RpcError::invalid_params("invalid instance version"))).transpose()?;
                let deleted = agent
                    .delete_provider_instance(id, expected)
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
                let refresh = ctx.conn.local && raw.get("refresh").and_then(Value::as_bool).unwrap_or(false);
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
                        let agent_fg = agent.clone();
                        let list = tokio::task::spawn_blocking(move || {
                            agent_fg.refresh_disk_status_cache(false)
                        })
                        .await
                        .map_err(|e| RpcError::internal(e.to_string()))?;
                        (list, false)
                    }
                } else {
                    let agent_fg = agent.clone();
                    let list = tokio::task::spawn_blocking(move || {
                        agent_fg.refresh_disk_status_cache(true)
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    (list, false)
                };
                let mut providers: Vec<Value> = builtin_list
                    .into_iter()
                    .filter(|p| !rover_platform::adapter_guard::retired_driver(&p.id))
                    .filter_map(|p| serde_json::to_value(p).ok())
                    .collect();
                let custom_list = agent.list_custom_providers();
                if !custom_list.is_empty() {
                    let resolved_custom = tokio::task::spawn_blocking(move || {
                        custom_list
                            .into_iter()
                            .map(|custom| {
                                let res = match custom.validate() {
                                    Ok(()) => rover_platform::cli_env::resolve_assistant_binary(&custom.command, None, false),
                                    Err(reason) => rover_platform::cli_env::CliResolution {
                                        source: "blocked".into(),
                                        diagnostic: reason,
                                        ..Default::default()
                                    },
                                };
                                json!({
                                    "id": custom.id,
                                    "label": custom.label,
                                    "protocol": custom.protocol,
                                    "available": res.path.is_some(),
                                    "custom": true,
                                    "supportsModel": !custom.model_flag.is_empty() || !custom.models.is_empty(),
                                    "supportsPolicy": true,
                                    "supportsMcp": custom.protocol == "acp",
                                    "path": res.path.unwrap_or_default(),
                                    "resolutionSource": res.source,
                                    "probeDiagnostic": res.diagnostic,
                                    "config": custom,
                                })
                            })
                            .collect::<Vec<Value>>()
                    })
                    .await
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                    providers.extend(resolved_custom);
                }
                Ok(json!({
                    "providers": catalog::providers(providers, ctx.conn.local),
                    "instances": catalog::instances(instances, ctx.conn.local),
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
                let path = raw.get("path").and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("CLI path required, use empty string to reset"))?;
                let expected = raw.get("expectedPath").map(|v| v.as_str()
                    .ok_or_else(|| RpcError::invalid_params("invalid path reference"))).transpose()?;
                let overrides = agent
                    .set_cli_override(provider_id, path, expected)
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
                // Missing for legacy clients, null for create-only, or the
                // immutable configuration that was originally opened.
                let expected = raw.get("expectedConfig").cloned()
                    .map(serde_json::from_value::<Option<CustomProviderConfig>>).transpose()
                    .map_err(|_| RpcError::invalid_params("invalid agent reference"))?;
                let cfg: CustomProviderConfig = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                agent
                    .save_custom_provider(cfg, expected.as_ref())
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
                let expected = raw.get("expectedConfig").cloned()
                    .map(serde_json::from_value::<CustomProviderConfig>).transpose()
                    .map_err(|_| RpcError::invalid_params("invalid agent reference"))?;
                let deleted = agent
                    .delete_custom_provider(id, expected.as_ref())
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
        server.register_method("agent.listModels", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("api");
                let instance_id = raw.get("instanceId").and_then(Value::as_str).unwrap_or("");
                let refresh = ctx.conn.local && raw.get("refresh").and_then(Value::as_bool).unwrap_or(false);
                let catalog = agent
                    .discover_models_stamped(provider, instance_id, refresh)
                    .await
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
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
        let agent = h.agent.clone();
        server.register_method("agent.listCommands", move |ctx, raw| {
            let git = git.clone();
            let agent = agent.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let provider = raw.get("provider").and_then(Value::as_str).unwrap_or("");
                // Rover can prepare a draft before its first thread exists.
                // Its virtual workspace may only discover host-wide commands.
                let (repo_id, path) = if wid == "wt_rover_main" {
                    (String::new(), String::new())
                } else {
                    let tree = git.get_worktree(wid)
                        .map_err(|_| RpcError::invalid_params("command discovery requires a valid workspace"))?;
                    (tree.repo_id, tree.path)
                };
                if let Some(tid) = raw.get("threadId").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                    let th = agent.store.get_thread(tid)
                        .map_err(|_| RpcError::invalid_params("unknown session"))?;
                    if th.worktree_id != wid || th.repo_id != repo_id {
                        return Err(RpcError::permission_denied("session and workspace do not match"));
                    }
                }
                let provider = provider.to_owned();
                let mut commands = tokio::task::spawn_blocking(move || {
                    let root = Path::new(&path);
                    let managed = agent.skill_hub.list_skills(&repo_id,
                        (!repo_id.is_empty()).then_some(root));
                    rover_agent::list_agent_commands_with_extras(
                        root, &provider, &agent.list_extra_config_homes(), &managed,
                    )
                }).await.map_err(|_| RpcError::internal("could not load commands"))?;
                if !ctx.conn.local {
                    for command in &mut commands {
                        command.source_path.clear();
                    }
                }
                Ok(json!({ "commands": commands }))
            }
        });
    }

    {
        let agent = h.agent.clone();
        server.register_method("thread.create", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                // P1-27: thread.create MUST NOT silently discard history payloads and create an empty thread.
                if let Some(hist) = raw.get("history") {
                    let non_empty = match hist {
                        Value::Array(items) => !items.is_empty(),
                        Value::Null => false,
                        _ => true,
                    };
                    if non_empty {
                        return Err(RpcError::invalid_params(
                            "thread.create does not support history import; use thread.import",
                        ));
                    }
                }
                let subject = ctx.command_subject();
                let cmd_id = submission::thread_key(&raw)?;
                let opts: CreateThreadOptions = serde_json::from_value(raw.clone())
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                if opts.role_id.trim().starts_with("bi.")
                    && (!ctx.conn.local || agent.product.profile(&opts.role_id).is_none())
                {
                    return Err(RpcError::permission_denied("BI roles require the local host integration"));
                }
                if rover_agent::reserved_role(&opts.role_id) || !opts.parent_thread_id.trim().is_empty() {
                    return Err(RpcError::invalid_params("use thread.fork or agent.invoke to establish lineage"));
                }
                let input_digest = rover_store::canonical_json_digest(&json!({
                    "worktreeId": opts.worktree_id,
                    "title": opts.title,
                    "provider": opts.provider,
                    "roleId": opts.role_id,
                    "profileId": opts.profile_id,
                    "instanceId": opts.instance_id,
                    "model": opts.model,
                    "viewMode": opts.view_mode,
                    "policy": opts.policy,
                    "reasoningEffort": opts.reasoning_effort,
                    "parentThreadId": opts.parent_thread_id,
                }));
                if let Some(cid) = cmd_id {
                    match ctx
                        .server
                        .store
                        .check_scoped_command_receipt(&subject, cid, "thread.create", &input_digest)
                        .map_err(|e| RpcError::internal(e.to_string()))?
                    {
                        rover_store::ScopedReceiptAdmission::Replay(rec) => {
                            return Ok(rec.result);
                        }
                        rover_store::ScopedReceiptAdmission::Conflict(_) => {
                            return Err(RpcError::with_data(
                                rover_protocol::ERR_CODE_CONFLICT,
                                "command conflict: commandId already used with different thread.create parameters",
                                json!({
                                    "code": "command_conflict",
                                    "version": 1,
                                    "commandId": cid,
                                    "operation": "thread.create",
                                }),
                            ));
                        }
                        rover_store::ScopedReceiptAdmission::Fresh => {}
                    }
                }
                let node = ctx.server.node_info();
                let receipt = cmd_id.map(|command_id| rover_store::PromptReceipt {
                    subject: &subject,
                    command_id,
                    node_id: &node.id,
                    input_digest: &input_digest,
                    auth_epoch: ctx.server.auth_epoch(),
                });
                let thread = agent.create_thread_once(opts, receipt).map_err(|e| match e {
                    rover_agent::AgentError::CommandConflict(message) => RpcError::with_data(
                        rover_protocol::ERR_CODE_CONFLICT,
                        message,
                        json!({"code":"command_conflict","version":1,"commandId":cmd_id,"operation":"thread.create"}),
                    ),
                    other => RpcError::invalid_params(other.to_string()),
                })?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    server.register_method("group.list", move |ctx, _| async move {
        let list = ctx.server.store.list_groups()
            .map_err(|e|RpcError::internal(e.to_string()))?;
        let mut result=json!(list);
        result["canEdit"]=json!(ctx.conn.can_control());
        Ok(result)
    });
    server.register_method("group.change", move |ctx, raw| async move {
        let cmd = serde_json::from_value::<rover_store::groups::Change>(raw)
            .map_err(|_| RpcError::invalid_params("invalid group change"))?;
        let actor = if ctx.conn.local { "local".to_string() } else {
            format!("device:{}", ctx.conn.paired_id())
        };
        let receipt = ctx.server.store.change_group(&actor,&cmd).map_err(|e|match e {
            rover_store::StoreError::Invalid(message) => RpcError::invalid_params(message),
            _ => RpcError::internal("cannot apply group change")
        })?;
        if receipt.status==rover_store::groups::ResultKind::Applied {
            ctx.server.bus.publish_ephemeral(rover_protocol::EVENT_GROUP_CHANGED,
                &json!({ "revision": receipt.revision }));
        }
        Ok(json!(receipt))
    });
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
                let (events, more) = ctx.server.store
                    .thread_event_page(tid, 0, 1000)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                let checkpoints = ctx
                    .server
                    .store
                    .list_checkpoints(tid)
                    .unwrap_or_default();
                // Never tell a caller that a failed lookup means there is
                // nothing to approve. Legacy clients still get an error.
                let pending_permissions = match ctx.server.store.list_permissions(tid, "pending") {
                    Ok(items) => Some(items),
                    Err(_) if raw["allowPartialDecisions"] == true => None,
                    Err(_) => return Err(RpcError::internal("pending approvals unavailable")),
                };
                let pending_questions: Vec<_> = agent
                    .list_pending_questions()
                    .into_iter()
                    .filter(|q| q.thread_id == tid)
                    .collect();
                Ok(json!({
                    "thread": thread,
                    "events": events,
                    "hasMore": more,
                    "checkpoints": checkpoints,
                    "pendingPermissions": pending_permissions,
                    "pendingQuestions": pending_questions,
                    "handoff": agent.peer_handoff.status(tid).map_err(RpcError::conflict)?,
                }))
            }
        });
    }
    {
        server.register_method("thread.events", |ctx, raw| async move {
            let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
            let after = raw.get("afterEventId").and_then(Value::as_i64).unwrap_or(0);
            let limit = raw.get("limit").and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok()).unwrap_or(200);
            let (events, more) = ctx.server.store
                .thread_event_page(tid, after, limit)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "events": events, "hasMore": more }))
        });
    }
    {
        let agent = h.agent.clone();
        let desk = h.desk.clone();
        server.register_method("thread.prompt", move |ctx, raw| {
            let agent = agent.clone();
            let desk = desk.clone();
            async move {
                submission::check_prompt(&raw)?;
                let opts: PromptOptions = serde_json::from_value(raw.clone())
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                references::check(&agent, &opts.thread_id, &raw)?;
                if agent.store.get_thread(&opts.thread_id)
                    .is_ok_and(|th| rover_agent::is_delegated_child(&th, &th.parent_thread_id)) {
                    return Err(RpcError::invalid_params("send follow-ups through the delegating session"));
                }
                let id = submission::thread_key(&raw)?;
                let subject = ctx.command_subject();
                if raw.get("expectedReceiptScope").is_some_and(|v| v.as_str() != Some(&ctx.receipt_scope())) {
                    return Err(RpcError::invalid_params("reconnect with the original pairing to verify delivery"));
                }
                let input_digest = rover_store::canonical_json_digest(&json!({
                    "threadId": opts.thread_id,
                    "text": opts.text,
                    "mode": opts.mode,
                    "triggerProvenance": opts.trigger_provenance,
                    "attachments": opts.attachments,
                    "grillMe": raw.get("grillMe").cloned().unwrap_or(Value::Null),
                }));

                // Validate expected target pinning FIRST (without recording any receipt on mismatch).
                let has_expected_pin = raw.get("expectedNodeId").is_some()
                    || raw.get("expectedWorktreeId").is_some();
                if has_expected_pin {
                    let th = agent
                        .get_thread(&opts.thread_id)
                        .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                    if id.is_none()
                        || raw
                            .get("expectedNodeId")
                            .is_some_and(|v| v != &Value::String(ctx.server.node_info().id.clone()))
                        || raw
                            .get("expectedWorktreeId")
                            .is_some_and(|v| v != &Value::String(th.worktree_id.clone()))
                    {
                        return Err(RpcError::with_data(
                            rover_protocol::ERR_CODE_CONFLICT,
                            "queued prompt target no longer available",
                            json!({
                                "code": "target_unavailable",
                                "version": 1,
                                "threadId": opts.thread_id,
                            }),
                        ));
                    }
                }

                // Check existing subject-scoped receipt BEFORE archived/desk checks so replaying
                // an already-accepted requestId returns its original turn & receipt cleanly.
                let is_existing_replay = if let Some(rid) = id {
                    matches!(
                        ctx.server
                            .store
                            .check_scoped_command_receipt(
                                &subject,
                                rid,
                                "thread.prompt",
                                &input_digest,
                            )
                            .map_err(|e| RpcError::internal(e.to_string()))?,
                        rover_store::ScopedReceiptAdmission::Replay(_)
                    )
                } else {
                    false
                };

                if has_expected_pin
                    && !is_existing_replay
                    && desk
                        .snapshot()
                        .sessions
                        .get(&opts.thread_id)
                        .and_then(|s| s.get("state"))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.is_empty())
                {
                    return Err(RpcError::with_data(
                        rover_protocol::ERR_CODE_CONFLICT,
                        "queued prompt target no longer available",
                        json!({
                            "code": "target_unavailable",
                            "version": 1,
                            "threadId": opts.thread_id,
                        }),
                    ));
                }

                let accepted = agent
                    .prompt_from_client(
                        opts,
                        id,
                        &subject,
                        &input_digest,
                        ctx.server.auth_epoch(),
                        raw.get("expectedReceiver"),
                    )
                    .map_err(|e| match e {
                        rover_agent::AgentError::CommandConflict(msg) => RpcError::with_data(
                            rover_protocol::ERR_CODE_CONFLICT,
                            msg,
                            json!({
                                "code": "command_conflict",
                                "version": 1,
                                "commandId": id.unwrap_or(""),
                                "operation": "thread.prompt",
                            }),
                        ),
                        rover_agent::AgentError::InvalidParams(msg) => RpcError::invalid_params(msg),
                        other => RpcError::internal(other.to_string()),
                    })?;
                Ok(json!({
                    "turn": accepted.turn,
                    "accepted": true,
                    "commandId": id,
                    "status": accepted.status,
                    "threadId": accepted.thread.id,
                    "thread": accepted.thread,
                }))
            }
        });
    }
    {
        server.register_method("thread.withdrawPrompt", withdraw::withdraw);
        server.register_method("command.lookup", move |ctx, raw| async move {
            let cmd_id = submission::key(&raw, "commandId")?
                .ok_or_else(|| RpcError::invalid_params("commandId is required"))?;
            let subject = ctx.command_subject();
            // An interrupt uses a separate admission namespace. Derive the
            // subject exclusively from the caller; never accept an actor ID.
            let scope = match raw.get("source") {
                None => subject,
                Some(value) if value == "interrupt" => format!("interrupt:{subject}"),
                _ => return Err(RpcError::invalid_params("unsupported receipt source")),
            };
            let found = ctx
                .server
                .store
                .lookup_scoped_command_receipt(&scope, cmd_id)
                .map_err(|_| RpcError::internal("command receipt unavailable"))?;
            // Decision receipts, unlike ordinary send receipts, are scoped to
            // a single continuous grant of control. Do not reveal the prior
            // grant to a device that was downgraded and subsequently restored.
            if let Some(record) = &found {
                if matches!(record.command_type.as_str(),
                    rover_protocol::METHOD_QUESTION_ANSWER | rover_protocol::METHOD_PERMISSION_RESOLVE)
                    && ctx.server.store.queue_access_revision(&scope).ok() != Some(record.auth_epoch)
                {
                    return Ok(json!({"found":false}));
                }
            }
            match found {
                Some(rec) => Ok(json!({
                    "found": true,
                    "receipt": {
                        "commandId": rec.command_id,
                        "operation": rec.command_type,
                        "status": rec.status,
                        "target": rec.target,
                        "turn": rec.turn,
                        "effectId": rec.effect_id,
                        "result": rec.result,
                        "createdAt": rec.created_at,
                        "updatedAt": rec.updated_at,
                    }
                })),
                None => Ok(json!({ "found": false })),
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.cancel", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let expected=raw.get("expectedTurn").map(|v|serde_json::from_value::<i32>(v.clone()))
                    .transpose().map_err(|_|RpcError::invalid_params("invalid expected turn"))?;
                let cancelled = agent
                    .cancel_bound_and_wait(tid,expected)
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
                if agent.store.get_thread(tid)
                    .is_ok_and(|th| rover_agent::is_delegated_child(&th, &th.parent_thread_id)) {
                    return Err(RpcError::invalid_params("delegated sessions are read-only"));
                }
                let expected = match (raw.get("expectedProvider"), raw.get("expectedTurn")) {
                    (None, None) => None,
                    (Some(Value::String(provider)), Some(turn)) => Some((
                        provider.as_str(),
                        serde_json::from_value::<i32>(turn.clone())
                            .map_err(|_| RpcError::invalid_params("invalid expected turn"))?,
                    )),
                    _ => return Err(RpcError::invalid_params("expected provider and turn required together")),
                };
                let (session, command) = agent
                    .handoff_to_terminal(tid, expected)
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
                let policy = raw.get("policy").and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("missing access policy"))?;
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
        h.agent.set_platform_host(h.platform_host.clone());
        crate::extension_rpc::register(server,&h.agent);
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.handoff", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let opts: HandoffOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                if opts.to_role_id.as_deref().is_some_and(|role| role.trim().starts_with("bi.")
                    && (!ctx.conn.local || agent.product.profile(role.trim()).is_none()))
                {
                    return Err(RpcError::permission_denied("BI roles require the local host integration"));
                }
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
        let bus = h.agent.bus.clone();
        server.register_method("thread.setDone", move |_, raw| {
            let bus = bus.clone();
            async move {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Params {
                    thread_id: String,
                    marked_done: bool,
                    expected_revision: i64,
                }
                let req: Params = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("threadId, markedDone and expectedRevision required"))?;
                let mark = tokio::task::spawn_blocking(move || {
                    bus.set_thread_done(&req.thread_id, req.marked_done, req.expected_revision)
                })
                .await
                .map_err(|_| RpcError::internal("session mark worker failed"))?
                .map_err(|err| match err {
                    rover_store::StoreError::Invalid(m) => RpcError::conflict(m),
                    rover_store::StoreError::NotFound => RpcError::not_found("session not found"),
                    _ => RpcError::internal("cannot update session mark"),
                })?;
                Ok(json!(mark))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.rename", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let title = raw
                    .get("title")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("title required"))?;
                let manual = raw.get("manual").and_then(Value::as_bool).unwrap_or(true);
                let command_id = submission::key(&raw, "commandId")?;
                let thread = agent
                    .rename_thread_with_options(tid, title, manual, command_id)
                    .map_err(|e| match e {
                        rover_agent::AgentError::InvalidParams(m) => RpcError::invalid_params(m),
                        rover_agent::AgentError::NotFound(m) => RpcError::not_found(m),
                        other => RpcError::internal(other.to_string()),
                    })?;
                Ok(json!({ "thread": thread }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.summarizeTitle", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let force = raw.get("force").and_then(Value::as_bool).unwrap_or(false);
                let (thread, title, source, updated) = agent
                    .summarize_thread_title(tid, force)
                    .await
                    .map_err(|e| {
                        if e.contains("not found") {
                            RpcError::not_found(e)
                        } else {
                            RpcError::internal(e)
                        }
                    })?;
                Ok(json!({
                    "thread": thread,
                    "title": title,
                    "source": source,
                    "updated": updated,
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.predictPrompt", move |_, raw| {
            let agent = agent.clone();
            async move {
                let tid = raw
                    .get("threadId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("threadId required"))?;
                let use_model = raw
                    .get("useModel")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let refine_title = raw
                    .get("refineTitle")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let (suggestion, refined_title, source, cached) = agent
                    .predict_prompt(tid, use_model, refine_title)
                    .await
                    .map_err(|e| match e {
                        rover_agent::AgentError::NotFound(m) => RpcError::not_found(m),
                        rover_agent::AgentError::InvalidParams(m) => RpcError::invalid_params(m),
                        other => RpcError::internal(other.to_string()),
                    })?;
                Ok(json!({
                    "suggestion": suggestion,
                    "refinedTitle": refined_title,
                    "source": source,
                    "cached": cached,
                }))
            }
        });
    }
    {
        let scans = Arc::new(tokio::sync::Semaphore::new(2));
        server.register_method("session.listExternal", move |_, raw| {
            let scans = scans.clone();
            async move {
                let permit = scans.try_acquire_owned()
                    .map_err(|_| RpcError::invalid_params("CLI history is busy; refresh to try again"))?;
                let page = tokio::task::spawn_blocking(move || {
                    let _permit = permit;
                    rover_agent::session_adopt::list_external_sessions(
                        raw.get("worktreePath").and_then(Value::as_str),
                        raw.get("provider").and_then(Value::as_str),
                        raw.get("limit").and_then(Value::as_u64).unwrap_or(40) as usize,
                        raw.get("cursor").and_then(Value::as_str),
                    )
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(RpcError::invalid_params)?;
                serde_json::to_value(page).map_err(|e|RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("session.adoptExternal", move |_, raw| {
            let agent = agent.clone();
            async move {
                use rover_agent::session_adopt::{Adoption, AdoptionMode, adopt_external_session};
                let request: Adoption = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("refresh the CLI session list and select an import mode"))?;
                let resumed = request.mode == AdoptionMode::Resume;
                let importer = agent.clone();
                let (thread, imported_messages) = tokio::task::spawn_blocking(move || {
                    adopt_external_session(&importer, request)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                agent.history_imported(&thread.id);
                Ok(json!({
                    "thread": thread,
                    "importedMessages": imported_messages,
                    "resumed": resumed,
                }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("thread.import", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| RpcError::invalid_params("worktreeId required"))?;
                let wt=ctx.server.store.get_worktree(wid,false)
                    .map_err(|_|RpcError::not_found("target worktree unavailable"))?;
                if raw.get("repoId").is_some_and(|v|v.as_str()!=Some(wt.repo_id.as_str())){
                    return Err(RpcError::invalid_params("target worktree does not belong to target repository"));
                }
                let items: Vec<HistoryMessage> = serde_json::from_value(
                    raw.get("messages").cloned().unwrap_or_else(|| json!([])),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let mut child = Thread {
                    id: format!("th_{:012x}", rand::random::<u64>()),
                    worktree_id: wt.id,
                    repo_id: wt.repo_id,
                    target_id: wt.target_id,
                    title: raw.get("title").and_then(Value::as_str).map(str::trim)
                        .filter(|s|!s.is_empty()).unwrap_or("Imported").chars().take(150).collect(),
                    provider: raw.get("provider").and_then(Value::as_str).unwrap_or("api").into(),
                    status: "idle".into(),
                    view_mode: "chat".into(),
                    policy: "auto".into(),
                    ..Default::default()
                };
                let child = tokio::task::spawn_blocking(move || {
                    ctx.server.store.import_conversation(&mut child, &items)
                        .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                    Ok::<_, RpcError>(child)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))??;
                agent.history_imported(&child.id);
                Ok(json!({ "thread": child }))
            }
        });
    }

    {
        let agent = h.agent.clone();
        let desk = h.desk.clone();
        server.register_method("review.sendInlineComments", move |ctx, raw| {
            let agent = agent.clone();
            let desk = desk.clone();
            async move {
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let id = submission::key(&raw, "requestId")?
                    .ok_or_else(|| RpcError::invalid_params("review requestId required"))?;
                let subject = if ctx.conn.local {
                    "local".to_string()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                let digest = rover_store::canonical_json_digest(&json!({"review":raw}));
                match ctx.server.store.check_scoped_command_receipt(&subject, id, "thread.prompt", &digest)
                    .map_err(|e| RpcError::internal(e.to_string()))? {
                    rover_store::ScopedReceiptAdmission::Replay(rec) => {
                        let thread = agent.get_thread(tid).map_err(|e|RpcError::invalid_params(e.to_string()))?;
                        return Ok(json!({"thread":thread,"turn":rec.turn,"idempotentReplay":true}));
                    }
                    rover_store::ScopedReceiptAdmission::Conflict(_) => return Err(RpcError::invalid_params("review request ID conflict")),
                    rover_store::ScopedReceiptAdmission::Fresh => {}
                }
                let epoch = ctx.server.auth_epoch();
                let comments: Vec<InlineCommentInput> = serde_json::from_value(
                    raw.get("comments").cloned().unwrap_or_else(|| json!([])),
                )
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let opts = agent.prepare_inline_review(tid, wid, comments)
                    .await.map_err(|e| RpcError::invalid_params(e.to_string()))?;
                if ctx.server.auth_epoch()!=epoch ||
                    desk.snapshot().sessions.get(tid).and_then(|s|s.get("state"))
                        .and_then(Value::as_str).is_some_and(|s|!s.is_empty()) {
                    return Err(RpcError::invalid_params("review target unavailable; refresh the workspace"));
                }
                let accepted = agent.prompt_with_receipt(opts,Some(id),Some(&subject),Some(&digest),epoch)
                    .map_err(|e|RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "thread": accepted.thread, "turn": accepted.turn, "idempotentReplay": accepted.idempotent_replay }))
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
                .map_err(|_| RpcError::internal("pending approvals unavailable"))?;
            Ok(json!({ "permissions": permissions }))
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("permission.resolve", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                decisions::approve(&ctx,&agent,raw)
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
                if questions.is_empty() {
                    return Err(RpcError::invalid_params("questions required"));
                }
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
        server.register_method("question.answer", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                decisions::answer(&ctx,&agent,raw)
            }
        });
    }

    // Desk, Appearance, References & Pairing
    {
        let desk = h.desk.clone();
        let agent = h.agent.clone();
        let power = h.power.clone();
        server.register_method("desk.edit", move |ctx, raw| {
            let desk = desk.clone();
            let power = power.clone();
            let agent = agent.clone();
            async move {
                submission::key(&raw, "commandId")?;
                let req: DeskEditRequest = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                if let Some(prompt) = &req.prompt {
                    submission::check_prompt(prompt)?;
                    if prompt.get("expectedReceiptScope").is_some_and(|v| v.as_str() != Some(&ctx.receipt_scope())) {
                        return Err(RpcError::invalid_params("reconnect with the original pairing to verify delivery"));
                    }
                    references::check(&agent, &req.thread_id, prompt)?;
                }
                if req.action=="queue.review" {
                    if let Some(route)=&req.relay {
                        route.validate(&agent,&req.thread_id).map_err(RpcError::invalid_params)?;
                    }
                }
                if matches!(req.action.as_str(),"interrupt"|"steer"|"queue.steer"|"queue"|"queue.update"|"update_queue"|"queue.confirm"|"queue.review")
                    && !(req.relay.is_some() && matches!(req.action.as_str(),"queue"|"queue.confirm"|"queue.review"))
                    && agent.store.get_thread(&req.thread_id).is_ok_and(|th|rover_agent::is_delegated_child(&th,&th.parent_thread_id)){
                    return Err(RpcError::invalid_params("send follow-ups through the delegating session"));
                }
                let power_changed = req.action == "power";
                if (power_changed || matches!(req.action.as_str(), "heartbeat" | "retention") ||
                    (req.action.starts_with("job.") && req.action!="job.pause")) && !ctx.conn.local {
                    return Err(RpcError::permission_denied("host settings require the local owner"));
                }
                if req.action == "revoke" {
                    let count = agent.revoke_pending_references(&req.thread_id)
                        .map_err(|_|RpcError::invalid_params("session unavailable"))?;
                    return Ok(json!({"ok":true,"revokedPending":count}));
                }
                if req.action == "heartbeat" {
                    power.app_connected(&ctx.conn);
                    return Ok(json!({"ok":true}));
                }
                if req.prompt.as_ref().and_then(|p|p["attachments"].as_array())
                    .is_some_and(|rows|rows.iter().any(|a|a["type"]=="device_excerpt")) {
                    return Err(RpcError::invalid_params("Cross-host excerpts require a live, direct send"));
                }
                if matches!(req.action.as_str(), "interrupt" | "steer" | "queue" | "queue.update" | "update_queue")
                    && req.prompt.as_ref().and_then(|p| p["threadId"].as_str())
                        .is_some_and(|id| !id.is_empty() && id != req.thread_id) {
                    return Err(RpcError::invalid_params("prompt recipient mismatch"));
                }
                let subject = if ctx.conn.local { "local".to_string() }
                    else { format!("device:{}",ctx.conn.paired_id()) };
                if req.action == "job.review" {
                    let receiver = tokio::task::spawn_blocking(move || {
                        rover_orchestrator::DeskSchedule::review_snapshot(&agent, req.thread_id, req.schedule_mode)
                    })
                    .await
                    .map_err(|_| RpcError::invalid_params("schedule preview unavailable"))?
                    .map_err(RpcError::invalid_params)?;
                    return Ok(json!({
                        "ok": true,
                        "receiverHash": receiver.receiver_hash,
                        "scheduleDestination": receiver.schedule_destination,
                    }));
                }
                if req.action=="job.run" {
                    // A connection closing after confirmation must not abandon a
                    // claimed execution between checkout creation and its receipt.
                    let runner=desk.clone();
                    let replay=tokio::spawn(async move { runner.run_schedule_now(&agent,req).await })
                        .await.map_err(|_|RpcError::invalid_params("check schedule history before retrying"))?
                        .map_err(RpcError::invalid_params)?;
                    return Ok(json!({"ok":true,"desk":desk.snapshot(),"idempotentReplay":replay}));
                }
                if req.action=="interrupt" {
                    let turn=req.expected_turn.ok_or_else(||RpcError::invalid_params("expectedTurn required"))?;
                    let request_id = if !req.id.trim().is_empty() { &req.id } else {
                        req.command_id.as_deref().ok_or_else(||RpcError::invalid_params("request ID required"))?
                    };
                    let mut prompt=req.prompt.unwrap_or_default();
                    let receiver=prompt.as_object_mut().and_then(|o|o.remove("expectedReceiver"));
                    let mut opts:PromptOptions=serde_json::from_value(prompt)
                        .map_err(|_|RpcError::invalid_params("replacement message required"))?;
                    opts.thread_id.clone_from(&req.thread_id);
                    let accepted=agent.interrupt_and_send(opts,turn,request_id,&subject,receiver.as_ref()).await
                        .map_err(|e|RpcError::conflict(e.to_string()))?;
                    return Ok(json!({"ok":true,"delivery":"interrupted_and_sent","turn":accepted.turn,
                        "idempotentReplay":accepted.idempotent_replay,"desk":desk.snapshot()}));
                }
                if req.action=="queue.steer" {
                    let (Some(turn), Some(version), Some(revision)) =
                        (req.expected_turn,req.expected_version,req.expected_revision) else {
                        return Err(RpcError::invalid_params("expectedTurn, expectedVersion and expectedRevision required"));
                    };
                    if req.id.trim().is_empty() || req.prompt.is_some() || req.relay.is_some() || !req.text.is_empty() {
                        return Err(RpcError::invalid_params("select an existing queued message"));
                    }
                    let delivery=agent.try_steer(&req.thread_id,turn,&req.id,&subject,Some((version,revision))).await;
                    return Ok(json!({"ok":true,"delivery":delivery,"desk":desk.snapshot()}));
                }
                let tid_for_broadcast = req.thread_id.clone();
                let should_broadcast_thread = matches!(
                    req.action.as_str(),
                    "trash" | "archive" | "restore" | "rename" | "session.title" | "session.state"
                ) && !tid_for_broadcast.is_empty();
                if req.action=="queue.review" {
                    let thread=agent.store.get_thread(&req.thread_id).map_err(|_|RpcError::invalid_params("missing session"))?;
                    let target=agent.queue_snapshot(&thread,&subject).map_err(|_|RpcError::invalid_params("receiver unavailable"))?;
                    let head=agent.store.load_thread_aggregate(&req.thread_id).ok().and_then(|s|s.queue.into_iter().next())
                        .filter(|q|q.id==req.id && Some(q.revision)==req.expected_revision && matches!(q.state.as_str(),"uncertain"|"blocked"))
                        .ok_or_else(||RpcError::conflict("queue head changed"))?;
                    return Ok(json!({"ok":true,"review":{
                        "version":thread.state_version,"revision":head.revision,"provider":thread.provider,
                        "model":thread.model,"profileId":thread.profile_id,"policy":thread.policy,
                        "checkoutBranch":target["checkoutBranch"].as_str().unwrap_or_default(),
                        "receiverHash":rover_store::canonical_json_digest(&target)
                    }}));
                }
                let steer = (req.action=="steer").then(||(req.expected_turn.unwrap_or_default(),req.id.clone()));
                let wake_queue=matches!(req.action.as_str(),"queue.confirm"|"resume"|"withdraw"|"queue"|"steer");
                let state = desk.edit_as(&subject,req,Some(&agent)).map_err(RpcError::invalid_params)?;
                let delivery = if let Some((turn,id)) = steer {
                    Some(agent.try_steer(&tid_for_broadcast,turn,&id,&subject,None).await)
                } else {None};
                let state = if delivery.is_some() {desk.snapshot()} else {state};
                if wake_queue {agent.queue_ready.notify_one();}
                if power_changed {
                    power.changed();
                }
                ctx.server.bus.publish_ephemeral(
                    rover_protocol::EVENT_DESK_CHANGED,
                    &json!({ "version": state.version }),
                );
                if should_broadcast_thread {
                    agent.broadcast_thread_state(&tid_for_broadcast);
                }
                let mut reply=json!({ "ok": true, "desk": state });
                if let Some(status)=delivery{ reply["delivery"]=json!(status); }
                Ok(reply)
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
        let managed = h.desktop_managed;
        server.register_method("device.requestSsh", move |ctx, raw| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("only the local host can request SSH pairing"));
            }
            crate::remote::request_ssh_peer(&ctx.server, managed, &raw)
        });
    }
    {
        server.register_method("device.invite", move |ctx, _| async move {
            if !ctx.conn.local {
                return Err(RpcError::permission_denied("local desktop only"));
            }
            let code = ctx.server.create_pairing_invite()
                .ok_or_else(|| RpcError::permission_denied("enable remote access before pairing"))?;
            Ok(json!({ "code": code }))
        });
    }
    {
        let managed = h.desktop_managed;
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
            let remote = ctx.server.remote_enabled();
            let addresses = if managed && !remote { crate::remote::choices() } else { vec![] };
            Ok(json!({
                "devices": devices, "endpoints": if remote { endpoints } else { vec![] },
                "addresses": addresses, "managed": managed, "remote": remote,
                "coordinated": ctx.server.coord_info().is_some(),
            }))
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
            let expected = match raw.get("expectedAccess") {
                None => None,
                Some(value) => Some(value.as_str().filter(|v| matches!(*v, "pending" | "view" | "control"))
                    .ok_or_else(|| RpcError::invalid_params("invalid expectedAccess"))?),
            };
            if !ctx.server.store.change_device_access_if(id, access, expected)
                .map_err(|_| RpcError::internal("device change failed"))? {
                return Err(RpcError::conflict("pairing changed or no longer available"));
            }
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
                let response = client
                    .request_signed("GET", "/api/v1/devices", None)
                    .await
                    .map_err(RpcError::internal)?;
                coordination::directory(response, client.coord_url())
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
                if !rover_protocol::coord_endpoint::valid_device_id(dev_id) {
                    return Err(RpcError::invalid_params("invalid deviceId"));
                }
                let path = format!("/api/v1/admin/devices/{dev_id}/revoke");
                coordination::check_endpoint(&raw, client.coord_url())?;
                let reply = client
                    .request_signed("POST", &path, Some(&json!({})))
                    .await
                    .map_err(RpcError::internal)?;
                if reply["revoked"] != true || reply["deviceId"] != dev_id {
                    return Err(RpcError::conflict("coordinator did not confirm revocation"));
                }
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
                coordination::check_endpoint(&raw, client.coord_url())?;
                let request = coordination::token_request(&raw)?;
                let reply = client
                    .request_signed("POST", "/api/v1/admin/tokens", Some(&request))
                    .await
                    .map_err(RpcError::internal)?;
                coordination::token_response(reply, &request["role"])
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
        let agent = h.agent.clone();
        server.register_method("reference.authorize", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let selection = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("invalid conversation selection"))?;
                let epoch = ctx.server.auth_epoch();
                let server = std::sync::Arc::downgrade(&ctx.server);
                let valid = Box::new(move || server.upgrade().is_some_and(|s| s.auth_epoch() == epoch));
                let subject = if ctx.conn.local {
                    "local".to_string()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                let revision = agent.authorize_reference(selection, valid, subject)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                Ok(json!({ "revision": revision }))
            }
        });
    }
    {
        let agent = h.agent.clone();
        let source_instance = rand::random::<u128>();
        server.register_method("reference.preview", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let tid = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let before = raw.get("before").and_then(Value::as_i64).unwrap_or(0);
                let event = raw.get("event").and_then(Value::as_str).unwrap_or("");
                // Projections crossing devices bind the actor, engine lifetime
                // and authorization epoch without disclosing any credentials.
                let scope=rover_store::canonical_json_digest(&json!([
                    source_instance.to_string(), ctx.conn.local, ctx.conn.paired_id(),
                    ctx.server.auth_epoch(), wid, tid
                ]));
                if let Some(selected)=raw.get("sourceEvents") {
                    if raw.get("scope").and_then(Value::as_str)!=Some(scope.as_str()) || before!=0 || !event.is_empty() {
                        return Err(RpcError::permission_denied("source changed, please review again"));
                    }
                    let ids:Vec<String>=serde_json::from_value(selected.clone())
                        .map_err(|_|RpcError::invalid_params("invalid selection"))?;
                    let content=agent.selected_excerpt(tid,wid,&ids)
                        .map_err(|_|RpcError::permission_denied("selected messages are no longer available"))?;
                    let revision=rover_store::canonical_json_digest(&json!(content));
                    return Ok(json!({"content":content,"revision":revision,"scope":scope}));
                }
                agent.check_reference_source(tid, wid)
                    .map_err(|_| RpcError::permission_denied("source conversation is not available here"))?;
                let msgs = ctx
                    .server
                    .store
                    .reference_messages(tid, before, event)
                    .map_err(|e| RpcError::internal(e.to_string()))?;
                Ok(json!({ "messages": msgs, "scope":scope }))
            }
        });
    }
    {
        server.register_method("pair.list", move |ctx, _| async move {
            if !ctx.conn.local { return Err(RpcError::permission_denied("local desktop only")); }
            let devices: Vec<_> = ctx.server.store.devices()
                .map_err(|_| RpcError::internal("devices unavailable"))?
                .into_iter().map(|d|json!({"id":d.id, "name":d.name, "access":d.access})).collect();
            Ok(json!({ "devices": devices }))
        });
    }
    {
        // Compatibility alias. Pairing credentials can only be provisioned via an invitation.
        server.register_method("pair.update", move |ctx, raw| async move {
            if !ctx.conn.local { return Err(RpcError::permission_denied("local desktop only")); }
            let id=raw["id"].as_str().unwrap_or_default();
            let access=raw["access"].as_str().unwrap_or_default();
            if !ctx.server.store.change_device_access(id,access)
                .map_err(|_| RpcError::internal("device change failed"))? {
                return Err(RpcError::invalid_params("invalid paired device or access"));
            }
            ctx.server.device_changed(id);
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
                let tid = tid.to_owned();
                let st = tokio::task::spawn_blocking(move || agent.context_status(&tid))
                    .await
                    .map_err(|_| RpcError::internal("context worker unavailable"))?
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
            let filter = parse_usage_filter(&raw, false);
            let budget = agent.cfg.lock().expect("cfg").telemetry.daily_budget_usd;
            let summary = ctx
                .server
                .store
                .usage_summary_filtered(&filter, budget)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let (entries, _) = ctx
                .server
                .store
                .usage_entries(&filter, 50, 0)
                .unwrap_or_default();
            let by_provider: Vec<Value> = summary
                .by_provider
                .iter()
                .map(|p| {
                    json!({
                        "key": p.provider,
                        "label": p.provider,
                        "provider": p.provider,
                        "inputTokens": p.input_tokens,
                        "cachedInputTokens": p.cached_input_tokens,
                        "cacheCreationTokens": p.cache_creation_tokens,
                        "outputTokens": p.output_tokens,
                        "reasoningTokens": p.reasoning_tokens,
                        "totalTokens": p.input_tokens + p.output_tokens,
                        "cacheHitRate": p.cache_hit_rate,
                        "estimatedCostUsd": p.estimated_cost_usd,
                        "requestCount": p.request_count,
                    })
                })
                .collect();
            Ok(json!({
                "totalInputTokens": summary.total_input_tokens,
                "totalCachedInputTokens": summary.total_cached_input_tokens,
                "totalCacheCreationTokens": summary.total_cache_creation_tokens,
                "totalOutputTokens": summary.total_output_tokens,
                "totalReasoningTokens": summary.total_reasoning_tokens,
                "cacheHitRate": summary.cache_hit_rate,
                "totalEstimatedCostUsd": summary.total_cost_usd,
                "dailyEstimatedCostUsd": summary.today_cost_usd,
                "cacheSavingsUsd": summary.cache_savings_usd,
                "dailyBudgetUsd": summary.daily_budget_usd.unwrap_or(0.0),
                "budgetExceeded": summary.budget_exceeded,
                "byProvider": by_provider,
                "entries": entries,
            }))
        };
        let a1 = agent.clone();
        server.register_method("telemetry.usage", move |ctx, raw| make_usage(ctx, raw, a1.clone()));
        server.register_method("usage.summary", move |ctx, raw| make_usage(ctx, raw, agent.clone()));
    }
    {
        let agent = h.agent.clone();
        server.register_method("usage.analytics", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let range = raw.get("range").and_then(Value::as_str).unwrap_or("7d");
                let bucket = raw.get("bucket").and_then(Value::as_str).unwrap_or("day");
                let filter = parse_usage_filter(&raw, false);
                let budget = agent.cfg.lock().expect("cfg").telemetry.daily_budget_usd;
                let store = ctx.server.store.clone();
                let range = range.to_owned();
                let bucket = bucket.to_owned();
                let analytics = tokio::task::spawn_blocking(move || {
                    store.usage_analytics(&range, &bucket, &filter, budget)
                })
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(|e| RpcError::internal(e.to_string()))?;
                serde_json::to_value(analytics).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        server.register_method("usage.entries", move |ctx, raw| async move {
            let filter = parse_usage_filter(&raw, true);
            let limit = raw
                .get("limit")
                .and_then(Value::as_i64)
                .unwrap_or(50)
                .clamp(1, 500) as usize;
            let offset = raw.get("offset").and_then(Value::as_i64).unwrap_or(0).max(0) as usize;
            let query = raw.get("query").and_then(Value::as_str).unwrap_or("").trim().to_owned();
            if query.chars().count()>160 { return Err(RpcError::invalid_params("usage search exceeds 160 characters")); }
            let ceiling=raw.get("throughRow").filter(|v| !v.is_null()).map(|v|
                v.as_str().and_then(|s|s.parse::<i64>().ok()).filter(|n|*n>=0)
                .ok_or_else(||RpcError::invalid_params("invalid ledger position"))
            ).transpose()?;
            let store=ctx.server.store.clone();
            let (entries,total,through_row)=tokio::task::spawn_blocking(move||
                store.usage_entries_page(&filter,limit,offset,&query,ceiling)
            ).await.map_err(|e| RpcError::internal(e.to_string()))?
                .map_err(|e|RpcError::internal(e.to_string()))?;
            Ok(json!({ "entries": entries, "total": total, "throughRow":through_row.to_string() }))
        });
    }
    settings::register(server, &h);
    {
        let agent = h.agent.clone();
        server.register_method("needsYou.list", move |_, _| {
            let agent = agent.clone();
            async move { Ok(agent.needs_you_snapshot()) }
        });
    }
    verification::register(server,&h);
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

    crate::delivery_rpc::register(server, &h);
    // Parallel Racing + Auto Judge
    {
        let racing = h.racing.clone();
        server.register_method("racing.start", move |ctx, raw| {
            let racing = racing.clone();
            async move {
                let opts: StartRacingOptions = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(e.to_string()))?;
                let subject = if ctx.conn.local && ctx.conn.paired_id().is_empty() {
                    "local".to_owned()
                } else {
                    format!("device:{}", ctx.conn.paired_id())
                };
                let session = racing.start(opts, &subject).await.map_err(RpcError::invalid_params)?;
                Ok(json!({ "session": session }))
            }
        });
    }
    {
        let racing = h.racing.clone();
        server.register_method("racing.previewJudge", move |ctx, raw| {
            let racing = racing.clone();
            async move {
                let sid = raw["sessionId"].as_str().unwrap_or("");
                let preview = racing
                    .preview_judge(sid, ctx.server.auth_epoch())
                    .await
                    .map_err(RpcError::conflict)?;
                Ok(json!(preview))
            }
        });
    }
    {
        let racing = h.racing.clone();
        server.register_method("racing.judge", move |ctx, raw| {
            let racing = racing.clone();
            async move {
                let sid = raw["sessionId"].as_str().unwrap_or("");
                let confirmed = raw["confirmJudgeProfileId"].as_str().unwrap_or("");
                let ticket = raw["ticket"].as_str().unwrap_or("");
                if (!confirmed.is_empty() || !ticket.is_empty()) && !ctx.conn.local {
                    return Err(RpcError::permission_denied("external judging requires local confirmation"));
                }
                let session = racing
                    .judge(sid, confirmed, ticket, ctx.server.auth_epoch())
                    .await
                    .map_err(RpcError::conflict)?;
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
                    .or_else(|| raw.get("cleanupOthers"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let outcome = racing
                    .adopt_detailed(sid, wid, clean)
                    .await
                    .map_err(RpcError::internal)?;
                Ok(json!({
                    "session": outcome.session,
                    "cleanupRequested": outcome.cleanup_requested,
                    "cleanupResults": outcome.cleanup_results,
                }))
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
            let tid = raw.get("threadId").and_then(Value::as_str)
                .filter(|id| !id.is_empty()).ok_or_else(|| RpcError::invalid_params("threadId required"))?.to_owned();
            tokio::task::spawn_blocking(move || {
                let dag = build_session_dag(&ctx.server.store, &tid).map_err(RpcError::internal)?;
                serde_json::to_value(dag).map_err(|e| RpcError::internal(e.to_string()))
            }).await.map_err(|e| RpcError::internal(e.to_string()))?
        });
    }
    {
        server.register_method("dag.tree", move |ctx, raw| async move {
            let repo = raw.get("repoId").and_then(Value::as_str).unwrap_or("").to_owned();
            let member = raw.get("threadId").and_then(Value::as_str).unwrap_or("").to_owned();
            tokio::task::spawn_blocking(move || {
                let store = &ctx.server.store;
                let scope = if member.is_empty() {
                    repo
                } else {
                    let th = store.get_thread(&member)
                        .map_err(|_| RpcError::invalid_params("session unavailable"))?;
                    if th.repo_id.is_empty() || (!repo.is_empty() && th.repo_id != repo) {
                        return Err(RpcError::invalid_params("session outside requested project"));
                    }
                    th.repo_id
                };
                store.session_graph(&scope).map_err(|e| RpcError::internal(e.to_string()))
            }).await.map_err(|e| RpcError::internal(e.to_string()))?
        });
    }

    // Repo Memory (.prover/memory/)
    {
        server.register_method("memory.list", move |ctx, raw| async move {
            let memories = tokio::task::spawn_blocking(move || {
                let rid = raw["repoId"].as_str().unwrap_or_default();
                crate::repo_memory::list(&ctx.server.store, rid)
            }).await.map_err(|e| RpcError::internal(e.to_string()))?.map_err(RpcError::invalid_params)?;
            Ok(json!({ "memories": memories }))
        });
        server.register_method("memory.upsert", move |ctx, raw| async move {
            let entry: RepoMemoryEntry = serde_json::from_value(raw.get("memory").cloned().unwrap_or(raw))
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let saved = tokio::task::spawn_blocking(move || crate::repo_memory::save(&ctx.server.store, entry))
                .await.map_err(|e| RpcError::internal(e.to_string()))??;
            Ok(json!({ "memory": saved }))
        });
        server.register_method("memory.delete", move |ctx, raw| async move {
            let deleted = tokio::task::spawn_blocking(move || {
                crate::repo_memory::delete(&ctx.server.store,
                    raw["repoId"].as_str().unwrap_or_default(), raw["id"].as_str().unwrap_or_default(),
                    raw["expectedRevision"].as_str().unwrap_or_default())
            }).await.map_err(|e| RpcError::internal(e.to_string()))??;
            Ok(json!({ "deleted": deleted }))
        });
    }

    // Bot/Role Tasks & Event-Driven Automations
    {
        let list_tasks = move |ctx: rover_net::RpcContext, raw: Value| async move {
            #[derive(Default,serde::Deserialize)]
            #[serde(default,rename_all="camelCase",deny_unknown_fields)]
            struct TaskFilter { owner_id:String,repo_id:String,status:String }
            let filter:TaskFilter=if raw.is_null(){TaskFilter::default()}else{
                let input=task_fields(raw)?;
                if ["repoId","ownerId","status"].iter().any(|key|input.get(key)
                    .is_some_and(|v|v.as_str().is_none_or(|s|s.trim().is_empty()))){
                    return Err(RpcError::invalid_params("empty task filter"));
                }
                serde_json::from_value(input).map_err(|_|RpcError::invalid_params("invalid task filter"))?
            };
            let tasks = ctx.server.store
                .filtered_tasks(&filter.owner_id,&filter.repo_id,&filter.status)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({ "tasks": tasks.into_iter().map(task_view).collect::<Vec<_>>() }))
        };
        server.register_method("task.list", list_tasks);
        server.register_method("orchestrator.listTasks", list_tasks);
    }
    {
        let upsert_task = move |ctx: rover_net::RpcContext, mut raw: Value| async move {
            if let Some(inner)=raw.get_mut("task").map(Value::take){
                if raw.as_object().is_none_or(|obj|obj.len()!=1){
                    return Err(RpcError::invalid_params("unexpected fields outside task"));
                }
                raw=inner;
            }
            let task: OrchestratorTask = serde_json::from_value(task_fields(raw)?)
                .map_err(|_| RpcError::invalid_params("invalid task fields"))?;
            let (task,group)=ctx.server.store.save_task_with_source(task)
                .map_err(|e| match e {
                    rover_store::StoreError::Invalid(msg) if msg.starts_with("Task changed")=>RpcError::conflict(msg),
                    rover_store::StoreError::Invalid(msg)=>RpcError::invalid_params(msg),
                    _=>RpcError::internal("could not save task"),
                })?;
            if let Some(revision)=group {
                ctx.server.bus.publish_ephemeral(rover_protocol::EVENT_GROUP_CHANGED,&json!({"revision":revision}));
            }
            Ok(json!({ "task": task_view(task) }))
        };
        server.register_method("task.upsert", upsert_task);
        server.register_method("orchestrator.upsertTask", upsert_task);
    }
    triggers::register(server,&h);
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

    connectors::register(server, &h);

    // ========================================================================
    // First-Class Bots & Rover Chief-of-Staff Unified Context Hub
    // ========================================================================
    bots::register(server,&h);
    {
        let h_ov = h.clone();
        server.register_method("rover.overview", move |ctx, _| {
            let h_ov = h_ov.clone();
            async move {
                tokio::task::spawn_blocking(move || build_rover_overview(&h_ov, &ctx.server.store))
                    .await.map_err(|_| RpcError::internal("overview unavailable"))?
                    .map_err(RpcError::internal)
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.contextHub", move |ctx, _| {
            let agent = agent.clone();
            async move {
                tokio::task::spawn_blocking(move || {
                    build_context_hub(&ctx.server.store, &agent.skill_hub, &agent.list_extra_config_homes(), false)
                }).await.map_err(|_| RpcError::internal("context hub unavailable"))?.map_err(RpcError::internal)
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.memory.upsert", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                let payload = raw.get("memory").cloned().unwrap_or(raw);
                crate::global_memory::save(agent, ctx.server.store.clone(), payload, "user").await
            }
        });
    }
    {
        let agent = h.agent.clone();
        server.register_method("rover.memory.delete", move |ctx, raw| {
            let agent = agent.clone();
            async move {
                crate::global_memory::delete(agent, ctx.server.store.clone(), raw).await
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
                let th = if let Some(initial) = raw.get("initial") {
                    if raw.as_object().is_none_or(|params| params.len() != 1) {
                        return Err(RpcError::invalid_params("initial cannot update an existing session"));
                    }
                    let selection = serde_json::from_value(initial.clone())
                        .map_err(|_| RpcError::invalid_params("invalid initial assistant configuration"))?;
                    agent.start_rover_thread(selection)
                } else {
                    agent.ensure_rover_thread(provider, model, profile_id)
                }.map_err(|e| RpcError::internal(e.to_string()))?;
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
                if matches!(tool, "read_diff_comments" | "open_preview" | "create_checkpoint") {
                    let wid = raw.get("worktreeId").and_then(Value::as_str).unwrap_or_default();
                    let caller = ctx.server.store.get_thread(thread_id)
                        .map_err(|_|RpcError::permission_denied("tool requires a bound conversation"))?;
                    if wid.is_empty() || caller.worktree_id != wid
                        || !matches!(caller.lifecycle.as_str(), "" | "active")
                        || (is_rover_write_tool(tool) && h_meta.agent.turn_is_read_only(thread_id)) {
                        return Err(RpcError::permission_denied("tool unavailable in this workspace or turn"));
                    }
                }
                if crate::swarm_rpc::is_swarm_tool(tool) || crate::delegation_rpc::is_delegation_tool(tool) {
                    let output = if crate::swarm_rpc::is_swarm_tool(tool) {
                        crate::swarm_rpc::execute_swarm_tool_string(&h_meta, thread_id, tool, args).await
                    } else {
                        crate::delegation_rpc::execute_delegation_tool_string(&h_meta, thread_id, tool, args).await
                    }.map_err(RpcError::permission_denied)?;
                    return Ok(json!({ "output": output }));
                }
                if is_rover_write_tool(tool) && !rover_agent::is_host_automation_tool(tool) {
                    let caller = ctx.server.store.get_thread(thread_id)
                        .map_err(|_| RpcError::permission_denied("agent session required"))?;
                    if caller.role_id.starts_with("consult:") {
                        return Err(RpcError::permission_denied("consultations are read-only"));
                    }
                    if h_meta.agent.effective_policy_ceiling(&caller) != POLICY_TURBO {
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
                    execute_rover_meta_tool(&h_meta, &ctx.server, thread_id, tool, args)
                        .await
                        .map_err(RpcError::internal)?;
                Ok(json!({ "output": output }))
            }
        });
    }

    crate::ecosystem_rpc::register_ecosystem_methods(server, h.clone());
    crate::chart_rpc::register(server);
    crate::continuity_rpc::register(server);
    crate::plugin_rpc::register(server, h.clone());
    crate::hub_rpc::register_hub_methods(server, h.clone());
    crate::delegation_rpc::register_delegation_methods(server, h.clone());
    crate::swarm_rpc::register_swarm_methods(server, h);
}

fn non_empty_param(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn parse_usage_filter(raw: &Value, allow_range_since: bool) -> rover_store::UsageFilter {
    let mut since = non_empty_param(raw.get("since")).or_else(|| {
        raw.get("sinceHours")
            .and_then(Value::as_f64)
            .filter(|h| h.is_finite() && *h > 0.0)
            .map(|h| {
                (chrono::Utc::now() - chrono::Duration::seconds((h.min(24.0 * 36500.0) * 3600.0) as i64)).to_rfc3339()
            })
    });
    if since.is_none() && allow_range_since {
        if let Some(range) = raw.get("range").and_then(Value::as_str) {
            since = rover_store::resolve_analytics_range(range).1;
        }
    }
    rover_store::UsageFilter {
        since,
        until: non_empty_param(raw.get("until")),
        repo_id: non_empty_param(raw.get("repoId")),
        thread_id: non_empty_param(raw.get("threadId")),
        provider: non_empty_param(raw.get("provider")),
        model: non_empty_param(raw.get("model")),
        source: non_empty_param(raw.get("source")),
    }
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
            store.clone(),
            pty,
            bus.clone(),
            product,
            ServerOptions::default(),
        );
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let swarm = rover_orchestrator::SwarmCoordinator::new(
            store.clone(),
            git.clone(),
            agent.clone(),
            bus.clone(),
        );
        let webhooks = Arc::new(crate::webhooks::WebhookState::new(
            store.clone(),
            agent.clone(),
            desk.clone(),
            "127.0.0.1:7420".into(),
        ));
        let handles = Arc::new(DaemonHandles {
            instance_id: "inst_test".into(),
            desktop_managed: false,
            desktop_build: "test".into(),
            vault,
            platform_host,
            remote: Default::default(),
            coord_client: Arc::new(RwLock::new(None)),
            p2p_engine: Arc::new(RwLock::new(None)),
            ports,
            git,
            ssh,
            agent,
            desk,
            power: Default::default(),
            racing,
            swarm,
            workflows,
            webhooks,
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
