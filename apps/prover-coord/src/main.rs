//! PrismRover zero-log control-plane coordination node (`prover-coord`).
//!
//! 100% wire-, SQLite-, CLI-, and config-compatible Rust replacement for Go
//! `cmd/prover-coord`: HTTP/WSS Trickle ICE signaling, RFC 5389 Binding-only
//! direct UDP STUN, Citadel/OIDC authentication, zero-content blind push,
//! and local `0600` Unix Domain Socket VPS administration.

use clap::{Parser, Subcommand};
use rover_coord_core::unix_admin::send_unix_admin_command;
use rover_coord_core::{
    AdminCommand, AuthProvider, BlindPushConfig, CitadelConfig, CitadelProvider, CoordServer,
    CoordServerConfig, CoordStore, HotReloadableConfig, OidcConfig, OidcProvider, StunServer,
};
use serde::Deserialize;
use std::path::Path;
use std::sync::Arc;
use tokio::net::TcpListener;

const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct FileConfig {
    listen_addr: String,
    stun_listen_addr: String,
    disable_stun: bool,
    unix_socket_path: String,
    db_path: String,
    signaling_url: String,
    public_stun_addr: String,
    allowed_origins: Vec<String>,
    trusted_proxies: Vec<String>,
    auth_mode: String,
    citadel: CitadelFileConfig,
    oidc: OidcFileConfig,
    blind_push: BlindPushConfig,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct CitadelFileConfig {
    app_id: String,
    app_name: String,
    public_url: String,
    internal_url: String,
    internal_secret: String,
    header_hmac_secret: String,
    coord_public_url: String,
    coord_upstream_url: String,
    oauth_redirect_uris: Vec<String>,
    auto_register: bool,
    allow_forward_auth: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct OidcFileConfig {
    issuer_url: String,
    client_id: String,
    audience: String,
    admin_role: String,
}

impl Default for CitadelFileConfig {
    fn default() -> Self {
        Self {
            app_id: "prismrover".into(),
            app_name: "PrismRover".into(),
            public_url: String::new(),
            internal_url: String::new(),
            internal_secret: String::new(),
            header_hmac_secret: String::new(),
            coord_public_url: String::new(),
            coord_upstream_url: "http://127.0.0.1:8092".into(),
            oauth_redirect_uris: Vec::new(),
            auto_register: true,
            allow_forward_auth: true,
        }
    }
}

impl Default for FileConfig {
    fn default() -> Self {
        Self {
            listen_addr: "127.0.0.1:8092".into(),
            stun_listen_addr: "0.0.0.0:3478".into(),
            disable_stun: false,
            unix_socket_path: "/run/prism-rover/prover-coord.sock".into(),
            db_path: "/var/lib/prism-rover-coord/coord.db".into(),
            signaling_url: String::new(),
            public_stun_addr: String::new(),
            allowed_origins: Vec::new(),
            trusted_proxies: vec!["127.0.0.1".into(), "::1".into()],
            auth_mode: "citadel".into(),
            citadel: CitadelFileConfig::default(),
            oidc: OidcFileConfig::default(),
            blind_push: BlindPushConfig::default(),
        }
    }
}

fn load_config(path: &str) -> Result<FileConfig, String> {
    let mut cfg = FileConfig::default();
    if !path.is_empty() && Path::new(path).exists() {
        let raw = std::fs::read_to_string(path).map_err(|e| format!("read config {path}: {e}"))?;
        cfg = serde_yaml_ng::from_str(&raw).map_err(|e| format!("parse config {path}: {e}"))?;
    }
    override_env(&mut cfg.listen_addr, "PROVER_COORD_LISTEN");
    override_env(&mut cfg.stun_listen_addr, "PROVER_COORD_STUN_LISTEN");
    override_env(&mut cfg.unix_socket_path, "PROVER_COORD_UNIX_SOCKET");
    override_env(&mut cfg.db_path, "PROVER_COORD_DB_PATH");
    override_env(&mut cfg.signaling_url, "PROVER_COORD_SIGNALING_URL");
    override_env(&mut cfg.public_stun_addr, "PROVER_COORD_PUBLIC_STUN");
    override_env(&mut cfg.auth_mode, "PROVER_COORD_AUTH_MODE");
    override_env(&mut cfg.blind_push.webhook_url, "PROVER_COORD_BLIND_PUSH_URL");
    override_env(&mut cfg.blind_push.auth_header, "PROVER_COORD_BLIND_PUSH_AUTH");

    override_env(&mut cfg.citadel.public_url, "CITADEL_PUBLIC_URL");
    override_env(&mut cfg.citadel.public_url, "CITADEL_BASE_URL");
    override_env(&mut cfg.citadel.internal_url, "CITADEL_INTERNAL_URL");
    override_env(&mut cfg.citadel.internal_secret, "CITADEL_INTERNAL_SECRET");
    override_env(&mut cfg.citadel.app_id, "CITADEL_APP_ID");
    override_env(&mut cfg.citadel.app_name, "CITADEL_APP_NAME");
    override_env(&mut cfg.citadel.coord_public_url, "CITADEL_APP_URL");
    override_env(&mut cfg.citadel.coord_public_url, "PROVER_COORD_PUBLIC_URL");
    override_env(&mut cfg.citadel.header_hmac_secret, "CITADEL_HEADER_HMAC_SECRET");
    override_env(&mut cfg.citadel.header_hmac_secret, "CITADEL_HMAC_SECRET");

    override_env(&mut cfg.oidc.issuer_url, "OIDC_ISSUER_URL");
    override_env(&mut cfg.oidc.issuer_url, "OIDC_ISSUER");
    override_env(&mut cfg.oidc.client_id, "OIDC_CLIENT_ID");
    override_env(&mut cfg.oidc.audience, "OIDC_AUDIENCE");
    override_env(&mut cfg.oidc.admin_role, "OIDC_ADMIN_ROLE");
    Ok(cfg)
}

fn override_env(dst: &mut String, key: &str) {
    if let Ok(v) = std::env::var(key) {
        let t = v.trim();
        if !t.is_empty() {
            *dst = t.to_string();
        }
    }
}

#[derive(Parser)]
#[command(
    name = "prover-coord",
    about = "PrismRover zero-log control-plane coordination node (STUN + WSS signaling + Citadel auth)"
)]
struct Cli {
    #[arg(long, global = true, default_value = "")]
    socket: String,
    #[arg(long, global = true, default_value = "")]
    config: String,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the zero-log prover-coord server (HTTP/WSS + direct UDP STUN + Unix Admin Socket)
    Serve,
    /// Query running prover-coord status via local Unix socket
    Status,
    /// Manage bound devices via local Unix socket
    Device {
        #[command(subcommand)]
        action: DeviceCmd,
    },
    /// Manage single-use pairing tokens via local Unix socket
    Token {
        #[command(subcommand)]
        action: TokenCmd,
    },
    /// Signal running prover-coord to reload configuration
    Reload,
    /// Print prover-coord version
    Version,
}

#[derive(Subcommand)]
enum DeviceCmd {
    List {
        #[arg(long, default_value = "")]
        owner: String,
    },
    Revoke {
        device_id: String,
    },
}

#[derive(Subcommand)]
enum TokenCmd {
    Create {
        #[arg(long)]
        owner: String,
        #[arg(long, default_value = "host")]
        role: String,
        #[arg(long, default_value_t = 300)]
        ttl: i64,
    },
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let socket_path = if !cli.socket.is_empty() {
        cli.socket.clone()
    } else {
        std::env::var("PROVER_COORD_UNIX_SOCKET")
            .unwrap_or_else(|_| "/run/prism-rover/prover-coord.sock".into())
    };
    let config_path = if !cli.config.is_empty() {
        cli.config.clone()
    } else {
        std::env::var("PROVER_COORD_CONFIG")
            .unwrap_or_else(|_| "/etc/prism-rover/prover-coord.yaml".into())
    };

    let res = match cli.cmd {
        Cmd::Version => {
            println!("{VERSION}");
            Ok(())
        }
        Cmd::Serve => run_serve(&config_path, &cli.socket).await,
        Cmd::Status => {
            run_unix_cmd(
                &socket_path,
                AdminCommand {
                    action: "status".into(),
                    device_id: String::new(),
                    owner_sub: String::new(),
                    role: String::new(),
                    ttl_seconds: 0,
                },
            )
            .await
        }
        Cmd::Device { action } => match action {
            DeviceCmd::List { owner } => {
                run_unix_cmd(
                    &socket_path,
                    AdminCommand {
                        action: "device.list".into(),
                        device_id: String::new(),
                        owner_sub: owner,
                        role: String::new(),
                        ttl_seconds: 0,
                    },
                )
                .await
            }
            DeviceCmd::Revoke { device_id } => {
                run_unix_cmd(
                    &socket_path,
                    AdminCommand {
                        action: "device.revoke".into(),
                        device_id,
                        owner_sub: String::new(),
                        role: String::new(),
                        ttl_seconds: 0,
                    },
                )
                .await
            }
        },
        Cmd::Token { action } => match action {
            TokenCmd::Create { owner, role, ttl } => {
                run_unix_cmd(
                    &socket_path,
                    AdminCommand {
                        action: "token.create".into(),
                        device_id: String::new(),
                        owner_sub: owner,
                        role,
                        ttl_seconds: ttl,
                    },
                )
                .await
            }
        },
        Cmd::Reload => {
            run_unix_cmd(
                &socket_path,
                AdminCommand {
                    action: "reload".into(),
                    device_id: String::new(),
                    owner_sub: String::new(),
                    role: String::new(),
                    ttl_seconds: 0,
                },
            )
            .await
        }
    };

    if let Err(e) = res {
        eprintln!("prover-coord: {e}");
        std::process::exit(1);
    }
}

async fn run_serve(config_path: &str, socket_override: &str) -> Result<(), String> {
    let mut cfg = load_config(config_path)?;
    if !socket_override.is_empty() {
        cfg.unix_socket_path = socket_override.to_string();
    }
    let store = CoordStore::open(&cfg.db_path).map_err(|e| e.to_string())?;
    let auth: Arc<dyn AuthProvider> = match cfg.auth_mode.trim().to_ascii_lowercase().as_str() {
        "oidc" => Arc::new(
            OidcProvider::new(OidcConfig {
                issuer_url: cfg.oidc.issuer_url,
                client_id: cfg.oidc.client_id,
                audience: cfg.oidc.audience,
                admin_role: cfg.oidc.admin_role,
            })
            .map_err(|e| e.to_string())?,
        ),
        _ => Arc::new(
            CitadelProvider::new(CitadelConfig {
                app_id: cfg.citadel.app_id,
                app_name: cfg.citadel.app_name,
                public_url: cfg.citadel.public_url,
                internal_url: cfg.citadel.internal_url,
                internal_secret: cfg.citadel.internal_secret,
                header_hmac_secret: cfg.citadel.header_hmac_secret,
                coord_public_url: cfg.citadel.coord_public_url,
                coord_upstream_url: cfg.citadel.coord_upstream_url,
                oauth_redirect_uris: cfg.citadel.oauth_redirect_uris,
                auto_register: cfg.citadel.auto_register,
                allow_forward_auth: cfg.citadel.allow_forward_auth,
            })
            .map_err(|e| e.to_string())?,
        ),
    };
    auth.start();

    let srv = CoordServer::new(
        CoordServerConfig {
            listen_addr: cfg.listen_addr.clone(),
            stun_listen_addr: cfg.stun_listen_addr.clone(),
            disable_stun: cfg.disable_stun,
            unix_socket_path: cfg.unix_socket_path.clone(),
            signaling_url: cfg.signaling_url.clone(),
            public_stun_addr: cfg.public_stun_addr.clone(),
            allowed_origins: cfg.allowed_origins.clone(),
            trusted_proxies: cfg.trusted_proxies.clone(),
            blind_push: cfg.blind_push.clone(),
            version: VERSION.to_string(),
        },
        store,
        Some(auth),
    );

    let reload_path = config_path.to_string();
    srv.set_reload_hook(Arc::new(move || {
        let next = load_config(&reload_path)?;
        Ok(HotReloadableConfig {
            signaling_url: next.signaling_url,
            public_stun_addr: next.public_stun_addr,
            allowed_origins: next.allowed_origins,
            trusted_proxies: next.trusted_proxies,
            blind_push: next.blind_push,
        })
    }));

    #[cfg(unix)]
    {
        let srv_sighup = srv.clone();
        tokio::spawn(async move {
            use tokio::signal::unix::{signal, SignalKind};
            if let Ok(mut hup) = signal(SignalKind::hangup()) {
                while hup.recv().await.is_some() {
                    match srv_sighup.reload_config() {
                        Ok(summary) => eprintln!("prover-coord reloaded via SIGHUP: {summary}"),
                        Err(err) => eprintln!("prover-coord SIGHUP reload failed: {err}"),
                    }
                }
            }
        });
    }

    if !cfg.disable_stun {
        let stun = Arc::new(
            StunServer::start(&cfg.stun_listen_addr)
                .await
                .map_err(|e| format!("start stun: {e}"))?,
        );
        srv.attach_stun(stun);
    }

    #[cfg(unix)]
    let _unix_handle = if !cfg.unix_socket_path.is_empty() {
        Some(
            rover_coord_core::unix_admin::start_unix_admin(&cfg.unix_socket_path, srv.clone())
                .await
                .map_err(|e| format!("start unix socket: {e}"))?,
        )
    } else {
        None
    };

    let listener = TcpListener::bind(&cfg.listen_addr)
        .await
        .map_err(|e| format!("bind {}: {e}", cfg.listen_addr))?;
    let bound_http = listener
        .local_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| cfg.listen_addr.clone());

    eprintln!(
        "prover-coord {VERSION} ready (http={bound_http} stun={} unix={} turn=disabled)",
        srv.stun_addr(),
        cfg.unix_socket_path
    );

    let router = srv.clone().router();
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .map_err(|e| e.to_string())
}

async fn run_unix_cmd(socket_path: &str, cmd: AdminCommand) -> Result<(), String> {
    let resp = send_unix_admin_command(socket_path, &cmd)
        .await
        .map_err(|e| format!("connect unix socket {socket_path}: {e}"))?;
    if !resp.ok {
        return Err(resp.error);
    }
    if let Some(data) = resp.data {
        println!(
            "{}",
            serde_json::to_string_pretty(&data).unwrap_or_else(|_| data.to_string())
        );
    }
    Ok(())
}
