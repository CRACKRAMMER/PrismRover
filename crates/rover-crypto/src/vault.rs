//! Persistent OS-scoped device cryptographic vault (`0600` files, OS flock).
//!
//! Shared by both `proverd` hosts (which can seamlessly adopt existing Go
//! `device_ed25519.key` + `dtls_cert.pem`/`dtls_key.pem`) and four-platform
//! Tauri native clients (`DeviceVault::open_client`).

use crate::atomic;
use crate::ed25519_auth::sign_device_request;
use crate::tls_pin::{build_server_tls_config, format_cert_fingerprint, normalize_fingerprint};
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use ed25519_dalek::SigningKey;
use rand::rngs::OsRng;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceIdentitySummary {
    pub ed25519_pubkey: String,
    pub dtls_fingerprint: String,
    pub dtls_expires_at: String,
    pub needs_rotation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CertMetadata {
    dtls_fingerprint: String,
    expires_at: DateTime<Utc>,
}

/// Manages persistent Ed25519 signing key, rotatable ECDSA P-256 TLS/DTLS cert,
/// pinned peer fingerprints, and local `0600` secrets with cross-process locking.
#[derive(Debug, Clone)]
pub struct DeviceVault {
    dir: PathBuf,
    product_id: String,
    product_name: String,
    common_name: String,
    strict_meta: bool,
}

impl DeviceVault {
    /// Opens a strict client vault (preserves NativeVault semantics: corrupted
    /// identity or incomplete metadata returns an error instead of rotating).
    pub fn open_client(
        dir: PathBuf,
        product_id: impl Into<String>,
        product_name: impl Into<String>,
    ) -> Result<Self, String> {
        let product_id = product_id.into();
        let product_name = product_name.into();
        let common_name = format!("{product_name} Native Client");
        Self::open_inner(dir, product_id, product_name, common_name, true)
    }

    /// Opens a host daemon vault. Can seamlessly adopt legacy Go `proverd`
    /// `device_ed25519.key` (64-byte raw std base64) and `dtls_cert.pem`/`dtls_key.pem`
    /// even when `dtls_meta.json` has not been written yet.
    pub fn open_host(dir: PathBuf, common_name: impl Into<String>) -> Result<Self, String> {
        let cn = common_name.into();
        let common_name = if cn.trim().is_empty() {
            "prism-rover-node".to_string()
        } else {
            cn
        };
        Self::open_inner(
            dir,
            "prism-rover".to_string(),
            "PrismRover".to_string(),
            common_name,
            false,
        )
    }

    fn open_inner(
        dir: PathBuf,
        product_id: String,
        product_name: String,
        common_name: String,
        strict_meta: bool,
    ) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("create vault dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("protect vault dir: {e}"))?;
        }
        Ok(Self {
            dir,
            product_id,
            product_name,
            common_name,
            strict_meta,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    // Each operating-system handle holds the lock until dropped. Covers both
    // concurrent launches and concurrent calls within a single process.
    fn lock(&self) -> Result<fs::File, String> {
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.dir.join(".vault.lock"))
            .map_err(|e| format!("open vault lock: {e}"))?;
        #[cfg(target_os = "android")]
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive)
            .map_err(|e| format!("lock vault: {e}"))?;
        #[cfg(not(target_os = "android"))]
        lock.lock().map_err(|e| format!("lock vault: {e}"))?;
        Ok(lock)
    }

    pub fn ed25519_path(&self) -> PathBuf {
        self.dir.join("device_ed25519.key")
    }
    pub fn dtls_cert_path(&self) -> PathBuf {
        self.dir.join("dtls_cert.pem")
    }
    pub fn dtls_key_path(&self) -> PathBuf {
        self.dir.join("dtls_key.pem")
    }
    pub fn dtls_meta_path(&self) -> PathBuf {
        self.dir.join("dtls_meta.json")
    }
    pub fn secrets_path(&self) -> PathBuf {
        self.dir.join("secrets.json")
    }
    pub fn pins_path(&self) -> PathBuf {
        self.dir.join("pinned_hosts.json")
    }

    fn write_secure_file(path: &Path, content: &[u8]) -> Result<(), String> {
        atomic::replace_private(path, content)
            .map_err(|e| format!("save {}: {e}", path.display()))
    }

    /// Loads or creates the persistent Ed25519 signing key.
    /// Reads both 32-byte Rust seed (base64url) and 64-byte Go private key (base64std)
    /// so upgrading Go `proverd` to Rust preserves the exact device Ed25519 identity.
    pub fn load_or_create_signing_key(&self) -> Result<SigningKey, String> {
        let _g = self.lock()?;
        match fs::read_to_string(self.ed25519_path()) {
            Ok(raw) => {
                let trimmed = raw.trim();
                let decoded = URL_SAFE_NO_PAD
                    .decode(trimmed)
                    .or_else(|_| STANDARD_NO_PAD.decode(trimmed))
                    .or_else(|_| STANDARD.decode(trimmed))
                    .map_err(|_| {
                        "Invalid device identity. Restore the original device key from backup."
                            .to_string()
                    })?;
                if decoded.len() == 32 {
                    let seed: [u8; 32] = decoded.try_into().unwrap();
                    return Ok(SigningKey::from_bytes(&seed));
                }
                if decoded.len() == 64 {
                    // Go crypto/ed25519.PrivateKey layout is [32-byte seed || 32-byte pubkey].
                    let seed: [u8; 32] = decoded[..32].try_into().unwrap();
                    let key = SigningKey::from_bytes(&seed);
                    if key.verifying_key().to_bytes() == decoded[32..64] {
                        return Ok(key);
                    }
                }
                return Err(
                    "Invalid device identity. Restore the original device key from backup."
                        .to_string(),
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(format!("read device identity: {e}")),
        }
        let key = SigningKey::generate(&mut OsRng);
        let encoded = URL_SAFE_NO_PAD.encode(key.to_bytes());
        Self::write_secure_file(&self.ed25519_path(), format!("{encoded}\n").as_bytes())?;
        Ok(key)
    }

    fn ensure_dtls_cert_locked(&self) -> Result<CertMetadata, String> {
        let incomplete =
            "Incomplete device certificate. Restore the backup or rotate the certificate.";
        match fs::read_to_string(self.dtls_meta_path()) {
            Ok(raw) => {
                let meta: CertMetadata = serde_json::from_str(&raw).map_err(|_| incomplete)?;
                if normalize_fingerprint(&meta.dtls_fingerprint).is_empty()
                    || !self.dtls_cert_path().is_file()
                    || !self.dtls_key_path().is_file()
                {
                    return Err(incomplete.into());
                }
                if Utc::now() < meta.expires_at {
                    return Ok(meta);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let has_cert = self.dtls_cert_path().is_file();
                let has_key = self.dtls_key_path().is_file();
                if has_cert && has_key && !self.strict_meta {
                    // Adopt existing Go proverd PEM pair while preserving exact SHA-256 fingerprint!
                    let cert_pem = fs::read_to_string(self.dtls_cert_path())
                        .map_err(|e| format!("read adopted cert: {e}"))?;
                    let key_pem = fs::read_to_string(self.dtls_key_path())
                        .map_err(|e| format!("read adopted key: {e}"))?;
                    // Validate both PEMs parse cleanly into a usable ServerConfig.
                    build_server_tls_config(&cert_pem, &key_pem)?;
                    let cert = CertificateDer::from_pem_slice(cert_pem.as_bytes())
                        .map_err(|e| format!("parse adopted cert der: {e}"))?;
                    let fp = format_cert_fingerprint(cert.as_ref());
                    let meta = CertMetadata {
                        dtls_fingerprint: fp,
                        expires_at: Utc::now() + Duration::days(330),
                    };
                    let meta_raw = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
                    Self::write_secure_file(&self.dtls_meta_path(), &meta_raw)?;
                    return Ok(meta);
                }
                if self.dtls_key_path().exists() || self.dtls_cert_path().exists() {
                    return Err(incomplete.into());
                }
            }
            Err(e) => return Err(format!("read device certificate: {e}")),
        }
        self.rotate_cert_locked()
    }

    pub fn rotate_dtls_cert(&self) -> Result<DeviceIdentitySummary, String> {
        self.load_or_create_signing_key()?;
        {
            let _g = self.lock()?;
            self.rotate_cert_locked()?;
        }
        self.identity_summary()
    }

    fn rotate_cert_locked(&self) -> Result<CertMetadata, String> {
        let key_pair = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("generate ecdsa p256 key: {e}"))?;
        let san = if self.strict_meta {
            vec![format!("{}-client", self.product_id)]
        } else {
            vec![
                "localhost".to_string(),
                self.common_name.clone(),
                "127.0.0.1".to_string(),
            ]
        };
        let mut params = CertificateParams::new(san).map_err(|e| format!("cert params: {e}"))?;
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, self.common_name.clone());
        dn.push(DnType::OrganizationName, self.product_name.clone());
        params.distinguished_name = dn;
        let expires_at = Utc::now() + Duration::days(365);

        let cert = params
            .self_signed(&key_pair)
            .map_err(|e| format!("self-sign ecdsa cert: {e}"))?;
        let fp = format_cert_fingerprint(cert.der().as_ref());

        Self::write_secure_file(&self.dtls_cert_path(), cert.pem().as_bytes())?;
        Self::write_secure_file(&self.dtls_key_path(), key_pair.serialize_pem().as_bytes())?;

        let meta = CertMetadata {
            dtls_fingerprint: fp,
            expires_at,
        };
        let meta_raw = serde_json::to_vec_pretty(&meta).map_err(|e| e.to_string())?;
        Self::write_secure_file(&self.dtls_meta_path(), &meta_raw)?;
        Ok(meta)
    }

    pub fn identity_summary(&self) -> Result<DeviceIdentitySummary, String> {
        let key = self.load_or_create_signing_key()?;
        let _g = self.lock()?;
        let meta = self.ensure_dtls_cert_locked()?;
        let pub_b64 = URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes());
        let needs_rotation = Utc::now() + Duration::days(30) > meta.expires_at;
        Ok(DeviceIdentitySummary {
            ed25519_pubkey: pub_b64,
            dtls_fingerprint: meta.dtls_fingerprint,
            dtls_expires_at: meta.expires_at.to_rfc3339(),
            needs_rotation,
        })
    }

    /// Returns `(cert_pem, key_pem, expires_at)` under the vault lock.
    pub fn cert_and_key_pem(&self) -> Result<(String, String, DateTime<Utc>), String> {
        let _g = self.lock()?;
        let meta = self.ensure_dtls_cert_locked()?;
        let cert_pem = fs::read_to_string(self.dtls_cert_path())
            .map_err(|e| format!("read cert pem: {e}"))?;
        let key_pem =
            fs::read_to_string(self.dtls_key_path()).map_err(|e| format!("read key pem: {e}"))?;
        Ok((cert_pem, key_pem, meta.expires_at))
    }

    /// Builds a rustls `ServerConfig` backed by this vault's ECDSA P-256 certificate.
    pub fn server_tls_config(&self) -> Result<Arc<rustls::ServerConfig>, String> {
        let (cert_pem, key_pem, _) = self.cert_and_key_pem()?;
        build_server_tls_config(&cert_pem, &key_pem)
    }

    /// Produces canonical Ed25519 headers matching Go `coord.SignDeviceRequest`.
    pub fn sign_coord_headers(
        &self,
        device_id: &str,
        method: &str,
        path: &str,
        body: &[u8],
    ) -> Result<(String, String, String), String> {
        let key = self.load_or_create_signing_key()?;
        Ok(sign_device_request(
            &key,
            device_id,
            method,
            path,
            body,
            Utc::now().timestamp(),
        ))
    }

    pub fn secret_get(&self, key: &str) -> Result<Option<String>, String> {
        let _g = self.lock()?;
        let map = self.read_map(&self.secrets_path())?;
        Ok(map.get(key).cloned())
    }

    pub fn secret_set(&self, key: &str, value: &str) -> Result<(), String> {
        let _g = self.lock()?;
        let mut map = self.read_map(&self.secrets_path())?;
        map.insert(key.to_string(), value.to_string());
        self.write_map(&self.secrets_path(), &map)
    }

    pub fn secret_delete(&self, key: &str) -> Result<(), String> {
        let _g = self.lock()?;
        let mut map = self.read_map(&self.secrets_path())?;
        map.remove(key);
        self.write_map(&self.secrets_path(), &map)
    }

    pub fn pin_host(&self, host_id: &str, fingerprint: &str) -> Result<String, String> {
        let norm = normalize_fingerprint(fingerprint);
        if norm.is_empty() {
            return Err("invalid SHA-256 certificate fingerprint".to_string());
        }
        let _g = self.lock()?;
        let mut map = self.read_map(&self.pins_path())?;
        map.insert(host_id.to_string(), norm.clone());
        self.write_map(&self.pins_path(), &map)?;
        Ok(norm)
    }

    pub fn list_pinned_hosts(&self) -> Result<HashMap<String, String>, String> {
        let _g = self.lock()?;
        self.read_map(&self.pins_path())
    }

    fn read_map(&self, path: &Path) -> Result<HashMap<String, String>, String> {
        match fs::read_to_string(path) {
            Ok(raw) => {
                serde_json::from_str(&raw).map_err(|e| format!("parse {}: {e}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(e) => Err(format!("read {}: {e}", path.display())),
        }
    }

    fn write_map(&self, path: &Path, map: &HashMap<String, String>) -> Result<(), String> {
        let raw = serde_json::to_vec_pretty(map).map_err(|e| e.to_string())?;
        Self::write_secure_file(path, &raw)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ed25519_auth::verify_device_signature;

    #[test]
    fn malformed_device_identity_is_preserved_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device_ed25519.key");
        fs::write(&path, b"truncated").unwrap();
        let vault = DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover")
            .unwrap();
        assert!(vault.identity_summary().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"truncated");
        vault.secret_set("test", "local").unwrap();
        assert_eq!(vault.secret_get("test").unwrap().as_deref(), Some("local"));
    }

    #[test]
    fn incomplete_certificate_metadata_requires_explicit_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover")
            .unwrap();
        let before = vault.identity_summary().unwrap();
        let original = fs::read(vault.dtls_cert_path()).unwrap();
        fs::write(vault.dtls_meta_path(), b"truncated").unwrap();
        assert!(vault.identity_summary().is_err());
        assert_eq!(fs::read(vault.dtls_cert_path()).unwrap(), original);
        let next = vault.rotate_dtls_cert().unwrap();
        assert_ne!(before.dtls_fingerprint, next.dtls_fingerprint);
        assert_eq!(before.ed25519_pubkey, next.ed25519_pubkey);
    }

    #[test]
    fn host_vault_adopts_go_64byte_ed25519_and_pem_cert_without_changing_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        // Simulate Go proverd files: 64-byte raw std base64 key + cert/key PEM without dtls_meta.json.
        let key = SigningKey::generate(&mut OsRng);
        let mut go_priv = Vec::with_capacity(64);
        go_priv.extend_from_slice(&key.to_bytes());
        go_priv.extend_from_slice(&key.verifying_key().to_bytes());
        fs::write(
            dir.path().join("device_ed25519.key"),
            format!("{}\n", STANDARD_NO_PAD.encode(&go_priv)),
        )
        .unwrap();

        let kp = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
        let cert = CertificateParams::new(vec!["localhost".into()])
            .unwrap()
            .self_signed(&kp)
            .unwrap();
        let expected_fp = format_cert_fingerprint(cert.der().as_ref());
        fs::write(dir.path().join("dtls_cert.pem"), cert.pem()).unwrap();
        fs::write(dir.path().join("dtls_key.pem"), kp.serialize_pem()).unwrap();

        let host = DeviceVault::open_host(dir.path().to_owned(), "host-box").unwrap();
        let summary = host.identity_summary().unwrap();
        assert_eq!(
            summary.ed25519_pubkey,
            URL_SAFE_NO_PAD.encode(key.verifying_key().to_bytes())
        );
        assert_eq!(summary.dtls_fingerprint, expected_fp);
        assert!(host.server_tls_config().is_ok());

        // Signed request verifies against adopted pubkey.
        let body = br#"{"ping":true}"#;
        let (_dev, ts, sig) = host
            .sign_coord_headers("dev_host", "POST", "/api/v1/heartbeat", body)
            .unwrap();
        assert!(verify_device_signature(
            "POST",
            "/api/v1/heartbeat",
            &ts,
            &sig,
            body,
            &summary.ed25519_pubkey,
            Utc::now().timestamp()
        )
        .is_ok());
    }

    #[test]
    fn simultaneous_launches_share_identity_and_keep_each_others_changes() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(6);
        let ids = std::thread::scope(|scope| {
            let mut handles = vec![];
            for i in 0..6 {
                let path = dir.path().to_owned();
                let barrier = &barrier;
                handles.push(scope.spawn(move || {
                    let vault =
                        DeviceVault::open_client(path, "prism-rover", "PrismRover").unwrap();
                    barrier.wait();
                    let identity = vault.identity_summary().unwrap();
                    vault.secret_set(&i.to_string(), "ok").unwrap();
                    (identity.ed25519_pubkey, identity.dtls_fingerprint)
                }));
            }
            handles
                .into_iter()
                .map(|h| h.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(ids.iter().all(|id| id == &ids[0]));
        let vault = DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover")
            .unwrap();
        for i in 0..6 {
            assert_eq!(
                vault.secret_get(&i.to_string()).unwrap().as_deref(),
                Some("ok")
            );
        }
    }
}
