//! PrismRover headless Rust host daemon (`proverd`).
//!
//! 100% wire-, SQLite-, and upgrade-compatible replacement for the Go daemon,
//! adding the Native Context Engine, Orca-fusion Orchestrator, Verification
//! Gates, Parallel Racing, Session DAG, Repo Memory, and Fail-Closed WebRTC P2P.

mod power;
mod remote;
mod chart_rpc;
mod continuity_rpc;
mod delivery_rpc;
mod extension_rpc;
mod plugin_rpc;
mod port_rpc;
mod delegation_rpc;
mod ecosystem_rpc;
mod hub_rpc;
mod provider_watcher;
mod rover_hub;
mod global_memory;
mod repo_memory;
mod rpc;
#[cfg(test)]
mod rpc_tests;
mod swarm_rpc;
mod upgrade;
mod webhooks;

use chrono::Utc;
use clap::Parser;
use rand::RngCore;
use rover_agent::{AgentManager, ProfileStore};
use rover_crypto::{atomic, DeviceVault};
use rover_git::{load_daemon_config, EventPublisher, GitManager};
use rover_net::{
    discover_routes, resolve_bind_addr, serve_http, serve_pinned_tls,
    store_peer_authorizer, CoordClient, CoordInviteInfo, EventBus, HostP2pEngine, RpcServer,
    ServerOptions,
};
use rover_orchestrator::{OrchestratorDesk, RacingOrchestrator, SwarmCoordinator};
use rover_platform::{Host as PlatformHost, Product};
use rover_protocol::{StoredEvent, PROTOCOL_VERSION};
use rover_pty::{PtyCallbacks, PtyManager};
use rover_ssh::{PortForwardManager, SshManager};
use rover_store::Store;
use rpc::{register_all_methods, DaemonHandles};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::watch;
use upgrade::{wait_for_upgrade, RuntimeInfo};
use webrtc::ice_transport::ice_server::RTCIceServer;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const COMMIT: &str = match option_env!("PROVER_COMMIT") {
    Some(c) => c,
    None => "rust-v2",
};
const DESKTOP_BUILD: &str = match option_env!("ROVER_BUILD") {
    Some(b) => b,
    None => "1",
};

#[derive(Debug, Parser)]
#[command(name = "proverd", about = "PrismRover headless host daemon (Rust v2)")]
struct Cli {
    #[arg(long, default_value = "")]
    listen: String,
    #[arg(long, default_value = "")]
    bind: String,
    #[arg(long)]
    tls: bool,
    #[arg(long, default_value = "")]
    coord: String,
    #[arg(long)]
    direct_only: bool,
    #[arg(long, default_value = "")]
    pairing_token: String,
    #[arg(long, default_value = "")]
    config_dir: String,
    #[arg(long, default_value = "")]
    data_dir: String,
    #[arg(long, default_value = "")]
    token: String,
    #[arg(long)]
    no_auth: bool,
    #[arg(long, default_value = "")]
    desktop_upgrade_from: String,
    /// Issue an SSH pairing request over stdin. Never read or export the owner's token over SSH.
    #[arg(long, hide = true)]
    ssh_request: bool,
    /// Local runtime status and graceful, instance-checked shutdown for an SSH owner.
    #[arg(long,hide=true,conflicts_with="ssh_request")]
    ssh_service: Option<String>,
    #[arg(long)]
    version: bool,
}

struct BusPublisher(Arc<EventBus>);
impl EventPublisher for BusPublisher {
    fn publish_durable(&self, stream: &str, method: &str, payload: Value) -> Option<StoredEvent> {
        self.0.publish_durable_value(stream, method, payload)
    }
    fn publish_ephemeral(&self, method: &str, payload: Value) {
        self.0.publish_ephemeral(method, &payload);
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() >= 2 && args[1] == "role-mcp" {
        let _ = rover_agent::serve_local_mcp_stdio(tokio::io::stdin(), tokio::io::stdout(), &rover_agent::local_rpc::RoleBridge).await;
        return;
    }

    let cli = Cli::parse();
    if cli.version {
        println!(
            "proverd {VERSION} (commit {COMMIT}, protocol {PROTOCOL_VERSION}, rust, {}/{})",
            std::env::consts::OS,
            normalize_arch(std::env::consts::ARCH)
        );
        return;
    }

    // Native service declarations and hashes must come from the trusted build.
    // A shell, desktop launcher or project must never replace them at runtime.
    let product = match option_env!("PROVER_PRODUCT_JSON") {
        Some(raw) if !raw.trim().is_empty() => Product::from_json(raw).unwrap_or_else(|_| {
            eprintln!("proverd: invalid embedded product");
            std::process::exit(1);
        }),
        _ => Product::embedded_prism_rover(),
    };

    let desktop_managed = std::env::var("PRISM_ROVER_DESKTOP_LAUNCH").as_deref() == Ok("1");
    // Strip launch sentinel so child shells / agents do not inherit it.
    std::env::remove_var("PRISM_ROVER_DESKTOP_LAUNCH");

    let cfg_dir_opt = (!cli.config_dir.is_empty()).then(|| PathBuf::from(&cli.config_dir));
    let mut cfg = match load_daemon_config(cfg_dir_opt.as_deref(), &product.product_id) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("proverd: load config failed: {e}");
            std::process::exit(1);
        }
    };

    if !cli.data_dir.is_empty() {
        cfg.data_dir = cli.data_dir.clone();
    }
    if let Some(action)=cli.ssh_service {
        match remote::ssh_service(&cfg.data_dir,&action).await {
            Ok(status)=>println!("{status}"),
            Err(code)=>std::process::exit(code),
        }
        return;
    }
    if cli.ssh_request {
        match remote::ssh_request(&cfg.data_dir).await {
            Ok(receipt) => println!("{receipt}"),
            Err(status) => std::process::exit(status),
        }
        return;
    }
    if !cli.listen.is_empty() {
        cfg.listen_addr = cli.listen.clone();
    }
    if cli.no_auth {
        cfg.auth_disabled = true;
    }
    if !cli.token.is_empty() {
        cfg.auth_token = cli.token.clone();
        if !cli.no_auth {
            cfg.auth_disabled = false;
        }
    }
    if !cli.coord.is_empty() {
        cfg.coord.url = cli.coord.clone();
    }
    if cli.direct_only {
        cfg.coord.direct_only = true;
    }
    if !cli.bind.is_empty() {
        cfg.coord.bind_mode = cli.bind.clone();
    }
    if cli.tls {
        cfg.coord.enable_tls = true;
    }

    if !product.features.remote_access {
        cfg.listen_addr = "127.0.0.1:0".to_string();
        cfg.coord.bind_mode = "local".to_string();
        cfg.coord.direct_only = true;
        cfg.coord.url.clear();
    }
    if desktop_managed {
        cfg.listen_addr = "127.0.0.1:0".to_string();
        cfg.coord.bind_mode = "local".to_string();
        cfg.coord.direct_only = true;
        cfg.coord.enable_tls = false;
        cfg.auth_disabled = false;
        cfg.auth_token = rand_hex(32);
    }

    let data_dir = PathBuf::from(&cfg.data_dir);
    if let Err(e) = atomic::prepare_private_dir(&data_dir) {
        eprintln!("proverd: create data dir failed: {e}");
        std::process::exit(1);
    }

    if !cli.desktop_upgrade_from.is_empty() {
        match wait_for_upgrade(
            &data_dir,
            &cfg.node_id,
            desktop_managed,
            DESKTOP_BUILD,
            &cli.desktop_upgrade_from,
        )
        .await
        {
            Ok(true) => {}
            Ok(false) => return,
            Err(e) => {
                eprintln!("proverd: upgrade deferred: {e}");
                std::process::exit(1);
            }
        }
    }

    // Hold exclusive engine.lock for the daemon's entire lifetime.
    let lock_path = data_dir.join("engine.lock");
    let engine_lock = match atomic::open_private_lock(&lock_path) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("proverd: open engine.lock: {e}");
            std::process::exit(1);
        }
    };
    if engine_lock.try_lock().is_err() {
        eprintln!("proverd: data directory {} is already in use", data_dir.display());
        std::process::exit(1);
    }

    // Never start work on an endpoint the shell cannot safely rediscover.
    let rt_path = cfg.runtime_info_path();
    if let Err(e) = atomic::private_entry_exists(&rt_path) {
        eprintln!("proverd: invalid runtime descriptor: {e}");
        std::process::exit(1);
    }

    // Configure disk shell-env cache and warm up login-shell PATH hydration in the background
    // so GUI-launched macOS/Linux daemons discover Homebrew/nvm/fnm CLIs without slowing startup.
    rover_platform::cli_env::init_cache_dir(&data_dir);
    tokio::task::spawn_blocking(|| {
        let _ = rover_platform::cli_env::hydrated_env_snapshot(false);
    });

    let resolve_mode = cli.listen.is_empty() && !cfg.coord.bind_mode.is_empty() && cfg.coord.bind_mode != "local";
    let net_disc = if resolve_mode || cfg.coord.enable_tls && !cfg.listen_addr
        .parse::<std::net::SocketAddr>().is_ok_and(|addr| addr.ip().is_loopback()) {
        discover_routes()
    } else { Default::default() };
    if resolve_mode {
        let port = cfg
            .listen_addr
            .rsplit(':')
            .next()
            .and_then(|p| p.parse::<u16>().ok())
            .unwrap_or(7420);
        match resolve_bind_addr(&cfg.coord.bind_mode, port, &net_disc) {
            Ok(addr) => cfg.listen_addr = addr,
            Err(e) => {
                eprintln!("proverd: {e}");
                std::process::exit(1);
            }
        }
    }

    let vault = match DeviceVault::open_host(data_dir.clone(), cfg.node_name.clone()) {
        Ok(v) => Arc::new(v),
        Err(e) => {
            eprintln!("proverd: load host identity: {e}");
            std::process::exit(1);
        }
    };
    let identity = match vault.identity_summary() {
        Ok(id) => id,
        Err(e) => {
            eprintln!("proverd: identity summary: {e}");
            std::process::exit(1);
        }
    };

    let store = match Store::open(cfg.db_path()) {
        Ok(s) => Arc::new(s),
        Err(e) => {
            eprintln!("proverd: open sqlite store: {e}");
            std::process::exit(1);
        }
    };
    if let Err(err) = store.mark_orphan_ptys_exited() {
        eprintln!("proverd: could not recover runtime state: {err}");
        std::process::exit(1);
    }

    let bus = Arc::new(EventBus::new(store.clone()));
    let git = Arc::new(GitManager::new(
        store.clone(),
        cfg.clone(),
        product.clone(),
        Some(Arc::new(BusPublisher(bus.clone()))),
    ));
    let terminal_git = git.clone();
    let pty_created = bus.clone();
    let pty_exited = bus.clone();
    let store_for_pty_create = store.clone();
    let store_for_pty_exit = store.clone();
    let pty = Arc::new(PtyManager::new(
        cfg.pty_buffer_bytes,
        cfg.default_shell.clone(),
        PtyCallbacks {
            reserve_directory: Some(Arc::new(move |cwd| {
                let lease=terminal_git.try_terminal_activity(cwd)
                    .map_err(|err|rover_pty::PtyError::Io(err.to_string()))?;
                Ok(Box::new(lease))
            })),
            on_create: Some(Arc::new(move |sess| {
                let _ = store_for_pty_create.save_pty_session(&sess);
                pty_created.publish_ephemeral(
                    rover_protocol::EVENT_PTY_CHANGED,
                    &serde_json::json!({"session":sess}),
                );
            })),
            on_exit: Some(Arc::new(move |sess, _| {
                let _ = store_for_pty_exit.save_pty_session(&sess);
                pty_exited.publish_ephemeral(
                    rover_protocol::EVENT_PTY_CHANGED,
                    &serde_json::json!({"session":sess}),
                );
            })),
        },
    ));

    let ports = Arc::new(PortForwardManager::new());
    let ssh = Arc::new(SshManager::new(store.clone(), pty.clone(), ports.clone(), None));
    let profiles = Arc::new(
        ProfileStore::open_with_vault(Some(&data_dir), Some(vault.clone()))
            .unwrap_or_else(|_| {
                eprintln!("proverd: API settings locked. Check the host keyring and profile metadata.");
                ProfileStore::locked()
            }),
    );
    let agent = AgentManager::new(
        store.clone(),
        profiles,
        git.clone(),
        pty.clone(),
        bus.clone(),
        product.clone(),
        cfg.clone(),
    );
    let resolved_cfg_dir = cfg_dir_opt
        .clone()
        .or_else(|| rover_git::config_dir(&product.product_id).ok());
    agent.set_config_dir(resolved_cfg_dir);
    // Warm up disk provider status cache and start host CLI/config watcher.
    {
        let agent_warm = agent.clone();
        tokio::task::spawn_blocking(move || {
            let _ = agent_warm.refresh_disk_status_cache(false);
        });
    }
    provider_watcher::spawn_provider_watcher(&data_dir, agent.clone());
    let desk = Arc::new(OrchestratorDesk::load(store.clone()));
    let racing = Arc::new(RacingOrchestrator::new(
        store.clone(),
        git.clone(),
        agent.clone(),
        bus.clone(),
    ));
    let workflows =
        ecosystem_rpc::build_durable_workflow_engine(store.clone(), git.clone(), agent.clone());

    let listener = match TcpListener::bind(&cfg.listen_addr).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("proverd: bind {} failed: {e}", cfg.listen_addr);
            std::process::exit(1);
        }
    };
    let bound_addr = listener.local_addr().expect("bound addr");
    let listen_str = bound_addr.to_string();
    let http_scheme = if cfg.coord.enable_tls { "https" } else { "http" };
    let ws_scheme = if cfg.coord.enable_tls { "wss" } else { "ws" };
    if !bound_addr.ip().is_loopback() && (!cfg.coord.enable_tls || cfg.auth_disabled) {
        eprintln!("proverd: public listeners require authenticated TLS");
        std::process::exit(1);
    }
    let advertised = rover_net::netroute::listener_endpoints(&net_disc, bound_addr).await;
    let p2p_enabled = !cfg.coord.direct_only && !cfg.coord.url.is_empty();

    let server = RpcServer::new(
        store.clone(),
        pty.clone(),
        bus.clone(),
        product.clone(),
        ServerOptions {
            node_id: cfg.node_id.clone(),
            node_name: cfg.node_name.clone(),
            version: VERSION.to_string(),
            commit: COMMIT.to_string(),
            mode: if p2p_enabled { "p2p".into() } else { "local".into() },
            listen_addr: listen_str.clone(),
            auth_token: cfg.auth_token.clone(),
            auth_disabled: cfg.auth_disabled,
            tls: cfg.coord.enable_tls,
            dtls_fingerprint: identity.dtls_fingerprint.clone(),
            advertised_endpoints: advertised.clone(),
            p2p_enabled,
        },
    );

    if desktop_managed { server.set_remote_enabled(false); }
    let platform_host = Arc::new(
        PlatformHost::new(product.clone(), data_dir.clone())
            .expect("initialize Platform 1.4 host"),
    );

    let instance_id = rand_hex(16);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let coord_slot: Arc<std::sync::RwLock<Option<Arc<CoordClient>>>> =
        Arc::new(std::sync::RwLock::new(None));
    let p2p_slot: Arc<std::sync::RwLock<Option<Arc<HostP2pEngine>>>> =
        Arc::new(std::sync::RwLock::new(None));

    let mut remote_session = remote::RemoteSession::default();
    // Optional Fail-Closed No-TURN WebRTC P2P signaling loop when coord URL is configured.
    if p2p_enabled {
        let stun_host = url::Url::parse(&cfg.coord.url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        let stun_list = if !stun_host.is_empty() {
            vec![format!("stun:{stun_host}:3478")]
        } else {
            Vec::new()
        };
        let ice: Vec<RTCIceServer> = stun_list
            .iter()
            .map(|u| RTCIceServer {
                urls: vec![u.clone()],
                ..Default::default()
            })
            .collect();
        let ports_resolver = ports.clone();
        if let Ok(p2p_engine) = HostP2pEngine::new(
            vault.clone(),
            server.clone(),
            pty.clone(),
            ice,
            Some(Arc::new(move |id| ports_resolver.resolve_paired(id))),
            Some(store_peer_authorizer(store.clone())),
        ) {
            let client = Arc::new(CoordClient::new(
                cfg.coord.url.clone(),
                cfg.node_id.clone(),
                vault.clone(),
            ).unwrap_or_else(|reason| {
                eprintln!("proverd: {reason}");
                std::process::exit(1);
            }));
            *coord_slot.write().expect("coord lock") = Some(client.clone());
            *p2p_slot.write().expect("p2p lock") = Some(p2p_engine.clone());
            server.set_coord_info(Some(CoordInviteInfo {
                coord_url: cfg.coord.url.clone(),
                device_id: cfg.node_id.clone(),
                stun_endpoints: stun_list,
            }));
            let sd = shutdown_rx.clone();
            remote_session.signal = Some(tokio::spawn(async move {
                let _ = client.run_signaling_loop(p2p_engine, sd).await;
            }));
        }
    }

    let p2p_for_revoke = p2p_slot.clone();
    let store_for_revoke = store.clone();
    server.set_device_changed_hook(Arc::new(move |device_id: &str| {
        let should_drop = device_id.is_empty()
            || !store_for_revoke
                .devices()
                .ok()
                .and_then(|list| list.into_iter().find(|d| d.id == device_id))
                .is_some_and(|d| matches!(d.access.as_str(), "view" | "control"));
        if should_drop {
            if let Some(eng) = p2p_for_revoke.read().expect("p2p lock").clone() {
                let id = device_id.to_string();
                tokio::spawn(async move {
                    eng.disconnect_device(&id).await;
                });
            }
        }
    }));

    let swarm = SwarmCoordinator::new(
        store.clone(),
        git.clone(),
        agent.clone(),
        bus.clone(),
    );
    let webhooks = Arc::new(webhooks::WebhookState::new(
        store.clone(),
        agent.clone(),
        desk.clone(),
        listen_str.clone(),
    ));
    let handles = Arc::new(DaemonHandles {
        instance_id: instance_id.clone(),
        desktop_managed,
        desktop_build: DESKTOP_BUILD.to_string(),
        vault: vault.clone(),
        platform_host: platform_host.clone(),
        remote: tokio::sync::Mutex::new(remote_session),
        coord_client: coord_slot.clone(),
        p2p_engine: p2p_slot,
        ports: ports.clone(),
        git: git.clone(),
        ssh: ssh.clone(),
        agent: agent.clone(),
        desk: desk.clone(),
        power: Default::default(),
        racing,
        swarm,
        workflows: workflows.clone(),
        webhooks: webhooks.clone(),
        shutdown_tx: shutdown_tx.clone(),
        shutdown_rx: shutdown_rx.clone(),
    });
    register_all_methods(&server, handles.clone());

    // Phase S3 Background Daemons:
    // 1. Wire Android zero-content blind wakeup push when permissions/questions/quota pause a thread.
    let coord_for_push = coord_slot.clone();
    agent.set_blind_push_hook(Arc::new(move |event_type: String| {
        if let Some(client) = coord_for_push.read().expect("coord lock").clone() {
            tokio::spawn(async move {
                let _ = client.send_blind_notify(&event_type).await;
            });
        }
    }));

    // 1b. Wire Browser Use & on-demand Computer Use tools + unified approval dock.
    server
        .engine
        .set_computer_use_enabled(cfg.policy.computer_use_enabled);
    let agent_for_auto_approval = Arc::downgrade(&agent);
    server.engine.set_approval_hook(Arc::new(
        move |thread_id: String, action_kind: String, title: String, command: String, desc: String| {
            let ag = agent_for_auto_approval.clone();
            Box::pin(async move {
                let Some(ag)=ag.upgrade() else{return (false,"session unavailable".into())};
                ag.request_external_approval(&thread_id, &action_kind, &title, &command, "", &desc)
                    .await
            })
        },
    ));
    let engine_for_agent = server.engine.clone();
    agent.set_automation_tool_hook(Arc::new(move |thread_id: String, tool: String, args: serde_json::Value| {
        let eng = engine_for_agent.clone();
        Box::pin(async move { eng.run_agent_tool(&thread_id, &tool, args).await })
    }));
    let recipients=Arc::downgrade(&agent);
    server.engine.set_subject_lookup(Arc::new(move |thread|recipients.upgrade()?.automation_subject(thread)));
    let engine_for_browser_ctx=server.engine.clone();
    agent.set_browser_context_hook(Arc::new(move |thread,source_id|{
        let snap=engine_for_browser_ctx.resolve_reference(thread,source_id)?;
        Some(format!("{}\n{}\n{}",snap.title,snap.url,snap.text_excerpt).trim().to_string())
    }));

    // 1c. Wire Rover Chief-of-Staff Meta-Tools into the built-in API Agent loop.
    let handles_for_meta = Arc::downgrade(&handles);
    let server_for_meta = Arc::downgrade(&server);
    agent.set_meta_tool_hook(Arc::new(move |thread_id: String, tool: String, args: serde_json::Value| {
        let h = handles_for_meta.clone();
        let server = server_for_meta.clone();
        Box::pin(async move {
            let h = h.upgrade().ok_or_else(||"host unavailable".to_string())?;
            let server = server.upgrade().ok_or_else(||"host unavailable".to_string())?;
            if swarm_rpc::is_swarm_tool(&tool) {
                swarm_rpc::execute_swarm_tool_string(&h, &thread_id, &tool, args).await
            } else if delegation_rpc::is_delegation_tool(&tool) {
                delegation_rpc::execute_delegation_tool_string(&h, &thread_id, &tool, args).await
            } else if hub_rpc::is_hub_agent_tool(&tool) {
                hub_rpc::execute_hub_agent_tool_string(&h, &thread_id, &tool, args).await
            } else {
                rover_hub::execute_rover_meta_tool(&h, &server, &thread_id, &tool, args).await
            }
        })
    }));

    // 2. Start real-time file watchers (`fs.changed`) for all existing worktrees.
    if let Ok(existing_wts) = git.list_worktrees("") {
        for wt in existing_wts {
            let _ = git.watch_worktree(&wt.id);
        }
    }

    // 3. Start Desk / Cron background scheduler loop (15s tick, graceful shutdown).
    let power_task = tokio::spawn(power::monitor(handles.clone(), Arc::downgrade(&server)));
    let scheduler=Arc::downgrade(&server);
    desk.clone().spawn_scheduler_loop(agent.clone(),shutdown_rx.clone(),
        ecosystem_rpc::schedule_hook(&handles,scheduler.clone()),
        move ||scheduler.upgrade().and_then(|srv|srv.admit()));

    let pool = agent.mcp_pool.clone();
    let mut pool_shutdown = shutdown_rx.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(60)) => {
                    pool.evict_idle(std::time::Duration::from_secs(15 * 60)).await;
                }
                _ = pool_shutdown.changed() => break,
            }
        }
    });

    // 4. Resume unfinished Durable Workflows + warm up AI Vault FTS5 index asynchronously
    //    + periodically prune old event rows to bound SQLite growth.
    {
        let wf_recover = workflows.clone();
        let waiting = workflows.clone();
        let wf_bus = agent.bus.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            tick.tick().await;
            loop {
                tick.tick().await;
                if let Ok(views) = waiting.expire_decisions() {
                    for view in views {
                        if let Ok(value) = serde_json::to_value(view) {
                            wf_bus.publish_ephemeral(rover_protocol::EVENT_WORKFLOW_UPDATED, &value);
                        }
                    }
                }
            }
        });
        tokio::spawn(async move {
            let _ = wf_recover.recover_unfinished_runs().await;
        });
        let vault_idx = agent.vault_indexer.clone();
        tokio::task::spawn_blocking(move || {
            let _ = vault_idx.run_pass(500, false);
        });
        let prune_store = store.clone();
        let mut prune_sd = shutdown_rx.clone();
        tokio::spawn(async move {
            loop {
                let st = prune_store.clone();
                let _ = tokio::task::spawn_blocking(move || st.prune_old_events(50_000, 30)).await;
                tokio::select! {
                    _ = tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)) => {}
                    _ = prune_sd.changed() => break,
                }
            }
        });
    }

    let rt_info = RuntimeInfo {
        desktop_build: if desktop_managed {
            DESKTOP_BUILD.to_string()
        } else {
            String::new()
        },
        desktop_managed,
        instance_id,
        node_id: cfg.node_id.clone(),
        node_name: cfg.node_name.clone(),
        pid: std::process::id(),
        listen_addr: listen_str.clone(),
        local_http_url: format!("{http_scheme}://{listen_str}"),
        local_ws_url: format!("{ws_scheme}://{listen_str}/ws"),
        dtls_fingerprint: identity.dtls_fingerprint,
        advertised_endpoints: advertised,
        coord_url: cfg.coord.url.clone(),
        coord_device_id: String::new(),
        direct_only: cfg.coord.direct_only,
        auth_token: if cfg.auth_disabled {
            String::new()
        } else {
            cfg.auth_token.clone()
        },
        auth_disabled: cfg.auth_disabled,
        started_at: Utc::now().to_rfc3339(),
    };

    let publish = serde_json::to_vec_pretty(&rt_info)
        .map_err(std::io::Error::other)
        .and_then(|bytes| atomic::replace_private(&rt_path, &bytes));
    if let Err(e) = publish {
        eprintln!("proverd: unable to publish local runtime descriptor: {e}");
        std::process::exit(1);
    }

    eprintln!(
        "[proverd] started {} ({}) version={} pid={} ws={}",
        rt_info.node_name, rt_info.node_id, VERSION, rt_info.pid, rt_info.local_ws_url
    );

    let srv_for_ports = server.clone();
    let hook_host=Arc::downgrade(&server);
    let hooks=webhooks::router(webhooks.clone()).layer(axum::middleware::from_fn(
        move |req:axum::extract::Request,next:axum::middleware::Next|{
            let lease=hook_host.upgrade().and_then(|s|s.admit());
            async move {
                let Some(_lease)=lease else {
                    use axum::response::IntoResponse;
                    return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
                };
                next.run(req).await
            }
        }));
    let extra_router = ports
        .clone()
        .router_with_auth(Some(Arc::new(move |tok| {
            srv_for_ports.verify_owner_bearer(tok)
        })))
        .merge(hooks);
    let router = server.router(Some(extra_router));
    let sd_sig = shutdown_tx.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        let _ = sd_sig.send(true);
    });
    #[cfg(unix)]
    {
        let sd_term = shutdown_tx.clone();
        tokio::spawn(async move {
            if let Ok(mut sig) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                sig.recv().await;
                let _ = sd_term.send(true);
            }
        });
    }

    let serve_res = if cfg.coord.enable_tls {
        match vault.server_tls_config() {
            Ok(tls_cfg) => serve_pinned_tls(listener, tls_cfg, router, shutdown_rx).await,
            Err(e) => {
                eprintln!("proverd: tls config error: {e}");
                std::process::exit(1);
            }
        }
    } else {
        serve_http(listener, router, shutdown_rx).await
    };

    let _ = shutdown_tx.send(true);
    let _ = power_task.await;
    server.engine.force_stop().await;
    agent.mcp_pool.shutdown_all().await;
    platform_host.close().await;
    git.stop_watchers();
    ports.close_all();
    pty.close_all();
    remove_if_owned(&rt_path, rt_info.pid);
    // After descriptor removal a new build may take ownership. On Unix,
    // a concurrent fork can still hold a duplicate until the child execs.
    if let Err(error) = engine_lock.unlock() {
        eprintln!("proverd: could not release engine lock: {error}");
    }
    drop(engine_lock);

    if let Err(e) = serve_res {
        eprintln!("proverd: server exit error: {e}");
        std::process::exit(1);
    }
}

fn remove_if_owned(rt_path: &Path, my_pid: u32) {
    if let Ok(raw) = atomic::read_runtime(rt_path) {
        if let Ok(rt) = serde_json::from_str::<RuntimeInfo>(&raw) {
            if rt.pid == my_pid {
                let _ = std::fs::remove_file(rt_path);
            }
        }
    }
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn normalize_arch(raw: &str) -> &'static str {
    match raw {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => "unknown",
    }
}
