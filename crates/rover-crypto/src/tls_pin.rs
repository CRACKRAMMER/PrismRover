//! TLS SHA-256 certificate fingerprint pinning (client verifier + server TLS config).

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, Error as TlsError, SignatureScheme};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// Computes the normalized SHA-256 fingerprint (`"sha-256 AA:BB:..."`) of a DER-encoded X.509 cert.
pub fn format_cert_fingerprint(der: &[u8]) -> String {
    let sum = Sha256::digest(der);
    let upper = hex::encode_upper(sum);
    let mut out = String::with_capacity("sha-256 ".len() + 64 + 31);
    out.push_str("sha-256 ");
    for (i, pair) in upper.as_bytes().chunks(2).enumerate() {
        if i > 0 {
            out.push(':');
        }
        if let Ok(s) = std::str::from_utf8(pair) {
            out.push_str(s);
        }
    }
    out
}

/// Canonicalizes SHA-256 fingerprint strings into `"sha-256 AA:BB:..."`.
/// Returns an empty string if the input is not a valid 32-byte SHA-256 digest.
pub fn normalize_fingerprint(fp: &str) -> String {
    let trimmed = fp.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    let stripped = if let Some(rest) = lower.strip_prefix("sha-256 ") {
        rest.trim()
    } else if let Some(rest) = lower.strip_prefix("sha256:") {
        rest.trim()
    } else {
        trimmed
    };
    if stripped.contains(':') && stripped.split(':').any(|part| part.len() != 2) {
        return String::new();
    }
    let clean = stripped.replace(':', "").to_ascii_uppercase();
    if clean.len() != 64 || !clean.bytes().all(|b| b.is_ascii_hexdigit()) {
        return String::new();
    }
    let mut out = String::with_capacity("sha-256 ".len() + 64 + 31);
    out.push_str("sha-256 ");
    for (i, pair) in clean.as_bytes().chunks(2).enumerate() {
        if i > 0 {
            out.push(':');
        }
        if let Ok(s) = std::str::from_utf8(pair) {
            out.push_str(s);
        }
    }
    out
}

/// Constant-time comparison of two SHA-256 certificate fingerprints.
pub fn verify_fingerprint(expected: &str, actual: &str) -> bool {
    let e = normalize_fingerprint(expected);
    let a = normalize_fingerprint(actual);
    if e.is_empty() || a.is_empty() || e.len() != a.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in e.as_bytes().iter().zip(a.as_bytes().iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Extracts the first `a=fingerprint:sha-256 ...` value from a WebRTC SDP payload.
pub fn extract_sdp_fingerprint(sdp: &str) -> String {
    for line in sdp.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("a=fingerprint:")
            .or_else(|| {
                if trimmed.len() >= 14 && trimmed[..14].eq_ignore_ascii_case("a=fingerprint:") {
                    Some(&trimmed[14..])
                } else {
                    None
                }
            })
        {
            let norm = normalize_fingerprint(rest);
            if !norm.is_empty() {
                return norm;
            }
        }
    }
    String::new()
}

/// Custom rustls ServerCertVerifier enforcing strict SHA-256 certificate fingerprint pinning.
/// Enables direct zero-CA TLS/WSS connections to proverd on LAN, Tailscale, and ZeroTier
/// even when prover-coord is offline, while preventing MITM attacks.
#[derive(Debug)]
pub struct PinnedFingerprintVerifier {
    expected_fp: String,
    provider: Arc<rustls::crypto::CryptoProvider>,
}

#[allow(deprecated)]
fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

impl PinnedFingerprintVerifier {
    pub fn new(expected_fp: &str) -> Self {
        Self {
            expected_fp: normalize_fingerprint(expected_fp),
            provider: crypto_provider(),
        }
    }
}

impl ServerCertVerifier for PinnedFingerprintVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let actual = format_cert_fingerprint(end_entity.as_ref());
        if verify_fingerprint(&self.expected_fp, &actual) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(TlsError::General(format!(
                "TLS certificate SHA-256 fingerprint mismatch: expected {}, got {}",
                self.expected_fp, actual
            )))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        rustls::crypto::verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Builds a rustls ClientConfig that pins the server's leaf certificate SHA-256 fingerprint.
pub fn build_pinned_tls_config(expected_fp: &str) -> Result<Arc<rustls::ClientConfig>, String> {
    let normalized = normalize_fingerprint(expected_fp);
    if normalized.is_empty() {
        return Err("invalid SHA-256 certificate fingerprint".to_string());
    }
    let verifier = Arc::new(PinnedFingerprintVerifier::new(&normalized));
    let provider = crypto_provider();
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("tls protocol versions: {e}"))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

/// Builds a rustls ServerConfig from PEM-encoded ECDSA P-256 certificate and private key.
/// Accepts both PKCS#8 (`PRIVATE KEY`) and SEC1 (`EC PRIVATE KEY`, written by Go `proverd`).
pub fn build_server_tls_config(
    cert_pem: &str,
    key_pem: &str,
) -> Result<Arc<rustls::ServerConfig>, String> {
    let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("parse server cert pem: {e}"))?;
    if certs.is_empty() {
        return Err("empty server certificate PEM".to_string());
    }
    let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
        .map_err(|e| format!("parse server key pem: {e}"))?;
    let provider = crypto_provider();
    let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("server tls protocol versions: {e}"))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("configure server tls cert: {e}"))?;
    cfg.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(cfg))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_fingerprint_is_rejected_before_pinning() {
        for fp in ["sha-256 AB:CD", "invalid", "sha256:", &"ff:".repeat(32)] {
            assert!(normalize_fingerprint(fp).is_empty());
            assert!(build_pinned_tls_config(fp).is_err());
        }
    }

    #[test]
    fn fingerprint_format_sdp_extract_and_pin_verification() {
        let sample_der = b"prism-rover-sample-certificate-der";
        let fp = format_cert_fingerprint(sample_der);
        assert!(fp.starts_with("sha-256 "));
        assert_eq!(fp.len(), "sha-256 ".len() + 64 + 31);

        let bare = fp
            .trim_start_matches("sha-256 ")
            .to_ascii_lowercase()
            .replace(':', "");
        assert!(verify_fingerprint(&fp, &bare));
        assert!(!verify_fingerprint(
            &fp,
            "sha-256 00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00"
        ));

        let sdp = format!("v=0\r\na=fingerprint:{}\r\n", fp.to_ascii_lowercase());
        assert_eq!(extract_sdp_fingerprint(&sdp), fp);

        let verifier = PinnedFingerprintVerifier::new(&fp);
        let cert = CertificateDer::from(sample_der.to_vec());
        let server_name = ServerName::try_from("127.0.0.1").unwrap();
        assert!(verifier
            .verify_server_cert(&cert, &[], &server_name, &[], UnixTime::now())
            .is_ok());

        let wrong_cert = CertificateDer::from(b"mitm-certificate".to_vec());
        assert!(verifier
            .verify_server_cert(&wrong_cert, &[], &server_name, &[], UnixTime::now())
            .is_err());
    }
}
