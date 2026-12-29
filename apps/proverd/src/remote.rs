//! A desktop has a private, loopback-only owner socket for its entire lifetime.
//! The user may additionally open one pinned, paired-only WSS listener.
//! Never move the owner socket, restart the daemon or expose the local router.
use crate::rpc::DaemonHandles;
use rover_net::{discover_routes, serve_pinned_tls, Route, RouteKind, RpcServer};
use rover_protocol::RpcError;
use serde_json::{json, Value};
use std::{net::IpAddr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::watch, task::JoinHandle};

#[derive(Default)]
pub struct RemoteSession {
    pub signal: Option<JoinHandle<()>>,
    pub registration: Option<tokio::sync::oneshot::Sender<()>>,
    endpoint: Option<(IpAddr, watch::Sender<bool>, JoinHandle<()>)>,
}

pub fn choices() -> Vec<Route> {
    let mut routes = if rover_platform::cli_env::explicit_discovery() {
        Vec::new()
    } else {
        discover_routes().routes
    };
    routes.retain(|r| {
        matches!(
            r.kind,
            RouteKind::Lan | RouteKind::Tailscale | RouteKind::ZeroTier
        )
    });
    routes.push(Route {
        kind: RouteKind::Loopback,
        interface: "loopback".into(),
        ip: "127.0.0.1".into(),
        dns_name: String::new(),
        priority: 90,
    });
    routes
}

impl RemoteSession {
    async fn stop(&mut self, srv: &RpcServer, h: &DaemonHandles) {
        // Invalidate old connections, held upgrades and invitations first.
        srv.set_remote_enabled(false);
        // Drop the cancellation sender before waiting for any task. A late
        // registration cannot start signaling even after immediate re-enable.
        self.registration.take();
        srv.set_coord_info(None);
        let old = srv.options_snapshot();
        let endpoints = if h.desktop_managed {
            Vec::new()
        } else {
            old.advertised_endpoints
        };
        srv.update_network_meta(old.dtls_fingerprint, endpoints, false);
        if let Some(signal) = self.signal.take() {
            signal.abort();
            let _ = signal.await;
        }
        *h.coord_client.write().expect("coord lock") = None;
        let p2p = h.p2p_engine.write().expect("p2p lock").take();
        if let Some((_, stop, mut task)) = self.endpoint.take() {
            let _ = stop.send(true);
            if tokio::time::timeout(Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
        if let Some(p2p) = p2p {
            let _ = tokio::time::timeout(Duration::from_secs(2), p2p.close_all()).await;
        }
    }

    pub async fn toggle(
        &mut self,
        srv: &Arc<RpcServer>,
        h: &DaemonHandles,
        raw: Value,
    ) -> Result<Value, RpcError> {
        let on = raw
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or_else(|| RpcError::invalid_params("enabled must be a boolean"))?;
        if !on {
            self.stop(srv, h).await;
            return Ok(json!({ "remote":false }));
        }
        if *h.shutdown_rx.borrow() {
            return Err(RpcError::invalid_params("host is shutting down"));
        }
        // An explicitly launched CLI host owns its socket and configuration.
        if !h.desktop_managed {
            if raw.get("address").is_some() {
                return Err(RpcError::invalid_params("CLI listener is set at startup"));
            }
            srv.set_remote_enabled(true);
            return Ok(json!({ "remote":true }));
        }
        let address = raw
            .get("address")
            .and_then(Value::as_str)
            .and_then(|ip| ip.parse::<IpAddr>().ok())
            .ok_or_else(|| RpcError::invalid_params("select one local network address"))?;
        if !choices().iter().any(|r| r.ip == address.to_string()) {
            return Err(RpcError::invalid_params(
                "network address unavailable, refresh the device list",
            ));
        }
        if let Some((bound, _, task)) = &self.endpoint {
            if task.is_finished() {
                self.stop(srv, h).await;
            } else if *bound == address {
                return Ok(json!({ "remote":true }));
            } else {
                return Err(RpcError::invalid_params(
                    "disable the current endpoint before switching networks",
                ));
            }
        }
        let tls = h
            .vault
            .server_tls_config()
            .map_err(|_| RpcError::internal("could not load host certificate"))?;
        // Save only a port preference. Never re-enable sharing from historical
        // metadata, silently open another address or invalidate an invitation.
        let pref = format!("paired_port.v1.{address}");
        let preferred = srv
            .store
            .get_meta(&pref)
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
            .filter(|p| *p >= 1024)
            .unwrap_or_default();
        let listener = match TcpListener::bind((address, preferred)).await {
            Ok(bound) => bound,
            Err(_) if preferred != 0 => TcpListener::bind((address, 0))
                .await
                .map_err(|_| RpcError::invalid_params("paired listener unavailable"))?,
            Err(_) => return Err(RpcError::invalid_params("paired listener unavailable")),
        };
        let socket = listener
            .local_addr()
            .map_err(|_| RpcError::internal("unknown bind address"))?;
        srv.store
            .set_meta(&pref, &socket.port().to_string())
            .map_err(|_| RpcError::internal("cannot save port preference"))?;
        let pin = h
            .vault
            .identity_summary()
            .map_err(|_| RpcError::internal("invalid identity"))?
            .dtls_fingerprint;
        let (stop, mut stopping) = watch::channel(false);
        let mut shutdown = h.shutdown_rx.clone();
        let current = srv.clone();
        let router = srv.paired_router();
        let endpoint = format!("wss://{socket}/ws");
        srv.update_network_meta(pin, vec![endpoint], false);
        srv.set_remote_enabled(true);
        let task = tokio::spawn(async move {
            tokio::select! {
                _ = shutdown.changed() => (),
                _ = serve_pinned_tls(listener, tls, router, stopping.clone()) => (),
            }
            // A failed accept loop cannot leave an apparently usable switch.
            if !*stopping.borrow_and_update() {
                current.set_remote_enabled(false);
                let info = current.options_snapshot();
                current.update_network_meta(info.dtls_fingerprint, vec![], false);
            }
        });
        self.endpoint = Some((address, stop, task));
        Ok(json!({ "remote":true }))
    }
}

impl Drop for RemoteSession {
    fn drop(&mut self) {
        if let Some(signal) = self.signal.take() {
            signal.abort();
        }
        if let Some((_, stop, task)) = self.endpoint.take() {
            let _ = stop.send(true);
            task.abort();
        }
    }
}

/// Runs on the host as the authenticated SSH user. The only input is the hash
/// of a new device credential and the only output is a public receipt.
/// Exit 3 means that a current runtime file is absent, 4 means stop.
pub async fn ssh_request(data_dir: &str) -> Result<Value, i32> {
    use rover_agent::local_rpc::{daemon_rpc_timeout, resolve_daemon};
    use std::io::Read;
    let mut bytes = [0u8; 64];
    std::io::stdin().read_exact(&mut bytes).map_err(|_| 4)?;
    if !bytes.iter().all(u8::is_ascii_hexdigit) {
        return Err(4);
    }
    let digest = std::str::from_utf8(&bytes).map_err(|_| 4)?;
    let endpoint = resolve_daemon(data_dir).map_err(|_| {
        match std::fs::symlink_metadata(std::path::Path::new(data_dir).join("daemon.json")) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => 3,
            _ => 4,
        }
    })?;
    let info = daemon_rpc_timeout(
        &endpoint,
        "device.requestSsh",
        json!({"digest":digest}),
        Duration::from_secs(5),
    )
    .await
    .map_err(|_| 4)?;
    Ok(
        json!({"nodeId":info["nodeId"],"port":info["port"],"fingerprint":info["fingerprint"],"deviceId":info["deviceId"],"access":info["access"]}),
    )
}

pub fn request_ssh_peer(srv: &RpcServer, managed: bool, raw: &Value) -> Result<Value, RpcError> {
    let reject = || {
        RpcError::permission_denied("SSH pairing requires an authenticated loopback TLS listener")
    };
    let digest = raw["digest"]
        .as_str()
        .filter(|s| {
            s.len() == 64
                && s.bytes().all(|b| b.is_ascii_hexdigit())
                && raw.as_object().is_some_and(|o| o.len() == 1)
        })
        .ok_or_else(|| RpcError::invalid_params("invalid device digest"))?
        .to_ascii_lowercase();
    let opts = srv.options_snapshot();
    if !srv.remote_enabled()
        || opts.auth_disabled
        || opts.auth_token.is_empty()
        || rover_crypto::normalize_fingerprint(&opts.dtls_fingerprint).is_empty()
    {
        return Err(reject());
    }
    let address: std::net::SocketAddr = if managed {
        opts.advertised_endpoints
            .iter()
            .find_map(|ep| ep.strip_prefix("wss://")?.strip_suffix("/ws")?.parse().ok())
    } else if opts.tls {
        opts.listen_addr.parse().ok()
    } else {
        None
    }
    .filter(|a: &std::net::SocketAddr| a.ip() == std::net::Ipv4Addr::LOCALHOST && a.port() != 0)
    .ok_or_else(reject)?;
    let random = format!("ssh_{}", crate::rand_hex(12));
    let (id, access) = srv
        .store
        .request_ssh_device(&random, &digest)
        .map_err(|_| RpcError::internal("device storage unavailable"))?
        .ok_or_else(|| RpcError::invalid_params("check pending devices on the host"))?;
    Ok(
        json!({"nodeId":opts.node_id,"port":address.port(),"fingerprint":opts.dtls_fingerprint,"deviceId":id,"access":access}),
    )
}

/// No remote shell ever needs the daemon file or an OS process id. Only an
/// authenticated, idle, independently managed daemon can accept a graceful stop.
pub async fn ssh_service(data_dir: &str, action: &str) -> Result<&'static str, i32> {
    use rover_agent::local_rpc::{daemon_rpc_timeout, resolve_daemon};
    if !matches!(action, "status" | "stop") {
        return Err(2);
    }
    let runtime = std::path::Path::new(data_dir).join("daemon.json");
    if matches!(std::fs::symlink_metadata(&runtime),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
    {
        return Ok("stopped");
    }
    let endpoint = resolve_daemon(data_dir).map_err(|_| 4)?;
    let timeout = Duration::from_secs(5);
    let status = daemon_rpc_timeout(&endpoint, "engine.status", json!({}), timeout)
        .await
        .map_err(|_| 4)?;
    let instance = status["instance"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(4)?;
    let health = if status["managed"] != false {
        "managed"
    } else if status["busy"] != false || status["scheduled"] != false {
        "busy"
    } else {
        "running"
    };
    if action == "status" {
        return Ok(health);
    }
    if health != "running" {
        return Err(5);
    }
    let receipt = daemon_rpc_timeout(
        &endpoint,
        "engine.quit",
        json!({"instance":instance,"force":false}),
        timeout,
    )
    .await
    .map_err(|_| 5)?;
    if receipt["accepted"] != true {
        return Err(5);
    }
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if matches!(std::fs::symlink_metadata(&runtime),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
        {
            return Ok("stopped");
        }
    }
    Err(6)
}
