//! Shared cryptographic primitives for PrismRover hosts (`proverd`),
//! coordination server (`prover-coord`), and four-platform native clients.
//!
//! Covers atomic `0600` file persistence, persistent Ed25519 device identity
//! and request signing/verification, ECDSA P-256 certificate generation and
//! SHA-256 fingerprint pinning (both client verifier and server TLS config).

pub mod atomic;
pub mod ed25519_auth;
pub mod tls_pin;
pub mod vault;

pub use ed25519_auth::{
    canonical_device_payload, decode_ed25519_pubkey, encode_ed25519_pubkey, sign_device_query,
    sign_device_request, verify_device_signature, HEADER_DEVICE_ID, HEADER_SIGNATURE,
    HEADER_TIMESTAMP, MAX_DEVICE_CLOCK_SKEW_SECS,
};
pub use tls_pin::{
    build_pinned_tls_config, build_server_tls_config, extract_sdp_fingerprint,
    format_cert_fingerprint, normalize_fingerprint, verify_fingerprint, PinnedFingerprintVerifier,
};
pub use vault::{
    detect_vault_backend, set_process_external_kek, DeviceIdentitySummary, DeviceVault,
    VaultSecurityBackend,
};
