//! Zero-log Axum HTTP + WSS Trickle ICE coordination server (`prover-coord`).
//!
//! Security red lines:
//! - ZERO business data, ZERO project info, ZERO HTTP access logs.
//! - NO standalone public Admin HTML page (`/` returns JSON-only status).
//! - Strict Fail-Closed No-TURN (`turnEnabled: false`).
//! - Strict `owner_sub` tenant isolation on all WebRTC signaling relays.
//! - Zero-content blind wakeup push (`/api/v1/notify/blind` rejects unknown fields).

use crate::auth::{AuthError, AuthProvider, Identity};
use crate::store::{CoordStore, Device};
use crate::stun::{IpRateLimiter, StunServer};
use axum::body::Bytes;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path as AxumPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use rover_crypto::ed25519_auth::{
    decode_ed25519_pubkey, verify_device_signature, HEADER_DEVICE_ID, HEADER_SIGNATURE,
    HEADER_TIMESTAMP,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlindPushConfig {
    #[serde(default)]
    pub webhook_url: String,
    #[serde(default)]
    pub auth_header: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct CoordServerConfig {
    pub listen_addr: String,
    pub stun_listen_addr: String,
    pub disable_stun: bool,
    pub unix_socket_path: String,
    pub signaling_url: String,
    pub public_stun_addr: String,
    pub allowed_origins: Vec<String>,
    pub trusted_proxies: Vec<String>,
    pub blind_push: BlindPushConfig,
    pub version: String,
}

impl Default for CoordServerConfig {
    fn default() -> Self {
        Self {
            listen_addr: "127.0.0.1:8092".into(),
            stun_listen_addr: "0.0.0.0:3478".into(),
            disable_stun: false,
            unix_socket_path: "/run/prism-rover/prover-coord.sock".into(),
            signaling_url: String::new(),
            public_stun_addr: String::new(),
            allowed_origins: Vec::new(),
            trusted_proxies: vec!["127.0.0.1".into(), "::1".into()],
            blind_push: BlindPushConfig::default(),
            version: env!("CARGO_PKG_VERSION").into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalEnvelope {
    #[serde(rename = "type")]
    pub msg_type: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub from: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub to: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub peers: Vec<PeerSummary>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub code: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerSummary {
    pub device_id: String,
    pub alias: String,
    pub role: String,
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_expires_at: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advertised_endpoints: Vec<String>,
    pub online: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusSnapshot {
    pub service: String,
    pub version: String,
    pub uptime_seconds: i64,
    pub turn_enabled: bool,
    pub signaling_url: String,
    pub stun_endpoints: Vec<String>,
    pub stun_listening: String,
    pub stun_served: u64,
    pub stun_dropped: u64,
    pub online_peers: usize,
    pub total_devices: usize,
    pub revoked_devices: usize,
    pub auth_provider: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecoratedDevice {
    #[serde(flatten)]
    pub device: Device,
    pub online: bool,
}

struct OnlinePeer {
    device: Device,
    tx: mpsc::Sender<String>,
}

#[derive(Debug, Clone, Default)]
pub struct HotReloadableConfig {
    pub signaling_url: String,
    pub public_stun_addr: String,
    pub allowed_origins: Vec<String>,
    pub trusted_proxies: Vec<String>,
    pub blind_push: BlindPushConfig,
}

pub type ReloadConfigHook =
    Arc<dyn Fn() -> Result<HotReloadableConfig, String> + Send + Sync>;

pub struct CoordServer {
    pub cfg: CoordServerConfig,
    runtime_cfg: RwLock<HotReloadableConfig>,
    reload_hook: RwLock<Option<ReloadConfigHook>>,
    pub store: CoordStore,
    pub auth: Option<Arc<dyn AuthProvider>>,
    stun: RwLock<Option<Arc<StunServer>>>,
    limiter: IpRateLimiter,
    push_http: reqwest::Client,
    started: Instant,
    peers_by_id: RwLock<HashMap<String, OnlinePeer>>,
    peers_by_owner: RwLock<HashMap<String, HashSet<String>>>,
}

impl CoordServer {
    pub fn new(
        cfg: CoordServerConfig,
        store: CoordStore,
        auth: Option<Arc<dyn AuthProvider>>,
    ) -> Arc<Self> {
        let push_http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .expect("reqwest client");
        let runtime_cfg = HotReloadableConfig {
            signaling_url: cfg.signaling_url.clone(),
            public_stun_addr: cfg.public_stun_addr.clone(),
            allowed_origins: cfg.allowed_origins.clone(),
            trusted_proxies: cfg.trusted_proxies.clone(),
            blind_push: cfg.blind_push.clone(),
        };
        Arc::new(Self {
            cfg,
            runtime_cfg: RwLock::new(runtime_cfg),
            reload_hook: RwLock::new(None),
            store,
            auth,
            stun: RwLock::new(None),
            limiter: IpRateLimiter::new(20.0, 40.0),
            push_http,
            started: Instant::now(),
            peers_by_id: RwLock::new(HashMap::new()),
            peers_by_owner: RwLock::new(HashMap::new()),
        })
    }

    pub fn runtime_config(&self) -> HotReloadableConfig {
        self.runtime_cfg.read().expect("runtime_cfg lock").clone()
    }

    pub fn set_reload_hook(&self, hook: ReloadConfigHook) {
        *self.reload_hook.write().expect("reload_hook lock") = Some(hook);
    }

    pub fn reload_config(&self) -> Result<Value, String> {
        let hook = self
            .reload_hook
            .read()
            .expect("reload_hook lock")
            .clone()
            .ok_or_else(|| "hot-reload not configured for this server instance".to_string())?;
        let next = hook()?;
        let summary = json!({
            "reloaded": true,
            "signalingUrl": next.signaling_url,
            "publicStunAddr": next.public_stun_addr,
            "allowedOriginsCount": next.allowed_origins.len(),
            "trustedProxiesCount": next.trusted_proxies.len(),
            "blindPushConfigured": !next.blind_push.webhook_url.trim().is_empty(),
        });
        *self.runtime_cfg.write().expect("runtime_cfg lock") = next;
        Ok(summary)
    }

    pub fn attach_stun(&self, stun: Arc<StunServer>) {
        *self.stun.write().expect("stun lock") = Some(stun);
    }

    pub fn stun_addr(&self) -> String {
        self.stun
            .read()
            .expect("stun lock")
            .as_ref()
            .map(|s| s.addr())
            .unwrap_or_default()
    }

    pub fn advertised_stun(&self) -> Vec<String> {
        let rt = self.runtime_config();
        if !rt.public_stun_addr.is_empty() {
            let a = rt.public_stun_addr.trim();
            if a.starts_with("stun:") {
                return vec![a.to_string()];
            }
            return vec![format!("stun:{a}")];
        }
        let local = self.stun_addr();
        if !local.is_empty() {
            return vec![format!("stun:{local}")];
        }
        Vec::new()
    }

    pub fn status(&self) -> StatusSnapshot {
        let rt = self.runtime_config();
        let (served, dropped, listen) = self
            .stun
            .read()
            .expect("stun lock")
            .as_ref()
            .map(|s| {
                let (sv, dr) = s.stats();
                (sv, dr, s.addr())
            })
            .unwrap_or((0, 0, String::new()));
        let online = self.peers_by_id.read().expect("peers lock").len();
        let devices = self.store.list_devices("").unwrap_or_default();
        let total = devices.len();
        let revoked = devices.iter().filter(|d| d.revoked).count();
        StatusSnapshot {
            service: "prover-coord".into(),
            version: self.cfg.version.clone(),
            uptime_seconds: self.started.elapsed().as_secs() as i64,
            turn_enabled: false,
            signaling_url: rt.signaling_url,
            stun_endpoints: self.advertised_stun(),
            stun_listening: listen,
            stun_served: served,
            stun_dropped: dropped,
            online_peers: online,
            total_devices: total,
            revoked_devices: revoked,
            auth_provider: self
                .auth
                .as_ref()
                .map(|a| a.name().to_string())
                .unwrap_or_else(|| "none".into()),
        }
    }

    pub fn decorate_online(&self, devices: Vec<Device>) -> Vec<DecoratedDevice> {
        let peers = self.peers_by_id.read().expect("peers lock");
        devices
            .into_iter()
            .map(|d| {
                let online = peers.contains_key(&d.device_id);
                DecoratedDevice { device: d, online }
            })
            .collect()
    }

    pub fn revoke_and_disconnect(&self, device_id: &str, owner_filter: &str) -> Result<bool, String> {
        let ok = self
            .store
            .revoke_device(device_id, owner_filter)
            .map_err(|e| e.to_string())?;
        if ok {
            let removed = self.peers_by_id.write().expect("peers").remove(device_id);
            if let Some(p) = removed {
                let mut by_owner = self.peers_by_owner.write().expect("owners");
                if let Some(set) = by_owner.get_mut(&p.device.owner_sub) {
                    set.remove(device_id);
                }
            }
        }
        Ok(ok)
    }

    pub fn router(self: Arc<Self>) -> Router {
        Router::new()
            .route("/", get(handle_root))
            .route("/healthz", get(handle_healthz))
            .route("/api/v1/auth/config", get(handle_auth_config))
            .route("/api/v1/auth/exchange", post(handle_auth_exchange))
            .route("/api/v1/tokens", post(handle_create_token))
            .route("/api/v1/devices/register", post(handle_register_device))
            .route("/api/v1/devices", get(handle_list_devices))
            .route("/api/v1/devices/{id}/{action}", post(handle_device_action))
            .route("/api/v1/notify/blind", post(handle_blind_notify))
            .route("/ws/signal", get(handle_signal_ws))
            .route("/api/v1/admin/status", get(handle_admin_status))
            .route("/api/v1/admin/devices", get(handle_admin_devices))
            .route(
                "/api/v1/admin/devices/{id}/revoke",
                post(handle_admin_revoke),
            )
            .route("/api/v1/admin/tokens", post(handle_admin_tokens))
            .with_state(self)
    }

    fn check_rate(&self, headers: &HeaderMap, peer: Option<SocketAddr>) -> bool {
        let rt = self.runtime_config();
        let peer_ip = peer.map(|a| a.ip().to_string());
        let trust_forwarded = peer_ip.as_deref().is_some_and(|ip| {
            rt.trusted_proxies
                .iter()
                .any(|p| p.trim().eq_ignore_ascii_case(ip))
        });
        let ip = if trust_forwarded {
            headers
                .get("x-real-ip")
                .and_then(|v| v.to_str().ok())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .or(peer_ip)
                .unwrap_or_else(|| "unknown".into())
        } else {
            peer_ip.unwrap_or_else(|| "unknown".into())
        };
        self.limiter.allow(&ip)
    }

    async fn authenticate_human(&self, headers: &HeaderMap) -> Result<Identity, AuthError> {
        let Some(auth) = &self.auth else {
            return Err(AuthError::Unauthenticated);
        };
        auth.authenticate_headers(headers).await
    }

    fn authenticate_device(
        &self,
        method: &str,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<Device, (StatusCode, &'static str)> {
        let get = |k: &str| {
            headers
                .get(k)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let device_id = get(&HEADER_DEVICE_ID.to_lowercase());
        let ts_str = get(&HEADER_TIMESTAMP.to_lowercase());
        let sig_str = get(&HEADER_SIGNATURE.to_lowercase());
        if device_id.is_empty() || ts_str.is_empty() || sig_str.is_empty() {
            return Err((StatusCode::UNAUTHORIZED, "invalid device authentication"));
        }
        let dev = self
            .store
            .get_device(&device_id)
            .map_err(|_| (StatusCode::UNAUTHORIZED, "unknown device"))?;
        if dev.revoked {
            return Err((StatusCode::UNAUTHORIZED, "device revoked"));
        }
        verify_device_signature(
            method,
            path,
            &ts_str,
            &sig_str,
            body,
            &dev.ed25519_pubkey,
            Utc::now().timestamp(),
        )
        .map_err(|e| {
            if e.contains("replayed") {
                (StatusCode::UNAUTHORIZED, "replayed request signature")
            } else {
                (StatusCode::UNAUTHORIZED, "invalid device signature")
            }
        })?;
        Ok(dev)
    }

    async fn authenticate_dual_admin(
        &self,
        method: &str,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<(Identity, Device), (StatusCode, &'static str)> {
        let id = self
            .authenticate_human(headers)
            .await
            .map_err(auth_err_status)?;
        if !id.is_admin() {
            return Err((StatusCode::FORBIDDEN, "admin role required"));
        }
        let dev = self.authenticate_device(method, path, headers, body)?;
        if dev.owner_sub != id.user_id {
            return Err((StatusCode::FORBIDDEN, "device owner mismatch"));
        }
        Ok((id, dev))
    }

    fn online_peers_for_owner(&self, owner_sub: &str, exclude_id: &str) -> Vec<PeerSummary> {
        let peers = self.peers_by_id.read().expect("peers");
        let owners = self.peers_by_owner.read().expect("owners");
        let Some(ids) = owners.get(owner_sub) else {
            return Vec::new();
        };
        ids.iter()
            .filter(|id| id.as_str() != exclude_id)
            .filter_map(|id| peers.get(id))
            .map(|p| PeerSummary {
                device_id: p.device.device_id.clone(),
                alias: p.device.alias.clone(),
                role: p.device.role.clone(),
                dtls_fingerprint: p.device.dtls_fingerprint.clone(),
                dtls_expires_at: p.device.dtls_expires_at.clone(),
                advertised_endpoints: p.device.advertised_endpoints.clone(),
                online: true,
            })
            .collect()
    }

    fn broadcast_owner(&self, owner_sub: &str, exclude_id: &str, env: &SignalEnvelope) {
        let Ok(raw) = serde_json::to_string(env) else {
            return;
        };
        let peers = self.peers_by_id.read().expect("peers");
        let owners = self.peers_by_owner.read().expect("owners");
        if let Some(ids) = owners.get(owner_sub) {
            for id in ids {
                if id != exclude_id {
                    if let Some(p) = peers.get(id) {
                        let _ = p.tx.try_send(raw.clone());
                    }
                }
            }
        }
    }

    fn relay_signal(&self, sender: &Device, env: SignalEnvelope) {
        let target = self
            .peers_by_id
            .read()
            .expect("peers")
            .get(&env.to)
            .map(|p| (p.device.clone(), p.tx.clone()));
        let sender_tx = self
            .peers_by_id
            .read()
            .expect("peers")
            .get(&sender.device_id)
            .map(|p| p.tx.clone());
        let Some((tdev, ttx)) = target else {
            if let Some(tx) = sender_tx {
                let err = SignalEnvelope {
                    msg_type: "error".into(),
                    from: String::new(),
                    to: env.to,
                    dtls_fingerprint: String::new(),
                    payload: None,
                    peers: Vec::new(),
                    code: "peer_offline".into(),
                    error: "target device is offline".into(),
                };
                if let Ok(raw) = serde_json::to_string(&err) {
                    let _ = tx.try_send(raw);
                }
            }
            return;
        };
        if tdev.owner_sub != sender.owner_sub {
            if let Some(tx) = sender_tx {
                let err = SignalEnvelope {
                    msg_type: "error".into(),
                    from: String::new(),
                    to: env.to,
                    dtls_fingerprint: String::new(),
                    payload: None,
                    peers: Vec::new(),
                    code: "forbidden_peer".into(),
                    error: "cross-owner signaling is forbidden".into(),
                };
                if let Ok(raw) = serde_json::to_string(&err) {
                    let _ = tx.try_send(raw);
                }
            }
            return;
        }
        let out = SignalEnvelope {
            msg_type: env.msg_type,
            from: sender.device_id.clone(),
            to: tdev.device_id,
            dtls_fingerprint: sender.dtls_fingerprint.clone(),
            payload: env.payload,
            peers: Vec::new(),
            code: String::new(),
            error: String::new(),
        };
        if let Ok(raw) = serde_json::to_string(&out) {
            let _ = ttx.try_send(raw);
        }
    }
}

fn auth_err_status(err: AuthError) -> (StatusCode, &'static str) {
    match err {
        AuthError::Forbidden => (StatusCode::FORBIDDEN, "forbidden"),
        AuthError::ReplayDetected => (StatusCode::UNAUTHORIZED, "timestamp outside replay window"),
        AuthError::InvalidSignature => (StatusCode::UNAUTHORIZED, "invalid signature"),
        AuthError::Unauthenticated | AuthError::Other(_) => {
            (StatusCode::UNAUTHORIZED, "unauthenticated")
        }
    }
}

fn json_err(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

fn with_cors(srv: &CoordServer, headers: &HeaderMap, mut resp: Response) -> Response {
    if let Some(origin) = headers.get("origin").and_then(|v| v.to_str().ok()) {
        let rt = srv.runtime_config();
        let allowed = origin == "tauri://localhost"
            || origin == "http://tauri.localhost"
            || origin == "https://tauri.localhost"
            || origin.starts_with("http://localhost:")
            || origin.starts_with("http://127.0.0.1:")
            || rt
                .allowed_origins
                .iter()
                .any(|o| o.trim().eq_ignore_ascii_case(origin));
        if allowed {
            if let Ok(hv) = HeaderValue::from_str(origin) {
                resp.headers_mut().insert("access-control-allow-origin", hv);
                resp.headers_mut()
                    .insert("vary", HeaderValue::from_static("Origin"));
            }
        }
    }
    resp
}

async fn handle_root(State(srv): State<Arc<CoordServer>>, headers: HeaderMap) -> Response {
    with_cors(
        &srv,
        &headers,
        Json(json!({
            "service": "prover-coord",
            "mode": "zero-log-control-plane",
            "turnEnabled": false,
        }))
        .into_response(),
    )
}

async fn handle_healthz(State(srv): State<Arc<CoordServer>>) -> Response {
    Json(json!({
        "ok": true,
        "turnEnabled": false,
        "uptimeSeconds": srv.started.elapsed().as_secs() as i64,
    }))
    .into_response()
}

async fn handle_auth_config(State(srv): State<Arc<CoordServer>>, headers: HeaderMap) -> Response {
    let (provider, sample) = srv
        .auth
        .as_ref()
        .map(|a| {
            (
                a.name(),
                a.authorize_url("{state}", "{code_challenge}", "{redirect_uri}"),
            )
        })
        .unwrap_or(("none", String::new()));
    let rt = srv.runtime_config();
    with_cors(
        &srv,
        &headers,
        Json(json!({
            "provider": provider,
            "authorizeSample": sample,
            "signalingUrl": rt.signaling_url,
            "stunEndpoints": srv.advertised_stun(),
            "turnEnabled": false,
            "version": srv.cfg.version,
        }))
        .into_response(),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeReq {
    code: String,
    code_verifier: String,
    redirect_uri: String,
}

async fn handle_auth_exchange(
    State(srv): State<Arc<CoordServer>>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(req): Json<ExchangeReq>,
) -> Response {
    if !srv.check_rate(&headers, connect_info.map(|axum::Extension(ConnectInfo(a))| a)) {
        return json_err(StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded");
    }
    let Some(auth) = &srv.auth else {
        return json_err(StatusCode::SERVICE_UNAVAILABLE, "auth provider not configured");
    };
    match auth
        .exchange_code(&req.code, &req.code_verifier, &req.redirect_uri)
        .await
    {
        Ok(res) => with_cors(&srv, &headers, Json(res).into_response()),
        Err(_) => json_err(StatusCode::UNAUTHORIZED, "code exchange failed"),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CreateTokenReq {
    #[serde(default)]
    role: String,
    #[serde(default)]
    ttl_seconds: i64,
}

async fn handle_create_token(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let id = match srv.authenticate_human(&headers).await {
        Ok(id) => id,
        Err(e) => {
            let (st, m) = auth_err_status(e);
            return json_err(st, m);
        }
    };
    let req: CreateTokenReq = serde_json::from_slice(&body).unwrap_or_default();
    let requested_role = req.role.trim();
    if requested_role.eq_ignore_ascii_case("admin") && !id.is_admin() {
        return json_err(StatusCode::FORBIDDEN, "admin role required to mint admin pairing token");
    }
    match srv
        .store
        .create_pairing_token(&id.user_id, requested_role, req.ttl_seconds)
    {
        Ok(tok) => with_cors(&srv, &headers, Json(tok).into_response()),
        Err(_) => json_err(
            StatusCode::INTERNAL_SERVER_ERROR,
            "failed to create pairing token",
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterDeviceReq {
    #[serde(default)]
    pairing_token: String,
    #[serde(default)]
    alias: String,
    #[serde(default)]
    role: String,
    ed25519_pubkey: String,
    dtls_fingerprint: String,
    #[serde(default)]
    dtls_expires_at: String,
    #[serde(default)]
    advertised_endpoints: Vec<String>,
}

async fn handle_register_device(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    Json(req): Json<RegisterDeviceReq>,
) -> Response {
    if decode_ed25519_pubkey(&req.ed25519_pubkey).is_err() {
        return json_err(StatusCode::BAD_REQUEST, "invalid ed25519Pubkey");
    }
    if req.dtls_fingerprint.trim().is_empty() {
        return json_err(StatusCode::BAD_REQUEST, "dtlsFingerprint is required");
    }
    let (owner_sub, role) = if !req.pairing_token.trim().is_empty() {
        match srv.store.consume_pairing_token(&req.pairing_token) {
            Ok(v) => v,
            Err(_) => {
                return json_err(
                    StatusCode::UNAUTHORIZED,
                    "pairing token invalid or expired",
                );
            }
        }
    } else {
        let id = match srv.authenticate_human(&headers).await {
            Ok(id) => id,
            Err(e) => {
                let (st, m) = auth_err_status(e);
                return json_err(st, m);
            }
        };
        let mut r = req.role.clone();
        if r != "host" && r != "client" && r != "admin" {
            r = "client".into();
        }
        if r == "admin" && !id.is_admin() {
            r = "client".into();
        }
        (id.user_id, r)
    };

    let mut alias = req.alias.trim().to_string();
    if alias.is_empty() {
        alias = format!("{role}-device");
    }
    alias.truncate(64);

    match srv.store.register_device(Device {
        device_id: String::new(),
        owner_sub,
        alias,
        role,
        ed25519_pubkey: req.ed25519_pubkey.trim().to_string(),
        dtls_fingerprint: req.dtls_fingerprint.trim().to_string(),
        dtls_expires_at: req.dtls_expires_at.trim().to_string(),
        advertised_endpoints: sanitize_endpoints(&req.advertised_endpoints),
        push_endpoint: String::new(),
        last_seen_at: String::new(),
        revoked: false,
        created_at: String::new(),
    }) {
        Ok(dev) => {
            let rt = srv.runtime_config();
            with_cors(
                &srv,
                &headers,
                Json(json!({
                    "device": dev,
                    "signalingUrl": rt.signaling_url,
                    "stunEndpoints": srv.advertised_stun(),
                    "turnEnabled": false,
                }))
                .into_response(),
            )
        }
        Err(e) => json_err(StatusCode::CONFLICT, &e.to_string()),
    }
}

async fn handle_list_devices(State(srv): State<Arc<CoordServer>>, headers: HeaderMap) -> Response {
    let owner_sub = if headers.get(HEADER_DEVICE_ID.to_lowercase()).is_some() {
        match srv.authenticate_device("GET", "/api/v1/devices", &headers, &[]) {
            Ok(d) => d.owner_sub,
            Err((st, m)) => return json_err(st, m),
        }
    } else {
        match srv.authenticate_human(&headers).await {
            Ok(id) => id.user_id,
            Err(e) => {
                let (st, m) = auth_err_status(e);
                return json_err(st, m);
            }
        }
    };
    match srv.store.list_devices(&owner_sub) {
        Ok(devs) => with_cors(
            &srv,
            &headers,
            Json(json!({ "devices": srv.decorate_online(devs) })).into_response(),
        ),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "failed to list devices"),
    }
}

async fn handle_device_action(
    State(srv): State<Arc<CoordServer>>,
    AxumPath((target_id, action)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/api/v1/devices/{target_id}/{action}");
    match action.as_str() {
        "endpoints" => {
            let dev = match srv.authenticate_device("POST", &path, &headers, &body) {
                Ok(d) => d,
                Err((st, m)) => return json_err(st, m),
            };
            if dev.device_id != target_id {
                return json_err(StatusCode::FORBIDDEN, "device id mismatch");
            }
            let Ok(v) = serde_json::from_slice::<Value>(&body) else {
                return json_err(StatusCode::BAD_REQUEST, "invalid json");
            };
            let eps: Vec<String> = v
                .get("advertisedEndpoints")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let eps = sanitize_endpoints(&eps);
            if srv
                .store
                .update_device_endpoints(&dev.device_id, &eps)
                .is_err()
            {
                return json_err(StatusCode::NOT_FOUND, "device not found");
            }
            if let Some(p) = srv
                .peers_by_id
                .write()
                .expect("peers")
                .get_mut(&dev.device_id)
            {
                p.device.advertised_endpoints = eps;
            }
            with_cors(&srv, &headers, Json(json!({ "ok": true })).into_response())
        }
        "rotate-dtls" => {
            let dev = match srv.authenticate_device("POST", &path, &headers, &body) {
                Ok(d) => d,
                Err((st, m)) => return json_err(st, m),
            };
            if dev.device_id != target_id {
                return json_err(StatusCode::FORBIDDEN, "device id mismatch");
            }
            let Ok(v) = serde_json::from_slice::<Value>(&body) else {
                return json_err(StatusCode::BAD_REQUEST, "invalid json");
            };
            let fp = v
                .get("dtlsFingerprint")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let exp = v
                .get("dtlsExpiresAt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if fp.is_empty() {
                return json_err(StatusCode::BAD_REQUEST, "dtlsFingerprint is required");
            }
            match srv.store.rotate_device_dtls(&dev.device_id, fp, exp) {
                Ok(updated) => {
                    if let Some(p) = srv
                        .peers_by_id
                        .write()
                        .expect("peers")
                        .get_mut(&dev.device_id)
                    {
                        p.device.dtls_fingerprint = updated.dtls_fingerprint.clone();
                        p.device.dtls_expires_at = updated.dtls_expires_at.clone();
                    }
                    with_cors(
                        &srv,
                        &headers,
                        Json(json!({ "device": updated })).into_response(),
                    )
                }
                Err(_) => json_err(StatusCode::NOT_FOUND, "device not found"),
            }
        }
        "push-endpoint" => {
            let dev = match srv.authenticate_device("POST", &path, &headers, &body) {
                Ok(d) => d,
                Err((st, m)) => return json_err(st, m),
            };
            if dev.device_id != target_id {
                return json_err(StatusCode::FORBIDDEN, "device id mismatch");
            }
            let Ok(v) = serde_json::from_slice::<Value>(&body) else {
                return json_err(StatusCode::BAD_REQUEST, "invalid json");
            };
            let endpoint = v
                .get("pushEndpoint")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !endpoint.is_empty() {
                if let Err(reason) = validate_push_endpoint(endpoint) {
                    return json_err(StatusCode::BAD_REQUEST, reason);
                }
            }
            if srv
                .store
                .update_device_push_endpoint(&dev.device_id, endpoint)
                .is_err()
            {
                return json_err(StatusCode::NOT_FOUND, "device not found");
            }
            if let Some(p) = srv
                .peers_by_id
                .write()
                .expect("peers")
                .get_mut(&dev.device_id)
            {
                p.device.push_endpoint = endpoint.to_string();
            }
            with_cors(
                &srv,
                &headers,
                Json(json!({ "ok": true, "registered": !endpoint.is_empty() })).into_response(),
            )
        }
        "revoke" => {
            let id = match srv.authenticate_human(&headers).await {
                Ok(id) => id,
                Err(e) => {
                    let (st, m) = auth_err_status(e);
                    return json_err(st, m);
                }
            };
            let owner_filter = if id.is_admin() { "" } else { &id.user_id };
            match srv.revoke_and_disconnect(&target_id, owner_filter) {
                Ok(true) => with_cors(
                    &srv,
                    &headers,
                    Json(json!({ "revoked": true, "deviceId": target_id })).into_response(),
                ),
                Ok(false) => json_err(StatusCode::NOT_FOUND, "device not found"),
                Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "revoke failed"),
            }
        }
        _ => json_err(StatusCode::NOT_FOUND, "not found"),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlindNotifyPayload {
    device_id: String,
    event_type: String,
}

/// Zero-content blind wakeup push: rejects ANY unknown field so zero business data can leak.
async fn handle_blind_notify(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let dev = match srv.authenticate_device("POST", "/api/v1/notify/blind", &headers, &body) {
        Ok(d) => d,
        Err((st, m)) => return json_err(st, m),
    };
    let Ok(req) = serde_json::from_slice::<BlindNotifyPayload>(&body) else {
        return json_err(
            StatusCode::BAD_REQUEST,
            "blind payload must contain ONLY device_id and event_type",
        );
    };
    if req.device_id != dev.device_id {
        return json_err(StatusCode::FORBIDDEN, "device mismatch");
    }
    if !matches!(
        req.event_type.as_str(),
        "approval_waiting" | "agent_blocked" | "agent_done" | "quota_exhausted"
    ) {
        return json_err(StatusCode::BAD_REQUEST, "unsupported blind event_type");
    }
    let payload = json!({
        "device_id": dev.device_id,
        "event_type": req.event_type,
        "ts": Utc::now().to_rfc3339(),
    });
    let rt = srv.runtime_config();
    let mut delivered = false;
    if !rt.blind_push.webhook_url.trim().is_empty() {
        let mut hreq = srv
            .push_http
            .post(rt.blind_push.webhook_url.trim())
            .json(&payload);
        if !rt.blind_push.auth_header.is_empty() {
            hreq = hreq.header("Authorization", &rt.blind_push.auth_header);
        }
        for (k, v) in &rt.blind_push.headers {
            hreq = hreq.header(k.as_str(), v.as_str());
        }
        if let Ok(resp) = hreq.send().await {
            delivered = resp.status().is_success();
        }
    }
    // Fan out zero-content UnifiedPush / ntfy wakeups concurrently to sibling devices
    // belonging to the same owner that registered a per-device push endpoint.
    let mut device_push_sent = 0usize;
    if let Ok(siblings) = srv.store.list_devices(&dev.owner_sub) {
        let targets: Vec<String> = siblings
            .into_iter()
            .filter(|d| {
                d.device_id != dev.device_id
                    && !d.revoked
                    && !d.push_endpoint.trim().is_empty()
                    && validate_push_endpoint(d.push_endpoint.trim()).is_ok()
            })
            .map(|d| d.push_endpoint.trim().to_string())
            .take(16)
            .collect();
        let mut handles = Vec::with_capacity(targets.len());
        for ep in targets {
            let body_json = payload.clone();
            handles.push(tokio::spawn(async move {
                let Ok(addrs) = resolve_and_validate_push_endpoint(&ep).await else {
                    return false;
                };
                let Ok(parsed) = url::Url::parse(&ep) else {
                    return false;
                };
                let mut builder = reqwest::Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .timeout(Duration::from_secs(5));
                if let Some(url::Host::Domain(host)) = parsed.host() {
                    builder = builder.resolve_to_addrs(host, &addrs);
                }
                let Ok(client) = builder.build() else {
                    return false;
                };
                client
                    .post(parsed)
                    .json(&body_json)
                    .send()
                    .await
                    .is_ok_and(|r| r.status().is_success())
            }));
        }
        for h in handles {
            if matches!(h.await, Ok(true)) {
                device_push_sent += 1;
            }
        }
    }
    srv.broadcast_owner(
        &dev.owner_sub,
        &dev.device_id,
        &SignalEnvelope {
            msg_type: "blind_wakeup".into(),
            from: dev.device_id.clone(),
            to: String::new(),
            dtls_fingerprint: String::new(),
            payload: Some(payload),
            peers: Vec::new(),
            code: String::new(),
            error: String::new(),
        },
    );
    with_cors(
        &srv,
        &headers,
        Json(json!({
            "accepted": true,
            "webhookDelivered": delivered,
            "devicePushSent": device_push_sent,
        }))
        .into_response(),
    )
}

#[derive(Deserialize, Default)]
struct SignalWsQuery {
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    ts: String,
    #[serde(default)]
    sig: String,
}

async fn handle_signal_ws(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    Query(q): Query<SignalWsQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    let mut effective_headers = headers.clone();
    if effective_headers
        .get(HEADER_DEVICE_ID.to_lowercase())
        .is_none()
        && !q.device_id.is_empty()
    {
        if let Ok(v) = HeaderValue::from_str(&q.device_id) {
            effective_headers.insert("x-prover-device-id", v);
        }
        if let Ok(v) = HeaderValue::from_str(&q.ts) {
            effective_headers.insert("x-prover-timestamp", v);
        }
        if let Ok(v) = HeaderValue::from_str(&q.sig) {
            effective_headers.insert("x-prover-signature", v);
        }
    }
    let dev = match srv.authenticate_device("GET", "/ws/signal", &effective_headers, &[]) {
        Ok(d) => d,
        Err((st, m)) => return json_err(st, m),
    };
    ws.max_message_size(256 * 1024)
        .on_upgrade(move |socket| serve_signal_ws(srv, dev, socket))
}

async fn serve_signal_ws(srv: Arc<CoordServer>, dev: Device, socket: WebSocket) {
    let (mut ws_tx, mut ws_rx) = socket.split();
    let (tx, mut rx) = mpsc::channel::<String>(64);

    // Register peer online.
    {
        srv.peers_by_id.write().expect("peers").insert(
            dev.device_id.clone(),
            OnlinePeer {
                device: dev.clone(),
                tx: tx.clone(),
            },
        );
        srv.peers_by_owner
            .write()
            .expect("owners")
            .entry(dev.owner_sub.clone())
            .or_default()
            .insert(dev.device_id.clone());
    }
    let _ = srv.store.touch_device(&dev.device_id);
    srv.broadcast_owner(
        &dev.owner_sub,
        &dev.device_id,
        &SignalEnvelope {
            msg_type: "peer_online".into(),
            from: dev.device_id.clone(),
            to: String::new(),
            dtls_fingerprint: String::new(),
            payload: None,
            peers: vec![PeerSummary {
                device_id: dev.device_id.clone(),
                alias: dev.alias.clone(),
                role: dev.role.clone(),
                dtls_fingerprint: dev.dtls_fingerprint.clone(),
                dtls_expires_at: dev.dtls_expires_at.clone(),
                advertised_endpoints: dev.advertised_endpoints.clone(),
                online: true,
            }],
            code: String::new(),
            error: String::new(),
        },
    );

    // Immediately push online sibling peers under same owner_sub.
    let initial = SignalEnvelope {
        msg_type: "peers".into(),
        from: String::new(),
        to: String::new(),
        dtls_fingerprint: String::new(),
        payload: None,
        peers: srv.online_peers_for_owner(&dev.owner_sub, &dev.device_id),
        code: String::new(),
        error: String::new(),
    };
    if let Ok(raw) = serde_json::to_string(&initial) {
        let _ = tx.try_send(raw);
    }

    let writer = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if ws_tx.send(WsMessage::Text(msg.into())).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(frame)) = ws_rx.next().await {
        let WsMessage::Text(txt) = frame else {
            if matches!(frame, WsMessage::Close(_)) {
                break;
            }
            continue;
        };
        let Ok(env) = serde_json::from_str::<SignalEnvelope>(&txt) else {
            let err = SignalEnvelope {
                msg_type: "error".into(),
                from: String::new(),
                to: String::new(),
                dtls_fingerprint: String::new(),
                payload: None,
                peers: Vec::new(),
                code: "bad_json".into(),
                error: "invalid signaling envelope".into(),
            };
            if let Ok(raw) = serde_json::to_string(&err) {
                let _ = tx.try_send(raw);
            }
            continue;
        };
        match env.msg_type.as_str() {
            "ping" => {
                let _ = srv.store.touch_device(&dev.device_id);
                let pong = SignalEnvelope {
                    msg_type: "pong".into(),
                    from: String::new(),
                    to: String::new(),
                    dtls_fingerprint: String::new(),
                    payload: None,
                    peers: Vec::new(),
                    code: String::new(),
                    error: String::new(),
                };
                if let Ok(raw) = serde_json::to_string(&pong) {
                    let _ = tx.try_send(raw);
                }
            }
            "peer_list" => {
                let list = SignalEnvelope {
                    msg_type: "peers".into(),
                    from: String::new(),
                    to: String::new(),
                    dtls_fingerprint: String::new(),
                    payload: None,
                    peers: srv.online_peers_for_owner(&dev.owner_sub, &dev.device_id),
                    code: String::new(),
                    error: String::new(),
                };
                if let Ok(raw) = serde_json::to_string(&list) {
                    let _ = tx.try_send(raw);
                }
            }
            "offer" | "answer" | "ice_candidate" => {
                if env.to.trim().is_empty() {
                    let err = SignalEnvelope {
                        msg_type: "error".into(),
                        from: String::new(),
                        to: String::new(),
                        dtls_fingerprint: String::new(),
                        payload: None,
                        peers: Vec::new(),
                        code: "missing_to".into(),
                        error: "target device required".into(),
                    };
                    if let Ok(raw) = serde_json::to_string(&err) {
                        let _ = tx.try_send(raw);
                    }
                    continue;
                }
                srv.relay_signal(&dev, env);
            }
            _ => {}
        }
    }

    writer.abort();
    {
        srv.peers_by_id.write().expect("peers").remove(&dev.device_id);
        let mut owners = srv.peers_by_owner.write().expect("owners");
        if let Some(set) = owners.get_mut(&dev.owner_sub) {
            set.remove(&dev.device_id);
            if set.is_empty() {
                owners.remove(&dev.owner_sub);
            }
        }
    }
    srv.broadcast_owner(
        &dev.owner_sub,
        &dev.device_id,
        &SignalEnvelope {
            msg_type: "peer_offline".into(),
            from: dev.device_id.clone(),
            to: String::new(),
            dtls_fingerprint: String::new(),
            payload: None,
            peers: Vec::new(),
            code: String::new(),
            error: String::new(),
        },
    );
}

// ============================================================================
// Dual-Authenticated Admin API (Citadel Admin + Ed25519 Device Signature)
// ============================================================================

async fn handle_admin_status(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
) -> Response {
    if let Err((st, m)) = srv
        .authenticate_dual_admin("GET", "/api/v1/admin/status", &headers, &[])
        .await
    {
        return json_err(st, m);
    }
    with_cors(&srv, &headers, Json(srv.status()).into_response())
}

#[derive(Deserialize, Default)]
struct AdminDevicesQuery {
    #[serde(default)]
    owner_sub: String,
}

async fn handle_admin_devices(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    Query(q): Query<AdminDevicesQuery>,
) -> Response {
    if let Err((st, m)) = srv
        .authenticate_dual_admin("GET", "/api/v1/admin/devices", &headers, &[])
        .await
    {
        return json_err(st, m);
    }
    match srv.store.list_devices(q.owner_sub.trim()) {
        Ok(devs) => with_cors(
            &srv,
            &headers,
            Json(json!({ "devices": srv.decorate_online(devs) })).into_response(),
        ),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "failed to list devices"),
    }
}

async fn handle_admin_revoke(
    State(srv): State<Arc<CoordServer>>,
    AxumPath(device_id): AxumPath<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("/api/v1/admin/devices/{device_id}/revoke");
    if let Err((st, m)) = srv
        .authenticate_dual_admin("POST", &path, &headers, &body)
        .await
    {
        return json_err(st, m);
    }
    match srv.revoke_and_disconnect(&device_id, "") {
        Ok(true) => with_cors(
            &srv,
            &headers,
            Json(json!({ "revoked": true, "deviceId": device_id })).into_response(),
        ),
        Ok(false) => json_err(StatusCode::NOT_FOUND, "device not found"),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "revoke failed"),
    }
}

async fn handle_admin_tokens(
    State(srv): State<Arc<CoordServer>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let (id, _) = match srv
        .authenticate_dual_admin("POST", "/api/v1/admin/tokens", &headers, &body)
        .await
    {
        Ok(v) => v,
        Err((st, m)) => return json_err(st, m),
    };
    let v: Value = serde_json::from_slice(&body).unwrap_or_else(|_| json!({}));
    let owner = v
        .get("ownerSub")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&id.user_id);
    let role = v.get("role").and_then(Value::as_str).unwrap_or("host");
    let ttl = v.get("ttlSeconds").and_then(Value::as_i64).unwrap_or(300);
    match srv.store.create_pairing_token(owner, role, ttl) {
        Ok(tok) => with_cors(&srv, &headers, Json(tok).into_response()),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "failed to create token"),
    }
}

fn sanitize_endpoints(eps: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for raw in eps {
        let e = raw.trim();
        if e.is_empty() || e.len() > 256 || !seen.insert(e.to_string()) {
            continue;
        }
        out.push(e.to_string());
        if out.len() >= 16 {
            break;
        }
    }
    out
}

fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    let [a, b, c, _] = v4.octets();
    !(a == 0 // 0.0.0.0/8 "this network" + unspecified
        || v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || v4.is_unspecified()
        || (a == 100 && (b & 0b1100_0000) == 64) // 100.64.0.0/10 CGNAT (RFC 6598)
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24 IETF protocol assignments
        || (a == 192 && b == 88 && c == 99) // 192.88.99.0/24 6to4 relay anycast
        || (a == 198 && (b & 0xfe) == 18) // 198.18.0.0/15 benchmarking (RFC 2544)
        || a >= 240) // 240.0.0.0/4 reserved + 255.255.255.255 broadcast
}

fn is_public_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return is_public_ipv4(v4);
    }
    let segs = v6.segments();
    // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052): validate embedded IPv4 address.
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0] {
        let embedded = Ipv4Addr::from(((segs[6] as u32) << 16) | (segs[7] as u32));
        return is_public_ipv4(embedded);
    }
    if v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || (segs[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA (RFC 4193)
        || (segs[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        || (segs[0] & 0xffc0) == 0xfec0 // fec0::/10 deprecated site-local
    {
        return false;
    }
    // Fail-closed: only IANA Global Unicast 2000::/3 is publicly routable.
    if (segs[0] & 0xe000) != 0x2000 {
        return false;
    }
    // Reject reserved/documentation/tunneling sub-ranges inside 2000::/3:
    // - 2001:0000::/23 (IETF protocol assignments: Teredo, benchmarking, ORCHID, etc.)
    // - 2001:db8::/32 (RFC 3849 documentation)
    // - 2002::/16 (deprecated 6to4, can encapsulate private IPv4)
    // - 3fff::/20 (RFC 9637 documentation)
    !(segs[0] == 0x2001 && (segs[1] <= 0x01ff || segs[1] == 0x0db8)
        || segs[0] == 0x2002
        || (segs[0] == 0x3fff && segs[1] <= 0x0fff))
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

/// Validates a per-device UnifiedPush / ntfy wakeup URL:
/// strictly HTTPS, no credentials, max 512 chars, and blocks loopback/private/CGNAT/metadata hosts.
pub fn validate_push_endpoint(raw: &str) -> Result<(), &'static str> {
    if raw.len() > 512 {
        return Err("pushEndpoint too long");
    }
    let parsed = url::Url::parse(raw).map_err(|_| "invalid pushEndpoint URL")?;
    if parsed.scheme() != "https" {
        return Err("pushEndpoint must use https://");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("credentials in pushEndpoint URL are forbidden");
    }
    match parsed.host() {
        Some(url::Host::Ipv4(v4)) => {
            if !is_public_ip(IpAddr::V4(v4)) {
                return Err("pushEndpoint IP is private/loopback/metadata");
            }
        }
        Some(url::Host::Ipv6(v6)) => {
            if !is_public_ip(IpAddr::V6(v6)) {
                return Err("pushEndpoint IP is private/loopback/metadata");
            }
        }
        Some(url::Host::Domain(raw_domain)) => {
            let host = raw_domain.trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty()
                || host == "localhost"
                || host.ends_with(".localhost")
                || host.ends_with(".local")
                || host.ends_with(".internal")
                || host == "metadata"
                || host == "metadata.google.internal"
            {
                return Err("pushEndpoint host is not publicly routable");
            }
            if let Ok(ip) = host.parse::<IpAddr>() {
                if !is_public_ip(ip) {
                    return Err("pushEndpoint IP is private/loopback/metadata");
                }
            }
        }
        None => return Err("pushEndpoint missing host"),
    }
    Ok(())
}

async fn resolve_host_and_validate_public(
    host: &str,
    port: u16,
) -> Result<Vec<SocketAddr>, &'static str> {
    let resolved = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| "pushEndpoint DNS resolution timed out")?
    .map_err(|_| "pushEndpoint DNS resolution failed")?;
    let addrs: Vec<SocketAddr> = resolved.collect();
    if addrs.is_empty() {
        return Err("pushEndpoint resolved to no addresses");
    }
    for addr in &addrs {
        if !is_public_ip(addr.ip()) {
            return Err("pushEndpoint resolved to non-public IP");
        }
    }
    Ok(addrs)
}

/// Validates a per-device push endpoint URL, resolves its host via DNS, and verifies
/// EVERY resolved address is strictly public so callers can pin those addresses on connect.
pub async fn resolve_and_validate_push_endpoint(
    raw_url: &str,
) -> Result<Vec<SocketAddr>, &'static str> {
    validate_push_endpoint(raw_url)?;
    let parsed = url::Url::parse(raw_url).map_err(|_| "invalid pushEndpoint URL")?;
    let port = parsed.port_or_known_default().unwrap_or(443);
    let lookup_host = match parsed.host() {
        Some(url::Host::Domain(d)) => d.to_string(),
        Some(url::Host::Ipv4(v4)) => v4.to_string(),
        Some(url::Host::Ipv6(v6)) => v6.to_string(),
        None => return Err("pushEndpoint missing host"),
    };
    resolve_host_and_validate_public(&lookup_host, port).await
}

#[allow(dead_code)]
fn _unused_imports(_: ConnectInfo<SocketAddr>, _: Method) {}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_crypto::ed25519_auth::{
        encode_ed25519_pubkey, sign_device_request, HEADER_DEVICE_ID, HEADER_SIGNATURE,
        HEADER_TIMESTAMP,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;

    #[test]
    fn validate_push_endpoint_blocks_ssrf_ranges_and_accepts_public_ips() {
        // IPv4-mapped IPv6 loopback, private, link-local, CGNAT
        assert!(validate_push_endpoint("https://[::ffff:127.0.0.1]/hook").is_err());
        assert!(validate_push_endpoint("https://[::ffff:7f00:1]/hook").is_err());
        assert!(validate_push_endpoint("https://[::ffff:10.0.0.1]/hook").is_err());
        assert!(validate_push_endpoint("https://[::ffff:169.254.169.254]/latest").is_err());
        assert!(validate_push_endpoint("https://[::ffff:100.64.1.1]/hook").is_err());
        assert!(validate_push_endpoint("https://[::ffff:0.0.0.0]/hook").is_err());

        // CGNAT 100.64.0.0/10
        assert!(validate_push_endpoint("https://100.64.1.1/hook").is_err());
        assert!(validate_push_endpoint("https://100.64.0.0/hook").is_err());
        assert!(validate_push_endpoint("https://100.127.255.255/hook").is_err());
        // Adjacent non-CGNAT public IPs succeed
        assert!(validate_push_endpoint("https://100.63.255.255/hook").is_ok());
        assert!(validate_push_endpoint("https://100.128.0.1/hook").is_ok());

        // IPv6 ULA fc00::/7 and link-local fe80::/10
        assert!(validate_push_endpoint("https://[fd00::1]/hook").is_err());
        assert!(validate_push_endpoint("https://[fc00::1]/hook").is_err());
        assert!(validate_push_endpoint("https://[fe80::1]/hook").is_err());

        // Link-local / cloud metadata 169.254.169.254 & metadata hostnames
        assert!(validate_push_endpoint("https://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_push_endpoint("https://metadata.google.internal/computeMetadata/v1/").is_err());

        // Loopback, private RFC1918, unspecified, multicast, documentation, reserved, NAT64/6to4
        assert!(validate_push_endpoint("https://127.0.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://[::1]/hook").is_err());
        assert!(validate_push_endpoint("https://10.0.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://172.16.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://192.168.1.1/hook").is_err());
        assert!(validate_push_endpoint("https://0.0.0.0/hook").is_err());
        assert!(validate_push_endpoint("https://0.1.2.3/hook").is_err());
        assert!(validate_push_endpoint("https://[::]/hook").is_err());
        assert!(validate_push_endpoint("https://224.0.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://[ff02::1]/hook").is_err());
        assert!(validate_push_endpoint("https://192.0.2.1/hook").is_err());
        assert!(validate_push_endpoint("https://198.51.100.1/hook").is_err());
        assert!(validate_push_endpoint("https://203.0.113.1/hook").is_err());
        assert!(validate_push_endpoint("https://198.18.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://240.0.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://[2001:db8::1]/hook").is_err());
        assert!(validate_push_endpoint("https://[3fff::1]/hook").is_err());
        assert!(validate_push_endpoint("https://[64:ff9b::127.0.0.1]/hook").is_err());
        assert!(validate_push_endpoint("https://[2002:7f00:1::]/hook").is_err());

        // Valid public IPv4 & IPv6 literals accepted
        assert!(validate_push_endpoint("https://1.1.1.1/hook").is_ok());
        assert!(validate_push_endpoint("https://8.8.8.8:8443/hook").is_ok());
        assert!(validate_push_endpoint("https://[2606:4700:4700::1111]/hook").is_ok());
        assert!(validate_push_endpoint("https://[2001:4860:4860::8888]/hook").is_ok());
    }

    #[tokio::test]
    async fn resolve_and_validate_push_endpoint_rejects_localhost_and_accepts_public_ip() {
        // Hostname string guard rejects localhost immediately.
        assert!(resolve_and_validate_push_endpoint("https://localhost/hook")
            .await
            .is_err());
        assert!(resolve_and_validate_push_endpoint("https://[::ffff:127.0.0.1]/hook")
            .await
            .is_err());
        assert!(resolve_and_validate_push_endpoint("https://100.64.1.1/hook")
            .await
            .is_err());
        assert!(resolve_and_validate_push_endpoint("https://[fd00::1]/hook")
            .await
            .is_err());
        assert!(resolve_and_validate_push_endpoint("https://169.254.169.254/latest")
            .await
            .is_err());

        // Exercise actual DNS lookup_host resolution path against "localhost" -> must reject non-public IP.
        let dns_err = resolve_host_and_validate_public("localhost", 443)
            .await
            .expect_err("localhost DNS resolution must be rejected");
        assert_eq!(dns_err, "pushEndpoint resolved to non-public IP");

        // Valid public IPv4 & IPv6 literals resolve and validate cleanly offline.
        let v4_addrs = resolve_and_validate_push_endpoint("https://1.1.1.1/hook")
            .await
            .expect("public IPv4 should pass");
        assert_eq!(
            v4_addrs,
            vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)), 443)]
        );

        let v6_addrs = resolve_and_validate_push_endpoint("https://[2606:4700:4700::1111]:8443/hook")
            .await
            .expect("public IPv6 should pass");
        assert_eq!(
            v6_addrs,
            vec![SocketAddr::new(
                IpAddr::V6("2606:4700:4700::1111".parse().unwrap()),
                8443
            )]
        );
    }

    #[tokio::test]
    async fn blind_push_webhook_does_not_follow_redirects_and_rejects_replayed_requests() {
        let secret_hits = Arc::new(AtomicUsize::new(0));
        let secret_hits_get = secret_hits.clone();
        let secret_hits_post = secret_hits.clone();

        let hook_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hook_addr = hook_listener.local_addr().unwrap();
        let hook_router = Router::new()
            .route(
                "/hook",
                post(move || async move {
                    (
                        StatusCode::FOUND,
                        [("location", "/internal-metadata")],
                    )
                }),
            )
            .route(
                "/internal-metadata",
                get(move || {
                    let hits = secret_hits_get.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        StatusCode::OK
                    }
                })
                .post(move || {
                    let hits = secret_hits_post.clone();
                    async move {
                        hits.fetch_add(1, Ordering::SeqCst);
                        StatusCode::OK
                    }
                }),
            );
        let hook_task = tokio::spawn(async move {
            let _ = axum::serve(hook_listener, hook_router).await;
        });

        let store = CoordStore::open(":memory:").unwrap();
        let signing = ed25519_dalek::SigningKey::from_bytes(&[42u8; 32]);
        let pub_b64 = encode_ed25519_pubkey(&signing.verifying_key());
        let dev = store
            .register_device(Device {
                device_id: "dev_ssrf_test".into(),
                owner_sub: "usr_ssrf".into(),
                alias: "box".into(),
                role: "host".into(),
                ed25519_pubkey: pub_b64,
                dtls_fingerprint: "sha-256 AA:BB".into(),
                dtls_expires_at: String::new(),
                advertised_endpoints: vec![],
                push_endpoint: String::new(),
                last_seen_at: String::new(),
                revoked: false,
                created_at: String::new(),
            })
            .unwrap();

        let srv = CoordServer::new(
            CoordServerConfig {
                blind_push: BlindPushConfig {
                    webhook_url: format!("http://{hook_addr}/hook"),
                    ..Default::default()
                },
                ..Default::default()
            },
            store,
            None,
        );
        let coord_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let coord_addr = coord_listener.local_addr().unwrap();
        let coord_task = tokio::spawn(async move {
            let _ = axum::serve(
                coord_listener,
                srv.router().into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });

        let client = reqwest::Client::new();
        let body = br#"{"device_id":"dev_ssrf_test","event_type":"agent_done"}"#;
        let (h_dev, h_ts, h_sig) = sign_device_request(
            &signing,
            &dev.device_id,
            "POST",
            "/api/v1/notify/blind",
            body,
            Utc::now().timestamp(),
        );

        let resp = client
            .post(format!("http://{coord_addr}/api/v1/notify/blind"))
            .header(HEADER_DEVICE_ID, &h_dev)
            .header(HEADER_TIMESTAMP, &h_ts)
            .header(HEADER_SIGNATURE, &h_sig)
            .body(body.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        let payload: Value = resp.json().await.unwrap();
        assert_eq!(payload["webhookDelivered"], json!(false));
        assert_eq!(
            secret_hits.load(Ordering::SeqCst),
            0,
            "push_http must never follow 30x redirects"
        );

        // Exact replay of the same signed request must be rejected with 401!
        let replay = client
            .post(format!("http://{coord_addr}/api/v1/notify/blind"))
            .header(HEADER_DEVICE_ID, &h_dev)
            .header(HEADER_TIMESTAMP, &h_ts)
            .header(HEADER_SIGNATURE, &h_sig)
            .body(body.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(replay.status(), reqwest::StatusCode::UNAUTHORIZED);
        let replay_body: Value = replay.json().await.unwrap();
        assert_eq!(replay_body["error"], json!("replayed request signature"));

        hook_task.abort();
        coord_task.abort();
    }
}
