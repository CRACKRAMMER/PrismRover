//! PrismRover headless Rust host daemon (`proverd`).
//!
//! 100% wire-, SQLite-, and upgrade-compatible replacement for the Go daemon,
//! adding the Native Context Engine, Orca-fusion Orchestrator, Verification
//! Gates, Parallel Racing, Session DAG, Repo Memory, and Fail-Closed WebRTC P2P.

mod rpc;
mod upgrade;

use chrono::Utc;
use clap::Parser;
use rand::RngCore;
use rover_agent::{AgentManager, ProfileStore};
use rover_crypto::{atomic, DeviceVault};
use rover_git::{load_daemon_config, EventPublisher, GitManager};
use rover_net::{
    build_advertised_endpoints, discover_routes, resolve_bind_addr, serve_http, serve_pinned_tls,
    CoordClient, EventBus, HostP2pEngine, RpcServer, ServerOptions,
};
use rover_orchestrator::{OrchestratorDesk, RacingOrchestrator};
use rover_platform::Product;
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
    if args.len() == 2 && args[1] == "role-mcp" {
        // Platform 1.4 role MCP stdio helper
        eprintln!("proverd role-mcp ready");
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
    let store_for_pty_create = store.clone();
    let store_for_pty_exit = store.clone();
    let pty = Arc::new(PtyManager::new(
        cfg.pty_buffer_bytes,
        cfg.default_shell.clone(),
        PtyCallbacks {
            on_create: Some(Arc::new(move |sess| {
                let _ = store_for_pty_create.save_pty_session(&sess);
            })),
            on_exit: Some(Arc::new(move |sess, _| {
                let _ = store_for_pty_exit.save_pty_session(&sess);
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
    let profiles = Arc::new(
        ProfileStore::open(Some(&data_dir)).unwrap_or_else(|_| ProfileStore::open(None).unwrap()),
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
    let desk = Arc::new(OrchestratorDesk::load(store.clone()));
    let racing = Arc::new(RacingOrchestrator::new(
        store.clone(),
        git.clone(),
        agent.clone(),
        bus.clone(),
    ));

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

    let instance_id = rand_hex(16);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let handles = Arc::new(DaemonHandles {
        instance_id: instance_id.clone(),
        desktop_managed,
        desktop_build: DESKTOP_BUILD.to_string(),
        git: git.clone(),
        ssh: ssh.clone(),
        agent: agent.clone(),
        desk: desk.clone(),
        racing,
        shutdown_tx: shutdown_tx.clone(),
    });
    register_all_methods(&server, handles);

    // Optional Fail-Closed No-TURN WebRTC P2P signaling loop when coord URL is configured.
    if p2p_enabled {
        let stun_host = url::Url::parse(&cfg.coord.url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        let ice = if !stun_host.is_empty() {
            vec![RTCIceServer {
                urls: vec![format!("stun:{stun_host}:3478")],
                ..Default::default()
            }]
        } else {
            Vec::new()
        };
        let ports_resolver = ports.clone();
        if let Ok(p2p_engine) = HostP2pEngine::new(
            vault.clone(),
            server.clone(),
            pty.clone(),
            ice,
            Some(Arc::new(move |id| ports_resolver.resolve_target(id))),
            None,
        ) {
            let client = CoordClient::new(
                cfg.coord.url.clone(),
                cfg.node_id.clone(),
                vault.clone(),
            );
            let sd = shutdown_rx.clone();
            tokio::spawn(async move {
                let _ = client.run_signaling_loop(p2p_engine, sd).await;
            });
        }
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

    let router = server.router(Some(ports.clone().router()));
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
