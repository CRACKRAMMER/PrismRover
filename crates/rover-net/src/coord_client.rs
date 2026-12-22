//! Ed25519-signed control-plane client for `prover-coord`:
//! device heartbeat, zero-content blind push wakeup (`/api/v1/notify/blind`),
//! and `/ws/signal` WebRTC Trickle ICE signaling loop.

use crate::p2p::HostP2pEngine;
use futures_util::{SinkExt, StreamExt};
use rover_crypto::{
    sign_device_query, DeviceVault, HEADER_DEVICE_ID, HEADER_SIGNATURE, HEADER_TIMESTAMP,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::sync::watch;
use tokio_tungstenite::tungstenite::Message;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalEnvelope {
    #[serde(rename = "type")]
    pub kind: String, // "offer" | "answer" | "ice" | "peer_offline"
    pub from_device_id: String,
    pub to_device_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sdp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub candidate: Option<Value>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_fingerprint: String,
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
    pub fn new(coord_url: String, device_id: String, vault: Arc<DeviceVault>) -> Self {
        Self {
            coord_url: coord_url.trim_end_matches('/').to_string(),
            device_id,
            vault,
            http: reqwest::Client::new(),
        }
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
        let resp = req
            .send()
            .await
            .map_err(|e| format!("coord {method} {path}: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("coord {method} {path} HTTP {status}: {text}"));
        }
        serde_json::from_str(&text).or_else(|_| Ok(json!({ "ok": true, "raw": text })))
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
        let resp = req
            .send()
            .await
            .map_err(|e| format!("coord {method} {path}: {e}"))?;
        let status = resp.status();
        let text = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("coord {method} {path} HTTP {status}: {text}"));
        }
        serde_json::from_str(&text).or_else(|_| Ok(json!({ "ok": true, "raw": text })))
    }

    pub async fn send_heartbeat(&self, advertised_endpoints: &[String]) -> Result<(), String> {
        let path = "/api/v1/devices/heartbeat";
        let summary = self.vault.identity_summary()?;
        let body = serde_json::to_vec(&json!({
            "advertisedEndpoints": advertised_endpoints,
            "dtlsFingerprint": summary.dtls_fingerprint,
        }))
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
            .map_err(|e| format!("coord heartbeat: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("coord heartbeat HTTP {}", resp.status()));
        }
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
            .map_err(|e| format!("blind notify: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("blind notify HTTP {}", resp.status()));
        }
        Ok(())
    }

    /// Connects to `prover-coord` `/ws/signal` with Ed25519 query auth and handles
    /// incoming WebRTC offers & Trickle ICE candidates until `shutdown` fires.
    pub async fn run_signaling_loop(
        &self,
        p2p: Arc<HostP2pEngine>,
        mut shutdown: watch::Receiver<bool>,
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
        let (ws_stream, _) = tokio_tungstenite::connect_async(&ws_url)
            .await
            .map_err(|e| format!("connect signal ws: {e}"))?;
        let (mut tx, mut rx) = ws_stream.split();
        let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<String>(64);

        let writer = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if tx.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });

        let my_id = self.device_id.clone();
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() { break; }
                }
                msg = rx.next() => {
                    let Some(Ok(Message::Text(txt))) = msg else { break };
                    let Ok(env) = serde_json::from_str::<SignalEnvelope>(&txt) else { continue };
                    match env.kind.as_str() {
                        "offer" => {
                            let peer = env.from_device_id.clone();
                            let out_ice = out_tx.clone();
                            let my_id_ice = my_id.clone();
                            let peer_ice = peer.clone();
                            let answer = p2p.handle_offer(
                                &peer,
                                &env.dtls_fingerprint,
                                env.sdp,
                                move |cand: RTCIceCandidateInit| {
                                    let frame = serde_json::to_string(&SignalEnvelope {
                                        kind: "ice".into(),
                                        from_device_id: my_id_ice.clone(),
                                        to_device_id: peer_ice.clone(),
                                        sdp: String::new(),
                                        candidate: serde_json::to_value(&cand).ok(),
                                        dtls_fingerprint: String::new(),
                                    }).unwrap_or_default();
                                    let _ = out_ice.try_send(frame);
                                },
                            ).await;
                            if let Ok(answer_sdp) = answer {
                                let my_fp = self.vault.identity_summary().map(|s| s.dtls_fingerprint).unwrap_or_default();
                                let reply = serde_json::to_string(&SignalEnvelope {
                                    kind: "answer".into(),
                                    from_device_id: my_id.clone(),
                                    to_device_id: peer,
                                    sdp: answer_sdp,
                                    candidate: None,
                                    dtls_fingerprint: my_fp,
                                }).unwrap_or_default();
                                let _ = out_tx.send(reply).await;
                            }
                        }
                        "ice" => {
                            if let Some(cval) = env.candidate {
                                if let Ok(cand) = serde_json::from_value::<RTCIceCandidateInit>(cval) {
                                    let _ = p2p.add_remote_ice_candidate(&env.from_device_id, cand).await;
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        writer.abort();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::access::{ClientConn, ClientRole};
    use crate::engine_bridge::EngineBridge;
    use crate::eventbus::EventBus;
    use crate::p2p::{validate_ice_servers, HostP2pEngine, P2pError};
    use crate::server::{RpcServer, ServerOptions};
    use rover_crypto::DeviceVault;
    use rover_platform::Product;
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
    async fn virtual_session_rpc_paired_view_vs_control_and_p2p_pin_rejection() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let pty = Arc::new(PtyManager::new(64 * 1024, String::new(), PtyCallbacks::default()));
        let bus = Arc::new(EventBus::new(store.clone()));
        let srv = RpcServer::new(
            store,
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

        // P2P engine rejects relay offers and mismatched DTLS fingerprints before handshake.
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_owned(), "host-box").unwrap());
        let p2p = HostP2pEngine::new(vault, srv, pty, vec![], None, None).unwrap();
        assert!(matches!(
            p2p.handle_offer("peer1", "", "a=candidate:1 1 udp 1 1.2.3.4 9 typ relay".into(), |_| {})
                .await,
            Err(P2pError::TurnForbidden(_))
        ));
        let wrong_fp = "sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00";
        let offer_with_other_fp = "v=0\r\na=fingerprint:sha-256 11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11:11\r\n";
        assert!(matches!(
            p2p.handle_offer("peer1", wrong_fp, offer_with_other_fp.into(), |_| {})
                .await,
            Err(P2pError::FingerprintMismatch { .. })
        ));
    }
}
