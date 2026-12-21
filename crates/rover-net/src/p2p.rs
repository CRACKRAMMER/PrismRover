//! Fail-Closed No-TURN Pure-P2P WebRTC Host Engine (`webrtc 0.14`) with
//! persistent ECDSA P-256 DTLS SHA-256 fingerprint pinning and SCTP DataChannel
//! multiplexing (`dc_control`, `dc_pty_<id>`, `dc_port_<id>`).

use crate::access::{ClientRole, RoleLookup};
use crate::server::RpcServer;
use base64::Engine;
use rover_crypto::{extract_sdp_fingerprint, verify_fingerprint, DeviceVault};
use rover_pty::PtyManager;
use std::collections::HashMap;
use std::sync::Arc;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use webrtc::api::setting_engine::SettingEngine;
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::certificate::RTCCertificate;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;

pub const CHANNEL_CONTROL: &str = "dc_control";
pub const CHANNEL_PTY_PREFIX: &str = "dc_pty_";
pub const CHANNEL_PORT_PREFIX: &str = "dc_port_";

#[derive(Debug, Error)]
pub enum P2pError {
    #[error("p2p: TURN relay is strictly forbidden (Fail-Closed No-TURN): {0}")]
    TurnForbidden(String),
    #[error("p2p: remote DTLS SHA-256 fingerprint mismatch (sdp={sdp}, expected={expected})")]
    FingerprintMismatch { sdp: String, expected: String },
    #[error("p2p: device not paired")]
    DeviceNotPaired,
    #[error("p2p: unknown peer {0}")]
    UnknownPeer(String),
    #[error("p2p: {0}")]
    WebRtc(String),
}

/// Strictly enforces Fail-Closed No-TURN: ONLY `stun:` / `stuns:` URLs are permitted.
pub fn validate_ice_servers(servers: &[RTCIceServer]) -> Result<(), P2pError> {
    for srv in servers {
        for u in &srv.urls {
            let low = u.trim().to_ascii_lowercase();
            if low.is_empty() {
                continue;
            }
            if low.starts_with("turn:") || low.starts_with("turns:") {
                return Err(P2pError::TurnForbidden(format!("rejected {u:?}")));
            }
            if !low.starts_with("stun:") && !low.starts_with("stuns:") {
                return Err(P2pError::TurnForbidden(format!(
                    "unsupported ICE URL scheme {u:?}"
                )));
            }
        }
    }
    Ok(())
}

pub type PortResolver = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;
pub type PeerAuthorizer = Arc<dyn Fn(&str) -> Option<(String, RoleLookup)> + Send + Sync>;

struct PeerEntry {
    pc: Arc<RTCPeerConnection>,
    remote_desc_set: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
}

pub struct HostP2pEngine {
    vault: Arc<DeviceVault>,
    server: Arc<RpcServer>,
    pty: Arc<PtyManager>,
    port_resolver: PortResolver,
    authorizer: Option<PeerAuthorizer>,
    ice_servers: Mutex<Vec<RTCIceServer>>,
    include_loopback: Mutex<bool>,
    peers: Mutex<HashMap<String, Arc<Mutex<PeerEntry>>>>,
}

impl HostP2pEngine {
    pub fn new(
        vault: Arc<DeviceVault>,
        server: Arc<RpcServer>,
        pty: Arc<PtyManager>,
        ice_servers: Vec<RTCIceServer>,
        port_resolver: Option<PortResolver>,
        authorizer: Option<PeerAuthorizer>,
    ) -> Result<Arc<Self>, P2pError> {
        validate_ice_servers(&ice_servers)?;
        let resolver = port_resolver.unwrap_or_else(|| {
            Arc::new(|port_id: &str| {
                port_id
                    .parse::<u16>()
                    .ok()
                    .filter(|&p| p > 0)
                    .map(|p| format!("127.0.0.1:{p}"))
            })
        });
        Ok(Arc::new(Self {
            vault,
            server,
            pty,
            port_resolver: resolver,
            authorizer,
            ice_servers: Mutex::new(ice_servers),
            include_loopback: Mutex::new(false),
            peers: Mutex::new(HashMap::new()),
        }))
    }

    pub async fn set_include_loopback(&self, include: bool) {
        *self.include_loopback.lock().await = include;
    }

    pub async fn set_ice_servers(&self, servers: Vec<RTCIceServer>) -> Result<(), P2pError> {
        validate_ice_servers(&servers)?;
        *self.ice_servers.lock().await = servers;
        Ok(())
    }

    fn build_rtc_certificate(&self) -> Result<RTCCertificate, P2pError> {
        let (cert, key_raw, expires_at) = self
            .vault
            .cert_and_key_pem()
            .map_err(P2pError::WebRtc)?;
        let expiry = base64::engine::general_purpose::STANDARD
            .encode(expires_at.timestamp().to_le_bytes());
        let key = key_raw.replace("PRIVATE KEY", "PRIVATE_KEY");
        RTCCertificate::from_pem(&format!(
            "-----BEGIN EXPIRES-----\n{expiry}\n-----END EXPIRES-----\n\n{key}\n{cert}"
        ))
        .map_err(|e| P2pError::WebRtc(format!("build rtc certificate: {e}")))
    }

    /// Validates peer pairing + No-TURN + DTLS SHA-256 fingerprint pin, creates a
    /// STUN-only `RTCPeerConnection`, wires DataChannel handlers, and returns SDP Answer.
    pub async fn handle_offer<F>(
        self: &Arc<Self>,
        peer_id: &str,
        pinned_fp: &str,
        offer_sdp: String,
        on_ice: F,
    ) -> Result<String, P2pError>
    where
        F: Fn(RTCIceCandidateInit) + Send + Sync + 'static,
    {
        let client_role = if let Some(ref auth) = self.authorizer {
            let Some((dev_id, role_fn)) = auth(pinned_fp) else {
                return Err(P2pError::DeviceNotPaired);
            };
            if role_fn().is_empty() {
                return Err(P2pError::DeviceNotPaired);
            }
            ClientRole::Paired {
                device_id: dev_id,
                role: role_fn,
            }
        } else {
            ClientRole::LocalOwner
        };

        if offer_sdp.contains(" typ relay") {
            return Err(P2pError::TurnForbidden(
                "offer SDP contained relay candidate".into(),
            ));
        }
        if !pinned_fp.is_empty() {
            let sdp_fp = extract_sdp_fingerprint(&offer_sdp);
            if !verify_fingerprint(pinned_fp, &sdp_fp) {
                return Err(P2pError::FingerprintMismatch {
                    sdp: sdp_fp,
                    expected: pinned_fp.to_string(),
                });
            }
        }

        let ice_servers = self.ice_servers.lock().await.clone();
        validate_ice_servers(&ice_servers)?;
        let inc_loopback = *self.include_loopback.lock().await;
        let cert = self.build_rtc_certificate()?;

        let mut se = SettingEngine::default();
        if inc_loopback {
            se.set_include_loopback_candidate(true);
        }
        let api = APIBuilder::new().with_setting_engine(se).build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers,
                certificates: vec![cert],
                ice_transport_policy: RTCIceTransportPolicy::All,
                ..Default::default()
            })
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))?,
        );

        let entry = Arc::new(Mutex::new(PeerEntry {
            pc: pc.clone(),
            remote_desc_set: false,
            pending_ice: Vec::new(),
        }));
        if let Some(prev) = self
            .peers
            .lock()
            .await
            .insert(peer_id.to_string(), entry.clone())
        {
            tokio::spawn(async move {
                let _ = prev.lock().await.pc.close().await;
            });
        }

        let on_ice_cb = Arc::new(on_ice);
        pc.on_ice_candidate(Box::new(move |cand| {
            let cb = on_ice_cb.clone();
            Box::pin(async move {
                if let Some(c) = cand {
                    if let Ok(init) = c.to_json() {
                        if !init.candidate.to_ascii_lowercase().contains(" typ relay") {
                            cb(init);
                        }
                    }
                }
            })
        }));

        let this = self.clone();
        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let engine = this.clone();
            let role = client_role.clone();
            Box::pin(async move {
                engine.attach_data_channel(dc, role).await;
            })
        }));

        let offer = RTCSessionDescription::offer(offer_sdp)
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;
        pc.set_remote_description(offer)
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;

        let queued = {
            let mut e = entry.lock().await;
            e.remote_desc_set = true;
            std::mem::take(&mut e.pending_ice)
        };
        for c in queued {
            let _ = pc.add_ice_candidate(c).await;
        }

        let answer = pc
            .create_answer(None)
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;
        let answer_sdp = answer.sdp.clone();
        pc.set_local_description(answer)
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;
        Ok(answer_sdp)
    }

    pub async fn add_remote_ice_candidate(
        &self,
        peer_id: &str,
        cand: RTCIceCandidateInit,
    ) -> Result<(), P2pError> {
        if cand.candidate.to_ascii_lowercase().contains(" typ relay") {
            return Err(P2pError::TurnForbidden(
                "remote ICE candidate is a relay".into(),
            ));
        }
        let entry = self
            .peers
            .lock()
            .await
            .get(peer_id)
            .cloned()
            .ok_or_else(|| P2pError::UnknownPeer(peer_id.to_string()))?;
        let mut guard = entry.lock().await;
        if !guard.remote_desc_set {
            guard.pending_ice.push(cand);
            return Ok(());
        }
        let pc = guard.pc.clone();
        drop(guard);
        pc.add_ice_candidate(cand)
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))
    }

    async fn attach_data_channel(self: Arc<Self>, dc: Arc<RTCDataChannel>, role: ClientRole) {
        let label = dc.label().to_string();
        if label == CHANNEL_CONTROL {
            let mut vs = self.server.open_virtual_session(false, role);
            let conn = vs.conn().clone();
            let srv = self.server.clone();
            let dc_for_send = dc.clone();
            tokio::spawn(async move {
                while let Some(frame) = vs.next_outgoing().await {
                    if dc_for_send.send_text(frame).await.is_err() {
                        break;
                    }
                }
                vs.close();
            });
            let conn_in = conn.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let srv = srv.clone();
                let conn = conn_in.clone();
                Box::pin(async move {
                    if let Ok(txt) = std::str::from_utf8(&msg.data) {
                        srv.dispatch_text(&conn, txt).await;
                    }
                })
            }));
            dc.on_close(Box::new(move || {
                conn.close();
                Box::pin(async {})
            }));
        } else if let Some(sid) = label.strip_prefix(CHANNEL_PTY_PREFIX) {
            let sid = sid.to_string();
            let Ok(handle) = self.pty.get(&sid) else {
                let _ = dc.close().await;
                return;
            };
            let (init_bytes, _, _, mut rx, cid) = handle.attach(None, 0);
            let dc_out = dc.clone();
            tokio::spawn(async move {
                if !init_bytes.is_empty() {
                    let _ = dc_out.send(&bytes::Bytes::from(init_bytes)).await;
                }
                while let Some(chunk) = rx.recv().await {
                    if dc_out.send(&bytes::Bytes::from(chunk.data)).await.is_err() {
                        break;
                    }
                }
            });
            let handle_in = handle.clone();
            let allow_input = match &role {
                ClientRole::LocalOwner => true,
                ClientRole::Paired { role, .. } => role() == "control",
            };
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let h = handle_in.clone();
                Box::pin(async move {
                    if allow_input {
                        let _ = h.write_input(&msg.data);
                    }
                })
            }));
            dc.on_close(Box::new(move || {
                handle.detach(&cid);
                Box::pin(async {})
            }));
        } else if let Some(port_id) = label.strip_prefix(CHANNEL_PORT_PREFIX) {
            let Some(target) = (self.port_resolver)(port_id) else {
                let _ = dc.close().await;
                return;
            };
            let Ok(stream) = TcpStream::connect(&target).await else {
                let _ = dc.close().await;
                return;
            };
            let (mut reader, writer) = stream.into_split();
            let writer = Arc::new(Mutex::new(writer));
            let dc_out = dc.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 16 * 1024];
                loop {
                    match reader.read(&mut buf).await {
                        Ok(0) | Err(_) => {
                            let _ = dc_out.close().await;
                            break;
                        }
                        Ok(n) => {
                            let b = bytes::Bytes::copy_from_slice(&buf[..n]);
                            if dc_out.send(&b).await.is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let w = writer.clone();
                Box::pin(async move {
                    let mut guard = w.lock().await;
                    let _ = guard.write_all(&msg.data).await;
                })
            }));
        }
    }

    pub async fn close_all(&self) {
        let peers: Vec<Arc<Mutex<PeerEntry>>> = self
            .peers
            .lock()
            .await
            .drain()
            .map(|(_, v)| v)
            .collect();
        for p in peers {
            let _ = p.lock().await.pc.close().await;
        }
    }
}
