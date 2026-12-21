//! Re-exports shared SHA-256 certificate fingerprint pinning from `rover-crypto`.
pub use rover_crypto::tls_pin::{
    build_pinned_tls_config, format_cert_fingerprint, normalize_fingerprint, verify_fingerprint,
    PinnedFingerprintVerifier,
};
