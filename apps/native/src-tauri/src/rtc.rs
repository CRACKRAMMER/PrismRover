//! Direct WebRTC client. Signaling ends when the authenticated channel opens.
use crate::storage::NativeVault;
use crate::tls_pin::{format_cert_fingerprint, verify_fingerprint};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use webrtc::{
    api::APIBuilder,
    data_channel::RTCDataChannel,
    ice_transport::{ice_candidate::RTCIceCandidateInit, ice_server::RTCIceServer},
    peer_connection::{
        configuration::RTCConfiguration, sdp::session_description::RTCSessionDescription,
        RTCPeerConnection,
    },
};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Route {
    pub coord_url: String,
    pub host_id: String,
    pub client_id: String,
    pub stun: Vec<String>,
}

pub struct Peer {
    pub pc: Arc<RTCPeerConnection>,
    dc: Arc<RTCDataChannel>,
    pub incoming: mpsc::Receiver<Option<String>>,
}
type Failure = Box<dyn std::error::Error + Send + Sync>;

impl Peer {
    pub async fn send(&self, text: String) -> Result<(), Failure> {
        let mut tail = text.as_str();
        while tail.len() > 16000 {
            let mut n = 16000;
            while !tail.is_char_boundary(n) {
                n -= 1;
            }
            self.dc.send(&tail.as_bytes()[..n].to_vec().into()).await?;
            tail = &tail[n..];
        }
        self.dc.send_text(tail.to_owned()).await?;
        Ok(())
    }
}

pub async fn dial(vault: &NativeVault, route: &Route, pin: &str) -> Result<Peer, Failure> {
    let mut url = url::Url::parse(&route.coord_url)?;
    let scheme = match url.scheme() {
        "https" => "wss",
        "http" if url.host_str() == Some("127.0.0.1") => "ws",
        _ => return Err("HTTPS signaling required".into()),
    };
    url.set_scheme(scheme)
        .map_err(|_| "invalid signaling scheme")?;
    url.set_path("/ws/signal");
    let (_, ts, sig) = vault.sign_coord_headers(&route.client_id, "GET", "/ws/signal", &[])?;
    url.set_query(None);
    url.query_pairs_mut()
        .append_pair("device_id", &route.client_id)
        .append_pair("ts", &ts)
        .append_pair("sig", &sig);
    let mut ice_servers = vec![];
    for ep in &route.stun {
        let address = ep.strip_prefix("stun:").unwrap_or(ep);
        if address.contains('/')
            || address.to_lowercase().contains("turn:")
            || address.to_lowercase().contains("turns:")
        {
            return Err("invalid STUN endpoint".into());
        }
        ice_servers.push(RTCIceServer {
            urls: vec![format!("stun:{address}")],
            ..Default::default()
        });
    }
    let pc = Arc::new(
        APIBuilder::new()
            .build()
            .new_peer_connection(RTCConfiguration {
                certificates: vec![vault.rtc_certificate()?],
                ice_servers,
                ..Default::default()
            })
            .await?,
    );
    let result = tokio::time::timeout(Duration::from_secs(20), async {
        let (mut signal, _) = connect_async(url.as_str()).await?;
        let dc = pc.create_data_channel("dc_control", None).await?;
        let (open, mut opened) = oneshot::channel();
        dc.on_open(Box::new(move || {
            Box::pin(async move {
                let _ = open.send(());
            })
        }));
        let (tx, rx) = mpsc::channel(128);
        let closed = tx.clone();
        let lost = tx.clone();
        pc.on_peer_connection_state_change(Box::new(move |state| {
            use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState as State;
            let lost = lost.clone();
            Box::pin(async move {
                if matches!(state, State::Failed | State::Closed | State::Disconnected) {
                    let _ = lost.send(None).await;
                }
            })
        }));
        dc.on_close(Box::new(move || {
            let closed = closed.clone();
            Box::pin(async move {
                let _ = closed.send(None).await;
            })
        }));
        let partial = Arc::new(Mutex::new(Vec::new()));
        dc.on_message(Box::new(move |message| {
            let tx = tx.clone();
            let partial = partial.clone();
            Box::pin(async move {
                let mut buf = partial.lock().await;
                if buf.len() + message.data.len() > 16 << 20 {
                    let _ = tx.send(None).await;
                    return;
                }
                buf.extend_from_slice(&message.data);
                if message.is_string {
                    let _ = tx
                        .send(String::from_utf8(std::mem::take(&mut *buf)).ok())
                        .await;
                }
            })
        }));
        let offer = pc.create_offer(None).await?;
        let mut gathered = pc.gathering_complete_promise().await;
        pc.set_local_description(offer).await?;
        let _ = tokio::time::timeout(Duration::from_secs(5), gathered.recv()).await;
        let offer = pc.local_description().await.ok_or("missing local offer")?;
        signal
            .send(Message::Text(
                json!({"type":"offer","to":route.host_id,"payload":offer})
                    .to_string()
                    .into(),
            ))
            .await?;
        let mut candidates: Vec<RTCIceCandidateInit> = vec![];
        let mut answered = false;
        loop {
            let msg = tokio::select! {
            r=&mut opened=>{r?;break;},
            msg=signal.next()=> msg.ok_or("signaling disconnected")??,
            };
            if let Message::Text(text) = msg {
                let env: Value = serde_json::from_str(&text)?;
                if env["type"] == "error" {
                    return Err::<_, Failure>(format!("signaling: {}", env["code"]).into());
                }
                if env["from"] != route.host_id {
                    continue;
                }
                match env["type"].as_str() {
                    Some("answer") if !answered => {
                        let answer: RTCSessionDescription =
                            serde_json::from_value(env["payload"].clone())?;
                        let fps: Vec<_> = answer
                            .sdp
                            .lines()
                            .filter_map(|l| l.strip_prefix("a=fingerprint:"))
                            .collect();
                        if fps.is_empty()
                            || fps.iter().any(|fp| !verify_fingerprint(pin, fp))
                            || answer.sdp.contains(" typ relay")
                        {
                            return Err("unexpected DTLS fingerprint or relay".into());
                        }
                        pc.set_remote_description(answer).await?;
                        answered = true;
                        for c in candidates.drain(..) {
                            pc.add_ice_candidate(c).await?
                        }
                    }
                    Some("ice_candidate") => {
                        let c: RTCIceCandidateInit =
                            serde_json::from_value(env["payload"].clone())?;
                        if !c.candidate.to_ascii_lowercase().contains(" typ relay") {
                            if answered {
                                pc.add_ice_candidate(c).await?
                            } else if candidates.len() < 128 {
                                candidates.push(c)
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        let cert = pc.dtls_transport().get_remote_certificate().await;
        if cert.is_empty() || !verify_fingerprint(pin, &format_cert_fingerprint(&cert)) {
            return Err("DTLS peer mismatch".into());
        }
        Ok(Peer {
            pc: pc.clone(),
            dc,
            incoming: rx,
        })
    })
    .await;
    match result {
        Ok(Ok(peer)) => Ok(peer),
        err => {
            let _ = pc.close().await;
            match err {
                Ok(Err(e)) => Err(e),
                _ => Err("no direct WebRTC path".into()),
            }
        }
    }
}

#[tokio::test]
#[ignore = "requires the isolated host in scripts/smoke-rtc.py"]
async fn native_interop() -> Result<(), Failure> {
    let env = std::env::var;
    let vault = NativeVault::open(env("RTC_DIR")?.into())?;
    let id = vault.identity_summary()?;
    let url = env("RTC_URL")?;
    let result = crate::transport::NativeTransportManager::new()
        .coord_request(
            &vault,
            &url,
            "POST",
            "/api/v1/devices/register",
            Some(
                json!({"pairingToken":env("RTC_TOKEN")?,"alias":"test","role":"client",
        "ed25519Pubkey":id.ed25519_pubkey,"dtlsFingerprint":id.dtls_fingerprint,
        "dtlsExpiresAt":id.dtls_expires_at}),
            ),
            None,
            None,
        )
        .await?;
    let route = Route {
        coord_url: url,
        host_id: env("RTC_HOST")?,
        client_id: result["device"]["deviceId"]
            .as_str()
            .ok_or("client registration")?
            .into(),
        stun: vec![],
    };
    let mut peer = dial(&vault, &route, &env("RTC_PIN")?).await?;
    for (i, method) in ["node.info", "pty.create"].iter().enumerate() {
        peer.send(
            json!({"jsonrpc":"2.0","id":i,"method":method,"params":{"padding":"中".repeat(12000)}})
                .to_string(),
        )
        .await?;
        let text = tokio::time::timeout(Duration::from_secs(5), peer.incoming.recv())
            .await?
            .flatten()
            .ok_or("closed")?;
        let response: Value = serde_json::from_str(&text)?;
        if i == 0 {
            assert_eq!(response["result"]["id"], "interop");
        } else {
            assert_eq!(response["error"]["code"], rover_protocol::ERR_CODE_PERMISSION_DENIED);
            assert!(response.get("result").is_none_or(Value::is_null));
        }
    }
    peer.pc.close().await?;
    Ok(())
}
