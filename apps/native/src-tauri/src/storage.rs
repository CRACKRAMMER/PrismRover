//! Thin Tauri-side wrapper over `rover_crypto::DeviceVault`, adding desktop
//! `ProjectDirs` resolution and WebRTC `RTCCertificate` export.

use base64::Engine;
use ed25519_dalek::SigningKey;
pub use rover_crypto::DeviceIdentitySummary;
use rover_crypto::DeviceVault;
use std::collections::HashMap;
use std::path::PathBuf;

pub struct NativeVault {
    inner: DeviceVault,
}

impl NativeVault {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        let inner = DeviceVault::open_client(dir, env!("PRODUCT_ID"), env!("PRODUCT_NAME"))?;
        Ok(Self { inner })
    }

    #[cfg(desktop)]
    pub fn default_dir() -> Option<PathBuf> {
        directories::ProjectDirs::from("com", "crackrammer", env!("PRODUCT_NAME"))
            .map(|proj| proj.data_local_dir().to_path_buf())
    }

    pub fn load_or_create_signing_key(&self) -> Result<SigningKey, String> {
        self.inner.load_or_create_signing_key()
    }

    pub fn rotate_dtls_cert(&self) -> Result<DeviceIdentitySummary, String> {
        self.inner.rotate_dtls_cert()
    }

    pub fn identity_summary(&self) -> Result<DeviceIdentitySummary, String> {
        self.inner.identity_summary()
    }

    pub fn sign_coord_headers(
        &self,
        device_id: &str,
        method: &str,
        path: &str,
        body: &[u8],
    ) -> Result<(String, String, String), String> {
        self.inner.sign_coord_headers(device_id, method, path, body)
    }

    pub fn secret_get(&self, key: &str) -> Result<Option<String>, String> {
        self.inner.secret_get(key)
    }

    pub fn secret_set(&self, key: &str, value: &str) -> Result<(), String> {
        self.inner.secret_set(key, value)
    }

    pub fn secret_delete(&self, key: &str) -> Result<(), String> {
        self.inner.secret_delete(key)
    }

    pub fn allow_file_storage(&self) -> Result<(), String> {
        self.inner.allow_file_storage()
    }

    pub fn security_backend(&self) -> &'static str {
        self.inner.security_backend().as_str()
    }

    pub fn pin_host(&self, host_id: &str, fingerprint: &str) -> Result<String, String> {
        self.inner.pin_host(host_id, fingerprint)
    }

    pub fn check_host_pin(
        &self, endpoint: &str, host: Option<&str>, fingerprint: &str, previous: Option<&str>,
    ) -> Result<(), String> {
        self.inner.check_host_pin(endpoint, host, fingerprint, previous)
    }

    pub fn commit_host_pin(
        &self, endpoint: &str, host: Option<&str>, fingerprint: &str, previous: Option<&str>,
    ) -> Result<String, String> {
        self.inner.commit_host_pin(endpoint, host, fingerprint, previous)
    }

    pub fn list_pinned_hosts(&self) -> Result<HashMap<String, String>, String> {
        self.inner.list_pinned_hosts()
    }

    pub fn rtc_certificate(
        &self,
    ) -> Result<webrtc::peer_connection::certificate::RTCCertificate, String> {
        use webrtc::peer_connection::certificate::RTCCertificate;
        let (cert, key_raw, expires_at) = self.inner.cert_and_key_pem()?;
        let expiry =
            base64::engine::general_purpose::STANDARD.encode(expires_at.timestamp().to_le_bytes());
        let key = key_raw.replace("PRIVATE KEY", "PRIVATE_KEY");
        RTCCertificate::from_pem(&format!(
            "-----BEGIN EXPIRES-----\n{expiry}\n-----END EXPIRES-----\n\n{key}\n{cert}"
        ))
        .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn rtc_uses_registered_certificate() {
        let dir = tempfile::tempdir().unwrap();
        let vault = NativeVault::open(dir.path().to_owned()).unwrap();
        let fp = vault.rtc_certificate().unwrap().get_fingerprints()[0]
            .value
            .clone();
        assert!(crate::tls_pin::verify_fingerprint(
            &vault.identity_summary().unwrap().dtls_fingerprint,
            &fp
        ));
        assert!(fs::metadata(dir.path().join("dtls_cert.pem")).is_ok());
    }
}
