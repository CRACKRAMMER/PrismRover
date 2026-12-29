//! All traffic stays inside a disposable SSH server and an in-memory direct-tcpip
//! channel. There is no shell on the test server and no host keys in the fixture.
use super::*;
use futures_util::{SinkExt, StreamExt};
use russh::{
    keys::{Algorithm, PrivateKey},
    server::{self, Msg, Session},
    Channel, ChannelId, CryptoVec,
};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Mutex,
};
use tokio_tungstenite::tungstenite::{
    handshake::server::{Request, Response},
    Message,
};

struct Fixture {
    logins: Arc<AtomicUsize>,
    digest: Arc<Mutex<String>>,
    host: rover_crypto::DeviceVault,
    receive: Option<ChannelId>,
}
fn ok(session: &mut Session, id: ChannelId, text: &str) -> Result<(), russh::Error> {
    session.data(id, CryptoVec::from_slice(text.as_bytes()))?;
    session.eof(id)?;
    session.exit_status_request(id, 0)?;
    session.close(id)
}
impl server::Handler for Fixture {
    type Error = russh::Error;
    async fn auth_password(&mut self, user: &str, pass: &str) -> Result<server::Auth, Self::Error> {
        self.logins.fetch_add(1, Ordering::Relaxed);
        assert!(user == "tester" && pass == "fixture");
        Ok(server::Auth::Accept)
    }
    async fn channel_open_session(
        &mut self,
        _: Channel<Msg>,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        Ok(true)
    }
    async fn exec_request(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        let cmd = std::str::from_utf8(data).unwrap();
        assert!(!cmd.contains("daemon.json") && !cmd.contains("0.0.0.0"));
        session.channel_success(id)?;
        if cmd.starts_with("uname") {
            ok(session, id, "Linux\nx86_64\n/fixture/proverd\n")
        } else if cmd.ends_with("--version") {
            ok(session, id, "proverd 0.2.0\n")
        } else {
            assert_eq!(cmd, "'/fixture/proverd' --ssh-request");
            self.receive = Some(id);
            Ok(())
        }
    }
    async fn data(
        &mut self,
        id: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.receive != Some(id) {
            // russh also forwards direct-tcpip data to the channel stream.
            return Ok(());
        }
        assert_eq!(data.len(), 64);
        assert!(data.iter().all(u8::is_ascii_hexdigit));
        *self.digest.lock().unwrap() = String::from_utf8(data.to_vec()).unwrap();
        let fp = self.host.identity_summary().unwrap().dtls_fingerprint;
        ok(
            session,
            id,
            &serde_json::json!({
                "nodeId":"node_one","port":53327,"deviceId":"ssh_000000000000000000000001",
                "access":"pending","fingerprint":fp,
            })
            .to_string(),
        )
    }
    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host: &str,
        port: u32,
        _: &str,
        _: u32,
        _: &mut Session,
    ) -> Result<bool, Self::Error> {
        assert_eq!((host, port), ("127.0.0.1", 53327));
        let accept = tokio_rustls::TlsAcceptor::from(self.host.server_tls_config().unwrap());
        let expected = self.digest.lock().unwrap().clone();
        tokio::spawn(async move {
            let tls = accept.accept(channel.into_stream()).await.unwrap();
            let mut stream = tokio_tungstenite::accept_hdr_async(
                tls,
                |request: &Request, response: Response| {
                    assert_eq!(request.uri().path(), "/ws");
                    let key = request.headers()["authorization"]
                        .to_str()
                        .unwrap()
                        .strip_prefix("Bearer ")
                        .unwrap();
                    assert!(hex::encode(Sha256::digest(key.as_bytes())) == expected);
                    Ok(response)
                },
            )
            .await
            .unwrap();
            stream.send(Message::Text("verified".into())).await.unwrap();
        });
        Ok(true)
    }
}

#[tokio::test]
async fn confirmed_host_then_device_pairing_then_pinned_websocket() {
    // Exercise the provider compiled into this client, as in the packaged entry point.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let dir = tempfile::tempdir().unwrap();
    let host = rover_crypto::DeviceVault::open_host(dir.path().join("host"), "test").unwrap();
    let client = Arc::new(NativeVault::open(dir.path().join("client")).unwrap());
    let gateways = Gateways::default();
    let secret = PrivateKey::random(&mut rand::rngs::OsRng, Algorithm::Ed25519).unwrap();
    let expected = secret
        .public_key()
        .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
        .to_string();
    let config = Arc::new(server::Config {
        keys: vec![secret],
        auth_rejection_time: Duration::ZERO,
        ..Default::default()
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let logins = Arc::new(AtomicUsize::new(0));
    let count = logins.clone();
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            let (socket, _) = listener.accept().await.unwrap();
            let fixture = Fixture {
                logins: count.clone(),
                digest: Default::default(),
                host: host.clone(),
                receive: None,
            };
            if let Ok(running) = server::run_stream(config.clone(), socket, fixture).await {
                let _ = running.await;
            }
        }
    });
    let connect = |pin: Option<&str>| {
        let request = serde_json::from_value(serde_json::json!({
            "hostname":"127.0.0.1","port":port,"user":"tester","password":"fixture",
            "expectedHostKeySha256":pin,"trustOnFirstUse":true
        }))
        .unwrap();
        bootstrap_ssh_host(client.clone(), request, &gateways)
    };
    let first = connect(None).await.unwrap_err();
    assert_eq!(first, format!("SSH_CONFIRM:{expected}"));
    assert!(connect(Some("wrong"))
        .await
        .unwrap_err()
        .contains("changed"));
    assert_eq!(logins.load(Ordering::Relaxed), 0);
    let receipt = connect(Some(&expected)).await.unwrap();
    assert_eq!(logins.load(Ordering::Relaxed), 1);
    assert_eq!(receipt.access, "pending");
    assert!(serde_json::to_value(&receipt)
        .unwrap()
        .get("authToken")
        .is_none());
    let g = gateways.get(&receipt.gateway_id).await.unwrap();
    assert!(g.dial("other", &receipt.dtls_fingerprint).await.is_err());
    assert!(g.dial("node_one", &"CC".repeat(32)).await.is_err());
    let mut ws = g.dial("node_one", &receipt.dtls_fingerprint).await.unwrap();
    assert_eq!(
        ws.next().await.unwrap().unwrap(),
        Message::Text("verified".into())
    );
    gateways.close(&receipt.gateway_id).await;
    assert!(gateways.get(&receipt.gateway_id).await.is_err());
    timeout(Duration::from_secs(4), server)
        .await
        .unwrap()
        .unwrap();
}
