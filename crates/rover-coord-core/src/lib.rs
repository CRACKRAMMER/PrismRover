//! PrismRover zero-log control-plane coordination engine (`rover-coord-core`).

pub mod auth;
pub mod server;
pub mod store;
pub mod stun;
pub mod unix_admin;

pub use auth::{
    compute_citadel_signature_v2, generate_pkce, verify_citadel_forward_auth_v2, AuthError,
    AuthProvider, CitadelConfig, CitadelProvider, Identity, JwkKey, OidcConfig, OidcProvider,
    TokenExchangeResult,
};
pub use server::{
    validate_push_endpoint, BlindPushConfig, CoordServer, CoordServerConfig, DecoratedDevice,
    HotReloadableConfig, PeerSummary, ReloadConfigHook, SignalEnvelope, StatusSnapshot,
};
pub use store::{CoordStore, CoordStoreError, Device, PairingToken};
pub use stun::{build_binding_request, build_binding_response, parse_xor_mapped_address, StunServer};
pub use unix_admin::{send_unix_admin_command, AdminCommand, AdminResponse};

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, HeaderValue};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use chrono::Utc;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::collections::HashMap;
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    #[test]
    fn citadel_forward_auth_v2_validates_hmac_and_rejects_replay() {
        let secret = "super-secret-hmac-key";
        let now = Utc::now().timestamp();
        let ts = now.to_string();
        let sig = compute_citadel_signature_v2(
            secret,
            &ts,
            "prismrover",
            "usr_1",
            "dev@example.com",
            "Dev",
            "member",
            "admin",
            "true",
            "admin:*,devices:read",
        );
        let mut h = HeaderMap::new();
        h.insert("x-citadel-timestamp", HeaderValue::from_str(&ts).unwrap());
        h.insert("x-citadel-app-id", HeaderValue::from_static("prismrover"));
        h.insert("x-citadel-user-id", HeaderValue::from_static("usr_1"));
        h.insert("x-citadel-email", HeaderValue::from_static("dev@example.com"));
        h.insert("x-citadel-name", HeaderValue::from_static("Dev"));
        h.insert("x-citadel-global-role", HeaderValue::from_static("member"));
        h.insert("x-citadel-app-role", HeaderValue::from_static("admin"));
        h.insert("x-citadel-allow-admin", HeaderValue::from_static("true"));
        h.insert("x-citadel-permissions", HeaderValue::from_static("admin:*,devices:read"));
        h.insert("x-citadel-signature", HeaderValue::from_str(&sig).unwrap());

        let id = verify_citadel_forward_auth_v2(&h, "prismrover", secret, now).unwrap();
        assert_eq!(id.user_id, "usr_1");
        assert!(id.is_admin());

        // Stale timestamp (>60s) must be rejected as ReplayDetected!
        assert!(matches!(
            verify_citadel_forward_auth_v2(&h, "prismrover", secret, now + 120),
            Err(AuthError::ReplayDetected)
        ));
    }

    #[tokio::test]
    async fn oidc_provider_verifies_eddsa_jwt_offline() {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();

        let provider = OidcProvider::new(OidcConfig {
            issuer_url: "https://idp.example.test".into(),
            client_id: "prover-cli".into(),
            audience: "prover-cli".into(),
            admin_role: "admin".into(),
        })
        .unwrap();
        let mut keys = HashMap::new();
        keys.insert(
            "k1".into(),
            JwkKey::Ed25519 {
                pubkey: kp.public_key().as_ref().to_vec(),
            },
        );
        provider.set_static_keys(keys);

        let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"EdDSA","kid":"k1","typ":"JWT"}"#);
        let exp = Utc::now().timestamp() + 300;
        let payload = URL_SAFE_NO_PAD.encode(
            serde_json::json!({
                "iss": "https://idp.example.test",
                "sub": "user-42",
                "aud": "prover-cli",
                "exp": exp,
                "email": "u@example.test",
                "roles": ["admin"]
            })
            .to_string(),
        );
        let input = format!("{hdr}.{payload}");
        let sig = URL_SAFE_NO_PAD.encode(kp.sign(input.as_bytes()).as_ref());
        let jwt = format!("{input}.{sig}");

        let id = provider.authenticate_token(&jwt).await.unwrap();
        assert_eq!(id.user_id, "user-42");
        assert!(id.is_admin());
    }

    #[test]
    fn zero_log_store_and_single_use_pairing_token() {
        let store = CoordStore::open(":memory:").unwrap();
        let tok = store.create_pairing_token("owner_1", "host", 300).unwrap();
        assert!(tok.token.starts_with("ptk_"));

        // Consuming once succeeds and destroys the token permanently.
        let (owner, role) = store.consume_pairing_token(&tok.token).unwrap();
        assert_eq!(owner, "owner_1");
        assert_eq!(role, "host");
        assert!(store.consume_pairing_token(&tok.token).is_err());

        let dev = store
            .register_device(Device {
                device_id: String::new(),
                owner_sub: "owner_1".into(),
                alias: "mac-studio".into(),
                role: "host".into(),
                ed25519_pubkey: "deadbeef".into(),
                dtls_fingerprint: "sha-256 AA:BB".into(),
                dtls_expires_at: String::new(),
                advertised_endpoints: vec!["192.168.1.10:7420".into()],
                push_endpoint: String::new(),
                last_seen_at: String::new(),
                revoked: false,
                created_at: String::new(),
            })
            .unwrap();
        assert_eq!(store.list_devices("owner_1").unwrap().len(), 1);
        assert!(store.revoke_device(&dev.device_id, "owner_1").unwrap());
        assert!(store.get_device(&dev.device_id).unwrap().revoked);
    }

    #[test]
    fn rfc5389_stun_responds_to_binding_and_drops_turn_allocate() {
        let tx = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
        let req = build_binding_request(tx);
        let remote = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)), 54321);
        let resp = build_binding_response(&req, remote).expect("binding response");
        let mapped = parse_xor_mapped_address(&resp, &tx).expect("xor mapped addr");
        assert_eq!(mapped, remote);

        // Mutate type to TURN Allocate Request (0x0003) -> MUST be dropped (Fail-Closed No-TURN)!
        let mut turn_alloc = req.clone();
        turn_alloc[0] = 0x00;
        turn_alloc[1] = 0x03;
        assert!(build_binding_response(&turn_alloc, remote).is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_admin_socket_roundtrip_status_and_token_create() {
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("coord.sock");
        let store = CoordStore::open(":memory:").unwrap();
        let srv = CoordServer::new(CoordServerConfig::default(), store, None);
        let handle = unix_admin::start_unix_admin(sock.to_str().unwrap(), srv)
            .await
            .unwrap();

        let st = send_unix_admin_command(
            sock.to_str().unwrap(),
            &AdminCommand {
                action: "status".into(),
                device_id: String::new(),
                owner_sub: String::new(),
                role: String::new(),
                ttl_seconds: 0,
            },
        )
        .await
        .unwrap();
        assert!(st.ok);
        assert_eq!(st.data.unwrap()["turnEnabled"], serde_json::json!(false));

        let tok = send_unix_admin_command(
            sock.to_str().unwrap(),
            &AdminCommand {
                action: "token.create".into(),
                device_id: String::new(),
                owner_sub: "usr_ops".into(),
                role: "host".into(),
                ttl_seconds: 120,
            },
        )
        .await
        .unwrap();
        assert!(tok.ok);
        assert!(tok.data.unwrap()["token"]
            .as_str()
            .unwrap()
            .starts_with("ptk_"));

        handle.abort();
    }

    #[tokio::test]
    async fn oidc_rejects_missing_iss_exp_and_aud() {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();

        let provider = OidcProvider::new(OidcConfig {
            issuer_url: "https://idp.example.test".into(),
            client_id: "prover-cli".into(),
            audience: "prover-cli".into(),
            admin_role: "admin".into(),
        })
        .unwrap();
        let mut keys = HashMap::new();
        keys.insert(
            "k1".into(),
            JwkKey::Ed25519 {
                pubkey: kp.public_key().as_ref().to_vec(),
            },
        );
        provider.set_static_keys(keys);

        let sign = |claims: serde_json::Value| {
            let hdr = URL_SAFE_NO_PAD.encode(r#"{"alg":"EdDSA","kid":"k1","typ":"JWT"}"#);
            let pay = URL_SAFE_NO_PAD.encode(claims.to_string());
            let input = format!("{hdr}.{pay}");
            let sig = URL_SAFE_NO_PAD.encode(kp.sign(input.as_bytes()).as_ref());
            format!("{input}.{sig}")
        };
        let exp = Utc::now().timestamp() + 300;

        // Missing iss
        assert!(provider
            .authenticate_token(&sign(serde_json::json!({"sub":"u1","aud":"prover-cli","exp":exp})))
            .await
            .is_err());
        // Missing exp
        assert!(provider
            .authenticate_token(&sign(serde_json::json!({"iss":"https://idp.example.test","sub":"u1","aud":"prover-cli"})))
            .await
            .is_err());
        // Missing aud (when audience configured)
        assert!(provider
            .authenticate_token(&sign(serde_json::json!({"iss":"https://idp.example.test","sub":"u1","exp":exp})))
            .await
            .is_err());
        // Wrong aud
        assert!(provider
            .authenticate_token(&sign(serde_json::json!({"iss":"https://idp.example.test","sub":"u1","aud":"wrong","exp":exp})))
            .await
            .is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn coord_security_admin_token_blind_push_endpoint_and_hot_reload() {
        use rover_crypto::ed25519_auth::{
            encode_ed25519_pubkey, sign_device_request, HEADER_DEVICE_ID, HEADER_SIGNATURE,
            HEADER_TIMESTAMP,
        };
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpListener;

        // Validate SSRF guard on push endpoints.
        assert!(validate_push_endpoint("https://ntfy.example.com/up_abc123").is_ok());
        assert!(validate_push_endpoint("http://ntfy.example.com/up_abc123").is_err());
        assert!(validate_push_endpoint("https://127.0.0.1/hook").is_err());
        assert!(validate_push_endpoint("https://169.254.169.254/latest").is_err());
        assert!(validate_push_endpoint("https://user:pass@ntfy.example.com/x").is_err());

        let store = CoordStore::open(":memory:").unwrap();
        let secret = "citadel-test-hmac";
        let auth = std::sync::Arc::new(
            CitadelProvider::new(CitadelConfig {
                app_id: "prismrover".into(),
                app_name: "PrismRover".into(),
                public_url: "https://citadel.test".into(),
                internal_url: String::new(),
                internal_secret: String::new(),
                header_hmac_secret: secret.into(),
                coord_public_url: "https://coord.test".into(),
                coord_upstream_url: "http://127.0.0.1:8092".into(),
                oauth_redirect_uris: vec![],
                auto_register: false,
                allow_forward_auth: true,
            })
            .unwrap(),
        );
        // Capture the real signed request at its outbound webhook boundary, offline.
        let hook = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let webhook_url = format!("http://{}/", hook.local_addr().unwrap());
        let (tx, mut rx) = tokio::sync::mpsc::channel(2);
        let receiver = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(value): axum::Json<serde_json::Value>| {
                let tx = tx.clone();
                async move {
                    tx.send(value).await.unwrap();
                }
            }),
        );
        let capture = tokio::spawn(async move {
            axum::serve(hook, receiver).await.unwrap();
        });
        let cfg = CoordServerConfig {
            blind_push: BlindPushConfig {
                webhook_url,
                ..Default::default()
            },
            ..Default::default()
        };
        let srv = CoordServer::new(cfg, store.clone(), Some(auth));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = srv.clone().router();
        let http_task = tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        let client = reqwest::Client::new();
        let base = format!("http://{addr}");

        // 1. Non-admin requesting role="admin" on /api/v1/tokens -> 403 Forbidden.
        let ts = Utc::now().timestamp().to_string();
        let sig = compute_citadel_signature_v2(
            secret,
            &ts,
            "prismrover",
            "usr_member",
            "m@test.dev",
            "Member",
            "member",
            "member",
            "false",
            "",
        );
        let resp = client
            .post(format!("{base}/api/v1/tokens"))
            .header("x-citadel-timestamp", &ts)
            .header("x-citadel-app-id", "prismrover")
            .header("x-citadel-user-id", "usr_member")
            .header("x-citadel-email", "m@test.dev")
            .header("x-citadel-name", "Member")
            .header("x-citadel-global-role", "member")
            .header("x-citadel-app-role", "member")
            .header("x-citadel-allow-admin", "false")
            .header("x-citadel-permissions", "")
            .header("x-citadel-signature", &sig)
            .body(r#"{"role":"admin","ttlSeconds":120}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::FORBIDDEN);

        // 2. Register an Ed25519 device and verify push-endpoint + quota_exhausted blind notify.
        let signing = ed25519_dalek::SigningKey::from_bytes(&[7u8; 32]);
        let pub_b64 = encode_ed25519_pubkey(&signing.verifying_key());
        let dev = store
            .register_device(Device {
                device_id: "dev_host_1".into(),
                owner_sub: "usr_member".into(),
                alias: "box".into(),
                role: "host".into(),
                ed25519_pubkey: pub_b64,
                dtls_fingerprint: "sha-256 AA:BB:CC".into(),
                dtls_expires_at: String::new(),
                advertised_endpoints: vec![],
                push_endpoint: String::new(),
                last_seen_at: String::new(),
                revoked: false,
                created_at: String::new(),
            })
            .unwrap();

        // Register valid HTTPS push endpoint on the device.
        let ep_body = br#"{"pushEndpoint":"https://ntfy.example.com/up_prism_test"}"#;
        let ep_path = format!("/api/v1/devices/{}/push-endpoint", dev.device_id);
        let (h_dev, h_ts, h_sig) = sign_device_request(
            &signing,
            &dev.device_id,
            "POST",
            &ep_path,
            ep_body,
            Utc::now().timestamp(),
        );
        let ep_resp = client
            .post(format!("{base}{ep_path}"))
            .header(HEADER_DEVICE_ID, &h_dev)
            .header(HEADER_TIMESTAMP, &h_ts)
            .header(HEADER_SIGNATURE, &h_sig)
            .body(ep_body.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(ep_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(
            store.get_device(&dev.device_id).unwrap().push_endpoint,
            "https://ntfy.example.com/up_prism_test"
        );

        // Blind notify accepts quota_exhausted and rejects unknown business fields!
        let ok_body = br#"{"device_id":"dev_host_1","event_type":"quota_exhausted"}"#;
        let (h_dev, h_ts, h_sig) = sign_device_request(
            &signing,
            &dev.device_id,
            "POST",
            "/api/v1/notify/blind",
            ok_body,
            Utc::now().timestamp(),
        );
        let ok_resp = client
            .post(format!("{base}/api/v1/notify/blind"))
            .header(HEADER_DEVICE_ID, &h_dev)
            .header(HEADER_TIMESTAMP, &h_ts)
            .header(HEADER_SIGNATURE, &h_sig)
            .body(ok_body.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
        let delivery = tokio::time::timeout(std::time::Duration::from_secs(2), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(delivery.as_object().unwrap().len(), 3);
        assert_eq!(delivery["device_id"], dev.device_id);
        assert_eq!(delivery["event_type"], "quota_exhausted");
        assert!(delivery["ts"].is_string());

        let leak_body =
            br#"{"device_id":"dev_host_1","event_type":"approval_waiting","repo":"secret"}"#;
        let (h_dev, h_ts, h_sig) = sign_device_request(
            &signing,
            &dev.device_id,
            "POST",
            "/api/v1/notify/blind",
            leak_body,
            Utc::now().timestamp(),
        );
        let leak_resp = client
            .post(format!("{base}/api/v1/notify/blind"))
            .header(HEADER_DEVICE_ID, &h_dev)
            .header(HEADER_TIMESTAMP, &h_ts)
            .header(HEADER_SIGNATURE, &h_sig)
            .body(leak_body.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(leak_resp.status(), reqwest::StatusCode::BAD_REQUEST);
        assert!(rx.try_recv().is_err());
        capture.abort();

        // 3. Hot reload updates runtime config atomically and preserves prior config on failure.
        let calls = std::sync::Arc::new(AtomicUsize::new(0));
        let calls_c = calls.clone();
        srv.set_reload_hook(std::sync::Arc::new(move || {
            let n = calls_c.fetch_add(1, Ordering::SeqCst);
            if n == 0 {
                Ok(HotReloadableConfig {
                    signaling_url: "wss://new.coord.test/ws/signal".into(),
                    public_stun_addr: "stun.new.test:3478".into(),
                    allowed_origins: vec!["https://app.new.test".into()],
                    trusted_proxies: vec!["127.0.0.1".into()],
                    blind_push: BlindPushConfig::default(),
                })
            } else {
                Err("simulated yaml parse error".into())
            }
        }));
        let tmp = tempfile::tempdir().unwrap();
        let sock = tmp.path().join("reload.sock");
        let handle = unix_admin::start_unix_admin(sock.to_str().unwrap(), srv.clone())
            .await
            .unwrap();

        let r1 = send_unix_admin_command(
            sock.to_str().unwrap(),
            &AdminCommand {
                action: "reload".into(),
                device_id: String::new(),
                owner_sub: String::new(),
                role: String::new(),
                ttl_seconds: 0,
            },
        )
        .await
        .unwrap();
        assert!(r1.ok);
        assert_eq!(
            srv.status().signaling_url,
            "wss://new.coord.test/ws/signal"
        );
        assert_eq!(srv.advertised_stun(), vec!["stun:stun.new.test:3478"]);

        let r2 = send_unix_admin_command(
            sock.to_str().unwrap(),
            &AdminCommand {
                action: "reload".into(),
                device_id: String::new(),
                owner_sub: String::new(),
                role: String::new(),
                ttl_seconds: 0,
            },
        )
        .await
        .unwrap();
        assert!(!r2.ok);
        assert_eq!(
            srv.status().signaling_url,
            "wss://new.coord.test/ws/signal"
        );

        handle.abort();
        http_task.abort();
    }
}
