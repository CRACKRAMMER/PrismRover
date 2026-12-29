//! Fail-Closed No-TURN Pure-P2P WebRTC Host Engine (`webrtc 0.14`) with
//! persistent ECDSA P-256 DTLS SHA-256 fingerprint pinning, mandatory local
//! pairing authorization, 16 KiB DataChannel frame reassembly, and SCTP
//! DataChannel multiplexing (`dc_control`, `dc_pty_<id>`, `dc_port_<id>`).

use crate::access::{ClientRole, RoleLookup};
use crate::server::RpcServer;
use base64::Engine;
use rover_crypto::{
    format_cert_fingerprint, normalize_fingerprint, verify_fingerprint, DeviceVault,
};
use rover_pty::PtyManager;
use rover_store::Store;
use std::collections::HashMap;
use std::sync::Arc;
use thiserror::Error;
mod port;
mod lifecycle;
mod control;
mod terminal;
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
            st.paired_device(&dev_id_lookup)
                .ok()
                .flatten()
                .filter(|d| matches!(d.access.as_str(), "view" | "control")
                    && verify_fingerprint(&d.fingerprint, &fp_lookup))
                .map(|d| d.access)
                .unwrap_or_default()
        });
        Some((dev_id, lookup))
    })
}

fn strip_prefix_ignore_ascii_case<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let prefix_bytes = prefix.as_bytes();
    let head = s.as_bytes().get(..prefix_bytes.len())?;
    if head.eq_ignore_ascii_case(prefix_bytes) {
        s.get(prefix_bytes.len()..)
    } else {
        None
    }
}

fn extract_first_sdp_fingerprint_safe(sdp: &str) -> String {
    for line in sdp.lines() {
        if let Some(rest) = strip_prefix_ignore_ascii_case(line.trim(), "a=fingerprint:") {
            let norm = normalize_fingerprint(rest);
            if !norm.is_empty() {
                return norm;
            }
        }
    }
    String::new()
}

fn verify_all_sdp_fingerprints(offer_sdp: &str, expected_fp: &str) -> Result<(), P2pError> {
    let norm_expected = normalize_fingerprint(expected_fp);
    if norm_expected.is_empty() {
        return Err(P2pError::FingerprintMismatch {
            sdp: extract_first_sdp_fingerprint_safe(offer_sdp),
            expected: String::new(),
        });
    }
    let mut seen = 0usize;
    for line in offer_sdp.lines() {
        let trimmed = line.trim();
        let rest = strip_prefix_ignore_ascii_case(trimmed, "a=fingerprint:");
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

struct PeerEntry {
    device_id: String,
    pc: Arc<RTCPeerConnection>,
    ice: Mutex<IceQueue>,
    _permit: tokio::sync::OwnedSemaphorePermit,
}

#[derive(Default)]
struct IceQueue {
    remote_desc_set: bool,
    pending_ice: Vec<RTCIceCandidateInit>,
}

pub struct HostP2pEngine {
    vault: Arc<DeviceVault>,
    server: Arc<RpcServer>,
    pty: Arc<PtyManager>,
    port_resolver: PortResolver,
    port_slots: Arc<tokio::sync::Semaphore>,
    pty_slots: Arc<tokio::sync::Semaphore>,
    authorizer: Option<PeerAuthorizer>,
    ice_servers: Mutex<Vec<RTCIceServer>>,
    include_loopback: Mutex<bool>,
    peers: Mutex<HashMap<String, Arc<PeerEntry>>>,
    slots: Arc<tokio::sync::Semaphore>,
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
            port_slots: Arc::new(tokio::sync::Semaphore::new(32)),
            pty_slots: Arc::new(tokio::sync::Semaphore::new(16)),
            authorizer,
            ice_servers: Mutex::new(ice_servers),
            include_loopback: Mutex::new(false),
            peers: Mutex::new(HashMap::new()),
            slots: Arc::new(tokio::sync::Semaphore::new(64)),
        }))
    }

    /// Local RTC fixtures use only the loopback interface, even on hosts
    /// with additional network interfaces. Production keeps the default off.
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
        let targets: Vec<_> = self.peers.lock().await
            .extract_if(|_,peer|device_id.is_empty() || peer.device_id == device_id)
            .map(|(_,peer)|peer)
            .collect();
        futures_util::future::join_all(targets.iter().map(|peer|peer.stop())).await;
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
        let role_fn = self.server.guard_role(role_fn);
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
        let offer = RTCSessionDescription::offer(offer_sdp)
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;
        let slot = self.slots.clone().try_acquire_owned()
            .map_err(|_| P2pError::WebRtc("too many active peers".into()))?;
        let inc_loopback = *self.include_loopback.lock().await;
        let cert = self.build_rtc_certificate()?;

        let mut se = SettingEngine::default();
        if inc_loopback {
            se.set_include_loopback_candidate(true);
            se.set_ip_filter(Box::new(|address| address.is_loopback()));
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

        let entry = Arc::new(PeerEntry {
            device_id: dev_id,
            pc: pc.clone(),
            ice: Mutex::default(),
            _permit: slot,
        });
        let previous = self.peers.lock().await.insert(peer_id.to_owned(),entry.clone());
        if let Some(previous) = previous {
            tokio::spawn(async move { previous.stop().await; });
        }
        self.watch_peer(peer_id,&entry);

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

        let this = Arc::downgrade(self);
        let pc_for_dc = Arc::downgrade(&pc);
        let fp_for_dc = expected_fp.clone();
        pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
            let engine = this.clone();
            let role = client_role.clone();
            let pc_chk = pc_for_dc.clone();
            let pin_chk = fp_for_dc.clone();
            Box::pin(async move {
                let (Some(engine),Some(pc_chk))=(engine.upgrade(),pc_chk.upgrade()) else {
                    let _=dc.close().await;
                    return;
                };
                // Defense-in-depth: verify the actual DTLS leaf certificate matches our pin
                // before attaching any DataChannel.
                let remote_cert = pc_chk.dtls_transport().get_remote_certificate().await;
                if remote_cert.is_empty()
                    || !verify_fingerprint(&pin_chk, &format_cert_fingerprint(&remote_cert))
                {
                    let _ = dc.close().await;
                    let _ = pc_chk.close().await;
                    return;
                }
                engine.attach_data_channel(dc, role).await;
            })
        }));

        let negotiation = async {
        pc.set_remote_description(offer)
            .await
            .map_err(|e| P2pError::WebRtc(e.to_string()))?;

        let queued = {
            let mut e = entry.ice.lock().await;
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
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(15),negotiation)
            .await.unwrap_or_else(|_|Err(P2pError::WebRtc("handshake timed out".into())));
        if result.is_err() {
            self.retire(peer_id,&entry).await;
        }
        result
    }

    pub async fn add_remote_ice_candidate(
        &self,
        peer_id: &str,
        cand: RTCIceCandidateInit,
    ) -> Result<(), P2pError> {
        if cand.candidate.len() > 4096 || cand.sdp_mid.as_ref().is_some_and(|s| s.len()>256)
            || cand.username_fragment.as_ref().is_some_and(|s| s.len()>256)
        {
            return Err(P2pError::WebRtc("oversize ICE candidate".into()));
        }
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
        let mut guard = entry.ice.lock().await;
        if !guard.remote_desc_set {
            if guard.pending_ice.len() >= 128 {
                return Err(P2pError::WebRtc("too many early ICE candidates".into()));
            }
            guard.pending_ice.push(cand);
            return Ok(());
        }
        let pc = entry.pc.clone();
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
            control::attach(&self,dc,role);
        } else if let Some(sid) = label.strip_prefix(CHANNEL_PTY_PREFIX) {
            let sid = sid.to_string();
            let Ok(handle) = self.pty.get(&sid) else {
                let _ = dc.close().await;
                return;
            };
            if !crate::access::pty_visible(&role, &handle.metadata().shell) {
                let _ = dc.close().await;
                return;
            }
            let Ok(slot) = self.pty_slots.clone().try_acquire_owned() else {
                let _ = dc.close().await;
                return;
            };
            terminal::attach(dc, role, handle, slot);
        } else if let Some(port_id) = label.strip_prefix(CHANNEL_PORT_PREFIX) {
            // Security: only paired `control` peers may tunnel registered `pf_*` port forwards.
            if access_now != "control" || !port_id.starts_with("pf_") {
                let _ = dc.close().await;
                return;
            }
            port::attach(dc, role, port_id.to_owned(), self.port_resolver.clone(), self.port_slots.clone()).await;
        } else {
            let _ = dc.close().await;
        }
    }

    pub async fn close_all(&self) {
        self.disconnect_device("").await;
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

        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("test listener");
        let target=listener.local_addr().expect("ephemeral port").to_string();
        let active=Arc::new(std::sync::atomic::AtomicBool::new(true));
        let shared=active.clone();
        let engine = HostP2pEngine::new(
            host_vault,
            rpc,
            pty,
            vec![],
            Some(Arc::new(move|id|(id=="pf_test" && shared.load(std::sync::atomic::Ordering::SeqCst)).then(||target.clone()))),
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
        let mut settings = SettingEngine::default();
        settings.set_include_loopback_candidate(true);
        settings.set_ip_filter(Box::new(|address| address.is_loopback()));
        let client_api = APIBuilder::new().with_setting_engine(settings).build();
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

        // The compatibility read-only PTY channel must replay a large
        // snapshot in SCTP-sized fragments, even when the process exited.
        #[cfg(target_os = "linux")]
        let (history, mut fragments) = {
            let shell = engine.pty.create(rover_pty::CreateOptions {
                cwd: tmp_host.path().to_string_lossy().into_owned(),
                shell: "/bin/sh".into(),
                args: vec!["-c".into(), "printf '%096000d' 0".into()],
                ..Default::default()
            }).unwrap();
            timeout(Duration::from_secs(3), async {
                while shell.metadata().status == "running" {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }).await.unwrap();
            let history = shell.snapshot().0;
            assert_eq!(history.len(), 96000);
            let channel = client_pc.create_data_channel(
                &format!("{CHANNEL_PTY_PREFIX}{}",shell.id()), None
            ).await.unwrap();
            let (tx, rx) = mpsc::unbounded_channel();
            channel.on_message(Box::new(move |msg| {
                let _ = tx.send(msg.data);
                Box::pin(async {})
            }));
            (history, rx)
        };

        // ICE can arrive while the offer is still being constructed. Deliver
        // it in signaling order, once both peers have a remote description.
        let (client_ice_tx, mut client_ice_rx) = mpsc::unbounded_channel();
        client_pc.on_ice_candidate(Box::new(move |c| {
            if let Some(cand) = c {
                let _ = client_ice_tx.send(cand.to_json().expect("client ICE"));
            }
            Box::pin(async {})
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

        let pc_ice = client_pc.clone();
        let eng_ice = engine.clone();
        let fwd_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    Some(init) = ice_rx.recv() => pc_ice.add_ice_candidate(init).await.expect("host ICE"),
                    Some(init) = client_ice_rx.recv() => eng_ice.add_remote_ice_candidate("dev_mobile", init).await.expect("client ICE"),
                    else => break,
                }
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

        #[cfg(target_os = "linux")]
        {
            let mut bytes = Vec::new();
            while bytes.len() < history.len() {
                let chunk = timeout(Duration::from_secs(3), fragments.recv()).await
                    .expect("legacy PTY snapshot lost").expect("PTY channel");
                assert!(chunk.len() <= CONTROL_CHUNK_BYTES);
                bytes.extend_from_slice(&chunk);
            }
            assert_eq!(bytes, history);
        }

        // Simulate an RPC waiting for a user's decision. The response must
        // travel back on this same channel before the waiting RPC completes.
        let gate=Arc::new(tokio::sync::Notify::new());
        let ready=Arc::new(tokio::sync::Notify::new());
        let entered=ready.clone();
        engine.server.register_method("node.info",move|_,raw|{
            let gate=gate.clone();
            let entered=entered.clone();
            async move {
                if raw["wait"]==true {
                    entered.notify_one();
                    let _=timeout(Duration::from_secs(4),gate.notified()).await;
                }else{
                    gate.notify_one();
                }
                Ok(json!({"ok":true}))
            }
        });
        for (id,wait) in [(100,true),(101,false)]{
            dc.send_text(json!({"jsonrpc":"2.0","id":id,"method":"node.info","params":{"wait":wait}}).to_string()).await.unwrap();
            if wait {timeout(Duration::from_secs(3),ready.notified()).await.expect("handler entered");}
        }
        let mut ids=Vec::new();
        for _ in 0..2{
            let raw=timeout(Duration::from_secs(2), msg_rx.recv()).await.expect("same-channel response stalled").unwrap();
            ids.push(serde_json::from_str::<Value>(&raw).unwrap()["id"].as_u64().unwrap());
        }
        ids.sort_unstable();
        assert_eq!(ids,vec![100,101]);

        // A port removal must interrupt an idle connection even when no more
        // WebRTC messages arrive. A demoted device must lose the same access.
        use tokio::io::AsyncReadExt;
        for revoke_device in [false, true] {
            active.store(true,std::sync::atomic::Ordering::SeqCst);
            let channel=client_pc.create_data_channel("dc_port_pf_test",None).await.unwrap();
            let (mut service,_)=timeout(Duration::from_secs(5),listener.accept()).await.expect("port opened").unwrap();
            channel.send(&bytes::Bytes::from_static(b"PING")).await.expect("send port frame");
            let mut data=[0;4];
            timeout(Duration::from_secs(3),service.read_exact(&mut data)).await.unwrap().unwrap();
            assert_eq!(&data,b"PING");
            if revoke_device {
                store.save_device(&PairedDevice{
                    fingerprint:client_fp.clone(),id:"dev_mobile".into(),name:"Pixel".into(),
                    access:"view".into(),digest:"d".into(),
                }).unwrap();
            }else{
                active.store(false,std::sync::atomic::Ordering::SeqCst);
            }
            assert_eq!(timeout(Duration::from_secs(3),service.read(&mut data)).await.expect("closed without further traffic").unwrap(),0);
        }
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

    #[test]
    fn sdp_fingerprint_verification_handles_utf8_boundaries_case_multisection_and_recovery() {
        let valid_fp = "sha-256 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF";
        let wrong_fp = "sha-256 FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00:FF:EE:DD:CC:BB:AA:99:88:77:66:55:44:33:22:11:00";

        // 1. Non-ASCII UTF-8 lines whose multi-byte characters cross byte offset 14
        //    ("a=x中文测试..." -> byte 14 falls mid-char; "a=🚀🔥✨🎉" -> byte 14 falls mid-emoji).
        let chinese_sdp = format!(
            "v=0\r\ns=x中文测试长度超过十四字节\r\na=x中中中中中\r\na=fingerprint:{valid_fp}\r\n"
        );
        assert!(
            verify_all_sdp_fingerprints(&chinese_sdp, valid_fp).is_ok(),
            "non-ASCII Chinese SDP line crossing byte 14 must not panic and must verify"
        );

        let emoji_sdp = format!(
            "v=0\r\na=🚀🔥✨🎉💡🌟\r\nA=FINGERPRINT:{valid_fp}\r\n"
        );
        assert!(
            verify_all_sdp_fingerprints(&emoji_sdp, valid_fp).is_ok(),
            "non-ASCII emoji SDP line crossing byte 14 + uppercase A=FINGERPRINT: must verify"
        );

        // Non-ASCII SDP with empty expected pin must also return FingerprintMismatch without panicking.
        let err_empty_pin = verify_all_sdp_fingerprints(&chinese_sdp, "")
            .expect_err("empty expected pin must fail closed");
        assert!(matches!(err_empty_pin, P2pError::FingerprintMismatch { .. }));

        // 2. Mixed-case & multi-section SDP: all sections match -> Ok; one section mismatches -> Err.
        let multi_ok = format!(
            "v=0\r\nm=application 9 DTLS/SCTP 5000\r\na=FiNgErPrInT:{valid_fp}\r\nm=application 10 DTLS/SCTP 5001\r\n  A=FINGERPRINT:{}\r\n",
            valid_fp.to_ascii_lowercase()
        );
        assert!(verify_all_sdp_fingerprints(&multi_ok, valid_fp).is_ok());

        let multi_mismatch = format!(
            "v=0\r\na=fingerprint:{valid_fp}\r\nA=FINGERPRINT:{wrong_fp}\r\n"
        );
        assert!(matches!(
            verify_all_sdp_fingerprints(&multi_mismatch, valid_fp),
            Err(P2pError::FingerprintMismatch { .. })
        ));

        // 3. Empty, malformed, or missing fingerprint lines -> controlled FingerprintMismatch, zero panic.
        for bad in [
            "",
            "v=0\r\na=x中文测试无指纹行\r\n",
            "v=0\r\na=fingerprint:\r\n",
            "v=0\r\nA=FINGERPRINT:sha-256 中文非法指纹\r\n",
            "v=0\r\na=fingerprint:not-a-valid-sha256\r\n",
        ] {
            let err = verify_all_sdp_fingerprints(bad, valid_fp)
                .expect_err("malformed or missing SDP fingerprint must be rejected");
            assert!(
                matches!(err, P2pError::FingerprintMismatch { .. }),
                "expected FingerprintMismatch for {bad:?}, got {err:?}"
            );
        }

        // 4. Recovery: a subsequent valid SDP still verifies cleanly after bad inputs.
        let clean_sdp = format!("v=0\r\na=fingerprint:{valid_fp}\r\n");
        assert!(verify_all_sdp_fingerprints(&clean_sdp, valid_fp).is_ok());
    }

    #[tokio::test]
    async fn handle_offer_rejects_malformed_non_ascii_sdp_without_panic_and_recovers() {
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
                id: "dev_utf8".into(),
                name: "UTF8 Client".into(),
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
        let engine = HostP2pEngine::new(
            host_vault,
            rpc,
            pty,
            vec![],
            None,
            Some(store_peer_authorizer(store)),
        )
        .unwrap();

        // Malformed non-ASCII offer crossing byte 14 must return Err(FingerprintMismatch), zero panic.
        let bad_offer = "v=0\r\ns=x中文测试长度超过十四字节\r\na=🚀🔥✨🎉💡🌟\r\n".to_string();
        let err = engine
            .handle_offer("dev_utf8", &client_fp, bad_offer, |_| {})
            .await
            .expect_err("malformed non-ASCII offer without valid fingerprint must be rejected");
        assert!(matches!(err, P2pError::FingerprintMismatch { .. }));
        assert!(engine.peers.lock().await.is_empty());

        // Even a recognized identity can lose its connection mid-negotiation.
        let truncated=format!("v=0\r\na=fingerprint:{client_fp}\r\n");
        assert!(engine.handle_offer("dev_utf8",&client_fp,truncated, |_| {}).await.is_err());
        assert!(engine.peers.lock().await.is_empty(),"failed negotiation left a peer alive");

        // Subsequent valid offer from the same paired device must still negotiate an answer cleanly.
        let (cert_pem, key_pem, exp) = client_vault.cert_and_key_pem().unwrap();
        let exp_b64 = base64::engine::general_purpose::STANDARD
            .encode(exp.timestamp().to_le_bytes());
        let key_fixed = key_pem.replace("PRIVATE KEY", "PRIVATE_KEY");
        let client_cert = webrtc::peer_connection::certificate::RTCCertificate::from_pem(&format!(
            "-----BEGIN EXPIRES-----\n{exp_b64}\n-----END EXPIRES-----\n\n{key_fixed}\n{cert_pem}"
        ))
        .unwrap();
        let client_pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration {
                    ice_servers: vec![],
                    certificates: vec![client_cert],
                    ..Default::default()
                })
                .await
                .unwrap(),
        );
        let _dc = client_pc
            .create_data_channel(CHANNEL_CONTROL, None)
            .await
            .unwrap();
        let offer = client_pc.create_offer(None).await.unwrap();
        let answer_sdp = engine
            .handle_offer("dev_utf8", &client_fp, offer.sdp.clone(), |_| {})
            .await
            .expect("valid SDP after malformed non-ASCII SDP must recover cleanly");
        assert!(answer_sdp.contains("a=fingerprint:"));
        let old = engine.peers.lock().await["dev_utf8"].clone();
        engine.handle_offer("dev_utf8", &client_fp, offer.sdp, |_| {}).await.unwrap();
        let current = engine.peers.lock().await["dev_utf8"].clone();
        assert!(!Arc::ptr_eq(&old, &current));
        // Old generation's delayed cleanup must not retire the replacement.
        engine.retire("dev_utf8", &old).await;
        assert!(Arc::ptr_eq(&engine.peers.lock().await["dev_utf8"], &current));
        let _ = client_pc.close().await;
        engine.close_all().await;
    }
}
