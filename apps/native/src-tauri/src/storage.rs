use crate::tls_pin::{format_cert_fingerprint, normalize_fingerprint};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use ed25519_dalek::{Signer, SigningKey};
use rand::rngs::OsRng;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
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

/// NativeVault manages persistent device cryptographic material, pinned host SHA-256
/// fingerprints, and auth secrets in 0600 OS-scoped app data storage (never browser IndexedDB).
pub struct NativeVault {
    dir: PathBuf,
}

impl NativeVault {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("create vault dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("protect vault dir: {e}"))?;
        }
        // Load keys on first use. A damaged identity must neither disable local
        // development nor be silently replaced with an unpaired identity.
        Ok(Self { dir })
    }

    // Each operating-system handle holds the lock until dropped. This covers
    // concurrent launches as well as calls within a single application.
    fn lock(&self) -> Result<fs::File, String> {
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.dir.join(".vault.lock"))
            .map_err(|e| format!("open vault lock: {e}"))?;
        // std::fs::File::lock returns Unsupported on Android. Keep the
        // same exclusive, descriptor-scoped lock there via the native syscall.
        #[cfg(target_os = "android")]
        rustix::fs::flock(&lock, rustix::fs::FlockOperation::LockExclusive)
            .map_err(|e| format!("lock vault: {e}"))?;
        #[cfg(not(target_os = "android"))]
        lock.lock().map_err(|e| format!("lock vault: {e}"))?;
        Ok(lock)
    }

    #[cfg(desktop)]
    pub fn default_dir() -> Option<PathBuf> {
        directories::ProjectDirs::from("com", "crackrammer", env!("PRODUCT_NAME"))
            .map(|proj| proj.data_local_dir().to_path_buf())
    }

    fn ed25519_path(&self) -> PathBuf {
        self.dir.join("device_ed25519.key")
    }
    fn dtls_cert_path(&self) -> PathBuf {
        self.dir.join("dtls_cert.pem")
    }
    fn dtls_key_path(&self) -> PathBuf {
        self.dir.join("dtls_key.pem")
    }
    fn dtls_meta_path(&self) -> PathBuf {
        self.dir.join("dtls_meta.json")
    }
    fn secrets_path(&self) -> PathBuf {
        self.dir.join("secrets.json")
    }
    fn pins_path(&self) -> PathBuf {
        self.dir.join("pinned_hosts.json")
    }

    fn write_secure_file(path: &Path, content: &[u8]) -> Result<(), String> {
        crate::atomic_file::replace(path, content)
            .map_err(|e| format!("save {}: {e}", path.display()))
    }

    pub fn load_or_create_signing_key(&self) -> Result<SigningKey, String> {
        let _g = self.lock()?;
        match fs::read_to_string(self.ed25519_path()) {
            Ok(raw) => {
                let bytes: [u8; 32] = URL_SAFE_NO_PAD
                    .decode(raw.trim())
                    .ok()
                    .and_then(|v| v.try_into().ok())
                    .ok_or(
                        "Invalid device identity. Restore the original device key from backup.",
                    )?;
                return Ok(SigningKey::from_bytes(&bytes));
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
                if self.dtls_key_path().exists() || self.dtls_cert_path().exists() {
                    return Err(incomplete.into());
                }
            }
            Err(e) => return Err(format!("read device certificate: {e}")),
        }
        self.rotate_cert_locked()
    }

    pub fn rotate_dtls_cert(&self) -> Result<DeviceIdentitySummary, String> {
        // Check the stable identity first so a failed recovery never also
        // changes the fingerprint registered by existing paired devices.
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
        let mut params =
            CertificateParams::new(vec![concat!(env!("PRODUCT_ID"), "-client").to_string()])
                .map_err(|e| format!("cert params: {e}"))?;
        let mut dn = DistinguishedName::new();
        dn.push(
            DnType::CommonName,
            concat!(env!("PRODUCT_NAME"), " Native Client"),
        );
        dn.push(DnType::OrganizationName, env!("PRODUCT_NAME"));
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

    /// Produces canonical Ed25519 headers matching Go `coord.SignDeviceRequest`:
    /// `UPPER(METHOD)\nPATH\nUNIX_TS\nHEX_LOWER(SHA256(BODY))`
    pub fn sign_coord_headers(
        &self,
        device_id: &str,
        method: &str,
        path: &str,
        body: &[u8],
    ) -> Result<(String, String, String), String> {
        let key = self.load_or_create_signing_key()?;
        let ts = Utc::now().timestamp().to_string();
        let body_hash = hex::encode(Sha256::digest(body));
        let payload = format!(
            "{}\n{}\n{}\n{}",
            method.to_ascii_uppercase(),
            path,
            ts,
            body_hash
        );
        let sig = key.sign(payload.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
        Ok((device_id.to_string(), ts, sig_b64))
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
    use ed25519_dalek::{Signature, Verifier};

    #[test]
    fn malformed_device_identity_is_preserved_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("device_ed25519.key");
        fs::write(&path, b"truncated").unwrap();
        let vault = NativeVault::open(dir.path().to_owned()).unwrap();
        assert!(vault.identity_summary().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"truncated");
        vault.secret_set("test", "local").unwrap();
        assert_eq!(vault.secret_get("test").unwrap().as_deref(), Some("local"));
    }

    #[test]
    fn incomplete_certificate_metadata_requires_explicit_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let vault = NativeVault::open(dir.path().to_owned()).unwrap();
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
    fn simultaneous_launches_share_identity_and_keep_each_others_changes() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(6);
        let ids = std::thread::scope(|scope| {
            let mut handles = vec![];
            for i in 0..6 {
                let path = dir.path().to_owned();
                let barrier = &barrier;
                handles.push(scope.spawn(move || {
                    let vault = NativeVault::open(path).unwrap();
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
        let vault = NativeVault::open(dir.path().to_owned()).unwrap();
        for i in 0..6 {
            assert_eq!(
                vault.secret_get(&i.to_string()).unwrap().as_deref(),
                Some("ok")
            );
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(vault.secrets_path())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn vault_persists_ed25519_rotates_ecdsa_and_signs_requests() {
        let dir = std::env::temp_dir().join(format!("prism-vault-test-{}", rand::random::<u64>()));
        let v1 = NativeVault::open(dir.clone()).unwrap();
        let id1 = v1.identity_summary().unwrap();
        assert!(id1.dtls_fingerprint.starts_with("sha-256 "));
        assert!(!id1.needs_rotation);

        // Reload keeps identical Ed25519 and DTLS fingerprint.
        let v2 = NativeVault::open(dir.clone()).unwrap();
        let id2 = v2.identity_summary().unwrap();
        assert_eq!(id1.ed25519_pubkey, id2.ed25519_pubkey);
        assert_eq!(id1.dtls_fingerprint, id2.dtls_fingerprint);

        // Rotate cert keeps Ed25519 identical but changes DTLS fingerprint.
        let id3 = v2.rotate_dtls_cert().unwrap();
        assert_eq!(id1.ed25519_pubkey, id3.ed25519_pubkey);
        assert_ne!(id1.dtls_fingerprint, id3.dtls_fingerprint);

        // Secrets & pinned host fingerprints roundtrip cleanly.
        v2.secret_set("citadel_token", "cit_at_demo").unwrap();
        assert_eq!(
            v2.secret_get("citadel_token").unwrap().as_deref(),
            Some("cit_at_demo")
        );
        v2.secret_delete("citadel_token").unwrap();
        assert_eq!(v2.secret_get("citadel_token").unwrap(), None);

        let pinned = v2.pin_host("mac-studio", &id3.dtls_fingerprint).unwrap();
        assert_eq!(pinned, id3.dtls_fingerprint);
        assert_eq!(
            v2.list_pinned_hosts().unwrap().get("mac-studio"),
            Some(&pinned)
        );

        // Verify Ed25519 coord signature matches canonical format.
        let body = br#"{"event_type":"approval_waiting"}"#;
        let (dev_id, ts, sig_b64) = v2
            .sign_coord_headers("dev_123", "POST", "/api/v1/notify/blind", body)
            .unwrap();
        assert_eq!(dev_id, "dev_123");
        let sig_bytes = URL_SAFE_NO_PAD.decode(sig_b64).unwrap();
        let sig = Signature::from_slice(&sig_bytes).unwrap();
        let key = v2.load_or_create_signing_key().unwrap();
        let canonical = format!(
            "POST\n/api/v1/notify/blind\n{}\n{}",
            ts,
            hex::encode(Sha256::digest(body))
        );
        assert!(key
            .verifying_key()
            .verify(canonical.as_bytes(), &sig)
            .is_ok());

        let _ = fs::remove_dir_all(&dir);
    }
}

impl NativeVault {
    pub fn rtc_certificate(
        &self,
    ) -> Result<webrtc::peer_connection::certificate::RTCCertificate, String> {
        use webrtc::peer_connection::certificate::RTCCertificate;
        let _g = self.lock()?;
        let meta = self.ensure_dtls_cert_locked()?;
        let expiry = base64::engine::general_purpose::STANDARD
            .encode(meta.expires_at.timestamp().to_le_bytes());
        let key = fs::read_to_string(self.dtls_key_path())
            .map_err(|e| e.to_string())?
            .replace("PRIVATE KEY", "PRIVATE_KEY");
        let cert = fs::read_to_string(self.dtls_cert_path()).map_err(|e| e.to_string())?;
        RTCCertificate::from_pem(&format!(
            "-----BEGIN EXPIRES-----\n{expiry}\n-----END EXPIRES-----\n\n{key}\n{cert}"
        ))
        .map_err(|e| e.to_string())
    }
}

#[test]
fn rtc_uses_registered_certificate() {
    let path = std::env::temp_dir().join(format!("prism-rtc-{}", rand::random::<u64>()));
    let vault = NativeVault::open(path.clone()).unwrap();
    let fp = vault.rtc_certificate().unwrap().get_fingerprints()[0]
        .value
        .clone();
    assert!(crate::tls_pin::verify_fingerprint(
        &vault.identity_summary().unwrap().dtls_fingerprint,
        &fp
    ));
    fs::remove_dir_all(path).unwrap();
}
