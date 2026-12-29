//! Pinned TLS inside a direct-tcpip channel. No client-side listening port,
//! no reusable daemon-owner credential, and no arbitrary forwarding method.
use super::{client, NativeSshHandler, NativeVault};
use rand::RngCore;
use serde::Deserialize;
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::Mutex;
use tokio_tungstenite::{
    client_async_tls_with_config,
    tungstenite::{client::IntoClientRequest, http::HeaderValue},
    Connector, MaybeTlsStream, WebSocketStream,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Receipt {
    pub node_id: String,
    pub device_id: String,
    pub port: u16,
    pub fingerprint: String,
    pub access: String,
}

impl Receipt {
    pub(super) fn parse(data: &str) -> Result<Self, String> {
        let receipt: Self = serde_json::from_str(data).map_err(|_| "Invalid SSH host receipt")?;
        if !rover_protocol::coord_endpoint::valid_device_id(&receipt.node_id)
            || receipt
                .device_id
                .strip_prefix("ssh_")
                .is_none_or(|id| id.len() != 24 || !id.bytes().all(|b| b.is_ascii_hexdigit()))
            || receipt.port == 0
            || rover_crypto::normalize_fingerprint(&receipt.fingerprint).is_empty()
            || !matches!(receipt.access.as_str(), "pending" | "view" | "control")
        {
            return Err("Invalid SSH host receipt".into());
        }
        Ok(receipt)
    }
}
pub struct Gateway {
    ssh: client::Handle<NativeSshHandler>,
    receipt: Receipt,
    token: String,
}
pub type TunnelSocket = WebSocketStream<MaybeTlsStream<russh::ChannelStream<client::Msg>>>;

impl Gateway {
    pub async fn dial(&self, host: &str, pin: &str) -> Result<TunnelSocket, String> {
        if self.receipt.node_id != host
            || !rover_crypto::verify_fingerprint(pin, &self.receipt.fingerprint)
        {
            return Err("SSH host identity does not match".into());
        }
        let connector = Connector::Rustls(rover_crypto::build_pinned_tls_config(pin)?);
        let port = self.receipt.port;
        let mut request = format!("wss://127.0.0.1:{port}/ws")
            .into_client_request()
            .map_err(|_| "Invalid SSH endpoint")?;
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", self.token))
            .map_err(|_| "Invalid device key")?;
        auth.set_sensitive(true);
        request.headers_mut().insert("Authorization", auth);
        tokio::time::timeout(Duration::from_secs(10), async {
            let tunnel = self
                .ssh
                .channel_open_direct_tcpip("127.0.0.1", port as u32, "127.0.0.1", 0)
                .await
                .map_err(|_| "SSH port forwarding unavailable")?;
            let (socket, _) =
                client_async_tls_with_config(request, tunnel.into_stream(), None, Some(connector))
                    .await
                    .map_err(|_| "Verify SSH device approval and host fingerprint")?;
            Ok(socket)
        })
        .await
        .map_err(|_| "SSH connection timed out")?
    }
}

fn random_key() -> Result<String, String> {
    let mut bytes = [0; 32];
    rand::rngs::OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "Failed to generate a device key")?;
    Ok(hex::encode(bytes))
}

#[derive(Default)]
pub struct Gateways {
    entries: Arc<Mutex<HashMap<String, Arc<Gateway>>>>,
    credentials: Mutex<()>,
}
impl Gateways {
    pub(super) async fn credential(
        &self,
        vault: &NativeVault,
        binding: &str,
    ) -> Result<String, String> {
        let _lock = self.credentials.lock().await;
        let key = format!("ssh-device:{binding}");
        let unavailable = "Device key storage unavailable";
        if let Some(saved) = vault.secret_get(&key).map_err(|_| unavailable)? {
            if saved.len() == 64 && saved.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Ok(saved);
            }
            return Err(unavailable.into());
        }
        let token = random_key()?;
        vault.secret_set(&key, &token).map_err(|_| unavailable)?;
        Ok(token)
    }
    pub(super) async fn register(
        &self,
        ssh: client::Handle<NativeSshHandler>,
        receipt: Receipt,
        token: String,
    ) -> Result<String, String> {
        let id = random_key()?;
        let mut entries = self.entries.lock().await;
        entries.retain(|_, g| !g.ssh.is_closed());
        if entries.len() >= 16 {
            return Err("Close unused SSH connections before adding a host".into());
        }
        entries.insert(
            id.clone(),
            Arc::new(Gateway {
                ssh,
                receipt,
                token,
            }),
        );
        drop(entries);
        let weak = Arc::downgrade(&self.entries);
        let key = id.clone();
        tokio::spawn(async move {
            let mut idle = 0;
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let Some(entries) = weak.upgrade() else {
                    return;
                };
                let mut entries = entries.lock().await;
                let Some(link) = entries.get(&key) else {
                    return;
                };
                idle = if Arc::strong_count(link) > 1 {
                    0
                } else {
                    idle + 1
                };
                if idle >= 10 || link.ssh.is_closed() {
                    entries.remove(&key);
                    return;
                }
            }
        });
        Ok(id)
    }
    pub async fn get(&self, id: &str) -> Result<Arc<Gateway>, String> {
        self.entries
            .lock()
            .await
            .get(id)
            .filter(|g| !g.ssh.is_closed())
            .cloned()
            .ok_or_else(|| "SSH session ended. Reconnect to the host.".into())
    }
    pub async fn close(&self, id: &str) {
        let removed = self.entries.lock().await.remove(id);
        if let Some(gateway) = removed {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                gateway
                    .ssh
                    .disconnect(russh::Disconnect::ByApplication, "", "en"),
            )
            .await;
        }
    }
}
