use crate::storage::NativeVault;
use crate::tls_pin::build_pinned_tls_config;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectNodeParams {
    pub rtc: Option<crate::rtc::Route>,
    pub ssh_gateway: Option<String>,
    pub node_id: String,
    pub ws_url: String,
    pub auth_token: Option<String>,
    pub expected_host: Option<String>,
    pub previous_fingerprint: Option<String>,
    pub pinned_fingerprint: Option<String>,
    pub link_kind: Option<String>, // lan_direct | tailscale_direct | zerotier_direct | p2p_ipv6 | ssh_gateway
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    pub node_id: String,
    pub ws_url: String,
    pub link_kind: String,
    pub pinned_fingerprint: Option<String>,
    pub connected: bool,
    pub turn_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RpcEventEnvelope {
    pub node_id: String,
    pub method: String,
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StunProbeResult {
    pub reachable: bool,
    pub stun_addr: String,
    pub mapped_ip: Option<String>,
    pub mapped_port: Option<u16>,
    pub rtt_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkDiagnosis {
    pub turn_enabled: bool,
    pub ipv6_available: bool,
    pub stun: Option<StunProbeResult>,
    pub summary: String,
    pub recommendations: Vec<String>,
}

type Waiter = oneshot::Sender<Result<Value, String>>;
type Pending = Arc<std::sync::Mutex<HashMap<u64, Waiter>>>;
type Connections = Arc<Mutex<HashMap<String, ActiveConn>>>;
const MAX_REQUESTS: usize = 256;
const QUEUE_BYTES: usize = 16 << 20;
const WS_FRAME_BYTES: usize = 2 << 20;

// Never hold this small, synchronous lock across I/O. Dropping a Tauri
// command future must remove its waiter *before* a queued mutation can start.
fn waiters(pending: &Pending) -> std::sync::MutexGuard<'_, HashMap<u64, Waiter>> {
    pending.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

struct RequestGuard {
    pending: Pending,
    id: u64,
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        waiters(&self.pending).remove(&self.id);
    }
}

fn fail_waiters(pending: &Pending) {
    let entries = std::mem::take(&mut *waiters(pending));
    for (_, waiter) in entries {
        let _ = waiter.send(Err("connection closed".to_owned()));
    }
}

#[derive(Serialize)]
struct Request<'a> {
    jsonrpc: &'static str,
    id: u64,
    method: &'a str,
    params: Value,
}

struct Outbound {
    id: u64,
    frame: String,
    _bytes: tokio::sync::OwnedSemaphorePermit,
}

const SEND_TIMEOUT: Duration = Duration::from_secs(25);

struct ActiveConn {
    summary: ConnectionSummary,
    tx: mpsc::Sender<Outbound>,
    budget: Arc<tokio::sync::Semaphore>,
    pending: Pending,
    shutdown: oneshot::Sender<()>,
}

// A stale read loop must not retire a replacement that reuses the handle.
async fn retire(conns: &Connections, id: &str, pending: &Pending) -> bool {
    let mut connections = conns.lock().await;
    let current = connections
        .get(id)
        .is_some_and(|c| Arc::ptr_eq(&c.pending, pending));
    if current {
        connections.remove(id);
    }
    drop(connections);
    fail_waiters(pending);
    current
}

trait WebSocketIo:
    futures_util::Sink<Message,Error=tokio_tungstenite::tungstenite::Error>
    + futures_util::Stream<Item=Result<Message,tokio_tungstenite::tungstenite::Error>> + Send + Unpin {}
impl<T:tokio::io::AsyncRead+tokio::io::AsyncWrite+Send+Unpin> WebSocketIo
    for tokio_tungstenite::WebSocketStream<T> {}

pub struct NativeTransportManager {
    pub gateways: crate::ssh_client::Gateways,
    conns: Connections,
    req_seq: AtomicU64,
    http: Option<reqwest::Client>,
}

impl Default for NativeTransportManager {
    fn default() -> Self {
        Self::new()
    }
}

impl NativeTransportManager {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok();
        Self {
            gateways: Default::default(),
            conns: Arc::new(Mutex::new(HashMap::new())),
            req_seq: AtomicU64::new(1),
            http,
        }
    }

    /// Connects directly to a proverd node over WS or fingerprint-pinned WSS (zero CA cert needed).
    pub async fn connect_node(
        &self,
        app: AppHandle,
        params: ConnectNodeParams,
        vault: &NativeVault,
    ) -> Result<ConnectionSummary, String> {
        if params.rtc.is_some() != (params.ws_url == "rtc")
            || params.ssh_gateway.is_some() != (params.ws_url == "ssh")
            || (params.ssh_gateway.is_some() && (params.auth_token.is_some() || params.previous_fingerprint.is_some()))
        {
            return Err("inconsistent connection type".into());
        }
        if let Some(pin) = params.pinned_fingerprint.as_deref() {
            vault.check_host_pin(
                &params.ws_url, params.expected_host.as_deref(), pin, params.previous_fingerprint.as_deref(),
            )?;
        }
        let mut peer = None;
        let mut socket: Option<Box<dyn WebSocketIo>> = None;
        let mut ssh_hold = None;
        if let Some(id) = params.ssh_gateway.as_deref() {
            let gateway=self.gateways.get(id).await?;
            socket=Some(Box::new(gateway.dial(
                params.expected_host.as_deref().ok_or("missing SSH host")?,
                params.pinned_fingerprint.as_deref().ok_or("missing SSH certificate")?,
            ).await?));
            ssh_hold=Some(gateway);
        } else if let Some(route) = &params.rtc {
            let pin = params
                .pinned_fingerprint
                .as_deref()
                .ok_or("missing pinned host")?;
            peer = Some(
                crate::rtc::dial(vault, route, pin)
                    .await
                    .map_err(|e| e.to_string())?,
            );
        } else {
            let connector = direct_connector(&params.ws_url, params.pinned_fingerprint.as_deref())?;
            let mut req = params
                .ws_url
                .clone()
                .into_client_request()
                .map_err(|e| format!("invalid wsUrl: {e}"))?;

            if let Some(tok) = params
                .auth_token
                .as_deref()
                .filter(|s| !s.trim().is_empty())
            {
                let hdr = HeaderValue::from_str(&format!("Bearer {}", tok.trim()))
                    .map_err(|_| "invalid auth token header".to_string())?;
                req.headers_mut().insert("Authorization", hdr);
            }

            let (ws_stream, _) = timeout(
                Duration::from_secs(10),
                connect_async_tls_with_config(req, None, false, connector),
            )
            .await
            .map_err(|_| "WebSocket connect timed out".to_string())?
            .map_err(|e| format!("WebSocket connect failed: {e}"))?;

            socket = Some(Box::new(ws_stream));
        }
        let (tx, mut rx) = mpsc::channel::<Outbound>(MAX_REQUESTS);
        let pending = Pending::default();
        let (shut_tx, mut shut_rx) = oneshot::channel::<()>();

        let node_id = params.node_id.clone();
        let pending_reader = Arc::clone(&pending);
        let app_clone = app.clone();

        let connections = Arc::downgrade(&self.conns);
        let summary = ConnectionSummary {
            node_id: params.node_id.clone(),
            ws_url: params.ws_url,
            link_kind: params.link_kind.unwrap_or_else(|| "lan_direct".to_string()),
            pinned_fingerprint: params.pinned_fingerprint,
            connected: true,
            turn_enabled: false,
        };

        let mut guard = self.conns.lock().await;
        if let Some(old) = guard.remove(&params.node_id) {
            fail_waiters(&old.pending);
            let _ = old.shutdown.send(());
        }
        guard.insert(
            params.node_id,
            ActiveConn {
                summary: summary.clone(),
                budget: Arc::new(tokio::sync::Semaphore::new(QUEUE_BYTES)),
                tx,
                pending,
                shutdown: shut_tx,
            },
        );
        drop(guard);

        tokio::spawn(async move {
            let _ssh_hold = ssh_hold;
            if let Some(mut rtc) = peer {
                loop {
                    tokio::select! {
                        _ = &mut shut_rx => break,
                        Some(outbound) = rx.recv() => {
                            if !waiters(&pending_reader).contains_key(&outbound.id) {continue;}
                            if !matches!(timeout(SEND_TIMEOUT,rtc.send(outbound.frame)).await,Ok(Ok(()))) {break;}
                        }
                        incoming = rtc.incoming.recv() => match incoming {
                            Some(txt) => handle_incoming_frame(&app_clone,&node_id,&pending_reader,&txt).await,
                            _ => break,
                        }
                    }
                }
                let _ = timeout(Duration::from_secs(2), rtc.pc.close()).await;
            } else if let Some(socket) = socket {
                let (mut ws_sink, mut ws_read) = socket.split();
                let period = Duration::from_secs(8);
                let mut heartbeat =
                    tokio::time::interval_at(tokio::time::Instant::now() + period, period);
                let mut received = Instant::now();
                loop {
                    tokio::select! {
                        _ = &mut shut_rx => {
                            let _ = timeout(Duration::from_secs(2),ws_sink.close()).await;
                            break;
                        }
                        Some(outbound) = rx.recv() => {
                            if !waiters(&pending_reader).contains_key(&outbound.id) {continue;}
                            if !matches!(timeout(SEND_TIMEOUT,ws_sink.send(Message::Text(outbound.frame.into()))).await,Ok(Ok(()))) {
                                break;
                            }
                        }
                        _ = heartbeat.tick() => {
                            if received.elapsed() > Duration::from_secs(24) {break;}
                            if !matches!(timeout(Duration::from_secs(5),ws_sink.send(Message::Ping(Vec::new().into()))).await,Ok(Ok(()))) {break;}
                        }
                        incoming = ws_read.next() => {
                            received=Instant::now();
                            match incoming {
                                Some(Ok(Message::Text(txt))) => {
                                    handle_incoming_frame(&app_clone, &node_id, &pending_reader, txt.as_str()).await;
                                }
                                Some(Ok(Message::Ping(p))) => {
                                    if !matches!(timeout(Duration::from_secs(5),ws_sink.send(Message::Pong(p))).await,Ok(Ok(()))) {break;}
                                }
                                Some(Ok(Message::Close(_))) | None => break,
                                Some(Err(_)) => break,
                                _ => {}
                            }
                        }
                    }
                }
            }
            rx.close();
            if let Some(connections) = connections.upgrade() {
                if retire(&connections, &node_id, &pending_reader).await {
                    let _ =
                        app_clone.emit("prover://node-disconnected", json!({ "nodeId": node_id }));
                }
            }
        });

        Ok(summary)
    }

    pub async fn disconnect_node(&self, node_id: &str) {
        let mut guard = self.conns.lock().await;
        if let Some(old) = guard.remove(node_id) {
            fail_waiters(&old.pending);
            let _ = old.shutdown.send(());
        }
    }

    pub async fn list_connections(&self) -> Vec<ConnectionSummary> {
        let guard = self.conns.lock().await;
        guard.values().map(|c| c.summary.clone()).collect()
    }

    pub async fn rpc_call(
        &self,
        node_id: &str,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<Value, String> {
        let id = self.req_seq.fetch_add(1, Ordering::Relaxed);
        let (res_tx, res_rx) = oneshot::channel();
        let (tx, budget, frame_limit, _guard) = {
            let connections = self.conns.lock().await;
            let conn = connections
                .get(node_id)
                .ok_or_else(|| format!("node {node_id} is not connected"))?;
            let mut pending = waiters(&conn.pending);
            if pending.len() >= MAX_REQUESTS {
                return Err("transport busy, request not sent".into());
            }
            pending.insert(id, res_tx);
            let guard = RequestGuard { pending: conn.pending.clone(), id };
            let limit = if conn.summary.ws_url == "rtc" { QUEUE_BYTES } else { WS_FRAME_BYTES };
            (conn.tx.clone(), conn.budget.clone(), limit, guard)
        };
        let frame = serde_json::to_string(&Request { jsonrpc: "2.0", id, method, params })
            .map_err(|_| "invalid request")?;
        if frame.len() > frame_limit {
            return Err(format!(
                "请求过大，请拆分附件 / Request exceeds {} MiB. Send fewer attachments.",
                frame_limit >> 20
            ));
        }
        let bytes = budget.try_acquire_many_owned(frame.len() as u32)
            .map_err(|_| "transport busy, request not sent")?;
        if let Err(e) = tx.try_send(Outbound { id, frame, _bytes: bytes }) {
            return Err(match e {
                mpsc::error::TrySendError::Closed(_) => format!("node {node_id} transport closed"),
                mpsc::error::TrySendError::Full(_) => {
                    format!("node {node_id} transport busy, request not sent")
                }
            });
        }

        let wait = Duration::from_millis(timeout_ms.unwrap_or(30_000));
        match timeout(wait, res_rx).await {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("rpc waiter dropped".to_string()),
            Err(_) => {
                Err(format!(
                    "rpc {method} timed out after {}ms",
                    wait.as_millis()
                ))
            }
        }
    }

    /// Executes an HTTP call to prover-coord with optional Citadel Bearer token AND
    /// optional Ed25519 device signature headers (supporting dual-auth /api/v1/admin/*).
    #[allow(clippy::too_many_arguments)]
    pub async fn coord_request(
        &self,
        vault: &NativeVault,
        coord_url: &str,
        method: &str,
        path: &str,
        body: Option<Value>,
        bearer_token: Option<String>,
        device_id: Option<String>,
    ) -> Result<Value, String> {
        let url = rover_protocol::coord_endpoint::endpoint(coord_url)?;
        let base = url.as_str().trim_end_matches('/');
        if path.contains(['#', '\\']) || path.chars().any(char::is_control) {
            return Err("invalid coordinator path".into());
        }
        let clean_path = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        let full_url = format!("{base}{clean_path}");
        let raw_body = match body {
            Some(v) if !v.is_null() => serde_json::to_vec(&v).map_err(|e| e.to_string())?,
            _ => Vec::new(),
        };

        let http_method = reqwest::Method::from_bytes(method.to_ascii_uppercase().as_bytes())
            .map_err(|e| format!("invalid http method: {e}"))?;
        let is_loopback = url::Url::parse(&full_url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_lowercase))
            .is_some_and(|h| matches!(h.as_str(), "127.0.0.1" | "localhost" | "::1" | "[::1]"));
        let local_client = if is_loopback {
            Some(
                reqwest::Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(15))
                    .redirect(reqwest::redirect::Policy::none())
                    .build()
                    .map_err(|e| format!("build loopback http client: {e}"))?,
            )
        } else {
            None
        };
        let client_ref = local_client.as_ref().or(self.http.as_ref()).ok_or("coordinator client unavailable")?;
        let mut req = client_ref.request(http_method, &full_url);
        if !raw_body.is_empty() {
            req = req
                .header("Content-Type", "application/json")
                .body(raw_body.clone());
        }
        if let Some(tok) = bearer_token.as_deref().filter(|s| !s.trim().is_empty()) {
            req = req.header("Authorization", format!("Bearer {}", tok.trim()));
        }
        if let Some(dev_id) = device_id.as_deref().filter(|s| !s.trim().is_empty()) {
            // Strip query string for canonical path signing (matches Go r.URL.Path).
            let sign_path = clean_path.split('?').next().unwrap_or(&clean_path);
            let (id_hdr, ts_hdr, sig_hdr) =
                vault.sign_coord_headers(dev_id.trim(), method, sign_path, &raw_body)?;
            req = req
                .header("X-Prover-Device-ID", id_hdr)
                .header("X-Prover-Timestamp", ts_hdr)
                .header("X-Prover-Signature", sig_hdr);
        }

        let mut resp = req.send().await.map_err(|_| "coord request failed")?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("coord HTTP {}", status.as_u16()));
        }
        let mut data = Vec::new();
        while let Some(chunk) = resp.chunk().await.map_err(|_| "read coord response failed")? {
            if chunk.len() > 4 * 1024 * 1024 - data.len() {
                return Err("coord response too large".into());
            }
            data.extend_from_slice(&chunk);
        }
        if status == reqwest::StatusCode::NO_CONTENT { return Ok(json!({ "ok": true })); }
        serde_json::from_slice(&data).map_err(|_| "invalid coordinator JSON".into())
    }
}

async fn handle_incoming_frame(app: &AppHandle, node_id: &str, pending: &Pending, txt: &str) {
    let Ok(val) = serde_json::from_str::<Value>(txt) else {
        return;
    };
    if let Some(id) = val.get("id").and_then(|v| v.as_u64()) {
        let response = waiters(pending).remove(&id);
        if let Some(waiter) = response {
            if let Some(err) = val.get("error") {
                let msg = err
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("rpc error")
                    .to_string();
                let _ = waiter.send(Err(msg));
            } else {
                let _ = waiter.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
            }
        }
        return;
    }

    if let Some(method) = val.get("method").and_then(|m| m.as_str()) {
        let event_id = match val.get("eventId") {
            None | Some(Value::Null) => None,
            Some(value) => match value.as_i64() {
                Some(id) if id >= 0 => Some(id),
                _ => return,
            },
        };
        let env = RpcEventEnvelope {
            node_id: node_id.to_string(),
            method: method.to_string(),
            params: val.get("params").cloned().unwrap_or(Value::Null),
            event_id,
            timestamp: val
                .get("timestamp")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
        };
        let _ = app.emit("prover://rpc-event", env);
    }
}

/// Performs a direct RFC 5389 UDP STUN Binding Request (zero TURN) against `stun_addr`.
pub async fn probe_stun_udp(stun_addr: &str) -> StunProbeResult {
    let cleaned = stun_addr
        .trim()
        .trim_start_matches("stun:")
        .trim_start_matches("stuns:")
        .to_string();
    let start = Instant::now();

    let sock = match UdpSocket::bind("0.0.0.0:0").await {
        Ok(s) => s,
        Err(e) => {
            return StunProbeResult {
                reachable: false,
                stun_addr: cleaned,
                mapped_ip: None,
                mapped_port: None,
                rtt_ms: 0,
                error: Some(format!("bind udp socket: {e}")),
            }
        }
    };

    if let Err(e) = sock.connect(&cleaned).await {
        return StunProbeResult {
            reachable: false,
            stun_addr: cleaned.clone(),
            mapped_ip: None,
            mapped_port: None,
            rtt_ms: start.elapsed().as_millis() as u64,
            error: Some(format!("connect stun {cleaned}: {e}")),
        };
    }

    // Build 20-byte RFC 5389 STUN Binding Request header.
    let mut tx_id = [0u8; 12];
    for b in &mut tx_id {
        *b = rand::random();
    }
    let mut pkt = [0u8; 20];
    pkt[0] = 0x00;
    pkt[1] = 0x01; // Binding Request
    pkt[2] = 0x00;
    pkt[3] = 0x00; // Length = 0
    pkt[4..8].copy_from_slice(&0x2112A442u32.to_be_bytes()); // Magic cookie
    pkt[8..20].copy_from_slice(&tx_id);

    if let Err(e) = sock.send(&pkt).await {
        return StunProbeResult {
            reachable: false,
            stun_addr: cleaned,
            mapped_ip: None,
            mapped_port: None,
            rtt_ms: start.elapsed().as_millis() as u64,
            error: Some(format!("send stun packet: {e}")),
        };
    }

    let mut buf = [0u8; 512];
    let n = match timeout(Duration::from_secs(3), sock.recv(&mut buf)).await {
        Ok(Ok(n)) => n,
        Ok(Err(e)) => {
            return StunProbeResult {
                reachable: false,
                stun_addr: cleaned,
                mapped_ip: None,
                mapped_port: None,
                rtt_ms: start.elapsed().as_millis() as u64,
                error: Some(format!("recv stun packet: {e}")),
            }
        }
        Err(_) => {
            return StunProbeResult {
                reachable: false,
                stun_addr: cleaned,
                mapped_ip: None,
                mapped_port: None,
                rtt_ms: start.elapsed().as_millis() as u64,
                error: Some("UDP STUN timed out (UDP 3478 may be blocked by firewall)".to_string()),
            }
        }
    };

    let rtt = start.elapsed().as_millis() as u64;
    match parse_stun_binding_response(&buf[..n], &tx_id) {
        Ok(addr) => StunProbeResult {
            reachable: true,
            stun_addr: cleaned,
            mapped_ip: Some(addr.ip().to_string()),
            mapped_port: Some(addr.port()),
            rtt_ms: rtt,
            error: None,
        },
        Err(e) => StunProbeResult {
            reachable: false,
            stun_addr: cleaned,
            mapped_ip: None,
            mapped_port: None,
            rtt_ms: rtt,
            error: Some(e),
        },
    }
}

pub fn parse_stun_binding_response(
    buf: &[u8],
    expected_tx: &[u8; 12],
) -> Result<SocketAddr, String> {
    if buf.len() < 20 {
        return Err("STUN response too short".to_string());
    }
    let msg_type = u16::from_be_bytes([buf[0], buf[1]]);
    if msg_type != 0x0101 {
        return Err(format!("unexpected STUN message type 0x{msg_type:04x}"));
    }
    if &buf[8..20] != expected_tx {
        return Err("STUN transaction ID mismatch".to_string());
    }
    let msg_len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let end = (20 + msg_len).min(buf.len());
    let mut off = 20usize;
    let mut fallback_mapped: Option<SocketAddr> = None;

    while off + 4 <= end {
        let attr_type = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let attr_len = u16::from_be_bytes([buf[off + 2], buf[off + 3]]) as usize;
        off += 4;
        if off + attr_len > end {
            break;
        }
        let val = &buf[off..off + attr_len];
        // XOR-MAPPED-ADDRESS (0x0020)
        if attr_type == 0x0020 && val.len() >= 8 {
            let family = val[1];
            let xport = u16::from_be_bytes([val[2], val[3]]) ^ 0x2112;
            if family == 0x01 {
                let raw = u32::from_be_bytes([val[4], val[5], val[6], val[7]]) ^ 0x2112A442;
                return Ok(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(raw)), xport));
            } else if family == 0x02 && val.len() >= 20 {
                let mut mask = [0u8; 16];
                mask[0..4].copy_from_slice(&0x2112A442u32.to_be_bytes());
                mask[4..16].copy_from_slice(expected_tx);
                let mut ip_bytes = [0u8; 16];
                for i in 0..16 {
                    ip_bytes[i] = val[4 + i] ^ mask[i];
                }
                return Ok(SocketAddr::new(IpAddr::V6(Ipv6Addr::from(ip_bytes)), xport));
            }
        } else if attr_type == 0x0001 && val.len() >= 8 {
            let family = val[1];
            let port = u16::from_be_bytes([val[2], val[3]]);
            if family == 0x01 {
                fallback_mapped = Some(SocketAddr::new(
                    IpAddr::V4(Ipv4Addr::new(val[4], val[5], val[6], val[7])),
                    port,
                ));
            }
        }
        // Attributes are padded to 4-byte boundaries.
        off += (attr_len + 3) & !3;
    }

    fallback_mapped.ok_or_else(|| "STUN response missing mapped address".to_string())
}

/// Runs Fail-Closed No-TURN diagnostics: checks UDP STUN + local IPv6 availability.
pub async fn diagnose_network(stun_addr: Option<String>) -> NetworkDiagnosis {
    let ipv6_available = UdpSocket::bind("[::]:0").await.is_ok();
    let stun = match stun_addr.filter(|s| !s.trim().is_empty()) {
        Some(addr) => Some(probe_stun_udp(&addr).await),
        None => None,
    };

    let (summary, recommendations) = match &stun {
        Some(s) if s.reachable => (
            format!(
                "Direct UDP STUN reachable ({}:{}, {}ms) · TURN relay disabled (Zero-Relay Fail-Closed)",
                s.mapped_ip.as_deref().unwrap_or("unknown"),
                s.mapped_port.unwrap_or(0),
                s.rtt_ms
            ),
            vec![
                "Direct LAN / Tailscale / ZeroTier routes are prioritized before WebRTC P2P.".to_string(),
                "If symmetric NAT blocks P2P, switch to cellular 5G IPv6 or enable Tailscale/ZeroTier direct mode.".to_string(),
            ],
        ),
        Some(s) => (
            format!(
                "Direct UDP STUN failed ({}) · PrismRover enforces Fail-Closed No-TURN so no business traffic ever traverses relay servers.",
                s.error.as_deref().unwrap_or("unreachable")
            ),
            vec![
                "Verify UDP 3478 is directly exposed on your prover-coord VPS (never behind Nginx/Cloudflare Tunnel).".to_string(),
                "Connect directly via LAN, Tailscale (100.x), or ZeroTier IP without needing STUN.".to_string(),
                "Switch mobile clients from restrictive corporate Wi-Fi to 5G IPv6.".to_string(),
            ],
        ),
        None => (
            "Direct-only mode active (no STUN/prover-coord configured) · Zero relay servers.".to_string(),
            vec![
                "Connect directly to local, LAN, Tailscale, ZeroTier, or SSH host endpoints.".to_string(),
                "Configure a prover-coord node in Settings to enable cross-Internet IPv6/STUN pure-P2P.".to_string(),
            ],
        ),
    };

    NetworkDiagnosis {
        turn_enabled: false,
        ipv6_available,
        stun,
        summary,
        recommendations,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ephemeral_notifications_cross_the_native_bridge_without_a_null_cursor() {
        let mut event = RpcEventEnvelope {
            node_id: "test".into(),
            method: "pty.changed".into(),
            params: json!({"session":{"id":"test"}}),
            event_id: None,
            timestamp: None,
        };
        let wire = serde_json::to_value(&event).unwrap();
        assert!(wire.get("eventId").is_none());
        assert!(wire.get("timestamp").is_none());
        event.event_id = Some(7);
        assert_eq!(serde_json::to_value(&event).unwrap()["eventId"], 7);
    }

    fn connection(id: &str, tx: mpsc::Sender<Outbound>, pending: Pending) -> ActiveConn {
        ActiveConn {
            summary: ConnectionSummary {
                node_id: id.to_owned(),
                ws_url: "rtc".into(),
                link_kind: "webrtc".into(),
                pinned_fingerprint: None,
                connected: true,
                turn_enabled: false,
            },
            tx,
            budget: Arc::new(tokio::sync::Semaphore::new(QUEUE_BYTES)),
            pending,
            shutdown: oneshot::channel().0,
        }
    }

    #[tokio::test]
    async fn disconnect_fails_waiters_and_does_not_remove_a_newer_connection() {
        let manager = NativeTransportManager::new();
        let current = Pending::default();
        let old = Pending::default();
        let (request, response) = oneshot::channel();
        waiters(&old).insert(1, request);
        let (tx, _rx) = mpsc::channel(1);
        manager
            .conns
            .lock()
            .await
            .insert("test".into(), connection("test", tx, current.clone()));
        assert!(!retire(&manager.conns, "test", &old).await);
        assert!(response.await.unwrap().is_err());
        assert_eq!(manager.list_connections().await.len(), 1);
        assert!(retire(&manager.conns, "test", &current).await);
        assert!(manager.list_connections().await.is_empty());
    }

    #[tokio::test]
    async fn dropping_waiter_suppresses_queued_write_before_dequeue() {
        let manager = Arc::new(NativeTransportManager::new());
        let (tx, mut rx) = mpsc::channel(1);
        let pending = Pending::default();
        manager.conns.lock().await.insert("test".into(),connection("test",tx.clone(),pending.clone()));
        let sender = manager.clone();
        let request = tokio::spawn(async move {
            sender.rpc_call("test","fs.writeFile",Value::Null,None).await
        });
        while tx.capacity() != 0 {
            tokio::task::yield_now().await;
        }
        request.abort();
        assert!(request.await.unwrap_err().is_cancelled());
        let queued = rx.recv().await.unwrap();
        assert!(!waiters(&pending).contains_key(&queued.id));
    }

    #[tokio::test]
    async fn disconnect_rejects_queued_request_without_waiting_for_reader() {
        let manager = Arc::new(NativeTransportManager::new());
        let (tx, mut rx) = mpsc::channel(1);
        let pending = Pending::default();
        manager.conns.lock().await.insert("test".into(),connection("test",tx,pending.clone()));
        let sender = manager.clone();
        let request = tokio::spawn(async move {
            sender.rpc_call("test","fs.writeFile",Value::Null,None).await
        });
        let _queued = rx.recv().await.unwrap();
        manager.disconnect_node("test").await;
        assert!(timeout(Duration::from_secs(1),request).await.unwrap().unwrap().unwrap_err().contains("closed"));
        assert!(waiters(&pending).is_empty());
    }

    #[tokio::test]
    async fn budget_and_ws_size_reject_before_dequeue_without_disconnect() {
        let manager = NativeTransportManager::new();
        let (tx, mut rx) = mpsc::channel(3);
        let pending = Pending::default();
        let mut conn = connection("test", tx, pending.clone());
        conn.summary.ws_url = "ssh".into();
        conn.budget = Arc::new(tokio::sync::Semaphore::new(100));
        let budget = conn.budget.clone();
        manager.conns.lock().await.insert("test".into(), conn);
        for (size, reason) in [(1000, "busy"), (WS_FRAME_BYTES / 3, "2 MiB")] {
            let error = manager.rpc_call("test", "fs.writeFile", Value::String("文".repeat(size)), Some(10)).await.unwrap_err();
            assert!(error.contains(reason), "{error}");
            assert!(waiters(&pending).is_empty());
            assert!(rx.try_recv().is_err());
        }
        let _ = manager.rpc_call("test", "node.info", Value::Null, Some(10)).await;
        assert!(budget.available_permits() < 100);
        drop(rx.try_recv().unwrap());
        assert_eq!(budget.available_permits(), 100);
    }

    #[tokio::test]
    async fn expired_and_rejected_frames_leave_no_pending_writes() {
        let manager = NativeTransportManager::new();
        let (tx, mut rx) = mpsc::channel(1);
        let pending = Pending::default();
        manager
            .conns
            .lock()
            .await
            .insert("test".into(), connection("test", tx, pending.clone()));
        assert!(manager
            .rpc_call("test", "fs.writeFile", Value::Null, Some(10))
            .await
            .unwrap_err()
            .contains("timed out"));
        assert!(manager
            .rpc_call("test", "fs.createFile", Value::Null, None)
            .await
            .unwrap_err()
            .contains("not sent"));
        let queued = rx.recv().await.unwrap();
        assert!(!waiters(&pending).contains_key(&queued.id));
        assert!(waiters(&pending).is_empty());
    }

    #[tokio::test]
    async fn interrupted_coord_response_is_not_a_successful_empty_update() {
        use std::{
            io::{Read, Write},
            net::TcpListener,
        };
        let dir = tempfile::tempdir().unwrap();
        let vault = NativeVault::open(dir.path().to_owned()).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut bytes = [0; 2048];
            assert!(stream.read(&mut bytes).unwrap() > 0);
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 32\r\nConnection: close\r\n\r\n{")
                .unwrap();
        });
        let response = NativeTransportManager::new()
            .coord_request(&vault, &url, "POST", "/test", None, None, None)
            .await;
        server.join().unwrap();
        assert!(response.unwrap_err().contains("read coord response"));
    }

    #[test]
    fn parses_rfc5389_xor_mapped_address_ipv4() {
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let mut resp = Vec::new();
        resp.extend_from_slice(&0x0101u16.to_be_bytes()); // Binding Success
        resp.extend_from_slice(&12u16.to_be_bytes()); // Attr length
        resp.extend_from_slice(&0x2112A442u32.to_be_bytes());
        resp.extend_from_slice(&tx);
        // XOR-MAPPED-ADDRESS for 203.0.113.5:54321
        resp.extend_from_slice(&0x0020u16.to_be_bytes());
        resp.extend_from_slice(&8u16.to_be_bytes());
        resp.push(0x00);
        resp.push(0x01); // IPv4
        let xport = 54321u16 ^ 0x2112;
        resp.extend_from_slice(&xport.to_be_bytes());
        let xip = u32::from(Ipv4Addr::new(203, 0, 113, 5)) ^ 0x2112A442;
        resp.extend_from_slice(&xip.to_be_bytes());

        let parsed = parse_stun_binding_response(&resp, &tx).unwrap();
        assert_eq!(parsed.ip(), IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5)));
        assert_eq!(parsed.port(), 54321);
    }

    #[test]
    fn direct_connector_rejects_url_tokens_and_never_echoes_secret() {
        let secret = "super-secret-native-token-9876";
        let fp = "sha-256 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF";
        for bad_url in [
            format!("wss://host.example/ws?token={secret}"),
            format!("ws://127.0.0.1:7420/ws?token={secret}"),
            format!("wss://user:{secret}@host.example/ws"),
            format!("wss://host.example/ws#token={secret}"),
        ] {
            let err = match direct_connector(&bad_url, Some(fp)) {
                Err(e) => e,
                Ok(_) => panic!(
                    "URL credentials or query parameters must be rejected in native transport"
                ),
            };
            assert!(
                !err.contains(secret),
                "error must never echo auth token: {err}"
            );
        }
    }
}

fn direct_connector(raw: &str, pin: Option<&str>) -> Result<Option<Connector>, String> {
    let url = url::Url::parse(raw).map_err(|_| "invalid node URL")?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("provide credentials through the authentication header".into());
    }
    let pin = pin.filter(|value| !value.trim().is_empty());
    match url.scheme() {
        "wss" => Ok(Some(Connector::Rustls(build_pinned_tls_config(
            pin.ok_or("missing pinned host")?,
        )?))),
        "ws" if pin.is_none()
            && matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost")) =>
        {
            Ok(None)
        }
        _ => Err("remote connections require pinned WSS".into()),
    }
}

#[tokio::test]
async fn native_pinned_wss_accepts_only_original_identity() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let dir = tempfile::tempdir().unwrap();
    let host = rover_crypto::DeviceVault::open_host(dir.path().join("host"), "loopback").unwrap();
    let fp = host.identity_summary().unwrap().dtls_fingerprint;
    let client = NativeVault::open(dir.path().join("client")).unwrap();
    client.pin_host("smoke", &fp).unwrap();
    assert!(direct_connector("wss://127.0.0.1/ws", None).is_err());
    assert!(direct_connector("ws://127.0.0.1/ws", Some(&fp)).is_err());
    assert!(direct_connector("ws://192.0.2.1/ws", None).is_err());
    assert!(direct_connector("wss://host/ws?token=dummy", Some(&fp)).is_err());
    for case in 0..3 {
        if case == 2 {
            host.rotate_dtls_cert().unwrap();
        }
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("wss://{}/ws", listener.local_addr().unwrap());
        let tls = tokio_rustls::TlsAcceptor::from(host.server_tls_config().unwrap());
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let Ok(stream) = tls.accept(tcp).await else {
                return false;
            };
            let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                return false;
            };
            if socket.next().await.is_none() {
                return false;
            }
            socket
                .send(Message::Text("node.info".into()))
                .await
                .unwrap();
            true
        });
        let pin = if case == 1 {
            "00".repeat(32)
        } else {
            fp.clone()
        };
        let connector = direct_connector(&url, Some(&pin)).unwrap();
        let result = timeout(
            Duration::from_secs(4),
            connect_async_tls_with_config(url, None, false, connector),
        )
        .await
        .unwrap();
        assert_eq!(result.is_ok(), case == 0);
        if let Ok((mut socket, _)) = result {
            socket
                .send(Message::Text("node.info".into()))
                .await
                .unwrap();
            assert_eq!(
                socket.next().await.unwrap().unwrap().to_text().unwrap(),
                "node.info"
            );
        }
        assert_eq!(
            timeout(Duration::from_secs(4), server)
                .await
                .unwrap()
                .unwrap(),
            case == 0
        );
    }
    let reopened = NativeVault::open(dir.path().join("client")).unwrap();
    assert_eq!(
        reopened.list_pinned_hosts().unwrap(),
        client.list_pinned_hosts().unwrap()
    );
}
