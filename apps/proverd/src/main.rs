//! PrismRover headless Rust host daemon (`proverd`).
//!
//! 100% wire-, SQLite-, and upgrade-compatible replacement for the Go daemon,
//! adding the Native Context Engine, Orca-fusion Orchestrator, Verification
//! Gates, Parallel Racing, Session DAG, Repo Memory, and Fail-Closed WebRTC P2P.

mod ecosystem_rpc;
mod provider_watcher;
mod rover_hub;
mod rpc;
#[cfg(test)]
mod rpc_tests;
mod upgrade;

use chrono::Utc;
use clap::Parser;
use rand::RngCore;
use rover_agent::{AgentManager, ProfileStore};
use rover_crypto::{atomic, DeviceVault};
use rover_git::{load_daemon_config, EventPublisher, GitManager};
use rover_net::{
    build_advertised_endpoints, discover_routes, resolve_bind_addr, serve_http, serve_pinned_tls,
    store_peer_authorizer, CoordClient, CoordInviteInfo, EventBus, HostP2pEngine, RpcServer,
    ServerOptions,
};
use rover_orchestrator::{OrchestratorDesk, RacingOrchestrator};
use rover_platform::{Host as PlatformHost, Product};
use rover_protocol::{StoredEvent, PROTOCOL_VERSION};
use rover_pty::{PtyCallbacks, PtyManager};
use rover_ssh::{PortForwardManager, SshManager};
use rover_store::Store;
use rpc::{register_all_methods, DaemonHandles};
use serde_json::Value;
use std::fs::OpenOptions;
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
        run_role_mcp_stdio().await;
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

    let product = match std::env::var("PROVER_PRODUCT_JSON") {
        Ok(raw) if !raw.trim().is_empty() => {
            Product::from_json(&raw).unwrap_or_else(|_| Product::embedded_prism_rover())
        }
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
    if let Err(e) = std::fs::create_dir_all(&data_dir) {
        eprintln!("proverd: create data dir failed: {e}");
        std::process::exit(1);
    }

    // Configure disk shell-env cache and warm up login-shell PATH hydration in the background
    // so GUI-launched macOS/Linux daemons discover Homebrew/nvm/fnm CLIs without slowing startup.
    rover_platform::cli_env::init_cache_dir(&data_dir);
    tokio::task::spawn_blocking(|| {
        let _ = rover_platform::cli_env::hydrated_env_snapshot(false);
    });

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
    let engine_lock = match OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
    {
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

    let net_disc = discover_routes();
    if cli.listen.is_empty() && !cfg.coord.bind_mode.is_empty() && cfg.coord.bind_mode != "local" {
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
    let _ = store.mark_orphan_ptys_exited();

    let bus = Arc::new(EventBus::new(store.clone()));
    let pty_created = bus.clone();
    let pty_exited = bus.clone();
    let store_for_pty_create = store.clone();
    let store_for_pty_exit = store.clone();
    let pty = Arc::new(PtyManager::new(
        cfg.pty_buffer_bytes,
        cfg.default_shell.clone(),
        PtyCallbacks {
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
    let git = Arc::new(GitManager::new(
        store.clone(),
        cfg.clone(),
        product.clone(),
        Some(Arc::new(BusPublisher(bus.clone()))),
    ));
    let profiles = match ProfileStore::open_with_vault(Some(&data_dir), Some(vault.clone()))
        .or_else(|err| {
            eprintln!("proverd: vault-backed profile store failed ({err}); falling back to local profile store");
            ProfileStore::open(Some(&data_dir))
        })
        .or_else(|err| {
            eprintln!("proverd: local profile store failed ({err}); falling back to default profile store");
            ProfileStore::open(None)
        }) {
        Ok(p) => Arc::new(p),
        Err(e) => {
            eprintln!("proverd: open profile store: {e}");
            std::process::exit(1);
        }
    };
    let agent = AgentManager::new(
        store.clone(),
        profiles,
        git.clone(),
        pty.clone(),
        bus.clone(),
        product.clone(),
        cfg.clone(),
    );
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
    let advertised = build_advertised_endpoints(&net_disc, bound_addr.port(), ws_scheme);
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
            dtls_fingerprint: identity.dtls_fingerprint.clone(),
            advertised_endpoints: advertised.clone(),
            p2p_enabled,
        },
    );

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
            Some(Arc::new(move |id| ports_resolver.resolve_target(id))),
            Some(store_peer_authorizer(store.clone())),
        ) {
            let client = Arc::new(CoordClient::new(
                cfg.coord.url.clone(),
                cfg.node_id.clone(),
                vault.clone(),
            ));
            *coord_slot.write().expect("coord lock") = Some(client.clone());
            *p2p_slot.write().expect("p2p lock") = Some(p2p_engine.clone());
            server.set_coord_info(Some(CoordInviteInfo {
                coord_url: cfg.coord.url.clone(),
                device_id: cfg.node_id.clone(),
                stun_endpoints: stun_list,
            }));
            let sd = shutdown_rx.clone();
            tokio::spawn(async move {
                let _ = client.run_signaling_loop(p2p_engine, sd).await;
            });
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

    let handles = Arc::new(DaemonHandles {
        instance_id: instance_id.clone(),
        desktop_managed,
        desktop_build: DESKTOP_BUILD.to_string(),
        vault: vault.clone(),
        platform_host: platform_host.clone(),
        coord_client: coord_slot.clone(),
        p2p_engine: p2p_slot,
        ports: ports.clone(),
        git: git.clone(),
        ssh: ssh.clone(),
        agent: agent.clone(),
        desk: desk.clone(),
        racing,
        workflows: workflows.clone(),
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
    let agent_for_auto_approval = agent.clone();
    server.engine.set_approval_hook(Arc::new(
        move |thread_id: String, action_kind: String, title: String, command: String, desc: String| {
            let ag = agent_for_auto_approval.clone();
            Box::pin(async move {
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

    // 1c. Wire Rover Chief-of-Staff Meta-Tools into the built-in API Agent loop.
    let handles_for_meta = handles;
    let store_for_meta = store.clone();
    agent.set_meta_tool_hook(Arc::new(move |thread_id: String, tool: String, args: serde_json::Value| {
        let h = handles_for_meta.clone();
        let st = store_for_meta.clone();
        Box::pin(async move { rover_hub::execute_rover_meta_tool(&h, &st, &thread_id, &tool, args).await })
    }));

    // 2. Start real-time file watchers (`fs.changed`) for all existing worktrees.
    if let Ok(existing_wts) = git.list_worktrees("") {
        for wt in existing_wts {
            let _ = git.watch_worktree(&wt.id);
        }
    }

    // 3. Start Desk / Cron background scheduler loop (15s tick, graceful shutdown).
    desk.clone()
        .spawn_scheduler_loop(agent.clone(), shutdown_rx.clone());

    // 4. Resume unfinished Durable Workflows + warm up AI Vault FTS5 index asynchronously.
    {
        let wf_recover = workflows.clone();
        tokio::spawn(async move {
            let _ = wf_recover.recover_unfinished_runs().await;
        });
        let vault_idx = agent.vault_indexer.clone();
        tokio::task::spawn_blocking(move || {
            let _ = vault_idx.run_pass(500, false);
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

    let rt_path = cfg.runtime_info_path();
    if let Ok(bytes) = serde_json::to_vec_pretty(&rt_info) {
        let _ = atomic::replace_private(&rt_path, &bytes);
    }

    eprintln!(
        "[proverd] started {} ({}) version={} pid={} ws={}",
        rt_info.node_name, rt_info.node_id, VERSION, rt_info.pid, rt_info.local_ws_url
    );

    let srv_for_ports = server.clone();
    let router = server.router(Some(ports.clone().router_with_auth(Some(Arc::new(
        move |tok| srv_for_ports.verify_remote_bearer(tok),
    )))));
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

    agent.mcp_pool.shutdown_all().await;
    platform_host.close().await;
    git.stop_watchers();
    ports.close_all();
    pty.close_all();
    remove_if_owned(&rt_path, rt_info.pid);
    drop(engine_lock);

    if let Err(e) = serve_res {
        eprintln!("proverd: server exit error: {e}");
        std::process::exit(1);
    }
}

fn remove_if_owned(rt_path: &Path, my_pid: u32) {
    if let Ok(raw) = std::fs::read_to_string(rt_path) {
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

/// Platform 1.4 Role MCP stdio server exposing verified service tools to role-scoped agents.
async fn run_role_mcp_stdio() {
    use rover_agent::{serve_local_mcp_stdio, McpHostBridge};
    use rover_git::default_data_dir;
    use std::future::Future;
    use std::pin::Pin;
    use std::time::Duration;

    let product = match std::env::var("PROVER_PRODUCT_JSON") {
        Ok(raw) if !raw.trim().is_empty() => {
            Product::from_json(&raw).unwrap_or_else(|_| Product::embedded_prism_rover())
        }
        _ => Product::embedded_prism_rover(),
    };
    let data_dir = default_data_dir(&product.product_id)
        .unwrap_or_else(|_| std::env::temp_dir().join("prism-rover"));
    let Ok(host) = PlatformHost::new(product, data_dir) else {
        return;
    };
    let host = Arc::new(host);

    struct RoleMcpBridge {
        host: Arc<PlatformHost>,
    }
    impl McpHostBridge for RoleMcpBridge {
        fn call_tool<'a>(
            &'a self,
            tool_name: &'a str,
            arguments: Value,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
            let host = self.host.clone();
            let name = tool_name.to_string();
            Box::pin(async move {
                let (svc_id, method) = name.split_once('.').unwrap_or((name.as_str(), "call"));
                let svc = host
                    .product()
                    .services
                    .iter()
                    .find(|s| s.id == svc_id)
                    .cloned()
                    .ok_or_else(|| format!("service {svc_id} not registered in role manifest"))?;
                let scope = rover_platform::Scope {
                    workspace: std::env::var("PRISM_ROVER_WORKTREE_ID").unwrap_or_default(),
                    thread: std::env::var("PRISM_ROVER_THREAD_ID").unwrap_or_default(),
                    root: std::env::current_dir()
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    context: None,
                };
                let map = arguments.as_object().cloned().unwrap_or_default();
                host.invoke_service(&scope, &svc, method, &map, Duration::from_secs(30))
                    .await
                    .map_err(|e| e.to_string())
            })
        }
    }

    let bridge = RoleMcpBridge { host: host.clone() };
    let _ = serve_local_mcp_stdio(tokio::io::stdin(), tokio::io::stdout(), &bridge).await;
    host.close().await;
}
