//! Canonical Ed25519 request signing and verification matching Go `coord.SignDeviceRequest`.
//!
//! Canonical payload:
//! `UPPER(METHOD)\nPATH\nUNIX_TS\nHEX_LOWER(SHA256(BODY))`

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::sync::{LazyLock, Mutex};

pub const HEADER_DEVICE_ID: &str = "X-Prover-Device-ID";
pub const HEADER_TIMESTAMP: &str = "X-Prover-Timestamp";
pub const HEADER_SIGNATURE: &str = "X-Prover-Signature";

pub const MAX_DEVICE_CLOCK_SKEW_SECS: i64 = 60;
const REPLAY_CACHE_TTL_SECS: i64 = MAX_DEVICE_CLOCK_SKEW_SECS * 2;
const REPLAY_CACHE_MAX_ENTRIES: usize = 16_384;

/// Bounded TTL replay cache storing canonical seen request signatures.
struct ReplayCache {
    entries: HashMap<String, i64>,
    by_ts: BTreeSet<(i64, String)>,
    max_entries: usize,
    ttl_secs: i64,
}

impl ReplayCache {
    fn new(max_entries: usize, ttl_secs: i64) -> Self {
        Self {
            entries: HashMap::new(),
            by_ts: BTreeSet::new(),
            max_entries,
            ttl_secs,
        }
    }

    fn check_and_record(&mut self, key: String, now: i64) -> Result<(), String> {
        let cutoff = now.saturating_sub(self.ttl_secs);
        while let Some((oldest_ts, _)) = self.by_ts.first() {
            if *oldest_ts < cutoff {
                if let Some((_, expired_key)) = self.by_ts.pop_first() {
                    self.entries.remove(&expired_key);
                }
            } else {
                break;
            }
        }
        if self.entries.contains_key(&key) {
            return Err("replayed request signature".to_string());
        }
        while self.entries.len() >= self.max_entries {
            let Some((_, oldest_key)) = self.by_ts.pop_first() else {
                break;
            };
            self.entries.remove(&oldest_key);
        }
        if self.max_entries > 0 {
            self.entries.insert(key.clone(), now);
            self.by_ts.insert((now, key));
        }
        Ok(())
    }
}

static SEEN_SIGNATURES: LazyLock<Mutex<ReplayCache>> = LazyLock::new(|| {
    Mutex::new(ReplayCache::new(
        REPLAY_CACHE_MAX_ENTRIES,
        REPLAY_CACHE_TTL_SECS,
    ))
});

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

fn verify_device_signature_inner(
    method: &str,
    path: &str,
    ts_str: &str,
    sig_str: &str,
    body: &[u8],
    pubkey_str: &str,
    unix_now: i64,
) -> Result<(VerifyingKey, Signature), String> {
    if ts_str.is_empty() || sig_str.is_empty() || pubkey_str.is_empty() {
        return Err("missing ed25519 device auth parameters".to_string());
    }
    let ts: i64 = ts_str
        .trim()
        .parse()
        .map_err(|_| "invalid ed25519 timestamp".to_string())?;
    let skew = unix_now
        .checked_sub(ts)
        .and_then(i64::checked_abs)
        .ok_or_else(|| "ed25519 device request timestamp outside replay window".to_string())?;
    if skew > MAX_DEVICE_CLOCK_SKEW_SECS {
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
        .verify_strict(&payload, &sig)
        .map_err(|_| "invalid ed25519 device signature".to_string())?;
    Ok((pub_key, sig))
}

/// Pure cryptographic + clock-skew verification without replay-cache state mutation.
pub fn verify_device_signature_stateless(
    method: &str,
    path: &str,
    ts_str: &str,
    sig_str: &str,
    body: &[u8],
    pubkey_str: &str,
    unix_now: i64,
) -> Result<(), String> {
    verify_device_signature_inner(method, path, ts_str, sig_str, body, pubkey_str, unix_now)
        .map(|_| ())
}

/// Verifies a signed HTTP or WebSocket request against pubkey + +/-60s window
/// and rejects any replayed signature seen within `MAX_DEVICE_CLOCK_SKEW_SECS * 2`.
pub fn verify_device_signature(
    method: &str,
    path: &str,
    ts_str: &str,
    sig_str: &str,
    body: &[u8],
    pubkey_str: &str,
    unix_now: i64,
) -> Result<(), String> {
    let (pub_key, sig) =
        verify_device_signature_inner(method, path, ts_str, sig_str, body, pubkey_str, unix_now)?;
    let cache_key = format!(
        "{}:{}",
        encode_ed25519_pubkey(&pub_key),
        URL_SAFE_NO_PAD.encode(sig.to_bytes())
    );
    let mut cache = SEEN_SIGNATURES.lock().unwrap_or_else(|e| e.into_inner());
    cache.check_and_record(cache_key, unix_now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use rand::rngs::OsRng;

    #[test]
    fn sign_and_verify_roundtrip_and_clock_skew_rejection() {
        let key = SigningKey::generate(&mut OsRng);
        let pub_b64 = encode_ed25519_pubkey(&key.verifying_key());
        let now = Utc::now().timestamp();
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
        assert!(
            verify_device_signature("GET", "/ws/signal", &qts, &qsig, &[], &pub_b64, now).is_ok()
        );
    }

    #[test]
    fn verify_device_signature_rejects_replay_without_poisoning_on_failed_verify() {
        let key = SigningKey::generate(&mut OsRng);
        let pub_b64 = encode_ed25519_pubkey(&key.verifying_key());
        let now = Utc::now().timestamp();
        let body = br#"{"event_type":"agent_done"}"#;

        let (_dev_id, ts, sig) =
            sign_device_request(&key, "dev_replay", "POST", "/api/v1/notify/blind", body, now);

        // Failed attempt with tampered body must NOT poison the replay cache.
        assert!(verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            b"{\"tampered\":true}",
            &pub_b64,
            now
        )
        .is_err());

        // First legitimate verification succeeds.
        assert!(verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &pub_b64,
            now
        )
        .is_ok());

        // Pure stateless check remains unaffected by replay cache.
        assert!(verify_device_signature_stateless(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &pub_b64,
            now
        )
        .is_ok());

        // Exact replay within window is rejected with a clear error.
        let err = verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &pub_b64,
            now + 1,
        )
        .expect_err("replayed signature must be rejected");
        assert_eq!(err, "replayed request signature");

        // Re-encoding the same pubkey with standard base64 + padding cannot bypass the cache.
        let std_pub = STANDARD.encode(key.verifying_key().to_bytes());
        let err2 = verify_device_signature(
            "POST",
            "/api/v1/notify/blind",
            &ts,
            &sig,
            body,
            &std_pub,
            now + 2,
        )
        .expect_err("re-encoded pubkey replay must be rejected");
        assert_eq!(err2, "replayed request signature");
    }

    #[test]
    fn replay_cache_prunes_ttl_and_evicts_oldest_at_capacity() {
        let mut cache = ReplayCache::new(3, REPLAY_CACHE_TTL_SECS);

        assert!(cache.check_and_record("dev:sig1".into(), 1_000).is_ok());
        assert!(cache.check_and_record("dev:sig2".into(), 1_001).is_ok());
        assert!(cache.check_and_record("dev:sig3".into(), 1_002).is_ok());
        assert_eq!(cache.entries.len(), 3);
        assert_eq!(cache.by_ts.len(), 3);

        // Duplicate rejected within TTL.
        assert_eq!(
            cache.check_and_record("dev:sig1".into(), 1_002).unwrap_err(),
            "replayed request signature"
        );

        // Adding 4th entry when full evicts oldest ("dev:sig1" at 1_000).
        assert!(cache.check_and_record("dev:sig4".into(), 1_003).is_ok());
        assert_eq!(cache.entries.len(), 3);
        assert!(!cache.entries.contains_key("dev:sig1"));
        assert!(cache.entries.contains_key("dev:sig2"));
        assert!(cache.entries.contains_key("dev:sig3"));
        assert!(cache.entries.contains_key("dev:sig4"));

        // At exactly TTL boundary (1_001 + 120 = 1_121), sig2 is still retained.
        assert_eq!(
            cache.check_and_record("dev:sig2".into(), 1_121).unwrap_err(),
            "replayed request signature"
        );

        // Past TTL boundary (1_001 + 121 = 1_122), sig2 is pruned and re-insertion succeeds.
        assert!(cache.check_and_record("dev:sig2".into(), 1_122).is_ok());
        assert_eq!(cache.entries.len(), cache.by_ts.len());
    }
}
