//! Fail-Closed No-TURN Pure-P2P WebRTC Host Engine (`webrtc 0.14`) with
//! persistent ECDSA P-256 DTLS SHA-256 fingerprint pinning, mandatory local
//! pairing authorization, 16 KiB DataChannel frame reassembly, and SCTP
//! DataChannel multiplexing (`dc_control`, `dc_pty_<id>`, `dc_port_<id>`).

use crate::access::{ClientRole, RoleLookup};
use crate::server::RpcServer;
use base64::Engine;
use rover_crypto::{
    extract_sdp_fingerprint, format_cert_fingerprint, normalize_fingerprint, verify_fingerprint,
    DeviceVault,
};
use rover_pty::PtyManager;
use rover_store::Store;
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
const MAX_CONTROL_FRAME_BYTES: usize = 16 << 20; // 16 MiB
const CONTROL_CHUNK_BYTES: usize = 16_000;

#[derive(Debug, Error)]
pub enum P2pError {
    #[error("p2p: TURN relay is strictly forbidden (Fail-Closed No-TURN): {0}")]
    TurnForbidden(String),
    #[error("p2p: remote DTLS SHA-256 fingerprint mismatch (sdp={sdp}, expected={expected})")]
    FingerprintMismatch { sdp: String, expected: String },
    #[error("p2p: device not paired or not approved")]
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

/// Canonical Fail-Closed local pairing authorizer backed by `rover_store::Store`.
///
/// Only devices explicitly paired on this host with `access` equal to `"view"` or `"control"`
/// and a matching SHA-256 DTLS certificate fingerprint are authorized. `pending`, revoked,
/// or unknown devices are rejected even if `prover-coord` relays their SDP offer.
pub fn store_peer_authorizer(store: Arc<Store>) -> PeerAuthorizer {
    Arc::new(move |pinned_fp: &str| {
        let norm_fp = normalize_fingerprint(pinned_fp);
        if norm_fp.is_empty() {
            return None;
        }
        let devices = store.devices().ok()?;
        let found = devices.into_iter().find(|d| {
            matches!(d.access.as_str(), "view" | "control")
                && verify_fingerprint(&d.fingerprint, &norm_fp)
        })?;
        let dev_id = found.id.clone();
        let dev_id_lookup = dev_id.clone();
        let fp_lookup = norm_fp;
        let st = store.clone();
        let lookup: RoleLookup = Arc::new(move || {
            st.devices()
                .ok()
                .and_then(|list| {
                    list.into_iter().find(|d| {
                        d.id == dev_id_lookup && verify_fingerprint(&d.fingerprint, &fp_lookup)
                    })
                })
                .filter(|d| matches!(d.access.as_str(), "view" | "control"))
                .map(|d| d.access)
                .unwrap_or_default()
        });
        Some((dev_id, lookup))
    })
}

fn verify_all_sdp_fingerprints(offer_sdp: &str, expected_fp: &str) -> Result<(), P2pError> {
    let norm_expected = normalize_fingerprint(expected_fp);
    if norm_expected.is_empty() {
        return Err(P2pError::FingerprintMismatch {
            sdp: extract_sdp_fingerprint(offer_sdp),
            expected: String::new(),
        });
    }
    let mut seen = 0usize;
    for line in offer_sdp.lines() {
        let trimmed = line.trim();
        let rest = trimmed.strip_prefix("a=fingerprint:").or_else(|| {
            if trimmed.len() >= 14 && trimmed[..14].eq_ignore_ascii_case("a=fingerprint:") {
                Some(&trimmed[14..])
            } else {
                None
            }
        });
        if let Some(raw_fp) = rest {
            seen += 1;
            let sdp_fp = normalize_fingerprint(raw_fp);
            if !verify_fingerprint(&norm_expected, &sdp_fp) {
                return Err(P2pError::FingerprintMismatch {
                    sdp: sdp_fp,
                    expected: norm_expected,
                });
            }
        }
    }
    if seen == 0 {
        return Err(P2pError::FingerprintMismatch {
            sdp: String::new(),
            expected: norm_expected,
        });
    }
    Ok(())
}

async fn send_chunked_control(dc: &RTCDataChannel, text: &str) -> Result<(), webrtc::Error> {
    let mut tail = text;
    while tail.len() > CONTROL_CHUNK_BYTES {
        let mut n = CONTROL_CHUNK_BYTES;
        while !tail.is_char_boundary(n) {
            n -= 1;
        }
        dc.send(&bytes::Bytes::copy_from_slice(&tail.as_bytes()[..n]))
            .await?;
        tail = &tail[n..];
    }
    dc.send_text(tail.to_owned()).await?;
    Ok(())
}

struct PeerEntry {
    device_id: String,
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
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        validate_ice_servers(&ice_servers)?;
        // Fail-Closed default: never resolve unregistered raw localhost ports.
        let resolver = port_resolver.unwrap_or_else(|| Arc::new(|_| None));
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

    /// Immediately closes any active WebRTC peer connections owned by `device_id`
    /// (or all peers if `device_id` is empty).
    pub async fn disconnect_device(&self, device_id: &str) {
        let targets: Vec<Arc<Mutex<PeerEntry>>> = {
            let mut map = self.peers.lock().await;
            let keys: Vec<String> = map.keys().cloned().collect();
            let mut matched = Vec::new();
            for k in keys {
                if let Some(entry) = map.get(&k) {
                    let is_match = {
                        let g = entry.lock().await;
                        device_id.is_empty() || g.device_id == device_id
                    };
                    if is_match {
                        if let Some(removed) = map.remove(&k) {
                            matched.push(removed);
                        }
                    }
                }
            }
            matched
        };
        for entry in targets {
            let _ = entry.lock().await.pc.close().await;
        }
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

    /// Validates No-TURN + mandatory DTLS SHA-256 fingerprint pin + local pairing
    /// authorization, creates a STUN-only `RTCPeerConnection`, wires DataChannel
    /// handlers with live role re-verification, and returns SDP Answer.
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
        if offer_sdp.to_ascii_lowercase().contains(" typ relay") {
            return Err(P2pError::TurnForbidden(
                "offer SDP contained relay candidate".into(),
            ));
        }

        // Security red line: pinned fingerprint MUST be non-empty and match every SDP fingerprint.
        verify_all_sdp_fingerprints(&offer_sdp, pinned_fp)?;
        let expected_fp = normalize_fingerprint(pinned_fp);

        // Fail-Closed authorization: NEVER grant LocalOwner to a remote P2P peer.
        let Some(ref auth) = self.authorizer else {
            return Err(P2pError::DeviceNotPaired);
        };
        let Some((dev_id, role_fn)) = auth(&expected_fp) else {
            return Err(P2pError::DeviceNotPaired);
        };
        let initial_role = role_fn();
        if !matches!(initial_role.as_str(), "view" | "control") {
            return Err(P2pError::DeviceNotPaired);
        }
        let client_role = ClientRole::Paired {
            device_id: dev_id.clone(),
            role: role_fn,
        };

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
            device_id: dev_id,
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
        let pc_for_dc = pc.clone();
        let fp_for_dc = expected_fp.clone();
        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let engine = this.clone();
            let role = client_role.clone();
            let pc_chk = pc_for_dc.clone();
            let pin_chk = fp_for_dc.clone();
            Box::pin(async move {
                // Defense-in-depth: verify the actual DTLS leaf certificate matches our pin
                // before attaching any DataChannel.
                let remote_cert = pc_chk.dtls_transport().get_remote_certificate().await;
                if !remote_cert.is_empty()
                    && !verify_fingerprint(&pin_chk, &format_cert_fingerprint(&remote_cert))
                {
                    let _ = dc.close().await;
                    let _ = pc_chk.close().await;
                    return;
                }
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
        let current_access = || match &role {
            ClientRole::LocalOwner => "control".to_string(),
            ClientRole::Paired { role, .. } => role(),
        };
        let access_now = current_access();
        if !matches!(access_now.as_str(), "view" | "control") {
            let _ = dc.close().await;
            return;
        }

        let label = dc.label().to_string();
        if label == CHANNEL_CONTROL {
            let mut vs = self.server.open_virtual_session(false, role);
            let conn = vs.conn().clone();
            let srv = self.server.clone();
            let dc_for_send = dc.clone();
            tokio::spawn(async move {
                while let Some(frame) = vs.next_outgoing().await {
                    if send_chunked_control(&dc_for_send, &frame).await.is_err() {
                        break;
                    }
                }
                let _ = dc_for_send.close().await;
                vs.close();
            });
            let conn_in = conn.clone();
            let dc_in_close = dc.clone();
            let partial = Arc::new(Mutex::new(Vec::<u8>::new()));
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let srv = srv.clone();
                let conn = conn_in.clone();
                let dc_close = dc_in_close.clone();
                let partial = partial.clone();
                Box::pin(async move {
                    let mut buf = partial.lock().await;
                    if buf.len().saturating_add(msg.data.len()) > MAX_CONTROL_FRAME_BYTES {
                        buf.clear();
                        conn.close();
                        let _ = dc_close.close().await;
                        return;
                    }
                    buf.extend_from_slice(&msg.data);
                    if msg.is_string {
                        let assembled = std::mem::take(&mut *buf);
                        drop(buf);
                        if let Ok(txt) = String::from_utf8(assembled) {
                            srv.dispatch_text(&conn, &txt).await;
                        }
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
            let role_out = role.clone();
            let handle_out = handle.clone();
            let cid_out = cid.clone();
            tokio::spawn(async move {
                if !init_bytes.is_empty()
                    && dc_out.send(&bytes::Bytes::from(init_bytes)).await.is_err()
                {
                    handle_out.detach(&cid_out);
                    return;
                }
                while let Some(chunk) = rx.recv().await {
                    let live = match &role_out {
                        ClientRole::LocalOwner => "control".to_string(),
                        ClientRole::Paired { role, .. } => role(),
                    };
                    if !matches!(live.as_str(), "view" | "control") {
                        let _ = dc_out.close().await;
                        break;
                    }
                    if dc_out.send(&bytes::Bytes::from(chunk.data)).await.is_err() {
                        break;
                    }
                }
                handle_out.detach(&cid_out);
            });
            let handle_in = handle.clone();
            let role_in = role.clone();
            let dc_in = dc.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let h = handle_in.clone();
                let r = role_in.clone();
                let dc_c = dc_in.clone();
                Box::pin(async move {
                    let live = match &r {
                        ClientRole::LocalOwner => "control".to_string(),
                        ClientRole::Paired { role, .. } => role(),
                    };
                    if live == "control" {
                        let _ = h.write_input(&msg.data);
                    } else if live.is_empty() {
                        let _ = dc_c.close().await;
                    }
                })
            }));
            dc.on_close(Box::new(move || {
                handle.detach(&cid);
                Box::pin(async {})
            }));
        } else if let Some(port_id) = label.strip_prefix(CHANNEL_PORT_PREFIX) {
            // Security: only paired `control` peers may tunnel registered `pf_*` port forwards.
            if access_now != "control" || !port_id.starts_with("pf_") {
                let _ = dc.close().await;
                return;
            }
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
            let role_out = role.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 16 * 1024];
                loop {
                    let live = match &role_out {
                        ClientRole::LocalOwner => "control".to_string(),
                        ClientRole::Paired { role, .. } => role(),
                    };
                    if live != "control" {
                        let _ = dc_out.close().await;
                        break;
                    }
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
            let role_in = role.clone();
            let dc_in = dc.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let w = writer.clone();
                let r = role_in.clone();
                let dc_c = dc_in.clone();
                Box::pin(async move {
                    let live = match &r {
                        ClientRole::LocalOwner => "control".to_string(),
                        ClientRole::Paired { role, .. } => role(),
                    };
                    if live != "control" {
                        let _ = dc_c.close().await;
                        return;
                    }
                    let mut guard = w.lock().await;
                    let _ = guard.write_all(&msg.data).await;
                })
            }));
        } else {
            let _ = dc.close().await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::eventbus::EventBus;
    use crate::server::{RpcServer, ServerOptions};
    use rover_crypto::DeviceVault;
    use rover_platform::Product;
    use rover_protocol::PairedDevice;
    use rover_pty::PtyManager;
    use rover_store::Store;
    use serde_json::{json, Value};
    use tokio::sync::mpsc;
    use tokio::time::{timeout, Duration};
    use webrtc::api::APIBuilder;
    use webrtc::ice_transport::ice_server::RTCIceServer;
    use webrtc::peer_connection::configuration::RTCConfiguration;
    use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;

    #[tokio::test]
    async fn e2e_webrtc_p2p_chunked_control_and_mid_session_revoke_disconnect() {
        let tmp_host = tempfile::tempdir().unwrap();
        let tmp_client = tempfile::tempdir().unwrap();
        let host_vault =
            Arc::new(DeviceVault::open_host(tmp_host.path().to_owned(), "host").unwrap());
        let client_vault = Arc::new(
            DeviceVault::open_client(tmp_client.path().to_owned(), "prism-rover", "PrismRover")
                .unwrap(),
        );
        let client_fp = client_vault.identity_summary().unwrap().dtls_fingerprint;

        let store = Arc::new(Store::open(":memory:").unwrap());
        store
            .save_device(&PairedDevice {
                fingerprint: client_fp.clone(),
                id: "dev_mobile".into(),
                name: "Pixel".into(),
                access: "control".into(),
                digest: "d".into(),
            })
            .unwrap();
        let pty = Arc::new(PtyManager::new(
            1024 * 1024,
            String::new(),
            rover_pty::PtyCallbacks::default(),
        ));
        let bus = Arc::new(EventBus::new(store.clone()));
        let rpc = RpcServer::new(
            store.clone(),
            pty.clone(),
            bus,
            Product::embedded_prism_rover(),
            ServerOptions::default(),
        );
        // Echo large payload (>24KB) back so we exercise symmetric 16 KiB chunking in both directions!
        rpc.register_method("node.info", |_ctx, raw| async move {
            let echo = raw.get("echo").and_then(Value::as_str).unwrap_or("");
            Ok(json!({ "echoLen": echo.len(), "echo": echo }))
        });

        let engine = HostP2pEngine::new(
            host_vault,
            rpc,
            pty,
            vec![],
            None,
            Some(store_peer_authorizer(store.clone())),
        )
        .unwrap();
        engine.set_include_loopback(true).await;

        // Build real client RTCPeerConnection using client_vault's ECDSA P-256 certificate.
        let (cert_pem, key_pem, exp) = client_vault.cert_and_key_pem().unwrap();
        let exp_b64 = base64::engine::general_purpose::STANDARD
            .encode(exp.timestamp().to_le_bytes());
        let key_fixed = key_pem.replace("PRIVATE KEY", "PRIVATE_KEY");
        let client_cert = webrtc::peer_connection::certificate::RTCCertificate::from_pem(&format!(
            "-----BEGIN EXPIRES-----\n{exp_b64}\n-----END EXPIRES-----\n\n{key_fixed}\n{cert_pem}"
        ))
        .unwrap();
        let client_api = APIBuilder::new().build();
        let client_pc = Arc::new(
            client_api
                .new_peer_connection(RTCConfiguration {
                    ice_servers: Vec::<RTCIceServer>::new(),
                    certificates: vec![client_cert],
                    ..Default::default()
                })
                .await
                .unwrap(),
        );

        let dc = client_pc
            .create_data_channel(CHANNEL_CONTROL, None)
            .await
            .unwrap();
        let (open_tx, open_rx) = tokio::sync::oneshot::channel::<()>();
        let open_tx = Arc::new(Mutex::new(Some(open_tx)));
        dc.on_open(Box::new(move || {
            let tx = open_tx.clone();
            Box::pin(async move {
                if let Some(ch) = tx.lock().await.take() {
                    let _ = ch.send(());
                }
            })
        }));

        let (msg_tx, mut msg_rx) = mpsc::unbounded_channel::<String>();
        let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        dc.on_message(Box::new(move |m: DataChannelMessage| {
            let tx = msg_tx.clone();
            let buf = buf.clone();
            Box::pin(async move {
                if m.is_string {
                    let mut g = buf.lock().await;
                    let text = if g.is_empty() {
                        String::from_utf8_lossy(&m.data).into_owned()
                    } else {
                        g.extend_from_slice(&m.data);
                        let all = std::mem::take(&mut *g);
                        String::from_utf8_lossy(&all).into_owned()
                    };
                    let _ = tx.send(text);
                } else {
                    buf.lock().await.extend_from_slice(&m.data);
                }
            })
        }));

        // Forward client ICE candidates to HostP2pEngine.
        let eng_ice = engine.clone();
        client_pc.on_ice_candidate(Box::new(move |c| {
            let eng = eng_ice.clone();
            Box::pin(async move {
                if let Some(cand) = c {
                    if let Ok(init) = cand.to_json() {
                        let _ = eng.add_remote_ice_candidate("dev_mobile", init).await;
                    }
                }
            })
        }));

        let (ice_tx, mut ice_rx) = mpsc::unbounded_channel::<RTCIceCandidateInit>();
        let offer = client_pc.create_offer(None).await.unwrap();
        client_pc.set_local_description(offer.clone()).await.unwrap();
        let answer_sdp = engine
            .handle_offer("dev_mobile", &client_fp, offer.sdp, move |cand| {
                let _ = ice_tx.send(cand);
            })
            .await
            .expect("paired device with matching DTLS pin must succeed");
        let answer = RTCSessionDescription::answer(answer_sdp).unwrap();
        client_pc.set_remote_description(answer).await.unwrap();

        // Forward host ICE candidates back to client_pc.
        let pc_ice = client_pc.clone();
        let fwd_task = tokio::spawn(async move {
            while let Some(init) = ice_rx.recv().await {
                let _ = pc_ice.add_ice_candidate(init).await;
            }
        });

        timeout(Duration::from_secs(10), open_rx)
            .await
            .expect("dc_control should open over loopback")
            .unwrap();

        // Send a >28KB JSON-RPC request split into 16 KiB binary chunks + final text frame.
        let big = "Z".repeat(28 * 1024);
        let req_str = json!({
            "jsonrpc": "2.0",
            "id": 99,
            "method": "node.info",
            "params": { "echo": big }
        })
        .to_string();
        let bytes = req_str.as_bytes();
        let mut off = 0usize;
        while off + CONTROL_CHUNK_BYTES < bytes.len() {
            dc.send(&bytes::Bytes::copy_from_slice(
                &bytes[off..off + CONTROL_CHUNK_BYTES],
            ))
            .await
            .unwrap();
            off += CONTROL_CHUNK_BYTES;
        }
        dc.send_text(std::str::from_utf8(&bytes[off..]).unwrap())
            .await
            .unwrap();

        let reply_raw = timeout(Duration::from_secs(10), msg_rx.recv())
            .await
            .expect("chunked reply timeout")
            .expect("reply text");
        let reply: Value = serde_json::from_str(&reply_raw).unwrap();
        assert_eq!(reply["id"], json!(99));
        assert_eq!(reply["result"]["echoLen"], json!(28 * 1024));
        assert_eq!(reply["result"]["echo"].as_str().unwrap().len(), 28 * 1024);

        // Revoking & calling disconnect_device immediately drops the peer connection!
        let _ = store.save_device(&PairedDevice {
            fingerprint: client_fp,
            id: "dev_mobile".into(),
            name: "Pixel".into(),
            access: "revoke".into(),
            digest: "d".into(),
        });
        engine.disconnect_device("dev_mobile").await;
        assert!(engine.peers.lock().await.is_empty());

        let _ = client_pc.close().await;
        fwd_task.abort();
        engine.close_all().await;
    }
}
