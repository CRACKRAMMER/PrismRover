//! Canonical Ed25519 request signing and verification matching Go `coord.SignDeviceRequest`.
//!
//! Canonical payload:
//! `UPPER(METHOD)\nPATH\nUNIX_TS\nHEX_LOWER(SHA256(BODY))`

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use sha2::{Digest, Sha256};

pub const HEADER_DEVICE_ID: &str = "X-Prover-Device-ID";
pub const HEADER_TIMESTAMP: &str = "X-Prover-Timestamp";
pub const HEADER_SIGNATURE: &str = "X-Prover-Signature";

pub const MAX_DEVICE_CLOCK_SKEW_SECS: i64 = 60;

/// Constructs the canonical byte payload signed by a device's Ed25519 private key.
pub fn canonical_device_payload(method: &str, path: &str, ts: &str, body: &[u8]) -> Vec<u8> {
    let body_hash = hex::encode(Sha256::digest(body));
    format!("{}\n{}\n{}\n{}", method.to_ascii_uppercase(), path, ts, body_hash).into_bytes()
}

/// Encodes an Ed25519 public key as raw base64url (no padding).
pub fn encode_ed25519_pubkey(pub_key: &VerifyingKey) -> String {
    URL_SAFE_NO_PAD.encode(pub_key.to_bytes())
}

/// Decodes a raw base64url (or standard base64) Ed25519 public key.
pub fn decode_ed25519_pubkey(raw: &str) -> Result<VerifyingKey, String> {
    let trimmed = raw.trim();
    let bytes = URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| STANDARD.decode(trimmed))
        .map_err(|_| "invalid ed25519 public key encoding".to_string())?;
    let arr: [u8; 32] = bytes
        .try_into()
        .map_err(|_| "invalid ed25519 public key length".to_string())?;
    VerifyingKey::from_bytes(&arr).map_err(|_| "invalid ed25519 public key".to_string())
}

/// Signs an HTTP request returning `(device_id, unix_ts, signature_b64url)`.
pub fn sign_device_request(
    key: &SigningKey,
    device_id: &str,
    method: &str,
    path: &str,
    body: &[u8],
    unix_now: i64,
) -> (String, String, String) {
    let ts = unix_now.to_string();
    let payload = canonical_device_payload(method, path, &ts, body);
    let sig = key.sign(&payload);
    (
        device_id.to_string(),
        ts,
        URL_SAFE_NO_PAD.encode(sig.to_bytes()),
    )
}

/// Generates query-safe `(unix_ts, signature_b64url)` for WebSocket upgrades (`/ws/signal`).
pub fn sign_device_query(
    key: &SigningKey,
    method: &str,
    path: &str,
    unix_now: i64,
) -> (String, String) {
    let ts = unix_now.to_string();
    let payload = canonical_device_payload(method, path, &ts, &[]);
    let sig = key.sign(&payload);
    (ts, URL_SAFE_NO_PAD.encode(sig.to_bytes()))
}

/// Verifies a signed HTTP or WebSocket request against pubkey + +/-60s replay window.
pub fn verify_device_signature(
    method: &str,
    path: &str,
    ts_str: &str,
    sig_str: &str,
    body: &[u8],
    pubkey_str: &str,
    unix_now: i64,
) -> Result<(), String> {
    if ts_str.is_empty() || sig_str.is_empty() || pubkey_str.is_empty() {
        return Err("missing ed25519 device auth parameters".to_string());
    }
    let ts: i64 = ts_str
        .trim()
        .parse()
        .map_err(|_| "invalid ed25519 timestamp".to_string())?;
    if (unix_now - ts).abs() > MAX_DEVICE_CLOCK_SKEW_SECS {
        return Err("ed25519 device request timestamp outside replay window".to_string());
    }
    let pub_key = decode_ed25519_pubkey(pubkey_str)?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(sig_str.trim())
        .map_err(|_| "invalid ed25519 signature encoding".to_string())?;
    let sig = Signature::from_slice(&sig_bytes)
        .map_err(|_| "invalid ed25519 signature length".to_string())?;
    let payload = canonical_device_payload(method, path, ts_str.trim(), body);
    pub_key
        .verify(&payload, &sig)
        .map_err(|_| "invalid ed25519 device signature".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rand::rngs::OsRng;

    #[test]
    fn sign_and_verify_roundtrip_and_clock_skew_rejection() {
        let key = SigningKey::generate(&mut OsRng);
        let pub_b64 = encode_ed25519_pubkey(&key.verifying_key());
        let now = 1_760_000_000i64;
        let body = br#"{"event_type":"approval_waiting"}"#;

        let (dev_id, ts, sig) =
            sign_device_request(&key, "dev_1", "POST", "/api/v1/notify/blind", body, now);
        assert_eq!(dev_id, "dev_1");
        assert!(verify_device_signature(
            "post",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &pub_b64,
            now + 5
        )
        .is_ok());

        // Tampered body fails.
        assert!(verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            b"{}",
            &pub_b64,
            now
        )
        .is_err());

        // Outside +/-60s window fails.
        assert!(verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &pub_b64,
            now + 61
        )
        .is_err());

        // Query signing works for WS upgrade.
        let (qts, qsig) = sign_device_query(&key, "GET", "/ws/signal", now);
        assert!(verify_device_signature("GET", "/ws/signal", &qts, &qsig, &[], &pub_b64, now).is_ok());
    }
}
