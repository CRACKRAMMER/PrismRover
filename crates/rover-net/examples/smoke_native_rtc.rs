//! Loopback coordinator and read-only paired WebRTC host for the native client test.
use rover_coord_core::{CoordServer, CoordStore, Device};
use rover_crypto::DeviceVault;
use rover_net::*;
use rover_platform::Product;
use rover_protocol::PairedDevice;
use rover_pty::PtyManager;
use rover_store::Store;
use serde_json::json;
use std::sync::Arc;
#[tokio::main]
async fn main() {
    let home = tempfile::tempdir().unwrap();
    let host = Arc::new(DeviceVault::open_host(home.path().join("host"), "host").unwrap());
    let id = host.identity_summary().unwrap();
    let client_dir = home.path().join("client");
    let cli = DeviceVault::open_client(client_dir.clone(), "prism-rover", "PrismRover").unwrap();
    let fp = cli.identity_summary().unwrap().dtls_fingerprint;
    let db = CoordStore::open(":memory:").unwrap();
    let device = db
        .register_device(Device {
            device_id: "host1".into(),
            owner_sub: "tester".into(),
            alias: "host".into(),
            role: "host".into(),
            ed25519_pubkey: id.ed25519_pubkey,
            dtls_fingerprint: id.dtls_fingerprint.clone(),
            dtls_expires_at: id.dtls_expires_at,
            advertised_endpoints: vec![],
            push_endpoint: String::new(),
            last_seen_at: String::new(),
            revoked: false,
            created_at: String::new(),
        })
        .unwrap();
    let token = db.create_pairing_token("tester", "client", 120).unwrap();
    let srv = CoordServer::new(Default::default(), db, None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let router = srv.clone().router();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .await
        .unwrap()
    });
    let store = Arc::new(Store::open(":memory:").unwrap());
    store
        .save_device(&PairedDevice {
            fingerprint: fp,
            id: "client1".into(),
            name: "mobile".into(),
            access: "view".into(),
            digest: "d".into(),
        })
        .unwrap();
    let pty = Arc::new(PtyManager::new(4096, String::new(), Default::default()));
    let bus = Arc::new(EventBus::new(store.clone()));
    let rpc = RpcServer::new(
        store.clone(),
        pty.clone(),
        bus,
        Product::embedded_prism_rover(),
        ServerOptions::default(),
    );
    rpc.register_method(
        "node.info",
        |_, _| async move { Ok(json!({"id":"interop"})) },
    );
    let engine = HostP2pEngine::new(
        host.clone(),
        rpc,
        pty,
        vec![],
        None,
        Some(store_peer_authorizer(store)),
    )
    .unwrap();
    engine.set_include_loopback(true).await;
    let coord = CoordClient::new(url.clone(), device.device_id.clone(), host).expect("loopback coordinator");
    let (_tx, rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move { coord.run_signaling_loop(engine, rx).await.unwrap() });
    tokio::time::timeout(std::time::Duration::from_secs(8), async {
        while srv.status().online_peers == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("host did not join local coordinator");
    let mut command =
        tokio::process::Command::new(std::env::args_os().nth(1).expect("native test binary"));
    command
        .kill_on_drop(true)
        .args(["--ignored", "--exact", "rtc::native_interop"])
        .env_clear()
        .env("HOME", home.path())
        .env("RTC_DIR", &client_dir)
        .env("RTC_URL", url)
        .env("RTC_TOKEN", token.token)
        .env("RTC_HOST", device.device_id)
        .env("RTC_PIN", id.dtls_fingerprint)
        .current_dir(home.path());
    let output = tokio::time::timeout(std::time::Duration::from_secs(40), command.output())
        .await
        .expect("client timeout")
        .unwrap();
    // A renamed or deleted test must not silently produce a green zero-test run.
    let report = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && report.contains("1 passed; 0 failed"));
}
