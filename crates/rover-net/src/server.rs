//! Axum HTTP + WebSocket + Pinned-TLS JSON-RPC 2.0 server and `VirtualSession`
//! (shared cleanly by both WebSocket and WebRTC P2P `dc_control`).

use crate::access::{ClientConn, ClientRole, PtyControlRegistry, RoleLookup};
use crate::engine_bridge::{CoreReplyPayload, EngineBridge};
use crate::eventbus::EventBus;
use crate::telemetry::TelemetrySampler;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use rover_platform::Product;
use rover_protocol::{
    NodeCapabilities, NodeInfo, NodeTelemetry, PtyExitNotification, PtyOutputNotification,
    Request, Response, RpcError, SyncHelloParams, SyncHelloResult, SyncReplayParams,
    SyncReplayResult, ERR_CODE_INVALID_REQUEST, ERR_CODE_METHOD_NOT_FOUND,
    ERR_CODE_PERMISSION_DENIED, EVENT_AUTOMATION_FRAME, EVENT_DEVICE_ACCESS_CHANGED,
    EVENT_PTY_EXIT, EVENT_PTY_OUTPUT, JSONRPC_VERSION, PROTOCOL_VERSION,
};
use rover_pty::{CreateOptions, PtyManager};
use rover_store::Store;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch};
use tokio_rustls::TlsAcceptor;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type MethodHandler =
    Arc<dyn Fn(RpcContext, Value) -> BoxFuture<'static, Result<Value, RpcError>> + Send + Sync>;
pub type DeviceChangedHook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
pub struct RpcContext {
    pub conn: Arc<ClientConn>,
    pub server: Arc<RpcServer>,
}

#[derive(Debug, Clone)]
pub struct ServerOptions {
    pub node_id: String,
    pub node_name: String,
    pub version: String,
    pub commit: String,
    pub mode: String,
    pub listen_addr: String,
    pub auth_token: String,
    pub auth_disabled: bool,
    pub dtls_fingerprint: String,
    pub advertised_endpoints: Vec<String>,
    pub p2p_enabled: bool,
}

impl Default for ServerOptions {
    fn default() -> Self {
        Self {
            node_id: "node_local".to_string(),
            node_name: "prism-node".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            commit: "rust-v2".to_string(),
            mode: "local".to_string(),
            listen_addr: "127.0.0.1:7420".to_string(),
            auth_token: String::new(),
            auth_disabled: false,
            dtls_fingerprint: String::new(),
            advertised_endpoints: Vec::new(),
            p2p_enabled: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CoordInviteInfo {
    pub coord_url: String,
    pub device_id: String,
    pub stun_endpoints: Vec<String>,
}

pub struct RpcServer {
    pub store: Arc<Store>,
    pub pty: Arc<PtyManager>,
    pub bus: Arc<EventBus>,
    pub engine: Arc<EngineBridge>,
    pub product: Product,
    pub pty_control: Arc<PtyControlRegistry>,
    pub diagnostics: Arc<crate::watchdog::HostDiagnostics>,
    telemetry: Arc<TelemetrySampler>,
    started_at: DateTime<Utc>,
    options: RwLock<ServerOptions>,
    handlers: RwLock<HashMap<String, MethodHandler>>,
    conns: RwLock<HashMap<String, Arc<ClientConn>>>,
    remote_enabled: AtomicBool,
    pairing_invites: RwLock<HashMap<String, DateTime<Utc>>>,
    coord_info: RwLock<Option<CoordInviteInfo>>,
    device_changed_hook: RwLock<Option<DeviceChangedHook>>,
}

impl RpcServer {
    pub fn new(
        store: Arc<Store>,
        pty: Arc<PtyManager>,
        bus: Arc<EventBus>,
        product: Product,
        options: ServerOptions,
    ) -> Arc<Self> {
        let initial_remote = !options.listen_addr.starts_with("127.0.0.1:")
            && !options.listen_addr.starts_with("[::1]:")
            && !options.listen_addr.starts_with("localhost:");
        let diagnostics = crate::watchdog::HostDiagnostics::new();
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            diagnostics.start_hang_watchdog(rt);
        }
        let srv = Arc::new(Self {
            store,
            pty,
            bus,
            engine: EngineBridge::new(),
            product,
            pty_control: Arc::new(PtyControlRegistry::default()),
            diagnostics,
            telemetry: TelemetrySampler::start(),
            started_at: Utc::now(),
            options: RwLock::new(options),
            handlers: RwLock::new(HashMap::new()),
            conns: RwLock::new(HashMap::new()),
            remote_enabled: AtomicBool::new(initial_remote),
            pairing_invites: RwLock::new(HashMap::new()),
            coord_info: RwLock::new(None),
            device_changed_hook: RwLock::new(None),
        });
        srv.register_core_methods();
        srv
    }

    pub fn telemetry_snapshot(&self) -> crate::telemetry::HostMetrics {
        self.telemetry.snapshot()
    }

    pub fn options_snapshot(&self) -> ServerOptions {
        self.options.read().expect("options lock poisoned").clone()
    }

    pub fn remote_enabled(&self) -> bool {
        self.remote_enabled.load(Ordering::Acquire)
    }

    pub fn set_remote_enabled(&self, enabled: bool) {
        self.remote_enabled.store(enabled, Ordering::Release);
    }

    pub fn set_coord_info(&self, info: Option<CoordInviteInfo>) {
        *self.coord_info.write().expect("coord_info lock poisoned") = info;
    }

    pub fn coord_info(&self) -> Option<CoordInviteInfo> {
        self.coord_info.read().expect("coord_info lock poisoned").clone()
    }

    /// Creates a 5-minute single-use base32 pairing invitation matching `apps/web/src/transport/pairing.ts`.
    pub fn create_pairing_invite(&self) -> (String, String) {
        let opts = self.options_snapshot();
        let invite = rand_base32_26();
        let expires_dt = Utc::now() + chrono::Duration::minutes(5);
        {
            let mut map = self.pairing_invites.write().expect("invites lock poisoned");
            let now = Utc::now();
            map.retain(|_, exp| *exp > now);
            map.insert(invite.clone(), expires_dt);
        }
        let mut urls: Vec<String> = opts
            .advertised_endpoints
            .iter()
            .filter_map(|ep| {
                if ep.starts_with("wss://") {
                    Some(if ep.ends_with("/ws") { ep.clone() } else { format!("{}/ws", ep.trim_end_matches('/')) })
                } else {
                    ep.strip_prefix("ws://").map(|rest| format!("wss://{rest}"))
                }
            })
            .collect();
        if urls.is_empty() {
            let port = opts.listen_addr.rsplit(':').next().unwrap_or("7420");
            urls.push(format!("wss://127.0.0.1:{port}/ws"));
        }
        let mut payload = json!({
            "host": opts.node_id,
            "urls": urls,
            "fingerprint": opts.dtls_fingerprint,
            "invite": invite,
            "expires": expires_dt.timestamp_millis(),
        });
        if let Some(ci) = self.coord_info() {
            payload["coordinator"] = json!({
                "coordUrl": ci.coord_url,
                "deviceId": ci.device_id,
                "stunEndpoints": ci.stun_endpoints,
            });
        }
        let code = serde_json::to_string(&payload).unwrap_or_default();
        let escaped_name = opts
            .node_name
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
            .replace('"', "&quot;")
            .replace('\'', "&#39;");
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><rect width="256" height="256" rx="16" fill="#09090b"/><rect x="14" y="14" width="228" height="228" rx="12" fill="#111114" stroke="#38bdf8" stroke-width="2"/><text x="128" y="88" fill="#f4f4f5" font-family="monospace" font-size="16" font-weight="bold" text-anchor="middle">PrismRover Pair</text><text x="128" y="122" fill="#38bdf8" font-family="monospace" font-size="12" text-anchor="middle">{}</text><text x="128" y="154" fill="#a1a1aa" font-family="monospace" font-size="11" text-anchor="middle">Invite: {}</text><text x="128" y="188" fill="#10b981" font-family="monospace" font-size="10" text-anchor="middle">Valid 5 min · Copy code below</text></svg>"##,
            escaped_name,
            &invite[..8.min(invite.len())],
        );
        let image = format!("data:image/svg+xml;base64,{}", STANDARD.encode(svg.as_bytes()));
        (code, image)
    }

    fn consume_pairing_invite(&self, token: &str) -> bool {
        let mut map = self.pairing_invites.write().expect("invites lock poisoned");
        let now = Utc::now();
        map.retain(|_, exp| *exp > now);
        let matched = map
            .keys()
            .find(|k| constant_time_eq(k.as_bytes(), token.as_bytes()))
            .cloned();
        if let Some(key) = matched {
            map.remove(&key);
            true
        } else {
            false
        }
    }

    pub fn update_network_meta(
        &self,
        dtls_fingerprint: String,
        advertised_endpoints: Vec<String>,
        p2p_enabled: bool,
    ) {
        let mut opts = self.options.write().expect("options lock poisoned");
        opts.dtls_fingerprint = dtls_fingerprint;
        opts.advertised_endpoints = advertised_endpoints;
        opts.p2p_enabled = p2p_enabled;
    }

    pub fn register_method<F, Fut>(&self, method: impl Into<String>, handler: F)
    where
        F: Fn(RpcContext, Value) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Value, RpcError>> + Send + 'static,
    {
        let wrapped: MethodHandler = Arc::new(move |ctx, params| Box::pin(handler(ctx, params)));
        self.handlers
            .write()
            .expect("handlers lock poisoned")
            .insert(method.into(), wrapped);
    }

    pub fn has_method(&self, method: &str) -> bool {
        self.handlers
            .read()
            .expect("handlers lock poisoned")
            .contains_key(method)
    }

    pub fn node_info(&self) -> NodeInfo {
        let opts = self.options.read().expect("options lock poisoned");
        let uptime_sec = Utc::now()
            .signed_duration_since(self.started_at)
            .num_seconds()
            .max(0);
        NodeInfo {
            id: opts.node_id.clone(),
            name: opts.node_name.clone(),
            hostname: opts.node_name.clone(),
            os: std::env::consts::OS.to_string(),
            arch: normalize_arch(std::env::consts::ARCH),
            version: opts.version.clone(),
            commit: opts.commit.clone(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            mode: opts.mode.clone(),
            listen_addr: opts.listen_addr.clone(),
            tsnet_url: String::new(), // Embedded tsnet permanently dropped in Rust v2
            dtls_fingerprint: opts.dtls_fingerprint.clone(),
            advertised_endpoints: opts.advertised_endpoints.clone(),
            started_at: self.started_at.to_rfc3339(),
            uptime_sec,
            capabilities: NodeCapabilities {
                tsnet: false,
                ssh: self.product.features.remote_access,
                pty: self.product.features.terminal,
                git_worktree: self.product.features.git && self.product.features.worktree,
                acp: self.product.features.coding_agents,
                p2p: opts.p2p_enabled,
                api_profiles: true,
            },
        }
    }

    pub fn node_telemetry(&self) -> NodeTelemetry {
        let opts = self.options.read().expect("options lock poisoned");
        let (active_threads, blocked_threads) = self
            .store
            .count_threads_by_status()
            .unwrap_or((0, 0));
        let pending_permissions = self.store.count_pending_permissions().unwrap_or(0);
        let worktree_count = self.store.count_worktrees().unwrap_or(0);
        let metrics = self.telemetry.snapshot();
        NodeTelemetry {
            node_id: opts.node_id.clone(),
            cpu_percent: metrics.cpu_percent,
            memory_used_bytes: metrics.memory_used_bytes,
            memory_total_bytes: metrics.memory_total_bytes,
            goroutines: 0,
            rtt_ms: 0,
            active_ptys: self.pty.active_count(),
            active_threads,
            blocked_threads,
            pending_permissions,
            worktree_count,
            collected_at: Utc::now().to_rfc3339(),
        }
    }

    pub fn set_device_changed_hook(&self, hook: DeviceChangedHook) {
        *self
            .device_changed_hook
            .write()
            .expect("device_changed_hook lock poisoned") = Some(hook);
    }

    /// Validates whether a Bearer token belongs to the local owner or an approved paired device.
    pub fn verify_remote_bearer(&self, token: &str) -> bool {
        self.authenticate_token(token, false).is_some()
    }

    pub fn device_changed(&self, device_id: &str) {
        let peers: Vec<Arc<ClientConn>> = self
            .conns
            .read()
            .expect("conns lock poisoned")
            .values()
            .filter(|c| !c.paired_id().is_empty() && (device_id.is_empty() || c.paired_id() == device_id))
            .cloned()
            .collect();
        for c in peers {
            let role = c.effective_access();
            if role != "control" {
                self.pty_control.release_all_for(&c);
            }
            if !matches!(role.as_str(), "view" | "control") {
                c.close();
            } else {
                let _ = c.notify(EVENT_DEVICE_ACCESS_CHANGED, &json!({"access": role}));
            }
        }
        if let Some(hook) = self
            .device_changed_hook
            .read()
            .expect("device_changed_hook lock poisoned")
            .clone()
        {
            hook(device_id);
        }
    }

    pub fn active_connections(&self) -> usize {
        self.conns.read().expect("conns lock poisoned").len()
    }

    pub fn router(self: &Arc<Self>, extra: Option<Router>) -> Router {
        let mut r = Router::new()
            .route("/healthz", get(handle_healthz))
            .route("/api/info", get(handle_api_info))
            .route("/api/auth/check", get(handle_auth_check))
            .route("/ws", get(handle_ws_upgrade))
            .route("/pair", get(handle_pair_ws_upgrade))
            .with_state(self.clone());
        if let Some(ext) = extra {
            r = r.merge(ext);
        }
        r
    }

    /// Opens an in-process `VirtualSession` used by WebRTC P2P `dc_control`.
    pub fn open_virtual_session(
        self: &Arc<Self>,
        local: bool,
        role: ClientRole,
    ) -> VirtualSession {
        let id = format!("virt_{}", rand_hex(6));
        let (conn, out_rx) = ClientConn::new(id.clone(), local, role);
        self.conns
            .write()
            .expect("conns lock poisoned")
            .insert(id, conn.clone());

        // Forward EventBus broadcasts to this virtual connection.
        let mut bus_rx = self.bus.subscribe();
        let conn_for_bus = conn.clone();
        let mut closed = conn.closed_signal();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = closed.changed() => {
                        if *closed.borrow() { break; }
                    }
                    msg = bus_rx.recv() => {
                        match msg {
                            Ok(frame) => { if !conn_for_bus.send_raw(frame){conn_for_bus.close();break;} }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {conn_for_bus.close();break;},
                            Err(_) => break,
                        }
                    }
                }
            }
        });

        VirtualSession {
            server: self.clone(),
            conn,
            out_rx,
        }
    }

    pub async fn dispatch_text(self: &Arc<Self>, conn: &Arc<ClientConn>, text: &str) {
        let req: Request = match serde_json::from_str(text) {
            Ok(r) => r,
            Err(_) => {
                let resp = Response::err(
                    Value::Null,
                    RpcError::new(ERR_CODE_INVALID_REQUEST, "invalid JSON-RPC 2.0 request"),
                );
                let _ = conn.queue_json(&resp).await;
                return;
            }
        };

        let is_notification = req.id.is_none();
        let req_id = req.id.unwrap_or(Value::Null);

        if req.jsonrpc != JSONRPC_VERSION || req.method.is_empty() {
            if !is_notification {
                let resp = Response::err(
                    req_id,
                    RpcError::new(ERR_CODE_INVALID_REQUEST, "invalid jsonrpc or method"),
                );
                let _ = conn.queue_json(&resp).await;
            }
            return;
        }

        if !self.product.allows(&req.method) {
            if !is_notification {
                let resp = Response::err(
                    req_id,
                    RpcError::permission_denied(format!(
                        "feature disabled by product profile: {}",
                        req.method
                    )),
                );
                let _ = conn.queue_json(&resp).await;
            }
            return;
        }

        if !conn.method_allowed(&req.method) {
            if !is_notification {
                let resp = Response::err(
                    req_id,
                    RpcError::new(ERR_CODE_PERMISSION_DENIED, "insufficient device permission"),
                );
                let _ = conn.queue_json(&resp).await;
            }
            return;
        }

        let handler = self
            .handlers
            .read()
            .expect("handlers lock poisoned")
            .get(&req.method)
            .cloned();

        let Some(handler) = handler else {
            if !is_notification {
                let resp = Response::err(
                    req_id,
                    RpcError::new(
                        ERR_CODE_METHOD_NOT_FOUND,
                        format!("method not found: {}", req.method),
                    ),
                );
                let _ = conn.queue_json(&resp).await;
            }
            return;
        };

        let ctx = RpcContext {
            conn: conn.clone(),
            server: self.clone(),
        };
        let params = req.params.unwrap_or_else(|| json!({}));
        let started = std::time::Instant::now();
        let req_bytes = text.len() as u64;
        let outcome = handler(ctx, params).await;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let is_err = outcome.is_err();
        let resp_bytes = if !is_notification {
            let resp = match outcome {
                Ok(val) => Response::ok(req_id, val),
                Err(err) => Response::err(req_id, err),
            };
            let approx = serde_json::to_string(&resp).map(|s| s.len() as u64).unwrap_or(0);
            let _ = conn.queue_json(&resp).await;
            approx
        } else {
            0
        };
        self.diagnostics.record_op(
            "rpc",
            &req.method,
            elapsed_ms,
            req_bytes.saturating_add(resp_bytes),
            is_err,
        );
        if is_err || elapsed_ms >= 500 {
            self.diagnostics.push_breadcrumb(
                "rpc",
                &req.method,
                &format!("{}ms err={is_err} bytes={}", elapsed_ms, req_bytes + resp_bytes),
            );
        }
    }

    fn cleanup_conn(&self, conn: &Arc<ClientConn>) {
        self.conns
            .write()
            .expect("conns lock poisoned")
            .remove(&conn.id);
        self.pty_control.release_all_for(conn);
        conn.close();
    }

    fn authenticate_token(&self, token: &str, is_local: bool) -> Option<ClientRole> {
        let opts = self.options.read().expect("options lock poisoned");
        if opts.auth_disabled && is_local {
            return Some(ClientRole::LocalOwner);
        }
        if !opts.auth_token.is_empty() && constant_time_eq(token.as_bytes(), opts.auth_token.as_bytes()) {
            return Some(ClientRole::LocalOwner);
        }
        drop(opts);

        if token.is_empty() {
            return None;
        }
        let digest = hex::encode(Sha256::digest(token.as_bytes()));
        let devices = self.store.devices().ok()?;
        let found = devices
            .into_iter()
            .find(|d| constant_time_eq(d.digest.as_bytes(), digest.as_bytes()))?;
        // Security: reject unapproved (`pending`) or revoked devices before WS upgrade
        // so they can never subscribe to EventBus broadcasts.
        if !matches!(found.access.as_str(), "view" | "control") {
            return None;
        }
        let store = self.store.clone();
        let dev_id = found.id.clone();
        let dev_id_lookup = dev_id.clone();
        let lookup: RoleLookup = Arc::new(move || {
            store
                .devices()
                .ok()
                .and_then(|list| list.into_iter().find(|d| d.id == dev_id_lookup))
                .filter(|d| matches!(d.access.as_str(), "view" | "control"))
                .map(|d| d.access)
                .unwrap_or_default()
        });
        Some(ClientRole::Paired {
            device_id: dev_id,
            role: lookup,
        })
    }

    fn register_core_methods(self: &Arc<Self>) {
        self.register_method("node.info", |ctx, _| async move {
            serde_json::to_value(ctx.server.node_info()).map_err(|e| RpcError::internal(e.to_string()))
        });

        self.register_method("node.telemetry", |ctx, _| async move {
            serde_json::to_value(ctx.server.node_telemetry())
                .map_err(|e| RpcError::internal(e.to_string()))
        });

        self.register_method("device.access", |ctx, _| async move {
            Ok(json!({"access": ctx.conn.effective_access()}))
        });

        self.register_method("sync.hello", |ctx, raw| async move {
            let p: SyncHelloParams = serde_json::from_value(raw)
                .unwrap_or(SyncHelloParams {
                    client_name: String::new(),
                    client_version: String::new(),
                    last_event_id: 0,
                });
            let latest = ctx
                .server
                .store
                .latest_event_id()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let (missed, truncated) = if p.last_event_id > 0 {
                ctx.server
                    .store
                    .list_events_after(p.last_event_id, 500)
                    .map_err(|e| RpcError::internal(e.to_string()))?
            } else {
                (Vec::new(), false)
            };
            let res = SyncHelloResult {
                node: ctx.server.node_info(),
                latest_event_id: latest,
                missed_events: missed,
                truncated,
            };
            serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
        });

        self.register_method("sync.replay", |ctx, raw| async move {
            let p: SyncReplayParams = serde_json::from_value(raw)
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let latest = ctx
                .server
                .store
                .latest_event_id()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let (events, has_more) = ctx
                .server
                .store
                .list_events_after(p.last_event_id, p.limit)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let res = SyncReplayResult {
                events,
                latest_event_id: latest,
                has_more,
            };
            serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
        });

        // PTY methods
        self.register_method("pty.list", |ctx, raw| async move {
            let worktree_id = raw
                .get("worktreeId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let list = ctx.server.pty.list(worktree_id);
            Ok(json!({"sessions": list}))
        });

        self.register_method("pty.create", |ctx, raw| async move {
            let worktree_id = raw
                .get("worktreeId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let mut cwd = raw
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if cwd.is_empty() && !worktree_id.is_empty() {
                if let Ok(wt) = ctx.server.store.get_worktree(&worktree_id, true) {
                    cwd = wt.path;
                }
            }
            let mut env = std::collections::HashMap::new();
            env.insert("PATH".into(), rover_platform::cli_env::hydrated_path(false));
            if let Some(obj) = raw.get("env").and_then(Value::as_object) {
                for (k, v) in obj {
                    if let Some(sv) = v.as_str() {
                        env.insert(k.clone(), sv.to_string());
                    }
                }
            }
            let opts = CreateOptions {
                worktree_id,
                target_id: raw
                    .get("targetId")
                    .and_then(Value::as_str)
                    .unwrap_or("local")
                    .to_string(),
                title: raw
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                shell: raw
                    .get("shell")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                cwd,
                env,
                cols: raw.get("cols").and_then(Value::as_u64).unwrap_or(120) as u16,
                rows: raw.get("rows").and_then(Value::as_u64).unwrap_or(36) as u16,
                ..Default::default()
            };
            let handle = ctx
                .server
                .pty
                .create(opts)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let meta = handle.metadata();
            let _ = ctx.server.store.save_pty_session(&meta);
            Ok(json!({"session": meta}))
        });

        self.register_method("pty.attach", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?
                .to_string();
            let since_seq = raw.get("sinceSeq").and_then(Value::as_u64).unwrap_or(0);
            let handle = ctx
                .server
                .pty
                .get(&sid)
                .map_err(|e| RpcError::not_found(e.to_string()))?;
            let (init_bytes, seq, dropped, mut rx, sub_id) =
                handle.attach(Some(ctx.conn.id.clone()), since_seq);
            let handle_for_detach = handle.clone();
            let sub_for_detach = sub_id.clone();
            ctx.conn.track_pty(
                sid.clone(),
                Box::new(move || {
                    handle_for_detach.detach(&sub_for_detach);
                }),
            );
            let controlling = ctx.server.pty_control.acquire(&ctx.conn, &sid, false);
            let conn = ctx.conn.clone();
            let sid_bg = sid.clone();
            let handle_bg = handle.clone();
            tokio::spawn(async move {
                while let Some(chunk) = rx.recv().await {
                    let notif = PtyOutputNotification {
                        session_id: chunk.session_id,
                        data_base64: STANDARD.encode(&chunk.data),
                        seq: chunk.seq,
                        dropped_bytes: chunk.dropped_bytes,
                    };
                    if !conn.notify(EVENT_PTY_OUTPUT, &notif) {
                        break;
                    }
                }
                let m = handle_bg.metadata();
                if m.status == "exited" {
                    let _ = conn.notify(
                        EVENT_PTY_EXIT,
                        &PtyExitNotification {
                            session_id: sid_bg,
                            exit_code: m.exit_code.unwrap_or(-1),
                            signal: String::new(),
                            exited_at: m.exited_at,
                        },
                    );
                }
            });

            let encoded = STANDARD.encode(&init_bytes);
            Ok(json!({
                "session": handle.metadata(),
                "snapshotBase64": encoded,
                "historyBase64": encoded,
                "seq": seq,
                "droppedBytes": dropped,
                "controlling": controlling,
            }))
        });

        self.register_method("pty.detach", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            ctx.server.pty_control.release(&ctx.conn, sid);
            let detached = ctx.conn.detach_pty(sid);
            Ok(json!({"detached": detached}))
        });

        self.register_method("pty.takeControl", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            if !ctx.server.pty_control.acquire(&ctx.conn, sid, true) {
                return Err(RpcError::permission_denied("attach before taking control"));
            }
            Ok(json!({"controlling": true}))
        });

        self.register_method("pty.input", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            if !ctx.server.pty_control.is_owner(&ctx.conn, sid)
                && !ctx.server.pty_control.acquire(&ctx.conn, sid, false)
                && (!ctx.conn.local || ctx.server.pty_control.has_owner(sid))
            {
                return Err(RpcError::permission_denied(
                    "another client controls this terminal; call pty.takeControl first",
                ));
            }
            let data = if let Some(b64) = raw.get("dataBase64").and_then(Value::as_str) {
                STANDARD
                    .decode(b64)
                    .map_err(|e| RpcError::invalid_params(format!("invalid base64: {e}")))?
            } else if let Some(txt) = raw.get("data").and_then(Value::as_str) {
                txt.as_bytes().to_vec()
            } else {
                return Err(RpcError::invalid_params("data or dataBase64 is required"));
            };
            ctx.server
                .pty
                .write_input(sid, &data)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({"ok": true}))
        });

        self.register_method("pty.resize", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            if !ctx.server.pty_control.is_owner(&ctx.conn, sid)
                && !ctx.server.pty_control.acquire(&ctx.conn, sid, false)
                && (!ctx.conn.local || ctx.server.pty_control.has_owner(sid))
            {
                return Err(RpcError::permission_denied(
                    "another client controls this terminal; call pty.takeControl first",
                ));
            }
            let cols = raw.get("cols").and_then(Value::as_u64).unwrap_or(120) as u16;
            let rows = raw.get("rows").and_then(Value::as_u64).unwrap_or(36) as u16;
            ctx.server
                .pty
                .resize(sid, cols, rows)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            Ok(json!({"ok": true}))
        });

        self.register_method("pty.kill", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            ctx.server
                .pty
                .kill(sid)
                .map_err(|e| RpcError::not_found(e.to_string()))?;
            Ok(json!({"killed": true}))
        });

        // Dual-generation rover-engine bridge methods
        self.register_method("core.register", |ctx, raw| async move {
            let build = raw.get("build").and_then(Value::as_u64).unwrap_or(0);
            let ok = ctx
                .server
                .engine
                .register_generation(ctx.conn, build)
                .await
                .map_err(RpcError::permission_denied)?;
            Ok(json!(ok))
        });

        self.register_method("core.reply", |ctx, raw| async move {
            let payload: CoreReplyPayload = serde_json::from_value(raw)
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let ok = ctx.server.engine.handle_reply(&ctx.conn, payload).await;
            Ok(json!(ok))
        });

        self.register_method("core.event", |ctx, raw| async move {
            if !ctx.conn.local || !ctx.server.engine.is_current_engine(&ctx.conn).await {
                return Err(RpcError::permission_denied("local active engine only"));
            }
            let event_name = raw
                .get("event")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if event_name == EVENT_AUTOMATION_FRAME {
                let payload = raw.get("payload").cloned().unwrap_or_else(|| json!({}));
                if let Some(owner) = ctx.server.engine.owner_conn().await {
                    let _ = owner.notify(EVENT_AUTOMATION_FRAME, &payload);
                }
            }
            Ok(json!({ "ok": true }))
        });

        self.register_method("automation.run", |ctx, raw| async move {
            ctx.server
                .engine
                .run_automation(ctx.conn, raw)
                .await
                .map_err(RpcError::internal)
        });

        self.register_method("engine.status", |ctx, _| async move {
            Ok(ctx.server.engine.status().await)
        });
    }
}

pub struct VirtualSession {
    server: Arc<RpcServer>,
    conn: Arc<ClientConn>,
    out_rx: mpsc::Receiver<String>,
}

impl VirtualSession {
    pub fn conn(&self) -> &Arc<ClientConn> {
        &self.conn
    }

    pub async fn handle_incoming(&self, frame: &str) {
        self.server.dispatch_text(&self.conn, frame).await;
    }

    pub async fn next_outgoing(&mut self) -> Option<String> {
        let mut closed = self.conn.closed_signal();
        if *closed.borrow() {
            return None;
        }
        tokio::select! { _=closed.changed()=>None, frame=self.out_rx.recv()=>frame }
    }

    pub fn close(self) {
        self.server.cleanup_conn(&self.conn);
    }
}

#[derive(Deserialize)]
struct WsQuery {
    token: Option<String>,
}

async fn handle_healthz() -> Json<Value> {
    Json(json!({"status": "ok"}))
}

fn loopback_cors_origin(headers: &HeaderMap) -> Option<axum::http::HeaderValue> {
    let origin = headers.get(axum::http::header::ORIGIN)?.to_str().ok()?;
    let allowed = matches!(origin, "tauri://localhost" | "https://tauri.localhost")
        || ["http://localhost", "http://127.0.0.1", "http://[::1]"]
            .iter()
            .any(|base| {
                origin == *base
                    || origin
                        .strip_prefix(base)
                        .and_then(|tail| tail.strip_prefix(':'))
                        .is_some_and(|port| {
                            port.bytes().all(|b| b.is_ascii_digit()) && port.parse::<u16>().is_ok()
                        })
            });
    if allowed {
        axum::http::HeaderValue::from_str(origin).ok()
    } else {
        None
    }
}

async fn handle_auth_check(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
) -> impl IntoResponse {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    let token = if !bearer.is_empty() {
        bearer.to_string()
    } else {
        q.token.unwrap_or_default()
    };
    let is_local = connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);
    let authorized = srv.authenticate_token(&token, is_local).is_some();
    let mut resp = if authorized {
        (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
    } else {
        (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response()
    };
    if let Some(origin) = loopback_cors_origin(&headers) {
        resp.headers_mut()
            .insert(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    }
    resp
}

async fn handle_api_info(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
) -> impl IntoResponse {
    let is_local = connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);
    if !is_local {
        let bearer = headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::trim)
            .unwrap_or_default();
        let token = if !bearer.is_empty() {
            bearer.to_string()
        } else {
            q.token.unwrap_or_default()
        };
        if srv.authenticate_token(&token, false).is_none() {
            return StatusCode::UNAUTHORIZED.into_response();
        }
    }
    Json(srv.node_info()).into_response()
}

async fn handle_ws_upgrade(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if headers.contains_key(axum::http::header::ORIGIN) && loopback_cors_origin(&headers).is_none()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    let token = if !bearer.is_empty() {
        bearer.to_string()
    } else {
        q.token.unwrap_or_default()
    };

    // Security: derive locality strictly from the TCP peer SocketAddr, NEVER the spoofable Host header.
    let is_local = connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);

    let Some(role) = srv.authenticate_token(&token, is_local) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let srv_clone = srv.clone();
    ws.on_upgrade(move |socket| serve_ws_connection(srv_clone, socket, is_local, role))
}

/// Dedicated `/pair` WebSocket endpoint accepting a single-use 5-minute base32 invite token
/// and handling strictly one `device.pair` RPC call before closing.
async fn handle_pair_ws_upgrade(
    State(srv): State<Arc<RpcServer>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if headers.contains_key(axum::http::header::ORIGIN) && loopback_cors_origin(&headers).is_none()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    let token = if !bearer.is_empty() {
        bearer.to_string()
    } else {
        q.token.unwrap_or_default()
    };
    if token.is_empty() || !srv.consume_pairing_invite(&token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let srv_clone = srv.clone();
    ws.on_upgrade(move |mut socket| async move {
        // Older native clients ping immediately after the TLS upgrade.
        // Only an application frame consumes the single pairing request.
        let request = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while let Some(Ok(frame)) = socket.next().await {
                match frame {
                    Message::Ping(_) | Message::Pong(_) => continue,
                    Message::Text(text) => return Some(text),
                    _ => break,
                }
            }
            None
        })
        .await;
        if let Ok(Some(txt)) = request {
            if let Ok(req) = serde_json::from_str::<Request>(&txt) {
                let req_id = req.id.unwrap_or(Value::Null);
                let resp = if req.method == "device.pair" {
                    let name = req
                        .params
                        .as_ref()
                        .and_then(|p| p.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("Remote Device")
                        .chars()
                        .take(60)
                        .collect::<String>();
                    let fp = req
                        .params
                        .as_ref()
                        .and_then(|p| p.get("fingerprint"))
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let dev_id = format!("dev_{}", rand_hex(6));
                    let raw_token = rand_hex(32);
                    let digest = hex::encode(Sha256::digest(raw_token.as_bytes()));
                    let dev = rover_protocol::PairedDevice {
                        id: dev_id.clone(),
                        name,
                        digest,
                        fingerprint: fp,
                        access: "pending".to_string(),
                    };
                    match srv_clone.store.save_device(&dev) {
                        Ok(()) => Response::ok(req_id, json!({ "id": dev_id, "token": raw_token })),
                        Err(e) => Response::err(req_id, RpcError::internal(e.to_string())),
                    }
                } else {
                    Response::err(
                        req_id,
                        RpcError::permission_denied("only device.pair is allowed on /pair"),
                    )
                };
                if let Ok(encoded) = serde_json::to_string(&resp) {
                    let _ = socket.send(Message::Text(encoded.into())).await;
                }
            }
        }
        let _ = socket.close().await;
    })
}

async fn serve_ws_connection(
    srv: Arc<RpcServer>,
    socket: WebSocket,
    is_local: bool,
    role: ClientRole,
) {
    let id = format!("ws_{}", rand_hex(6));
    let (conn, mut out_rx) = ClientConn::new(id.clone(), is_local, role);
    srv.conns
        .write()
        .expect("conns lock poisoned")
        .insert(id, conn.clone());

    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut bus_rx = srv.bus.subscribe();
    let mut closed = conn.closed_signal();

    let mut writer = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = closed.changed() => {
                    if *closed.borrow() { break; }
                }
                maybe_out = out_rx.recv() => {
                    match maybe_out {
                        Some(frame) => {
                            if ws_tx.send(Message::Text(frame.into())).await.is_err() {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                bus_msg = bus_rx.recv() => {
                    match bus_msg {
                        Ok(frame) => {
                            if ws_tx.send(Message::Text(frame.into())).await.is_err() {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {let _=ws_tx.send(Message::Close(None)).await;break;},
                        Err(_) => break,
                    }
                }
            }
        }
    });

    while let Some(Ok(msg)) = tokio::select! { _=&mut writer=>None, msg=ws_rx.next()=>msg } {
        match msg {
            Message::Text(txt) => {
                let srv_c = srv.clone();
                let conn_c = conn.clone();
                let frame = txt.to_string();
                tokio::spawn(async move {
                    srv_c.dispatch_text(&conn_c, &frame).await;
                });
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    srv.cleanup_conn(&conn);
    writer.abort();
}

/// Serves plain HTTP + WS (loopback only) with graceful shutdown.
pub async fn serve_http(
    listener: TcpListener,
    router: Router,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        while !*shutdown.borrow() {
            if shutdown.changed().await.is_err() {
                break;
            }
        }
    })
    .await
}

/// Serves direct fingerprint-pinned HTTPS + WSS (LAN / Tailscale / ZeroTier)
/// using `DeviceVault::server_tls_config()` and `tokio-rustls`.
pub async fn serve_pinned_tls(
    listener: TcpListener,
    tls_cfg: Arc<rustls::ServerConfig>,
    router: Router,
    mut shutdown: watch::Receiver<bool>,
) -> std::io::Result<()> {
    use hyper_util::rt::{TokioExecutor, TokioIo};
    use hyper_util::server::conn::auto::Builder;
    use tower::ServiceExt;

    let acceptor = TlsAcceptor::from(tls_cfg);
    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return Ok(());
                }
            }
            accepted = listener.accept() => {
                let (tcp, peer_addr) = accepted?;
                let acceptor = acceptor.clone();
                let router = router.clone();
                tokio::spawn(async move {
                    let Ok(tls_stream) = acceptor.accept(tcp).await else {
                        return;
                    };
                    let io = TokioIo::new(tls_stream);
                    let service = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                        let router = router.clone();
                        async move {
                            let mut axum_req = req.map(axum::body::Body::new);
                            axum_req.extensions_mut().insert(ConnectInfo(peer_addr));
                            router.oneshot(axum_req).await
                        }
                    });
                    let _ = Builder::new(TokioExecutor::new())
                        .serve_connection_with_upgrades(io, service)
                        .await;
                });
            }
        }
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn normalize_arch(raw: &str) -> String {
    match raw {
        "x86_64" => "amd64".to_string(),
        "aarch64" => "arm64".to_string(),
        other => other.to_string(),
    }
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn rand_base32_26() -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bytes = [0u8; 26];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes
        .iter()
        .map(|b| ALPHABET[(*b as usize) % ALPHABET.len()] as char)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::PairedDevice;
    use tokio::time::{timeout, Duration};

    #[tokio::test]
    async fn pending_device_ws_rejected_401_and_pty_single_owner_enforced() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(
            1024 * 1024,
            String::new(),
            rover_pty::PtyCallbacks::default(),
        ));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(
            store.clone(),
            pty.clone(),
            bus.clone(),
            Product::embedded_prism_rover(),
            ServerOptions {
                auth_token: "owner-secret".into(),
                auth_disabled: false,
                ..Default::default()
            },
        );

        // Save a pending device (never approved) and verify WS rejects it with 401!
        let pending_tok = "pending-tok-xyz";
        let pending_digest = hex::encode(Sha256::digest(pending_tok.as_bytes()));
        store
            .save_device(&PairedDevice {
                fingerprint: String::new(),
                id: "dev_pending".into(),
                name: "Pending Phone".into(),
                access: "pending".into(),
                digest: pending_digest,
            })
            .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = srv.router(None);
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        use tokio_tungstenite::tungstenite::Message as WsFrame;
        let (invite, _) = srv.create_pairing_invite();
        let token = serde_json::from_str::<Value>(&invite).unwrap()["invite"]
            .as_str()
            .unwrap()
            .to_owned();
        let url = format!("ws://{addr}/pair?token={token}");
        let (mut socket, _) = tokio_tungstenite::connect_async(&url).await.unwrap();
        socket.send(WsFrame::Ping(vec![1].into())).await.unwrap();
        socket
            .send(WsFrame::Text(
                json!({"jsonrpc":"2.0","id":42,"method":"device.pair","params":{"name":"phone"}})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        let paired = timeout(Duration::from_secs(3), async {
            while let Some(Ok(frame)) = socket.next().await {
                if let WsFrame::Text(text) = frame {
                    return serde_json::from_str::<Value>(&text).unwrap();
                }
            }
            panic!("connection closed before pairing")
        })
        .await
        .unwrap();
        assert!(paired["result"]["id"].as_str().is_some());
        assert!(tokio_tungstenite::connect_async(&url).await.is_err());

        let ws_err =
            tokio_tungstenite::connect_async(format!("ws://{addr}/ws?token={pending_tok}"))
                .await
                .expect_err("pending device WS upgrade must be rejected with 401");
        match ws_err {
            tokio_tungstenite::tungstenite::Error::Http(resp) => {
                assert_eq!(resp.status().as_u16(), 401);
            }
            other => panic!("expected HTTP 401 on pending WS upgrade, got: {other:?}"),
        }
        assert_eq!(srv.active_connections(), 0);

        // Now verify PTY single-owner enforcement across two VirtualSessions.
        let mut s1 = srv.open_virtual_session(true, ClientRole::LocalOwner);
        let mut s2 = srv.open_virtual_session(
            false,
            ClientRole::Paired {
                device_id: "dev_ctrl".into(),
                role: Arc::new(|| "control".into()),
            },
        );
        // Create a real PTY session.
        s1.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "pty.create",
                "params": { "cols": 80, "rows": 24 }
            })
            .to_string(),
        )
        .await;
        let create_resp: Value =
            serde_json::from_str(&s1.next_outgoing().await.unwrap()).unwrap();
        let sid = create_resp["result"]["session"]["id"]
            .as_str()
            .expect("pty session id")
            .to_string();

        // s1 attaches -> becomes controller.
        s1.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "pty.attach",
                "params": { "sessionId": sid }
            })
            .to_string(),
        )
        .await;
        let attach1: Value = loop {
            let f: Value = serde_json::from_str(&s1.next_outgoing().await.unwrap()).unwrap();
            if f.get("id") == Some(&json!(2)) {
                break f;
            }
        };
        assert_eq!(attach1["result"]["controlling"], json!(true));

        // s2 tries to send pty.input without taking control -> MUST be rejected!
        s2.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "pty.input",
                "params": { "sessionId": sid, "data": "echo hi\n" }
            })
            .to_string(),
        )
        .await;
        let denied: Value = loop {
            let f: Value = serde_json::from_str(&s2.next_outgoing().await.unwrap()).unwrap();
            if f.get("id") == Some(&json!(3)) {
                break f;
            }
        };
        assert!(
            denied.get("error").is_some(),
            "non-owner pty.input must fail: {denied}"
        );

        // s2 attaches and calls pty.takeControl -> now pty.input succeeds!
        s2.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "pty.attach",
                "params": { "sessionId": sid }
            })
            .to_string(),
        )
        .await;
        loop {
            let f: Value = serde_json::from_str(&s2.next_outgoing().await.unwrap()).unwrap();
            if f.get("id") == Some(&json!(4)) {
                break;
            }
        }
        s2.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "pty.takeControl",
                "params": { "sessionId": sid }
            })
            .to_string(),
        )
        .await;
        let took: Value = loop {
            let f: Value = serde_json::from_str(&s2.next_outgoing().await.unwrap()).unwrap();
            if f.get("id") == Some(&json!(5)) {
                break f;
            }
        };
        assert_eq!(took["result"]["controlling"], json!(true));

        s2.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": 6,
                "method": "pty.input",
                "params": { "sessionId": sid, "data": "echo ok\n" }
            })
            .to_string(),
        )
        .await;
        let ok_in: Value = timeout(Duration::from_secs(3), async {
            loop {
                let f: Value = serde_json::from_str(&s2.next_outgoing().await.unwrap()).unwrap();
                if f.get("id") == Some(&json!(6)) {
                    return f;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(ok_in["result"]["ok"], json!(true));

        let _ = pty.kill(&sid);
        s1.close();
        s2.close();
        srv_task.abort();
    }
}

#[test]
fn origin_policy_matches_complete_local_authority() {
    for (origin, allowed) in [
        ("http://127.0.0.1:5173", true),
        ("tauri://localhost", true),
        ("https://tauri.localhost", true),
        ("http://localhost:wrong", false),
        ("https://example.invalid", false),
        ("null", false),
    ] {
        let mut h = HeaderMap::new();
        h.insert(axum::http::header::ORIGIN, origin.parse().unwrap());
        assert_eq!(loopback_cors_origin(&h).is_some(), allowed);
    }
}
