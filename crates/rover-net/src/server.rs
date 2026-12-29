//! Axum HTTP + WebSocket + Pinned-TLS JSON-RPC 2.0 server and `VirtualSession`
//! (shared cleanly by both WebSocket and WebRTC P2P `dc_control`).

use crate::access::{
    event_visible_with_access, ClientConn, ClientRole,
    PtyControlRegistry, RoleLookup,
};
use crate::engine_bridge::{CoreReplyPayload, EngineBridge};
use crate::eventbus::EventBus;
use crate::telemetry::TelemetrySampler;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::get;
use axum::{Json, Router};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_rustls::TlsAcceptor;

const MAX_SAFE_CATCHUP_EVENTS: i64 = 5_000;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type MethodHandler =
    Arc<dyn Fn(RpcContext, Value) -> BoxFuture<'static, Result<Value, RpcError>> + Send + Sync>;
pub type DeviceChangedHook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone)]
pub struct RpcContext {
    pub conn: Arc<ClientConn>,
    pub server: Arc<RpcServer>,
}

type ReplayPage = (Vec<rover_protocol::StoredEvent>, i64, bool, i64, i64);

impl RpcContext {
    fn replay_page(&self, epoch: u64, after: i64, limit: i32, cap: i32) -> Result<ReplayPage, RpcError> {
        let conn = &self.conn;
        let access = conn.effective_access();
        if !matches!(access.as_str(), "view" | "control") || self.server.auth_epoch() != epoch {
            return Err(RpcError::permission_denied("permissions changed before sync"));
        }
        let page = self.server.store
            .list_events_after_filtered(after, limit, cap, |ev| {
                event_visible_with_access(&ev.stream, &ev.method, &ev.payload, &conn.role,
                    conn.paired_id(), &access)
            })
            .map_err(|_| RpcError::internal("event replay unavailable"))?;
        if conn.effective_access() != access || self.server.auth_epoch() != epoch {
            return Err(RpcError::permission_denied("permissions changed during sync"));
        }
        Ok(page)
    }

    pub fn command_subject(&self) -> String {
        if self.conn.local {
            "local".to_string()
        } else {
            format!("device:{}", self.conn.paired_id())
        }
    }

    /// This opaque value only detects a change of host or pairing. It is not
    /// a credential and is never used to choose another caller's namespace.
    pub fn receipt_scope(&self) -> String {
        rover_store::canonical_json_digest(&json!([
            self.server.node_info().id,
            self.command_subject(),
        ]))
    }
}

fn pty_view(raw:&Value)->Result<&str,RpcError>{
    match raw.get("viewId"){
        Some(Value::String(id)) if !id.is_empty()&&id.len()<=96=>Ok(id.as_str()),
        None=>Ok("default"),
        _=>Err(RpcError::invalid_params("invalid terminal view ID")),
    }
}
fn pty_size(raw:&Value,key:&str,default:u16)->Result<u16,RpcError>{
    match raw.get(key){
        Some(v)=>v.as_u64().filter(|n| (1..=4096).contains(n)).map(|n|n as u16)
            .ok_or_else(||RpcError::invalid_params("invalid terminal dimensions")),
        None if default>0=>Ok(default),
        _=>Err(RpcError::invalid_params("terminal dimensions required")),
    }
}
fn require_control(ctx:&RpcContext,sid:&str,raw:&Value)->Result<(),RpcError>{
    let expected=raw.get("controlEpoch").and_then(Value::as_u64);
    if expected.is_none()||ctx.server.pty_control.epoch(&ctx.conn,sid,pty_view(raw)?)!=expected {
        return Err(RpcError::permission_denied("watching this terminal; take control before writing"));
    }
    Ok(())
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
    pub tls: bool,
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
            tls: false,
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
    // Serialize the shutdown decision against admission. An accepted
    // shutdown leaves the process alive briefly to flush the RPC reply.
    work: Arc<tokio::sync::RwLock<()>>,
    draining: std::sync::atomic::AtomicBool,
    handlers: RwLock<HashMap<String, MethodHandler>>,
    conns: RwLock<HashMap<String, Arc<ClientConn>>>,
    peer_generation: Arc<AtomicU64>,
    peer_slots: Arc<tokio::sync::Semaphore>,
    auth_epoch: AtomicU64,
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
        // CLI hosts are started explicitly. The desktop closes this gate before
        // serving its private RPC socket, until a paired listener is running.
        let peer_generation = u64::from(product.features.remote_access);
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
            work: Arc::default(),
            draining: Default::default(),
            handlers: RwLock::new(HashMap::new()),
            conns: RwLock::new(HashMap::new()),
            peer_generation: Arc::new(AtomicU64::new(peer_generation)),
            peer_slots: Arc::new(tokio::sync::Semaphore::new(128)),
            auth_epoch: AtomicU64::new(1),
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

    /// RPC handlers, scheduler ticks and webhook delivery all participate.
    /// Avoid awaiting a writer while a callback owns a read permit.
    pub fn admit(&self) -> Option<tokio::sync::OwnedRwLockReadGuard<()>> {
        let permit=self.work.clone().try_read_owned().ok()?;
        (!self.draining.load(Ordering::Acquire)).then_some(permit)
    }

    pub fn reserve_shutdown(&self, force:bool)->Result<Option<tokio::sync::OwnedRwLockWriteGuard<()>>,RpcError>{
        let lease=if force {None} else {
            Some(self.work.clone().try_write_owned().map_err(|_|RpcError::conflict("host is serving a request"))?)
        };
        if self.draining.load(Ordering::Acquire) {return Err(RpcError::conflict("host is already stopping"));}
        Ok(lease)
    }

    pub fn commit_shutdown(&self)->Result<(),RpcError>{
        self.draining.compare_exchange(false,true,Ordering::AcqRel,Ordering::Acquire)
            .map(|_|()).map_err(|_|RpcError::conflict("host is already stopping"))
    }

    pub fn options_snapshot(&self) -> ServerOptions {
        self.options.read().expect("options lock poisoned").clone()
    }

    pub fn remote_enabled(&self) -> bool {
        self.peer_generation.load(Ordering::Acquire) & 1 == 1
    }

    // Odd generations allow paired clients. A pending handshake from a previous
    // listener can never revive an old grant, even after an immediate re-enable.
    pub fn set_remote_enabled(&self, enabled: bool) {
        let enabled = enabled && self.product.features.remote_access;
        let mut invites = self.pairing_invites.write().expect("invites lock poisoned");
        if enabled == self.remote_enabled() {
            return;
        }
        self.peer_generation.fetch_add(1, Ordering::AcqRel);
        invites.clear();
        drop(invites);
        if !enabled {
            self.device_changed("");
        }
    }

    pub(crate) fn guard_role(&self, lookup: RoleLookup) -> RoleLookup {
        let generation = self.peer_generation.clone();
        let current = generation.load(Ordering::Acquire);
        Arc::new(move || {
            if current & 1 == 1 && generation.load(Ordering::Acquire) == current {
                lookup()
            } else {
                String::new()
            }
        })
    }

    pub fn set_coord_info(&self, info: Option<CoordInviteInfo>) {
        *self.coord_info.write().expect("coord_info lock poisoned") = info;
    }

    pub fn coord_info(&self) -> Option<CoordInviteInfo> {
        self.coord_info.read().expect("coord_info lock poisoned").clone()
    }

    /// Creates a 5-minute single-use base32 pairing invitation matching `apps/web/src/transport/pairing.ts`.
    pub fn create_pairing_invite(&self) -> Option<String> {
        let opts = self.options_snapshot();
        let invite = rand_base32_26();
        let expires_dt = Utc::now() + chrono::Duration::minutes(5);
        {
            let mut map = self.pairing_invites.write().expect("invites lock poisoned");
            if !self.remote_enabled() { return None; }
            // Issuing a replacement invalidates any code that might still be on screen.
            map.clear();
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
        // PrismDesign renders and verifies the complete payload on the owner UI.
        serde_json::to_string(&payload).ok()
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

    /// Preview authorization is independent of the WebSocket device roles.
    /// The caller must also verify the actual connection is loopback.
    pub fn verify_owner_bearer(&self, token: &str) -> bool {
        !token.is_empty() && matches!(self.authenticate_token(token, true), Some(ClientRole::LocalOwner))
    }

    pub fn auth_epoch(&self) -> u64 {
        self.auth_epoch.load(Ordering::Acquire)
    }

    pub fn bump_auth_epoch(&self) -> u64 {
        self.auth_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Send only a cache invalidation. No draft identifiers or contents are
    /// broadcast, persisted for replay or routed via the coordinator.
    pub fn notify_continuity(&self, peers: &[String]) {
        let conns: Vec<_> = self.conns.read().expect("conns lock poisoned")
            .values()
            .filter(|c| (c.local && c.paired_id().is_empty()) || peers.iter().any(|id| id == c.paired_id()))
            .cloned()
            .collect();
        for c in conns {
            if c.can_control() {
                let _ = c.notify(rover_protocol::EVENT_CONTINUITY_CHANGED, &json!({}));
            }
        }
    }

    /// An invalidation only, sent directly to the recipient and host.
    pub fn notify_charts_changed(&self, device_id: &str) {
        let conns: Vec<_> = self.conns.read().expect("conns lock poisoned")
            .values().filter(|c| c.local || c.paired_id() == device_id).cloned().collect();
        for c in conns {
            if c.is_active_access() {
                let _ = c.notify(rover_protocol::EVENT_CHART_CHANGED, &json!({}));
            }
        }
    }

    pub fn device_changed(&self, device_id: &str) {
        let epoch = self.bump_auth_epoch();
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
                let _ = c.notify(
                    EVENT_DEVICE_ACCESS_CHANGED,
                    &json!({"access": role, "authEpoch": epoch}),
                );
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

    /// Deliberately excludes host administration, previews and webhook routes.
    /// Even when tunnelled over loopback this entry cannot authenticate an owner.
    pub fn paired_router(self: &Arc<Self>) -> Router {
        Router::new()
            .route("/ws", get(handle_ws_upgrade))
            .route("/pair", get(handle_pair_ws_upgrade))
            .layer(axum::Extension(PairedListener))
            .with_state(self.clone())
    }

    pub fn router(self: &Arc<Self>, extra: Option<Router>) -> Router {
        let mut r = Router::new()
            .route("/healthz", get(handle_healthz))
            .route("/api/info", get(handle_api_info))
            .route("/api/auth/check", get(handle_auth_check).options(auth_check_options))
            .route("/ws", get(handle_ws_upgrade))
            .route("/pair", get(handle_pair_ws_upgrade))
            .with_state(self.clone());
        if let Some(ext) = extra {
            r = r.merge(ext);
        }
        let server = self.clone();
        // Also close non-loopback preview/ticket and webhook routes on a CLI
        // listener. Local administration must remain available to re-enable it.
        r.layer(axum::middleware::from_fn(move |req:axum::extract::Request,next:axum::middleware::Next| {
            let enabled = server.remote_enabled();
            async move {
                if !enabled && !req.extensions().get::<ConnectInfo<SocketAddr>>()
                    .is_some_and(|info| info.0.ip().is_loopback()) {
                    return StatusCode::FORBIDDEN.into_response();
                }
                next.run(req).await
            }
        }))
    }

    /// Opens an in-process `VirtualSession` used by WebRTC P2P `dc_control`.
    pub fn open_virtual_session(
        self: &Arc<Self>,
        local: bool,
        role: ClientRole,
    ) -> VirtualSession {
        let role = match role {
            ClientRole::Paired { device_id, role } => ClientRole::Paired {
                device_id, role: self.guard_role(role),
            },
            other => other,
        };
        let id = format!("virt_{}", rand_hex(6));
        let (conn, out_rx) = ClientConn::new(id.clone(), local, role);
        self.conns
            .write()
            .expect("conns lock poisoned")
            .insert(id, conn.clone());

        if !conn.is_active_access() {
            conn.close();
            return VirtualSession { server: self.clone(), conn, out_rx };
        }
        // Forward authorized EventBus broadcasts to this virtual connection.
        let mut bus_rx = self.bus.subscribe_envelopes();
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
                            Ok(env) => {
                                let access = conn_for_bus.effective_access();
                                if !matches!(access.as_str(), "view" | "control") {
                                    conn_for_bus.close();
                                    break;
                                }
                                if !event_visible_with_access(
                                    &env.stream,
                                    &env.method,
                                    &env.payload,
                                    &conn_for_bus.role,
                                    conn_for_bus.paired_id(), &access,
                                ) {
                                    continue;
                                }
                                let Some(frame) = crate::decision_visibility::frame_for(&env, conn_for_bus.local, &access) else { continue; };
                                if !conn_for_bus.send_raw(frame) {
                                    conn_for_bus.close();
                                    break;
                                }
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                conn_for_bus.close();
                                break;
                            }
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
        if conn.is_closed() { return; }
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
        let outcome = if req.method == rover_protocol::METHOD_ENGINE_QUIT {
            handler(ctx,params).await
        } else if let Some(_permit)=self.admit() {
            handler(ctx,params).await
        } else {
            Err(RpcError::conflict("host is stopping"))
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let is_err = outcome.is_err();
        let resp_bytes = if !is_notification {
            let resp = match outcome {
                Ok(mut val) => {
                    crate::decision_visibility::project_response(conn, &req.method, &mut val);
                    Response::ok(req_id, val)
                },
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
        self.engine.disconnect(conn.id.clone());
    }

    fn authenticate_token(&self, token: &str, is_local: bool) -> Option<ClientRole> {
        let opts = self.options.read().expect("options lock poisoned");
        if opts.auth_disabled && is_local && token.is_empty() {
            return Some(ClientRole::LocalOwner);
        }
        if is_local && !opts.auth_token.is_empty() && constant_time_eq(token.as_bytes(), opts.auth_token.as_bytes()) {
            return Some(ClientRole::LocalOwner);
        }
        drop(opts);

        let generation = self.peer_generation.load(Ordering::Acquire);
        if token.is_empty() || generation & 1 == 0 {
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
                .paired_device(&dev_id_lookup)
                .ok()
                .flatten()
                .filter(|d| matches!(d.access.as_str(), "view" | "control")
                    && constant_time_eq(d.digest.as_bytes(), digest.as_bytes()))
                .map(|d| d.access)
                .unwrap_or_default()
        });
        let role = self.guard_role(lookup);
        (generation == self.peer_generation.load(Ordering::Acquire))
            .then_some(ClientRole::Paired { device_id: dev_id, role })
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
            Ok(json!({"access": ctx.conn.effective_access(),"receiptScope":ctx.receipt_scope()}))
        });

        self.register_method("sync.hello", |ctx, raw| async move {
            let client_auth_epoch = raw.get("authEpoch").and_then(Value::as_u64);
            let p: SyncHelloParams = serde_json::from_value(raw)
                .unwrap_or(SyncHelloParams {
                    client_name: String::new(),
                    client_version: String::new(),
                    last_event_id: 0,
                });
            let auth_epoch = ctx.server.auth_epoch();
            let (oldest, latest) = ctx
                .server
                .store
                .event_id_bounds()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let epoch_changed = client_auth_epoch.is_some_and(|e| e != auth_epoch);
            let log_reset = p.last_event_id > latest;
            let pruned_gap = p.last_event_id > 0 && oldest > 0 && p.last_event_id.saturating_add(1) < oldest;
            let budget_exceeded =
                p.last_event_id > 0 && latest.saturating_sub(p.last_event_id) > MAX_SAFE_CATCHUP_EVENTS;
            let snapshot_required =
                epoch_changed || (p.last_event_id > 0 && (log_reset || pruned_gap || budget_exceeded));

            let (missed, scanned_through, truncated, oldest_id, latest_id) =
                if snapshot_required {
                    (Vec::new(), latest, true, oldest, latest)
                } else if p.last_event_id > 0 {
                    ctx.replay_page(auth_epoch, p.last_event_id, 500, 500)?
                } else {
                    (Vec::new(), latest, false, oldest, latest)
                };
            let res = SyncHelloResult {
                node: ctx.server.node_info(),
                latest_event_id: latest_id,
                missed_events: missed,
                truncated,
                scanned_through: Some(scanned_through),
                auth_epoch: Some(auth_epoch),
                oldest_event_id: Some(oldest_id),
                snapshot_required: Some(snapshot_required),
            };
            serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
        });

        self.register_method("sync.replay", |ctx, raw| async move {
            let client_auth_epoch = raw.get("authEpoch").and_then(Value::as_u64);
            let p: SyncReplayParams = serde_json::from_value(raw)
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            let auth_epoch = ctx.server.auth_epoch();
            let (oldest, latest) = ctx
                .server
                .store
                .event_id_bounds()
                .map_err(|e| RpcError::internal(e.to_string()))?;
            let epoch_changed = client_auth_epoch.is_some_and(|e| e != auth_epoch);
            let log_reset = p.last_event_id > latest;
            let pruned_gap = p.last_event_id > 0 && oldest > 0 && p.last_event_id.saturating_add(1) < oldest;
            let budget_exceeded =
                p.last_event_id > 0 && latest.saturating_sub(p.last_event_id) > MAX_SAFE_CATCHUP_EVENTS;
            let snapshot_required =
                epoch_changed || (p.last_event_id > 0 && (log_reset || pruned_gap || budget_exceeded));

            let (events, scanned_through, has_more, oldest_id, latest_id) =
                if snapshot_required {
                    (Vec::new(), latest, false, oldest, latest)
                } else {
                    let scan_cap = if p.limit <= 0 || p.limit > 1000 {
                        500
                    } else {
                        p.limit.max(200)
                    };
                    ctx.replay_page(auth_epoch, p.last_event_id, p.limit, scan_cap)?
                };
            let res = SyncReplayResult {
                events,
                latest_event_id: latest_id,
                has_more,
                scanned_through: Some(scanned_through),
                auth_epoch: Some(auth_epoch),
                oldest_event_id: Some(oldest_id),
                snapshot_required: Some(snapshot_required),
            };
            serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
        });

        // PTY methods
        self.register_method("pty.list", |ctx, raw| async move {
            let worktree_id = raw
                .get("worktreeId")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let mut list = ctx.server.pty.list(worktree_id);
            list.retain(|pty| crate::access::pty_visible(&ctx.conn.role, &pty.shell));
            Ok(json!({"sessions": list}))
        });

        self.register_method("pty.create", |ctx, raw| async move {
            let is_local_owner = matches!(ctx.conn.role, ClientRole::LocalOwner);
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
            let shell = raw
                .get("shell")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();

            if !is_local_owner {
                if worktree_id.is_empty() {
                    return Err(RpcError::permission_denied(
                        "paired devices must specify a registered worktreeId for PTY",
                    ));
                }
                let wt = ctx
                    .server
                    .store
                    .get_worktree(&worktree_id, true)
                    .map_err(|_| RpcError::not_found("worktree not found"))?;
                let wt_canon = std::fs::canonicalize(&wt.path).map_err(|_| {
                    RpcError::permission_denied("registered worktree path is unavailable")
                })?;
                if cwd.is_empty() {
                    cwd = wt.path;
                } else {
                    let cwd_canon = std::fs::canonicalize(&cwd).map_err(|_| {
                        RpcError::permission_denied("PTY cwd must be an existing path inside the worktree")
                    })?;
                    if !cwd_canon.starts_with(&wt_canon) {
                        return Err(RpcError::permission_denied(
                            "PTY cwd must remain inside the registered worktree",
                        ));
                    }
                    cwd = cwd_canon.to_string_lossy().into_owned();
                }
                if !shell.is_empty() && !is_allowed_paired_pty_shell(&shell) {
                    return Err(RpcError::permission_denied(
                        "paired devices may only launch standard login shells",
                    ));
                }
            } else if cwd.is_empty() && !worktree_id.is_empty() {
                cwd=ctx.server.store.get_worktree(&worktree_id,true)
                    .map_err(|_| RpcError::not_found("worktree not found"))?.path;
            }
            let mut env = std::collections::HashMap::new();
            env.insert("PATH".into(), rover_platform::cli_env::hydrated_path(false));
            if let Some(obj) = raw.get("env").and_then(Value::as_object) {
                for (k, v) in obj {
                    if !is_local_owner && is_dangerous_pty_env_key(k) {
                        continue;
                    }
                    if let Some(sv) = v.as_str() {
                        env.insert(k.clone(), sv.to_string());
                    }
                }
            }
            let target_id = match raw.get("targetId") {
                None => "local",
                Some(Value::String(id)) if id == "local" || id == &ctx.server.options_snapshot().node_id => id.as_str(),
                _ => return Err(RpcError::invalid_params("pty.create only opens a shell on this host")),
            };
            let opts = CreateOptions {
                worktree_id,
                target_id: target_id.to_string(),
                title: raw
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                shell,
                cwd,
                env,
                cols: pty_size(&raw,"cols",120)?,
                rows: pty_size(&raw,"rows",36)?,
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
            if !crate::access::pty_visible(&ctx.conn.role, &handle.metadata().shell) {
                return Err(RpcError::not_found("terminal not found"));
            }
            let view_id=pty_view(&raw)?;
            // The previous watch can be detached AFTER a new attach has
            // succeeded. Each stream must have a different subscriber ID.
            let (init_bytes, seq, dropped, mut rx, sub_id) = handle.attach(None, since_seq);
            let handle_for_detach = handle.clone();
            let sub_for_detach = sub_id.clone();
            if !ctx.conn.track_pty(
                sid.clone(), view_id,
                Box::new(move || {
                    handle_for_detach.detach(&sub_for_detach);
                }),
            ) {return Err(RpcError::invalid_params("terminal watch limit reached or connection closed"));}
            let controls=ctx.server.pty_control.clone();
            let epoch=controls.epoch(&ctx.conn,&sid,view_id);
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
                    // Preserve order under backpressure. If the peer stops
                    // reading, reconnect from its last acknowledged sequence.
                    let packet=json!({"jsonrpc":JSONRPC_VERSION,"method":EVENT_PTY_OUTPUT,"params":notif});
                    if !matches!(tokio::time::timeout(std::time::Duration::from_secs(10),
                        conn.queue_json(&packet)).await,Ok(true)) {
                        conn.close();
                        break;
                    }
                }
                let m = handle_bg.metadata();
                if m.status == "exited" {
                    controls.finish(&sid_bg);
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
                "controlEpoch": epoch,
                "seq": seq,
                "droppedBytes": dropped,
                "controlling": epoch.is_some(),
            }))
        });

        self.register_method("pty.detach", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            let view=pty_view(&raw)?;
            let detached=ctx.conn.detach_pty(sid,view);
            ctx.server.pty_control.release(&ctx.conn,sid,view);
            Ok(json!({"detached": detached}))
        });

        self.register_method("pty.takeControl", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            if !ctx.server.pty.get(sid).is_ok_and(|h| {
                let meta = h.metadata();
                meta.status == "running" && crate::access::pty_visible(&ctx.conn.role, &meta.shell)
            }) {
                return Err(RpcError::not_found("terminal is not running"));
            }
            let epoch=ctx.server.pty_control.acquire(&ctx.conn,sid,pty_view(&raw)?,
                raw.get("ifFree").and_then(Value::as_bool).unwrap_or(false))
                .ok_or_else(||RpcError::permission_denied("attach before taking control or refresh the current owner"))?;
            Ok(json!({"controlling":true,"controlEpoch":epoch}))
        });

        self.register_method("pty.input", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            require_control(&ctx,sid,&raw)?;
            let data = if let Some(b64) = raw.get("dataBase64").and_then(Value::as_str) {
                STANDARD
                    .decode(b64)
                    .map_err(|e| RpcError::invalid_params(format!("invalid base64: {e}")))?
            } else if let Some(txt) = raw.get("data").and_then(Value::as_str) {
                txt.as_bytes().to_vec()
            } else {
                return Err(RpcError::invalid_params("data or dataBase64 is required"));
            };
            let written=data.len();
            let sid=sid.to_owned();
            // A busy shell can block writes. Recheck authority on the
            // blocking worker rather than occupying a Tokio reactor.
            tokio::task::spawn_blocking(move ||{
                require_control(&ctx,&sid,&raw)?;
                ctx.server.pty.write_input(&sid,&data).map_err(|e|RpcError::internal(e.to_string()))
            }).await.map_err(|_|RpcError::internal("terminal input worker failed"))??;
            Ok(json!({"ok":true,"bytesWritten":written}))
        });

        self.register_method("pty.resize", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            require_control(&ctx,sid,&raw)?;
            let cols=pty_size(&raw,"cols",0)?;
            let rows=pty_size(&raw,"rows",0)?;
            ctx.server
                .pty
                .resize(sid, cols, rows)
                .map_err(|e| RpcError::internal(e.to_string()))?;
            if let Ok(session)=ctx.server.pty.get(sid){
                ctx.server.bus.publish_ephemeral(rover_protocol::EVENT_PTY_CHANGED,
                    &json!({"session":session.metadata()}));
            }
            Ok(json!({"ok": true,"rows":rows,"cols":cols}))
        });

        self.register_method("pty.kill", |ctx, raw| async move {
            let sid = raw
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| RpcError::invalid_params("sessionId is required"))?;
            require_control(&ctx,sid,&raw)?;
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
                if let Some((owner,kind,session,view)) = ctx.server.engine.frame_target().await {
                    let mut payload=raw.get("payload").filter(|p|p.is_object()).cloned()
                        .ok_or_else(||RpcError::invalid_params("missing frame"))?;
                    payload["kind"]=json!(kind);
                    payload["sessionId"]=json!(session);
                    payload["viewId"]=json!(view);
                    let _=owner.notify(EVENT_AUTOMATION_FRAME,&payload);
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
    out_rx: crate::outbound::Receiver<String>,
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
        if !self.conn.is_active_access() || *closed.borrow() {
            return None;
        }
        tokio::select! { _=closed.changed()=>None, frame=self.out_rx.recv()=>frame }
    }

    pub fn close(self) { drop(self); }
}

impl Drop for VirtualSession {
    fn drop(&mut self) {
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
    if headers.get_all(axum::http::header::ORIGIN).iter().count()!=1 { return None; }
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

fn extract_request_token(headers: &HeaderMap, q: &WsQuery, is_local: bool) -> String {
    let bearer = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::trim)
        .unwrap_or_default();
    if !bearer.is_empty() {
        return bearer.to_string();
    }
    // Only legacy, origin-less loopback clients use a query string.
    if is_local && !headers.contains_key(axum::http::header::ORIGIN) {
        q.token.clone().unwrap_or_default()
    } else {
        String::new()
    }
}

// Browsers cannot set an Authorization header on a WebSocket. Only the
// local development preview may use this offer. Negotiate the fixed name,
// never the credential. No fallback to this path for native or paired sockets.
const PREVIEW_PROTOCOL: &str = "prismrover.local.v1";

fn preview_origin(headers: &HeaderMap) -> Option<axum::http::HeaderValue> {
    loopback_cors_origin(headers).filter(|o| o.as_bytes().starts_with(b"http://"))
}

fn preview_credentials(headers: &HeaderMap, q: &WsQuery, local: bool) -> Option<String> {
    use axum::http::header::{AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL};
    if !local || q.token.is_some() || headers.contains_key(AUTHORIZATION) {
        return None;
    }
    preview_origin(headers)?;
    let mut offers = headers.get_all(SEC_WEBSOCKET_PROTOCOL).iter();
    let mut protocols = offers.next()?.to_str().ok()?.split(',').map(str::trim);
    if offers.next().is_some() || protocols.next()? != PREVIEW_PROTOCOL {
        return None;
    }
    let value = protocols.next()?.strip_prefix("rover-auth.")?;
    if value.is_empty() || value.len() > 4096 || protocols.next().is_some() {
        return None;
    }
    let token = String::from_utf8(URL_SAFE_NO_PAD.decode(value).ok()?).ok()?;
    (!token.chars().any(char::is_control)).then_some(token)
}

// The auth probe is the only CORS endpoint requiring a preflight. Authorize
// exactly GET with the Authorization header from a local preview page.
async fn auth_check_options(
    peer: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> axum::response::Response {
    use axum::http::header::*;
    let Some(origin) = preview_origin(&headers) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let mut requested = headers.get_all(ACCESS_CONTROL_REQUEST_HEADERS).iter();
    if !peer.is_some_and(|p| p.0.ip().is_loopback())
        || headers.get(ACCESS_CONTROL_REQUEST_METHOD).is_none_or(|m| m != "GET")
        || headers.get_all(ACCESS_CONTROL_REQUEST_METHOD).iter().count()!=1
        || !requested.next().is_some_and(|h| h.as_bytes().eq_ignore_ascii_case(b"authorization"))
        || requested.next().is_some()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut res = StatusCode::NO_CONTENT.into_response();
    let out = res.headers_mut();
    out.insert(ACCESS_CONTROL_ALLOW_ORIGIN,origin);
    out.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET"));
    out.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Authorization"));
    out.insert(VARY, HeaderValue::from_static("Origin"));
    res
}

async fn handle_auth_check(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
) -> impl IntoResponse {
    let is_local = connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);
    let token = extract_request_token(&headers, &q, is_local);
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
    let token = extract_request_token(&headers, &q, is_local);
    if srv.authenticate_token(&token, is_local).is_none() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    Json(srv.node_info()).into_response()
}

fn is_allowed_paired_pty_shell(shell: &str) -> bool {
    let trimmed = shell.trim();
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control() || matches!(c, ';' | '|' | '&' | '`' | '$' | '\n' | '\r'))
    {
        return false;
    }
    let Some(file_name) = std::path::Path::new(trimmed)
        .file_name()
        .and_then(|s| s.to_str())
    else {
        return false;
    };
    let normalized = file_name
        .to_ascii_lowercase()
        .trim_end_matches(".exe")
        .to_string();
    matches!(
        normalized.as_str(),
        "sh" | "bash" | "zsh" | "fish" | "dash" | "ash" | "pwsh" | "powershell" | "cmd"
    )
}

fn is_dangerous_pty_env_key(key: &str) -> bool {
    let upper = key.trim().to_ascii_uppercase();
    upper.is_empty()
        || upper.starts_with("LD_")
        || upper.starts_with("DYLD_")
        || matches!(
            upper.as_str(),
            "PATH"
                | "BASH_ENV"
                | "ENV"
                | "ZDOTDIR"
                | "IFS"
                | "NODE_OPTIONS"
                | "PYTHONSTARTUP"
                | "PYTHONPATH"
                | "PERL5OPT"
                | "PERL5LIB"
                | "RUBYOPT"
                | "GCONV_PATH"
                | "HOSTALIASES"
                | "LOCALDOMAIN"
                | "SHELLOPTS"
                | "PS4"
        )
}

#[derive(Clone)]
struct PairedListener;

async fn handle_ws_upgrade(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    paired: Option<axum::Extension<PairedListener>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if headers.contains_key(axum::http::header::ORIGIN) && loopback_cors_origin(&headers).is_none()
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    // Security: derive locality strictly from the TCP peer SocketAddr, NEVER the spoofable Host header.
    let is_local = paired.is_none() && connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);
    let (token, ws) = if headers.contains_key(axum::http::header::SEC_WEBSOCKET_PROTOCOL) {
        let Some(value) = preview_credentials(&headers, &q, is_local) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        (value, ws.protocols([PREVIEW_PROTOCOL]))
    } else {
        (extract_request_token(&headers, &q, is_local), ws)
    };

    let Some(role) = srv.authenticate_token(&token, is_local) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let permit = if matches!(role, ClientRole::Paired { .. }) {
        let Ok(permit) = srv.peer_slots.clone().try_acquire_owned() else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        Some(permit)
    } else { None };
    ws.max_message_size(2 * 1024 * 1024)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            serve_ws_connection(srv, socket, is_local, role).await;
        })
}

/// Dedicated `/pair` WebSocket endpoint accepting a single-use 5-minute base32 invite token
/// and handling strictly one `device.pair` RPC call before closing.
async fn handle_pair_ws_upgrade(
    State(srv): State<Arc<RpcServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(q): Query<WsQuery>,
    paired: Option<axum::Extension<PairedListener>>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if headers.contains_key(axum::http::header::ORIGIN) && loopback_cors_origin(&headers).is_none()
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let is_local = paired.is_none() && connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false);
    let token = extract_request_token(&headers, &q, is_local);
    let generation = srv.peer_generation.load(Ordering::Acquire);
    if token.is_empty() || generation & 1 == 0 || !srv.consume_pairing_invite(&token) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let srv_clone = srv.clone();
    ws.max_message_size(4096).on_upgrade(move |mut socket| async move {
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
                let resp = if req.jsonrpc == JSONRPC_VERSION && req.method == "device.pair"
                    && srv_clone.peer_generation.load(Ordering::Acquire) == generation {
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

pub(crate) const MAX_INFLIGHT_RPC_PER_CONN: usize = 32;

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

    if !conn.is_active_access() {
        srv.cleanup_conn(&conn);
        return;
    }
    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut bus_rx = srv.bus.subscribe_envelopes();
    let conn_for_writer = conn.clone();
    let mut closed = conn.closed_signal();

    let mut writer = tokio::spawn(async move {
        // Bound slow socket writes independently of the bus and prompt tasks.
        let deadline = std::time::Duration::from_secs(10);
        loop {
            tokio::select! {
                _ = closed.changed() => {
                    if *closed.borrow() { break; }
                }
                maybe_out = out_rx.recv() => {
                    match maybe_out {
                        Some(frame) => {
                            if !conn_for_writer.is_active_access() ||
                                !matches!(tokio::time::timeout(deadline, ws_tx.send(Message::Text(frame.into()))).await, Ok(Ok(()))) {
                                break;
                            }
                        }
                        None => break,
                    }
                }
                bus_msg = bus_rx.recv() => {
                    match bus_msg {
                        Ok(env) => {
                            let access = conn_for_writer.effective_access();
                            if !matches!(access.as_str(), "view" | "control") {
                                let _ = tokio::time::timeout(deadline, ws_tx.send(Message::Close(None))).await;
                                break;
                            }
                            if !event_visible_with_access(
                                &env.stream,
                                &env.method,
                                &env.payload,
                                &conn_for_writer.role,
                                conn_for_writer.paired_id(), &access,
                            ) {
                                continue;
                            }
                            let Some(frame) = crate::decision_visibility::frame_for(&env, conn_for_writer.local, &access) else { continue; };
                            if !matches!(tokio::time::timeout(deadline, ws_tx.send(Message::Text(frame.into()))).await, Ok(Ok(()))) {
                                break;
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {let _ = tokio::time::timeout(deadline, ws_tx.send(Message::Close(None))).await;break;},
                        Err(_) => break,
                    }
                }
            }
        }
    });

    let inflight = Arc::new(tokio::sync::Semaphore::new(MAX_INFLIGHT_RPC_PER_CONN));

    let mut stop = conn.closed_signal();
    while let Some(Ok(msg)) = tokio::select! {
        biased;
        _ = stop.wait_for(|closed| *closed) => None,
        _ = &mut writer => None,
        msg = ws_rx.next() => msg,
    } {
        match msg {
            Message::Text(txt) => {
                let permit = tokio::select! {
                    biased;
                    _ = stop.wait_for(|closed| *closed) => break,
                    _ = &mut writer => break,
                    Ok(permit) = inflight.clone().acquire_owned() => permit,
                };
                let srv_c = srv.clone();
                let conn_c = conn.clone();
                let frame = txt.to_string();
                tokio::spawn(async move {
                    let _permit = permit;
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
    if !listener.local_addr()?.ip().is_loopback() {
        return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "plain HTTP is loopback-only"));
    }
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
    let accepting = Arc::new(tokio::sync::Semaphore::new(96));
    while !*shutdown.borrow() {
        tokio::select! {
            biased;
            _ = shutdown.changed() => return Ok(()),
            accepted = listener.accept() => {
                let (tcp, peer_addr) = accepted?;
                let Ok(permit) = accepting.clone().try_acquire_owned() else { continue };
                let acceptor = acceptor.clone();
                let router = router.clone();
                let mut stopped = shutdown.clone();
                tokio::spawn(async move {
                    let _permit = permit;
                    let deadline = std::time::Duration::from_secs(8);
                    let stream = tokio::select! {
                        _ = stopped.wait_for(|done| *done) => return,
                        result = tokio::time::timeout(deadline, acceptor.accept(tcp)) => match result {
                            Ok(Ok(stream)) => stream,
                            _ => return,
                        },
                    };
                    let service = hyper::service::service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                        let router = router.clone();
                        async move {
                            let mut axum_req = req.map(axum::body::Body::new);
                            axum_req.extensions_mut().insert(ConnectInfo(peer_addr));
                            router.oneshot(axum_req).await
                        }
                    });
                    let mut builder = Builder::new(TokioExecutor::new());
                    builder.http1().timer(hyper_util::rt::TokioTimer::new()).header_read_timeout(deadline);
                    tokio::select! {
                        _ = stopped.wait_for(|done| *done) => (),
                        _ = builder.serve_connection_with_upgrades(TokioIo::new(stream), service) => (),
                    }
                });
            }
        }
    }
    Ok(())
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
        let invite = srv.create_pairing_invite().unwrap();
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
        for bad in [json!("ssh_remote"),json!("different-node"),json!(false)] {
            let result = call_vs(&mut s1,99,"pty.create",json!({"targetId":bad})).await;
            assert_eq!(result["error"]["code"], -32602);
            assert!(pty.list("").is_empty());
        }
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

        // Attaching alone, even as local owner, never grants input privileges.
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
        assert_eq!(attach1["result"]["controlling"],json!(false));
        for method in ["pty.input","pty.resize","pty.kill"] {
            let denied=call_vs(&mut s1,20,method,json!({"sessionId":sid,"data":"x","cols":99,"rows":55})).await;
            assert!(denied.get("error").is_some(),"{denied:?}");
        }
        assert_eq!(pty.get(&sid).unwrap().metadata().cols,80);
        let original=call_vs(&mut s1,21,"pty.takeControl",json!({"sessionId":sid})).await["result"]["controlEpoch"].as_u64().unwrap();
        for view in ["default","default","drawer"] {
            let replay=call_vs(&mut s1,22,"pty.attach",json!({"sessionId":sid,"viewId":view})).await;
            assert_eq!(replay["result"]["controlling"],json!(view=="default"));
            assert_eq!(pty.get(&sid).unwrap().metadata().attached_clients,1);
        }
        call_vs(&mut s1,23,"pty.detach",json!({"sessionId":sid,"viewId":"drawer"})).await;
        assert_eq!(pty.get(&sid).unwrap().metadata().attached_clients,1);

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
                "params": { "sessionId": sid, "data": "echo ok\n", "controlEpoch": took["result"]["controlEpoch"] }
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

        // Reacquisition by the original connection does not resurrect stale
        // packets, and replay without authority cannot mutate the remote size.
        let attempt=call_vs(&mut s1,24,"pty.takeControl",json!({"sessionId":sid,"ifFree":true})).await;
        assert!(attempt.get("error").is_some());
        let again=call_vs(&mut s1,25,"pty.takeControl",json!({"sessionId":sid})).await;
        let epoch=again["result"]["controlEpoch"].as_u64().unwrap();
        assert_ne!(original,epoch);
        for method in ["pty.resize","pty.input","pty.kill"]{
            let bad=call_vs(&mut s1,26,method,json!({"sessionId":sid,"controlEpoch":original,"cols":62,"rows":23,"data":"x"})).await;
            assert!(bad.get("error").is_some());
        }
        let ok=call_vs(&mut s1,27,"pty.resize",json!({"sessionId":sid,"controlEpoch":epoch,"cols":88,"rows":21})).await;
        assert_eq!(ok["result"]["cols"],88);
        let detached=call_vs(&mut s1,28,"pty.detach",json!({"sessionId":sid})).await;
        assert_eq!(detached["result"]["detached"],true);
        assert_eq!(pty.get(&sid).unwrap().metadata().status,"running");
        let observed=call_vs(&mut s2,29,"pty.attach",json!({"sessionId":sid})).await;
        assert_eq!(observed["result"]["controlling"],false);
        assert_eq!(observed["result"]["session"]["cols"],88);
        let _ = pty.kill(&sid);
        s1.close();
        s2.close();
        srv_task.abort();
    }

    async fn call_vs(vs: &mut VirtualSession, id: i64, method: &str, params: Value) -> Value {
        vs.handle_incoming(
            &json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            })
            .to_string(),
        )
        .await;
        timeout(Duration::from_secs(3), async {
            loop {
                let raw = vs.next_outgoing().await.expect("session closed unexpectedly");
                let v: Value = serde_json::from_str(&raw).unwrap();
                if v.get("id") == Some(&json!(id)) {
                    return v;
                }
            }
        })
        .await
        .expect("rpc call timed out")
    }

    #[tokio::test]
    async fn stalled_virtual_peer_is_closed_and_catches_up_without_blocking_its_sibling() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(1024, String::new(), Default::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(store, pty, bus.clone(), Product::embedded_prism_rover(), Default::default());
        let mut slow = srv.open_virtual_session(true, ClientRole::LocalOwner);
        let mut fast = srv.open_virtual_session(true, ClientRole::LocalOwner);
        let mark = bus.publish_durable("test",rover_protocol::EVENT_THREAD_EVENT,&json!({"first":true})).unwrap();
        let _ = slow.next_outgoing().await.unwrap();
        let _ = fast.next_outgoing().await.unwrap();
        timeout(Duration::from_secs(4),async {
            for i in 0..350 {
                bus.publish_ephemeral(rover_protocol::EVENT_THREAD_EVENT,&json!({"progress":i}));
                let delivered = fast.next_outgoing().await.unwrap();
                assert_eq!(serde_json::from_str::<Value>(&delivered).unwrap()["params"]["progress"],i);
            }
        }).await.expect("slow peer stopped the fast one");
        assert!(slow.conn().is_closed());
        assert!(slow.next_outgoing().await.is_none());
        drop(slow);
        let final_row=bus.publish_durable("test",rover_protocol::EVENT_THREAD_EVENT,&json!({"end":true})).unwrap();
        let delivered=fast.next_outgoing().await.unwrap();
        assert_eq!(serde_json::from_str::<Value>(&delivered).unwrap()["eventId"],final_row.event_id);
        let mut next=srv.open_virtual_session(true,ClientRole::LocalOwner);
        let replay=call_vs(&mut next,99,"sync.replay",json!({"lastEventId":mark.event_id,"limit":50})).await;
        assert_eq!(replay["result"]["events"].as_array().unwrap().len(),1);
        assert_eq!(replay["result"]["events"][0]["eventId"],final_row.event_id);
        drop((next,fast));
        assert_eq!(srv.active_connections(),0);
    }

    #[tokio::test]
    async fn replay_checks_access_around_the_page_without_locking_per_event() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(1024, String::new(), Default::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let server = RpcServer::new(store, pty, bus.clone(), Product::embedded_prism_rover(),
            ServerOptions::default());
        for n in 0..100 {
            bus.publish_durable("thread:t", rover_protocol::EVENT_THREAD_EVENT, &json!({"index":n})).unwrap();
        }
        let calls = Arc::new(AtomicU64::new(0));
        let during_read = calls.clone();
        let (conn, _rx) = ClientConn::new("peer".into(), false, ClientRole::Paired {
            device_id: "device".into(),
            role: Arc::new(move || {
                if during_read.fetch_add(1, Ordering::Relaxed) < 3 { "control" } else { "view" }.into()
            }),
        });
        let epoch = server.auth_epoch();
        let ctx = RpcContext { server, conn };
        let page = ctx.replay_page(epoch, 0, 100, 100).unwrap();
        assert_eq!(page.0.len(), 100);
        // The authorization callback can read the same DB as the scan.
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert!(ctx.replay_page(epoch, 0, 100, 100).is_err());
        assert_eq!(calls.load(Ordering::Relaxed), 4);
    }

    #[tokio::test]
    async fn reusing_a_device_id_cannot_restore_a_previous_connection() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(1024, String::new(), Default::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(store.clone(), pty, bus, Product::embedded_prism_rover(),
            ServerOptions::default());
        srv.set_remote_enabled(true);
        let mut phone = PairedDevice {
            id: "peer".into(), name: "phone".into(), access: "control".into(),
            digest: hex::encode(Sha256::digest(b"first")),
            fingerprint: "12".repeat(32),
        };
        store.save_device(&phone).unwrap();
        let role = srv.authenticate_token("first", true).unwrap();
        let old = srv.open_virtual_session(true, role);
        let lookup = crate::p2p::store_peer_authorizer(store.clone());
        let (_, check) = lookup(&phone.fingerprint).unwrap();
        assert!(old.conn().can_control());
        assert_eq!(check(), "control");
        phone.access = "view".into();
        store.save_device(&phone).unwrap();
        assert_eq!(old.conn().effective_access(), "view");
        assert_eq!(check(), "view");
        phone.access = "revoke".into();
        store.save_device(&phone).unwrap();
        assert!(store.paired_device(&phone.id).unwrap().is_none());
        phone.access = "control".into();
        phone.digest = hex::encode(Sha256::digest(b"next"));
        phone.fingerprint = "34".repeat(32);
        store.save_device(&phone).unwrap();
        assert!(!old.conn().is_active_access());
        assert!(check().is_empty());
        assert!(srv.authenticate_token("next", true).is_some());
        assert!(lookup(&phone.fingerprint).is_some());
    }

    #[tokio::test]
    async fn remote_switch_denies_nonlocal_owner_and_invalidates_resumptions() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(1024, String::new(), Default::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(store.clone(), pty, bus, Product::embedded_prism_rover(),
            ServerOptions { auth_token: "owner".into(), ..Default::default() });
        assert!(srv.authenticate_token("owner", true).is_some());
        assert!(srv.authenticate_token("owner", false).is_none());
        srv.set_remote_enabled(true);
        store.save_device(&rover_protocol::PairedDevice {
            id: "phone".into(),
            name: "phone".into(),
            digest: hex::encode(Sha256::digest(b"peer")),
            fingerprint: String::new(),
            access: "control".into(),
        }).unwrap();
        let role = srv.authenticate_token("peer", true).unwrap();
        let old = srv.open_virtual_session(false, role.clone());
        let owner = srv.open_virtual_session(true, ClientRole::LocalOwner);
        let invite = srv.create_pairing_invite().unwrap();
        let invite: Value = serde_json::from_str(&invite).unwrap();
        assert!(old.conn().can_control());
        let epoch = srv.auth_epoch();
        srv.set_remote_enabled(false);
        assert!(old.conn().is_closed());
        assert!(!old.conn().can_control());
        assert!(!owner.conn().is_closed());
        assert!(srv.auth_epoch() > epoch);
        assert!(srv.authenticate_token("peer", true).is_none());
        assert!(srv.authenticate_token("peer", false).is_none());
        srv.set_remote_enabled(true);
        assert!(!srv.consume_pairing_invite(invite["invite"].as_str().unwrap()));
        assert!(!old.conn().method_allowed("node.info"));
        let late = srv.open_virtual_session(false, role);
        assert!(late.conn().is_closed());
        assert!(srv.authenticate_token("peer", true).is_some());
        drop((old, late, owner));
        assert_eq!(srv.active_connections(), 0);
    }

    #[tokio::test]
    async fn live_eventbus_and_replay_filter_private_events_consistently_with_scanned_through_and_auth_epoch() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(
            1024 * 1024,
            String::new(),
            rover_pty::PtyCallbacks::default(),
        ));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(
            store.clone(),
            pty,
            bus.clone(),
            Product::embedded_prism_rover(),
            ServerOptions::default(),
        );

        let role_b = Arc::new(std::sync::Mutex::new(String::from("view")));
        let role_b_lookup = role_b.clone();
        let mut owner_a = srv.open_virtual_session(true, ClientRole::LocalOwner);
        let mut paired_b = srv.open_virtual_session(
            false,
            ClientRole::Paired {
                device_id: "dev_b".into(),
                role: Arc::new(move || role_b_lookup.lock().unwrap().clone()),
            },
        );

        // Publish public 1, private 2, public 3 while A and B are both online.
        let e1 = bus
            .publish_durable("thread:t1", rover_protocol::EVENT_THREAD_EVENT, &json!({"msg": "pub-1"}))
            .unwrap();
        let e2 = bus
            .publish_durable(
                "private:drafts",
                rover_protocol::EVENT_THREAD_EVENT,
                &json!({"ownerOnly": true, "secret": "private-draft-marker"}),
            )
            .unwrap();
        let e3 = bus
            .publish_durable("thread:t1", rover_protocol::EVENT_THREAD_EVENT, &json!({"msg": "pub-3"}))
            .unwrap();

        // Owner A receives all 3 live events in order [e1, e2, e3].
        let mut a_live = Vec::new();
        for _ in 0..3 {
            let v: Value =
                serde_json::from_str(&timeout(Duration::from_secs(2), owner_a.next_outgoing()).await.unwrap().unwrap())
                    .unwrap();
            a_live.push(v["eventId"].as_i64().unwrap());
        }
        assert_eq!(a_live, vec![e1.event_id, e2.event_id, e3.event_id]);

        // Restricted paired B receives ONLY [e1, e3] live — ZERO private content!
        let mut b_live = Vec::new();
        for _ in 0..2 {
            let raw = timeout(Duration::from_secs(2), paired_b.next_outgoing())
                .await
                .unwrap()
                .unwrap();
            assert!(
                !raw.contains("private-draft-marker"),
                "private event leaked to paired client B: {raw}"
            );
            let v: Value = serde_json::from_str(&raw).unwrap();
            b_live.push(v["eventId"].as_i64().unwrap());
        }
        assert_eq!(b_live, vec![e1.event_id, e3.event_id]);

        // Reconnect sync.hello from cursor 0/baseline -> test sync.hello & sync.replay with lastEventId = e1 - 1 (or after baseline).
        // Seed a baseline event first or test from lastEventId = e1.event_id -> B gets [e3] with scannedThrough = e3!
        let hello_b = call_vs(
            &mut paired_b,
            10,
            "sync.hello",
            json!({ "clientName": "mobile", "clientVersion": "0.2.0", "lastEventId": e1.event_id }),
        )
        .await;
        let hello_b_str = hello_b.to_string();
        assert!(!hello_b_str.contains("private-draft-marker"));
        let b_missed: Vec<i64> = hello_b["result"]["missedEvents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["eventId"].as_i64().unwrap())
            .collect();
        assert_eq!(b_missed, vec![e3.event_id]);
        assert_eq!(hello_b["result"]["scannedThrough"], json!(e3.event_id));
        assert_eq!(hello_b["result"]["oldestEventId"], json!(e1.event_id));
        assert_eq!(hello_b["result"]["authEpoch"], json!(1));
        assert_eq!(hello_b["result"]["snapshotRequired"], json!(false));

        // Owner A calling sync.replay from 0 sees [e1, e2, e3]; B sees [e1, e3] with scannedThrough = e3.
        let replay_a = call_vs(&mut owner_a, 11, "sync.replay", json!({ "lastEventId": 0, "limit": 50 })).await;
        assert_eq!(
            replay_a["result"]["events"].as_array().unwrap().len(),
            3
        );
        let replay_b = call_vs(&mut paired_b, 12, "sync.replay", json!({ "lastEventId": 0, "limit": 50 })).await;
        assert!(!replay_b.to_string().contains("private-draft-marker"));
        let b_replay_ids: Vec<i64> = replay_b["result"]["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["eventId"].as_i64().unwrap())
            .collect();
        assert_eq!(b_replay_ids, vec![e1.event_id, e3.event_id]);
        assert_eq!(replay_b["result"]["scannedThrough"], json!(e3.event_id));
        assert_eq!(replay_b["result"]["snapshotRequired"], json!(false));

        // Authorization change bumps auth_epoch and notifies paired_b; stale authEpoch triggers snapshotRequired = true.
        *role_b.lock().unwrap() = "control".into();
        srv.device_changed("dev_b");
        assert_eq!(srv.auth_epoch(), 2);
        let access_notif: Value = serde_json::from_str(
            &timeout(Duration::from_secs(2), paired_b.next_outgoing())
                .await
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(access_notif["method"], rover_protocol::EVENT_DEVICE_ACCESS_CHANGED);
        assert_eq!(access_notif["params"]["access"], json!("control"));
        assert_eq!(access_notif["params"]["authEpoch"], json!(2));

        let stale_epoch_hello = call_vs(
            &mut paired_b,
            13,
            "sync.hello",
            json!({
                "clientName": "mobile",
                "clientVersion": "0.2.0",
                "lastEventId": e1.event_id,
                "authEpoch": 1
            }),
        )
        .await;
        assert_eq!(stale_epoch_hello["result"]["authEpoch"], json!(2));
        assert_eq!(stale_epoch_hello["result"]["snapshotRequired"], json!(true));

        // Revoking B closes B's session immediately and increments auth_epoch again.
        *role_b.lock().unwrap() = "revoke".into();
        srv.device_changed("dev_b");
        assert_eq!(srv.auth_epoch(), 3);
        assert!(paired_b.conn().is_closed());

        owner_a.close();
        paired_b.close();
    }

    #[tokio::test]
    async fn sync_hello_flags_snapshot_required_on_pruned_history_and_exceeded_catchup_budget() {
        let store = Arc::new(Store::open(":memory:").unwrap());
        let pty = Arc::new(PtyManager::new(
            1024 * 1024,
            String::new(),
            rover_pty::PtyCallbacks::default(),
        ));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(
            store.clone(),
            pty,
            bus,
            Product::embedded_prism_rover(),
            ServerOptions::default(),
        );
        let mut owner = srv.open_virtual_session(true, ClientRole::LocalOwner);

        // Insert 5005 events so gap > MAX_SAFE_CATCHUP_EVENTS (5000).
        for i in 0..5005 {
            store
                .append_event("public", rover_protocol::EVENT_THREAD_EVENT, &json!({"i": i}))
                .unwrap();
        }
        let hello_big_gap = call_vs(
            &mut owner,
            1,
            "sync.hello",
            json!({ "clientName": "desk", "clientVersion": "0.2.0", "lastEventId": 1 }),
        )
        .await;
        assert_eq!(hello_big_gap["result"]["snapshotRequired"], json!(true));
        assert_eq!(hello_big_gap["result"]["latestEventId"], json!(5005));
        assert_eq!(hello_big_gap["result"]["scannedThrough"], json!(5005));
        assert_eq!(hello_big_gap["result"]["missedEvents"].as_array().unwrap().len(), 0);

        // Within budget (600 events behind) paginates cleanly with snapshotRequired == false.
        let hello_ok = call_vs(
            &mut owner,
            2,
            "sync.hello",
            json!({ "clientName": "desk", "clientVersion": "0.2.0", "lastEventId": 4405 }),
        )
        .await;
        assert_eq!(hello_ok["result"]["snapshotRequired"], json!(false));
        assert_eq!(hello_ok["result"]["truncated"], json!(true));
        assert_eq!(hello_ok["result"]["scannedThrough"], json!(4905));
        assert_eq!(hello_ok["result"]["missedEvents"].as_array().unwrap().len(), 500);

        let page2 = call_vs(
            &mut owner,
            3,
            "sync.replay",
            json!({ "lastEventId": 4905, "limit": 500 }),
        )
        .await;
        assert_eq!(page2["result"]["snapshotRequired"], json!(false));
        assert_eq!(page2["result"]["hasMore"], json!(false));
        assert_eq!(page2["result"]["scannedThrough"], json!(5005));
        assert_eq!(page2["result"]["events"].as_array().unwrap().len(), 100);

        owner.close();
    }

    #[test]
    fn browser_auth_cannot_be_mixed_with_native_credentials_or_used_by_a_paired_listener() {
        use axum::http::header::{AUTHORIZATION, ORIGIN, SEC_WEBSOCKET_PROTOCOL};
        let mut h = HeaderMap::new();
        let offer = format!("{PREVIEW_PROTOCOL}, rover-auth.{}",URL_SAFE_NO_PAD.encode("local-test"));
        h.insert(SEC_WEBSOCKET_PROTOCOL, offer.parse().unwrap());
        let clean = WsQuery {token:None};
        let legacy = WsQuery {token:Some("old".into())};
        assert!(preview_credentials(&h,&clean,true).is_none());
        h.insert(ORIGIN,"http://localhost:7300".parse().unwrap());
        assert_eq!(preview_credentials(&h,&clean,true).as_deref(),Some("local-test"));
        assert!(extract_request_token(&h,&legacy,true).is_empty());
        assert!(preview_credentials(&h,&legacy,true).is_none());
        assert!(preview_credentials(&h,&clean,false).is_none());
        h.insert(AUTHORIZATION,"Bearer local-test".parse().unwrap());
        assert!(preview_credentials(&h,&clean,true).is_none());
        h.remove(AUTHORIZATION);
        h.insert(ORIGIN,"tauri://localhost".parse().unwrap());
        assert!(preview_credentials(&h,&clean,true).is_none());
        h.insert(ORIGIN,"http://localhost:7300".parse().unwrap());
        h.append(SEC_WEBSOCKET_PROTOCOL, offer.parse().unwrap());
        assert!(preview_credentials(&h,&clean,true).is_none());
        h.append(ORIGIN,"http://localhost:7300".parse().unwrap());
        assert!(loopback_cors_origin(&h).is_none());
    }

    #[test]
    fn query_token_is_only_accepted_on_loopback_connections() {
        let q = WsQuery {
            token: Some("secret-tok".into()),
        };
        let empty_headers = HeaderMap::new();
        assert_eq!(extract_request_token(&empty_headers, &q, true), "secret-tok");
        assert_eq!(extract_request_token(&empty_headers, &q, false), "");

        let mut auth_headers = HeaderMap::new();
        auth_headers.insert(
            axum::http::header::AUTHORIZATION,
            "Bearer header-tok".parse().unwrap(),
        );
        assert_eq!(extract_request_token(&auth_headers, &q, false), "header-tok");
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
