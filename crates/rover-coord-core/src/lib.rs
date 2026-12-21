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
    BlindPushConfig, CoordServer, CoordServerConfig, DecoratedDevice, PeerSummary, SignalEnvelope,
    StatusSnapshot,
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
}
