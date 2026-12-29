//! Ed25519-signed control-plane client for `prover-coord`:
//! endpoint sync, zero-content blind push wakeup (`/api/v1/notify/blind`),
//! and `/ws/signal` WebRTC Trickle ICE signaling loop (wire-aligned with
//! `rover-coord-core` and `apps/native/src-tauri/src/rtc.rs`).

use crate::p2p::HostP2pEngine;
use rover_protocol::coord_endpoint::{endpoint, valid_device_id};

async fn coord_json(request: reqwest::RequestBuilder) -> Result<Value, String> {
    const MAX_BYTES:usize = 4 * 1024 * 1024;
    let mut response = request.send().await.map_err(|_| "coordinator request failed")?;
    let status = response.status();
    if !status.is_success() { return Err(format!("coordinator HTTP {}", status.as_u16())); }
    let mut buf=Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_|"incomplete coordinator response")? {
        if chunk.len() > MAX_BYTES - buf.len() {return Err("coordinator response too large".into());}
        buf.extend_from_slice(&chunk);
    }
    if status == reqwest::StatusCode::NO_CONTENT { return Ok(json!({"ok":true})); }
    serde_json::from_slice(&buf).map_err(|_|"invalid coordinator JSON".into())
}

use futures_util::{SinkExt, StreamExt};
use rover_crypto::{
    sign_device_query, DeviceVault, HEADER_DEVICE_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

/// Canonical wire envelope shared by `prover-coord`, `proverd`, and Tauri `rtc.rs`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalEnvelope {
    #[serde(rename = "type")]
    pub msg_type: String, // "offer" | "answer" | "ice_candidate" | "ping" | "pong" | "peers" | "peer_offline" | "error"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub from: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub to: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlindNotifyRequest {
    pub device_id: String,
    pub event_type: String,
}

pub struct CoordClient {
    coord_url: String,
    device_id: String,
    vault: Arc<DeviceVault>,
    http: reqwest::Client,
}

impl CoordClient {
    pub fn new(coord_url: String, device_id: String, vault: Arc<DeviceVault>) -> Result<Self, String> {
        let url = endpoint(&coord_url)?;
        if !valid_device_id(&device_id) { return Err("invalid coordinator device ID".into()); }
        let builder = reqwest::Client::builder().timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none());
        let builder = if url.scheme()=="http" { builder.no_proxy() } else { builder };
        Ok(Self {
            coord_url: url.as_str().trim_end_matches('/').to_string(),
            device_id,
            vault,
            http: builder.build().map_err(|_|"coordinator client unavailable")?,
        })
    }

    pub fn coord_url(&self) -> &str {
        &self.coord_url
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// Executes an Ed25519-signed JSON request against `prover-coord`.
    pub async fn request_signed(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let body_bytes = match body {
            Some(v) => serde_json::to_vec(v).map_err(|e| e.to_string())?,
            None => Vec::new(),
        };
        let (dev_id, ts, sig) =
            self.vault
                .sign_coord_headers(&self.device_id, method, path, &body_bytes)?;
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        let mut req = self
            .http
            .request(m, format!("{}{}", self.coord_url, path))
            .header(HEADER_DEVICE_ID, dev_id)
            .header(HEADER_TIMESTAMP, ts)
            .header(HEADER_SIGNATURE, sig);
        if !body_bytes.is_empty() {
            req = req
                .header("Content-Type", "application/json")
                .body(body_bytes);
        }
        coord_json(req).await
    }

    /// Executes a Citadel Bearer / unauthenticated JSON request against `prover-coord`.
    pub async fn request_bearer(
        &self,
        method: &str,
        path: &str,
        bearer: &str,
        body: Option<&Value>,
    ) -> Result<Value, String> {
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
        let mut req = self.http.request(m, format!("{}{}", self.coord_url, path));
        if !bearer.trim().is_empty() {
            req = req.header("Authorization", format!("Bearer {}", bearer.trim()));
        }
        if let Some(v) = body {
            req = req.json(v);
        }
        coord_json(req).await
    }

    /// Updates advertised endpoints and touches `last_seen_at` on `prover-coord`.
    pub async fn send_heartbeat(&self, advertised_endpoints: &[String]) -> Result<(), String> {
        let path = format!("/api/v1/devices/{}/endpoints", self.device_id);
        let body = json!({
            "advertisedEndpoints": advertised_endpoints,
        });
        self.request_signed("POST", &path, Some(&body)).await?;
        Ok(())
    }

    /// Sends a strictly zero-content blind wakeup push (`{"device_id", "event_type"}`).
    pub async fn send_blind_notify(&self, event_type: &str) -> Result<(), String> {
        let path = "/api/v1/notify/blind";
        let body = serde_json::to_vec(&BlindNotifyRequest {
            device_id: self.device_id.clone(),
            event_type: event_type.to_string(),
        })
        .map_err(|e| e.to_string())?;
        let (dev_id, ts, sig) =
            self.vault
                .sign_coord_headers(&self.device_id, "POST", path, &body)?;
        let resp = self
            .http
            .post(format!("{}{}", self.coord_url, path))
            .header(HEADER_DEVICE_ID, dev_id)
            .header(HEADER_TIMESTAMP, ts)
            .header(HEADER_SIGNATURE, sig)
            .header("Content-Type", "application/json")
            .body(body)
            .send()
            .await
            .map_err(|_| "blind notify failed")?;
        if !resp.status().is_success() {
            return Err(format!("blind notify HTTP {}", resp.status()));
        }
        Ok(())
    }

    /// Maintains a resilient `/ws/signal` connection with exponential backoff and
    /// handles incoming WebRTC offers & Trickle ICE candidates until `shutdown` fires.
    pub async fn run_signaling_loop(
        &self,
        p2p: Arc<HostP2pEngine>,
        mut shutdown: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut backoff_secs = 1u64;
        loop {
            if *shutdown.borrow() {
                return Ok(());
            }
            match self.run_signaling_once(p2p.clone(), &mut shutdown).await {
                Ok(()) => {
                    if *shutdown.borrow() {
                        return Ok(());
                    }
                    backoff_secs = 1;
                }
                Err(_) => {
                    if *shutdown.borrow() {
                        return Ok(());
                    }
                }
            }
            let wait = Duration::from_secs(backoff_secs);
            backoff_secs = (backoff_secs * 2).min(30);
            tokio::select! {
                _ = shutdown.changed() => {
                    return Ok(());
                }
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    async fn run_signaling_once(
        &self,
        p2p: Arc<HostP2pEngine>,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<(), String> {
        let key = self.vault.load_or_create_signing_key()?;
        let (ts, sig) = sign_device_query(&key, "GET", "/ws/signal", chrono::Utc::now().timestamp());
        let ws_base = if let Some(rest) = self.coord_url.strip_prefix("https://") {
            format!("wss://{rest}")
        } else if let Some(rest) = self.coord_url.strip_prefix("http://") {
            format!("ws://{rest}")
        } else {
            self.coord_url.clone()
        };
        let ws_url = format!(
            "{ws_base}/ws/signal?device_id={}&ts={ts}&sig={sig}",
            self.device_id
        );
        let (ws_stream, _) = tokio::time::timeout(Duration::from_secs(12),
            tokio_tungstenite::connect_async(&ws_url))
            .await.map_err(|_|"signaling timeout")?
            .map_err(|_| "signaling connection failed")?;
        let (mut tx, mut rx) = ws_stream.split();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<String>(64);

        let mut writer = tokio::task::JoinSet::new();
        writer.spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if tx.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });

        let mut keepalive = tokio::time::interval(Duration::from_secs(25));
        let my_id = self.device_id.clone();
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    break;
                }
                _ = writer.join_next() => break,
                _ = keepalive.tick() => {
                    let ping = json!({"type": "ping"}).to_string();
                    if out_tx.try_send(ping).is_err() {
                        break;
                    }
                }
                msg = rx.next() => {
                    let Some(Ok(Message::Text(txt))) = msg else { break };
                    let Ok(env) = serde_json::from_str::<SignalEnvelope>(&txt) else { continue };
                    match env.msg_type.as_str() {
                        "offer" => {
                            let peer = env.from.clone();
                            let Some(offer_sdp) = extract_offer_sdp(env.payload.as_ref()) else {
                                continue;
                            };
                            let out_ice = out_tx.clone();
                            let my_id_ice = my_id.clone();
                            let peer_ice = peer.clone();
                            let answer = p2p.handle_offer(
                                &peer,
                                &env.dtls_fingerprint,
                                offer_sdp,
                                move |cand: RTCIceCandidateInit| {
                                    let frame = serde_json::to_string(&SignalEnvelope {
                                        msg_type: "ice_candidate".into(),
                                        from: my_id_ice.clone(),
                                        to: peer_ice.clone(),
                                        dtls_fingerprint: String::new(),
                                        payload: serde_json::to_value(&cand).ok(),
                                    }).unwrap_or_default();
                                    let _ = out_ice.try_send(frame);
                                },
                            ).await;
                            if let Ok(answer_sdp) = answer {
                                let my_fp = self.vault.identity_summary().map(|s| s.dtls_fingerprint).unwrap_or_default();
                                if let Ok(desc) = RTCSessionDescription::answer(answer_sdp) {
                                    let reply = serde_json::to_string(&SignalEnvelope {
                                        msg_type: "answer".into(),
                                        from: my_id.clone(),
                                        to: peer,
                                        dtls_fingerprint: my_fp,
                                        payload: serde_json::to_value(&desc).ok(),
                                    }).unwrap_or_default();
                                    let _ = out_tx.send(reply).await;
                                }
                            }
                        }
                        "ice_candidate" => {
                            if let Some(cval) = env.payload {
                                if let Ok(cand) = serde_json::from_value::<RTCIceCandidateInit>(cval) {
                                    let _ = p2p.add_remote_ice_candidate(&env.from, cand).await;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        writer.shutdown().await;
        Ok(())
    }
}

fn extract_offer_sdp(payload: Option<&Value>) -> Option<String> {
    let val = payload?;
    if let Ok(desc) = serde_json::from_value::<RTCSessionDescription>(val.clone()) {
        if !desc.sdp.is_empty() {
            return Some(desc.sdp);
        }
    }
    if let Some(sdp) = val.get("sdp").and_then(Value::as_str) {
        if !sdp.is_empty() {
            return Some(sdp.to_string());
        }
    }
    if let Some(s) = val.as_str() {
        if !s.is_empty() {
            return Some(s.to_string());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use crate::access::{ClientConn, ClientRole};
    use crate::engine_bridge::EngineBridge;
    use crate::eventbus::EventBus;
    use crate::p2p::{store_peer_authorizer, validate_ice_servers, HostP2pEngine, P2pError};
    use crate::server::{RpcServer, ServerOptions};
    use rover_crypto::DeviceVault;
    use rover_platform::Product;
    use rover_protocol::PairedDevice;
    use rover_pty::{PtyCallbacks, PtyManager};
    use rover_store::Store;
    use serde_json::json;
    use std::sync::Arc;
    use webrtc::ice_transport::ice_server::RTCIceServer;

    #[test]
    fn fail_closed_no_turn_rejects_turn_and_non_stun_urls() {
        assert!(validate_ice_servers(&[RTCIceServer {
            urls: vec!["stun:coord.example.com:3478".into()],
            ..Default::default()
        }])
        .is_ok());
        assert!(matches!(
            validate_ice_servers(&[RTCIceServer {
                urls: vec!["turn:relay.example.com:3478".into()],
                ..Default::default()
            }]),
            Err(P2pError::TurnForbidden(_))
        ));
        assert!(matches!(
            validate_ice_servers(&[RTCIceServer {
                urls: vec!["turns:relay.example.com:5349".into()],
                ..Default::default()
            }]),
            Err(P2pError::TurnForbidden(_))
        ));
    }

    #[tokio::test]
    async fn virtual_session_rpc_paired_view_vs_control_and_p2p_fail_closed() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let pty = Arc::new(PtyManager::new(64 * 1024, String::new(), PtyCallbacks::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(
            store.clone(),
            pty.clone(),
            bus,
            Product::embedded_prism_rover(),
            ServerOptions::default(),
        );

        // Local owner can call node.info and pty.list.
        let mut vs = srv.open_virtual_session(true, ClientRole::LocalOwner);
        vs.handle_incoming(r#"{"jsonrpc":"2.0","id":1,"method":"node.info"}"#)
            .await;
        let out = vs.next_outgoing().await.unwrap();
        let resp: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(resp["id"], 1);
        assert_eq!(resp["result"]["capabilities"]["tsnet"], false);
        vs.close();

        // Paired view-only device can read node.info, CANNOT call thread.prompt or pty.kill.
        let mut view_vs = srv.open_virtual_session(
            false,
            ClientRole::Paired {
                device_id: "phone".into(),
                role: Arc::new(|| "view".to_string()),
            },
        );
        view_vs
            .handle_incoming(r#"{"jsonrpc":"2.0","id":2,"method":"pty.kill","params":{"sessionId":"x"}}"#)
            .await;
        let out2 = view_vs.next_outgoing().await.unwrap();
        let resp2: serde_json::Value = serde_json::from_str(&out2).unwrap();
        assert_eq!(
            resp2["error"]["code"],
            rover_protocol::ERR_CODE_PERMISSION_DENIED
        );
        view_vs.close();

        // EngineBridge rejects non-local core.register and promotes newer local build.
        let bridge = EngineBridge::new();
        let (remote_conn, _rx1) = ClientConn::new("r1".into(), false, ClientRole::LocalOwner);
        assert!(bridge.register_generation(remote_conn, 1).await.is_err());
        let (local1, _rx2) = ClientConn::new("l1".into(), true, ClientRole::LocalOwner);
        assert!(bridge.register_generation(local1, 10).await.unwrap());
        assert_eq!(bridge.status().await["build"], json!(10));
        let (local2, _rx3) = ClientConn::new("l2".into(), true, ClientRole::LocalOwner);
        assert!(bridge.register_generation(local2, 20).await.unwrap());
        assert_eq!(bridge.status().await["build"], json!(20));
        assert_eq!(bridge.status().await["standby"], json!(10));

        // P2P engine with store_peer_authorizer rejects relay, empty pin, mismatched pin,
        // unpaired peer, and pending peer before WebRTC handshake!
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_owned(), "host-box").unwrap());
        let p2p = HostP2pEngine::new(
            vault.clone(),
            srv.clone(),
            pty.clone(),
            vec![],
            None,
            Some(store_peer_authorizer(store.clone())),
        )
        .unwrap();

        // 1. Rejects relay candidate
        assert!(matches!(
            p2p.handle_offer("peer1", "", "a=candidate:1 1 udp 1 1.2.3.4 9 typ relay".into(), |_| {})
                .await,
            Err(P2pError::TurnForbidden(_))
        ));

        let fp_a = "sha-256 11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11";
        let fp_b = "sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00";
        let offer_fp_a = format!("v=0\r\na=fingerprint:{fp_a}\r\n");

        // 2. Rejects empty pinned fingerprint (compromised coord server bypass attempt!)
        assert!(matches!(
            p2p.handle_offer("peer1", "", offer_fp_a.clone(), |_| {}).await,
            Err(P2pError::FingerprintMismatch { .. })
        ));

        // 3. Rejects mismatched fingerprint
        assert!(matches!(
            p2p.handle_offer("peer1", fp_b, offer_fp_a.clone(), |_| {}).await,
            Err(P2pError::FingerprintMismatch { .. })
        ));

        // 4. Rejects unpaired peer even when SDP fingerprint matches pin
        assert!(matches!(
            p2p.handle_offer("peer1", fp_a, offer_fp_a.clone(), |_| {}).await,
            Err(P2pError::DeviceNotPaired)
        ));

        // 5. Rejects pending (unapproved) paired peer
        store
            .save_device(&PairedDevice {
                id: "dev_pending".into(),
                name: "Pending Phone".into(),
                digest: "deadbeef".into(),
                fingerprint: fp_a.into(),
                access: "pending".into(),
            })
            .unwrap();
        assert!(matches!(
            p2p.handle_offer("peer1", fp_a, offer_fp_a.clone(), |_| {}).await,
            Err(P2pError::DeviceNotPaired)
        ));

        // 6. Fail-closed when authorizer is None (never grants LocalOwner!)
        let p2p_no_auth = HostP2pEngine::new(vault, srv, pty, vec![], None, None).unwrap();
        assert!(matches!(
            p2p_no_auth.handle_offer("peer1", fp_a, offer_fp_a, |_| {}).await,
            Err(P2pError::DeviceNotPaired)
        ));
    }
}
