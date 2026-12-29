//! Persistent OS-scoped device cryptographic vault (`0600` files, OS flock).
//!
//! Shared by both `proverd` hosts (which can seamlessly adopt existing Go
//! `device_ed25519.key` + `dtls_cert.pem`/`dtls_key.pem`) and four-platform
//! Tauri native clients (`DeviceVault::open_client`).

mod pins;
#[cfg(any(test, target_os = "windows", target_os = "macos"))]
mod native;

use crate::atomic;
use crate::ed25519_auth::sign_device_request;
use crate::tls_pin::{build_server_tls_config, format_cert_fingerprint, normalize_fingerprint};
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine;
use chrono::{DateTime, Duration, Utc};
use ed25519_dalek::SigningKey;
use rand::rngs::OsRng;
use rand::RngCore;
use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, PKCS_ECDSA_P256_SHA256};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum VaultSecurityBackend {
    #[serde(rename = "keychain")]
    Keychain,
    #[serde(rename = "dpapi")]
    Dpapi,
    #[serde(rename = "secret-service")]
    SecretService,
    #[serde(rename = "android-keystore")]
    AndroidKeystore,
    #[serde(rename = "file-fallback")]
    FileFallback,
    #[serde(rename = "session-only")]
    SessionOnly,
}

impl VaultSecurityBackend {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Keychain => "keychain",
            Self::Dpapi => "dpapi",
            Self::SecretService => "secret-service",
            Self::AndroidKeystore => "android-keystore",
            Self::SessionOnly => "session-only",
            Self::FileFallback => "file-fallback",
        }
    }

    pub fn from_str_lossy(s: &str) -> Self {
        match s {
            "keychain" => Self::Keychain,
            "dpapi" => Self::Dpapi,
            "secret-service" => Self::SecretService,
            "android-keystore" => Self::AndroidKeystore,
            "file-fallback" => Self::FileFallback,
            _ => Self::SessionOnly,
        }
    }

    pub fn is_os_protected(&self) -> bool {
        !matches!(self, Self::FileFallback | Self::SessionOnly)
    }
}

type ExternalKek = ([u8; 32], VaultSecurityBackend);
type ExternalKekSlot = Arc<RwLock<Option<ExternalKek>>>;

static PROCESS_EXTERNAL_KEK: RwLock<Option<ExternalKek>> = RwLock::new(None);

/// Registers a process-wide hardware/OS-backed Master KEK (used by Android
/// `AndroidKeyStore` JNI bootstrap before the Tauri WebView loads).
pub fn set_process_external_kek(key: [u8; 32], backend: VaultSecurityBackend) {
    if let Ok(mut guard) = PROCESS_EXTERNAL_KEK.write() {
        *guard = Some((key, backend));
    }
}

/// Inspects the active or configured vault encryption backend for diagnostics (`agent.probeDoctor`).
pub fn detect_vault_backend(dir: &Path) -> VaultSecurityBackend {
    let enc_path = dir.join("secrets.enc.json");
    match atomic::read_private(&enc_path, RECORD_LIMIT) {
        Ok(raw) => {
            return serde_json::from_str::<EncryptedSecretsEnvelope>(&raw)
                .map(|env| VaultSecurityBackend::from_str_lossy(&env.backend))
                .unwrap_or(VaultSecurityBackend::SessionOnly);
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return VaultSecurityBackend::SessionOnly,
    }
    if let Ok(guard) = PROCESS_EXTERNAL_KEK.read() {
        if let Some((_, backend)) = *guard {
            return backend;
        }
    }
    if std::env::var("PRISM_ROVER_VAULT_BACKEND")
        .ok()
        .as_deref()
        == Some("file-fallback")
    {
        return VaultSecurityBackend::FileFallback;
    }
    #[cfg(target_os = "macos")]
    { VaultSecurityBackend::Keychain }
    #[cfg(target_os = "windows")]
    { VaultSecurityBackend::Dpapi }
    #[cfg(target_os = "linux")]
    if linux_secret_tool().is_some() {
        return VaultSecurityBackend::SecretService;
    }
    #[cfg(not(any(target_os="windows",target_os="macos")))]
    VaultSecurityBackend::SessionOnly
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedSecretsEnvelope {
    version: u32,
    backend: String,
    nonce: String,
    ciphertext: String,
}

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
/// pinned peer fingerprints, and AES-256-GCM envelope-encrypted secrets backed
/// by platform OS key stores (Keychain / DPAPI / Secret Service / Android Keystore)
/// with cross-process locking.
#[derive(Debug, Clone)]
pub struct DeviceVault {
    dir: PathBuf,
    product_id: String,
    product_name: String,
    common_name: String,
    strict_meta: bool,
    external_kek: ExternalKekSlot,
    session: Arc<RwLock<HashMap<String, String>>>,
    active_backend: Arc<RwLock<Option<VaultSecurityBackend>>>,
}

const RECORD_LIMIT: u64 = 16 * 1024 * 1024;
const KEY_LIMIT: u64 = 64 * 1024;

fn has_record(path: impl AsRef<Path>) -> Result<bool, String> {
    atomic::private_entry_exists(path.as_ref()).map_err(|e| format!("check private vault entry: {e}"))
}

const NO_KEYRING: &str = "OS credential store unavailable";

impl DeviceVault {
    pub fn allow_file_storage(&self) -> Result<(), String> {
        let _lock = self.lock()?;
        if has_record(self.secrets_enc_path())? {
            return Err("existing vault cannot be downgraded".into());
        }
        let mut session = self.session.write().map_err(|_| "session lock")?;
        let mut map = if has_record(self.secrets_path())? {
            self.read_map(&self.secrets_path())?
        } else {
            HashMap::new()
        };
        map.extend(session.clone());
        let (key, backend) = self.load_or_create_file_kek_locked()?;
        self.persist_envelope(&map, key, backend)?;
        session.clear();
        Ok(())
    }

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
        atomic::prepare_private_dir(&dir).map_err(|e| format!("prepare vault directory: {e}"))?;
        Ok(Self {
            dir,
            product_id,
            product_name,
            common_name,
            strict_meta,
            external_kek: Arc::new(RwLock::new(None)),
            session: Default::default(),
            active_backend: Arc::new(RwLock::new(None)),
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Injects an instance-scoped Master KEK (primarily for Android Keystore or unit tests).
    pub fn set_external_kek(&self, key: [u8; 32], backend: VaultSecurityBackend) {
        if let Ok(mut g) = self.external_kek.write() {
            *g = Some((key, backend));
        }
        if matches!(has_record(self.secrets_enc_path()), Ok(false)) {
            if let Ok(mut b) = self.active_backend.write() {
                *b = Some(backend);
            }
        }
    }

    /// Returns the vault's currently active encryption backend.
    pub fn security_backend(&self) -> VaultSecurityBackend {
        if let Ok(g) = self.active_backend.read() {
            if let Some(b) = *g {
                return b;
            }
        }
        if !matches!(has_record(self.secrets_enc_path()), Ok(false)) {
            return detect_vault_backend(&self.dir);
        }
        if let Ok(g) = self.external_kek.read() {
            if let Some((_, b)) = *g {
                return b;
            }
        }
        detect_vault_backend(&self.dir)
    }

    // Each operating-system handle holds the lock until dropped. Covers both
    // concurrent launches and concurrent calls within a single process.
    fn lock(&self) -> Result<fs::File, String> {
        atomic::check_private_dir(&self.dir).map_err(|e| format!("check vault directory: {e}"))?;
        let lock = atomic::open_private_lock(&self.dir.join(".vault.lock"))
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
    pub fn secrets_enc_path(&self) -> PathBuf {
        self.dir.join("secrets.enc.json")
    }
    pub fn file_kek_path(&self) -> PathBuf {
        self.dir.join("vault.kek")
    }
    pub fn pins_path(&self) -> PathBuf {
        self.dir.join("pinned_hosts.json")
    }

    fn write_secure_file(path: &Path, content: &[u8]) -> Result<(), String> {
        has_record(path)?;
        if content.len() as u64 > RECORD_LIMIT {
            return Err("Vault record exceeds 16 MiB.".into());
        }
        atomic::replace_private(path, content)
            .map_err(|e| format!("save {}: {e}", path.display()))
    }

    /// Loads or creates the persistent Ed25519 signing key.
    /// Reads both 32-byte Rust seed (base64url) and 64-byte Go private key (base64std)
    /// so upgrading Go `proverd` to Rust preserves the exact device Ed25519 identity.
    pub fn load_or_create_signing_key(&self) -> Result<SigningKey, String> {
        let _g = self.lock()?;
        match atomic::read_private(self.ed25519_path(), KEY_LIMIT) {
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
                    let seed: [u8; 32] = decoded.try_into().map_err(|_| {
                        "Invalid device identity. Restore the original device key from backup."
                            .to_string()
                    })?;
                    return Ok(SigningKey::from_bytes(&seed));
                }
                if decoded.len() == 64 {
                    // Go crypto/ed25519.PrivateKey layout is [32-byte seed || 32-byte pubkey].
                    let seed: [u8; 32] = decoded[..32].try_into().map_err(|_| {
                        "Invalid device identity. Restore the original device key from backup."
                            .to_string()
                    })?;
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
        match atomic::read_private(self.dtls_meta_path(), KEY_LIMIT) {
            Ok(raw) => {
                let meta: CertMetadata = serde_json::from_str(&raw).map_err(|_| incomplete)?;
                // A crash between separate PEM and metadata renames must
                // not make the host advertise a stale certificate pin.
                let cert_pem = atomic::read_private(self.dtls_cert_path(), KEY_LIMIT)
                    .map_err(|_| incomplete)?;
                let key_pem = atomic::read_private(self.dtls_key_path(), KEY_LIMIT)
                    .map_err(|_| incomplete)?;
                let cert = CertificateDer::from_pem_slice(cert_pem.as_bytes())
                    .map_err(|_| incomplete)?;
                if normalize_fingerprint(&meta.dtls_fingerprint) != format_cert_fingerprint(cert.as_ref())
                    || build_server_tls_config(&cert_pem, &key_pem).is_err()
                {
                    return Err(incomplete.into());
                }
                if Utc::now() < meta.expires_at {
                    return Ok(meta);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let has_cert = has_record(self.dtls_cert_path())?;
                let has_key = has_record(self.dtls_key_path())?;
                if has_cert && has_key && !self.strict_meta {
                    // Adopt existing Go proverd PEM pair while preserving exact SHA-256 fingerprint!
                    let cert_pem = atomic::read_private(self.dtls_cert_path(), KEY_LIMIT)
                        .map_err(|e| format!("read adopted cert: {e}"))?;
                    let key_pem = atomic::read_private(self.dtls_key_path(), KEY_LIMIT)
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
                if has_cert || has_key {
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
        // Reject unsafe entries before changing any member of the set.
        for path in [self.dtls_cert_path(), self.dtls_key_path(), self.dtls_meta_path()] {
            has_record(path)?;
        }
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
        let cert_pem = atomic::read_private(self.dtls_cert_path(), KEY_LIMIT)
            .map_err(|e| format!("read cert pem: {e}"))?;
        let key_pem =
            atomic::read_private(self.dtls_key_path(), KEY_LIMIT).map_err(|e| format!("read key pem: {e}"))?;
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
        if let Some(value) = self.session.read().map_err(|_| "session lock")?.get(key) {
            return Ok(Some(value.clone()));
        }
        let map = self.read_secrets_locked()?;
        Ok(map.get(key).cloned())
    }

    /// Use this for migrations and settings that publish a durable pointer.
    /// The session fallback cannot be used to replace the last persistent copy.
    pub fn secret_set_persistent(&self, key: &str, value: &str) -> Result<(), String> {
        let _g = self.lock()?;
        let mut map = self.read_secrets_locked()?;
        map.insert(key.to_owned(), value.to_owned());
        self.write_secrets_locked(&map)?;
        self.session.write().map_err(|_| "session lock")?.remove(key);
        Ok(())
    }

    pub fn secret_set(&self, key: &str, value: &str) -> Result<(), String> {
        let _g = self.lock()?;
        let mut map = self.read_secrets_locked()?;
        map.insert(key.to_string(), value.to_string());
        match self.write_secrets_locked(&map) {
            Err(e)
                if e == NO_KEYRING
                    && !has_record(self.secrets_enc_path())?
                    && !has_record(self.secrets_path())? =>
            {
                self.session
                    .write()
                    .map_err(|_| "session lock")?
                    .insert(key.into(), value.into());
                *self.active_backend.write().map_err(|_| "backend lock")? =
                    Some(VaultSecurityBackend::SessionOnly);
                Ok(())
            }
            result => {
                result?;
                self.session
                    .write()
                    .map_err(|_| "session lock")?
                    .remove(key);
                Ok(())
            }
        }
    }

    pub fn secret_delete(&self, key: &str) -> Result<(), String> {
        let _g = self.lock()?;
        let mut map = self.read_secrets_locked()?;
        if map.remove(key).is_some() {
            self.write_secrets_locked(&map)?;
        }
        self.session
            .write()
            .map_err(|_| "session lock")?
            .remove(key);
        Ok(())
    }

    fn secrets_aad(&self) -> String {
        format!("prism-rover:vault:v2:{}", self.product_id)
    }

    fn read_secrets_locked(&self) -> Result<HashMap<String, String>, String> {
        let enc_path = self.secrets_enc_path();
        if has_record(&enc_path)? {
            let raw = atomic::read_private(&enc_path, RECORD_LIMIT)
                .map_err(|e| format!("read {}: {e}", enc_path.display()))?;
            let env: EncryptedSecretsEnvelope = serde_json::from_str(&raw)
                .map_err(|_| "Invalid vault envelope.")?;
            if env.version != 2 {
                return Err(format!("unsupported vault envelope version: {}", env.version));
            }
            if env.backend == "file-fallback" && !has_record(self.file_kek_path())? {
                return Err("existing vault key missing".into());
            }
            let prefer_file_kek = env.backend == VaultSecurityBackend::FileFallback.as_str();
            let (kek, backend) = self.resolve_kek_locked(prefer_file_kek)?;
            if backend.as_str() != env.backend {
                return Err("configured vault backend unavailable".into());
            }
            let plaintext = decrypt_secrets_envelope(&kek, &self.secrets_aad(), &env)?;
            if let Ok(mut b) = self.active_backend.write() {
                *b = Some(backend);
            }
            let map: HashMap<String, String> = serde_json::from_slice(&plaintext)
                .map_err(|_| "Invalid private records.")?;
            self.finish_legacy_migration(&map)?;
            return Ok(map);
        }

        // Transparently migrate legacy plaintext `secrets.json` -> v2 AES-256-GCM envelope.
        let legacy = self.secrets_path();
        if has_record(&legacy)? {
            let map = self.read_map(&legacy)?;
            self.write_secrets_locked(&map)?;
            return Ok(map);
        }

        Ok(HashMap::new())
    }

    fn write_secrets_locked(&self, map: &HashMap<String, String>) -> Result<(), String> {
        let prefer_file_kek = if has_record(self.secrets_enc_path())? {
            let raw = atomic::read_private(self.secrets_enc_path(), RECORD_LIMIT)
                .map_err(|_| "Cannot read the existing vault.")?;
            let envelope: EncryptedSecretsEnvelope = serde_json::from_str(&raw)
                .map_err(|_| "Invalid vault envelope.")?;
            envelope.backend == VaultSecurityBackend::FileFallback.as_str()
        } else {
            false
        };
        let (kek, backend) = self.resolve_kek_locked(prefer_file_kek)?;
        self.persist_envelope(map, kek, backend)
    }

    fn persist_envelope(
        &self,
        map: &HashMap<String, String>,
        kek: [u8; 32],
        backend: VaultSecurityBackend,
    ) -> Result<(), String> {
        if backend == VaultSecurityBackend::SessionOnly {
            return Err(NO_KEYRING.into());
        }
        let plaintext = serde_json::to_vec(map).map_err(|_| "Invalid vault data.")?;
        if plaintext.len() as u64 > RECORD_LIMIT {
            return Err("Vault record exceeds 16 MiB.".into());
        }
        let env = encrypt_secrets_envelope(&kek, backend, &self.secrets_aad(), &plaintext)?;
        let encoded = serde_json::to_vec_pretty(&env).map_err(|e| e.to_string())?;
        Self::write_secure_file(&self.secrets_enc_path(), &encoded)?;
        if let Ok(mut b) = self.active_backend.write() {
            *b = Some(backend);
        }
        self.finish_legacy_migration(map)
    }

    fn finish_legacy_migration(&self, saved: &HashMap<String, String>) -> Result<(), String> {
        let legacy = self.secrets_path();
        if !has_record(&legacy)? {
            return Ok(());
        }
        let records = self.read_map(&legacy)?;
        if records.iter().any(|(k, v)| saved.get(k) != Some(v)) {
            return Err("Legacy credentials differ from the encrypted vault. Both files have been preserved for recovery.".into());
        }
        // Never truncate a path during cleanup. Unlink only the redundant
        // entry. Overwriting in place cannot guarantee secure erasure on SSDs.
        fs::remove_file(legacy).map_err(|_| "Credentials saved, but the legacy file could not be removed.".into())
    }

    fn resolve_kek_locked(
        &self,
        prefer_file_kek: bool,
    ) -> Result<([u8; 32], VaultSecurityBackend), String> {
        // A previously consented file-backed vault must remain readable
        // after a hardware key becomes available. Never rotate a missing key.
        if prefer_file_kek {
            let bytes = atomic::read_private(self.file_kek_path(), KEY_LIMIT)
                .ok().and_then(|s|decode_kek_b64(s.trim()))
                .ok_or_else(|| "existing vault key unavailable".to_string())?;
            return Ok((bytes,VaultSecurityBackend::FileFallback));
        }
        if let Ok(g) = self.external_kek.read() {
            if let Some((k, b)) = *g {
                return Ok((k, b));
            }
        }
        if let Ok(g) = PROCESS_EXTERNAL_KEK.read() {
            if let Some((k, b)) = *g {
                return Ok((k, b));
            }
        }
        let create = !has_record(self.secrets_enc_path())?;
        if create && (cfg!(test)
            || std::env::var("PRISM_ROVER_VAULT_BACKEND").ok().as_deref()==Some("file-fallback"))
        {
            return self.load_or_create_file_kek_locked();
        }

        if cfg!(test) {
            return Err(NO_KEYRING.into());
        }
        let service = format!("com.crackrammer.{}.vault", self.product_id);
        let account = vault_scope_account(&self.dir);

        #[cfg(target_os = "macos")]
        if let Some(kek) =
            native::keychain(&service, &account, create)
        {
            return Ok((kek, VaultSecurityBackend::Keychain));
        }

        #[cfg(target_os = "windows")]
        if let Some(kek) = native::dpapi(&self.dir.join("vault.kek.dpapi"), create) {
            return Ok((kek, VaultSecurityBackend::Dpapi));
        }

        #[cfg(target_os = "linux")]
        if let Some(tool) = linux_secret_tool() {
            if let Some(kek) = linux_secret_service_load_or_create(
                &tool,
                &service,
                &account,
                create,
            ) {
                return Ok((kek, VaultSecurityBackend::SecretService));
            }
        }

        let _ = (&service, &account);
        Err(NO_KEYRING.into())
    }

    fn load_or_create_file_kek_locked(&self) -> Result<([u8; 32], VaultSecurityBackend), String> {
        let path = self.file_kek_path();
        match atomic::read_private(&path, KEY_LIMIT) {
            Ok(raw) => {
                let bytes = decode_kek_b64(raw.trim())
                    .ok_or_else(|| format!("invalid vault KEK in {}", path.display()))?;
                Ok((bytes, VaultSecurityBackend::FileFallback))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut kek = [0u8; 32];
                OsRng.fill_bytes(&mut kek);
                let encoded = URL_SAFE_NO_PAD.encode(kek);
                Self::write_secure_file(&path, format!("{encoded}\n").as_bytes())?;
                Ok((kek, VaultSecurityBackend::FileFallback))
            }
            Err(e) => Err(format!("read vault KEK: {e}")),
        }
    }

    fn read_map(&self, path: &Path) -> Result<HashMap<String, String>, String> {
        match atomic::read_private(path, RECORD_LIMIT) {
            Ok(raw) => {
                serde_json::from_str(&raw).map_err(|_| "Invalid private records.".to_string())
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

fn encrypt_secrets_envelope(
    kek: &[u8; 32],
    backend: VaultSecurityBackend,
    aad: &str,
    plaintext: &[u8],
) -> Result<EncryptedSecretsEnvelope, String> {
    let unbound = UnboundKey::new(&AES_256_GCM, kek)
        .map_err(|_| "failed to initialize AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut buf = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::from(aad.as_bytes()), &mut buf)
        .map_err(|_| "failed to encrypt vault secrets".to_string())?;
    Ok(EncryptedSecretsEnvelope {
        version: 2,
        backend: backend.as_str().to_string(),
        nonce: STANDARD.encode(nonce_bytes),
        ciphertext: STANDARD.encode(buf),
    })
}

fn decrypt_secrets_envelope(
    kek: &[u8; 32],
    aad: &str,
    env: &EncryptedSecretsEnvelope,
) -> Result<Vec<u8>, String> {
    let nonce_raw = STANDARD
        .decode(env.nonce.trim())
        .map_err(|_| "corrupted vault nonce".to_string())?;
    let nonce_arr: [u8; 12] = nonce_raw
        .try_into()
        .map_err(|_| "invalid vault nonce length".to_string())?;
    let mut buf = STANDARD
        .decode(env.ciphertext.trim())
        .map_err(|_| "corrupted vault ciphertext".to_string())?;
    let unbound = UnboundKey::new(&AES_256_GCM, kek)
        .map_err(|_| "failed to initialize AES-256-GCM key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let plain = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce_arr),
            Aad::from(aad.as_bytes()),
            &mut buf,
        )
        .map_err(|_| "vault decryption failed (wrong key or tampered ciphertext)".to_string())?;
    Ok(plain.to_vec())
}

fn decode_kek_b64(raw: &str) -> Option<[u8; 32]> {
    let decoded = URL_SAFE_NO_PAD
        .decode(raw)
        .or_else(|_| STANDARD_NO_PAD.decode(raw))
        .or_else(|_| STANDARD.decode(raw))
        .ok()?;
    decoded.try_into().ok()
}

fn vault_scope_account(dir: &Path) -> String {
    let canonical = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    hex::encode(&digest[..8])
}

#[cfg(target_os = "linux")]
fn linux_secret_tool() -> Option<PathBuf> {
    let has_bus = std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some_and(|v| !v.is_empty());
    let has_gui = std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    if !has_bus || !has_gui {
        return None;
    }
    // Ignore project shims, relative entries and user-writable bins. Resolve
    // the same system helper once for both lookup and store.
    let paths = std::env::var_os("PATH")?;
    let trusted = ["/usr/bin", "/bin", "/run/current-system/sw/bin"];
    std::env::split_paths(&paths).find_map(|dir| {
        if !trusted.iter().any(|d| dir == Path::new(d)) {
            return None;
        }
        let tool = dir.join("secret-tool").canonicalize().ok()?;
        use std::os::unix::fs::MetadataExt;
        let meta = tool.metadata().ok()?;
        (meta.is_file() && meta.uid()==0 && meta.mode() & 0o022 == 0 &&
            meta.mode() & 0o111 != 0).then_some(tool)
    })
}

#[cfg(target_os = "linux")]
fn run_with_timeout(
    mut cmd: std::process::Command,
    stdin_payload: Option<&[u8]>,
    timeout: std::time::Duration,
) -> Option<std::process::Output> {
    use std::io::Write;
    use std::process::Stdio;
    cmd.stdin(if stdin_payload.is_some() {
        Stdio::piped()
    } else {
        Stdio::null()
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());
    let mut child = cmd.spawn().ok()?;
    if let Some(data) = stdin_payload {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(data);
        }
    }
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return child.wait_with_output().ok(),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            },
        }
    }
}

#[cfg(target_os = "linux")]
fn linux_secret_service_load_or_create(
    tool: &Path,
    service: &str,
    account: &str,
    create: bool,
) -> Option<[u8; 32]> {
    let mut lookup = std::process::Command::new(tool);
    lookup.args(["lookup", "service", service, "account", account]);
    let out=run_with_timeout(lookup, None, std::time::Duration::from_secs(2))?;
    if out.status.success() {
        return decode_kek_b64(std::str::from_utf8(&out.stdout).ok()?.trim());
    }
    // Only a definite miss may create an item. A locked service, timeout
    // or malformed existing value must not overwrite a persistent secret.
    if !create || out.status.code()!=Some(1) || !out.stderr.is_empty() {
        return None;
    }
    let mut kek = [0u8; 32];
    OsRng.fill_bytes(&mut kek);
    let b64 = URL_SAFE_NO_PAD.encode(kek);
    let mut store = std::process::Command::new(tool);
    store.args([
        "store",
        "--label=PrismRover Vault KEK",
        "service",
        service,
        "account",
        account,
    ]);
    let out = run_with_timeout(
        store,
        Some(b64.as_bytes()),
        std::time::Duration::from_secs(2),
    )?;
    if out.status.success() {
        Some(kek)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ed25519_auth::verify_device_signature;

    #[test]
    fn saved_pin_cannot_be_overwritten_by_reconnect_or_an_alias() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        let old = vault.pin_host("https://HOST.test:443/", &"AB".repeat(32)).unwrap();
        assert_eq!(vault.pin_host("wss://host.test/ws", &"ab".repeat(32)).unwrap(), old);
        assert!(vault.pin_host("wss://host.test/ws", &"12".repeat(32)).is_err());
        assert_eq!(vault.list_pinned_hosts().unwrap().len(), 1);
    }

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

    #[test]
    fn v2_envelope_encryption_hides_plaintext_and_rejects_tampering() {
        let dir = tempfile::tempdir().unwrap();
        let vault =
            DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        vault
            .secret_set("citadel_token", "super-secret-value-991")
            .unwrap();
        assert!(!vault.secrets_path().exists());
        assert!(vault.secrets_enc_path().is_file());
        let on_disk = fs::read_to_string(vault.secrets_enc_path()).unwrap();
        assert!(!on_disk.contains("super-secret-value-991"));
        assert!(on_disk.contains("\"version\": 2"));
        assert_eq!(
            vault.secret_get("citadel_token").unwrap().as_deref(),
            Some("super-secret-value-991")
        );

        // Tampering with ciphertext must fail authenticated decryption.
        let mut parsed: serde_json::Value = serde_json::from_str(&on_disk).unwrap();
        let mut ct = STANDARD
            .decode(parsed["ciphertext"].as_str().unwrap())
            .unwrap();
        ct[0] ^= 0xff;
        parsed["ciphertext"] = serde_json::json!(STANDARD.encode(ct));
        fs::write(
            vault.secrets_enc_path(),
            serde_json::to_vec_pretty(&parsed).unwrap(),
        )
        .unwrap();
        assert!(vault.secret_get("citadel_token").is_err());
    }

    #[test]
    fn legacy_plaintext_secrets_auto_migrate_to_encrypted_envelope() {
        let dir = tempfile::tempdir().unwrap();
        let legacy_path = dir.path().join("secrets.json");
        fs::write(&legacy_path, r#"{"host_a":"legacy-token-123"}"#).unwrap();

        let vault =
            DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        assert_eq!(
            vault.secret_get("host_a").unwrap().as_deref(),
            Some("legacy-token-123")
        );
        assert!(
            !legacy_path.exists(),
            "legacy plaintext secrets.json must be removed after migration"
        );
        assert!(vault.secrets_enc_path().is_file());
        let enc_raw = fs::read_to_string(vault.secrets_enc_path()).unwrap();
        assert!(!enc_raw.contains("legacy-token-123"));
    }

    #[test]
    fn explicit_file_storage_remains_readable_after_android_keystore_recovers() {
        let dir = tempfile::tempdir().unwrap();
        let open = || DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        let vault = open();
        vault.allow_file_storage().unwrap();
        vault.secret_set_persistent("k","old").unwrap();
        let reopened = open();
        reopened.set_external_kek([0x43;32], VaultSecurityBackend::AndroidKeystore);
        assert_eq!(reopened.security_backend(), VaultSecurityBackend::FileFallback);
        assert_eq!(reopened.secret_get("k").unwrap().as_deref(),Some("old"));
        reopened.secret_set_persistent("k","updated").unwrap();
        assert_eq!(open().secret_get("k").unwrap().as_deref(),Some("updated"));
        fs::remove_file(vault.file_kek_path()).unwrap();
        assert!(reopened.secret_set("k","do not write").is_err());
        assert!(!vault.file_kek_path().exists());
    }

    #[test]
    fn unavailable_android_storage_never_replaces_a_vault() {
        let dir = tempfile::tempdir().unwrap();
        let open = || DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        let vault = open();
        vault.set_external_kek([0x44;32], VaultSecurityBackend::AndroidKeystore);
        vault.secret_set_persistent("k","original").unwrap();
        let original=fs::read(vault.secrets_enc_path()).unwrap();
        let lost = open();
        assert!(lost.secret_set("k","retry").is_err());
        assert!(!lost.file_kek_path().exists());
        assert!(lost.allow_file_storage().is_err());
        assert_eq!(fs::read(lost.secrets_enc_path()).unwrap(),original);
    }

    #[test]
    fn external_android_keystore_kek_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let vault =
            DeviceVault::open_client(dir.path().to_owned(), "prism-rover", "PrismRover").unwrap();
        let key = [0x42u8; 32];
        vault.set_external_kek(key, VaultSecurityBackend::AndroidKeystore);
        assert_eq!(
            vault.security_backend(),
            VaultSecurityBackend::AndroidKeystore
        );
        vault.secret_set("k", "android-secret").unwrap();
        assert!(!vault.file_kek_path().exists());
        let raw = fs::read_to_string(vault.secrets_enc_path()).unwrap();
        assert!(raw.contains("\"backend\": \"android-keystore\""));
        assert!(!raw.contains("android-secret"));
        assert_eq!(
            vault.secret_get("k").unwrap().as_deref(),
            Some("android-secret")
        );
    }
}

#[cfg(test)]
mod credential_entry_tests {
    use super::*;

    #[test]
    fn certificate_inventory_must_match_the_served_identity() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DeviceVault::open_host(dir.path().join("host"), "test").unwrap();
        let other = DeviceVault::open_host(dir.path().join("other"), "test").unwrap();
        vault.identity_summary().unwrap();
        other.identity_summary().unwrap();
        fs::copy(other.dtls_cert_path(), vault.dtls_cert_path()).unwrap();
        fs::copy(other.dtls_key_path(), vault.dtls_key_path()).unwrap();
        assert!(vault.identity_summary().is_err());
        assert!(vault.cert_and_key_pem().is_err());
        assert!(vault.rotate_dtls_cert().is_ok());
    }

    #[test]
    fn divergent_legacy_records_survive_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DeviceVault::open_host(dir.path().to_owned(), "test").unwrap();
        vault.secret_set("fixture", "one").unwrap();
        let old = br#"{"unmigrated":"another"}"#;
        fs::write(vault.secrets_path(), old).unwrap();
        assert!(vault.secret_get("fixture").is_err());
        assert_eq!(fs::read(vault.secrets_path()).unwrap(), old);
        fs::write(vault.secrets_path(), br#"{"fixture":"one"}"#).unwrap();
        assert_eq!(vault.secret_get("fixture").unwrap().as_deref(), Some("one"));
        assert!(!vault.secrets_path().exists());
    }

    #[test]
    fn directory_in_place_of_an_envelope_is_not_a_new_vault() {
        let dir = tempfile::tempdir().unwrap();
        let vault = DeviceVault::open_host(dir.path().to_owned(), "test").unwrap();
        fs::create_dir(vault.secrets_enc_path()).unwrap();
        assert!(vault.secret_get("example").is_err());
        assert!(!vault.file_kek_path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn directory_override_cannot_chmod_a_link_target() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let other = dir.path().join("other");
        fs::create_dir(&other).unwrap();
        fs::set_permissions(&other, fs::Permissions::from_mode(0o750)).unwrap();
        let link = dir.path().join("config");
        symlink(&other, &link).unwrap();
        assert!(DeviceVault::open_host(link, "test").is_err());
        assert_eq!(fs::metadata(&other).unwrap().permissions().mode() & 0o777, 0o750);
    }

    #[cfg(unix)]
    #[test]
    fn legacy_cleanup_cannot_mutate_another_file() {
        for hard_link in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let vault = DeviceVault::open_host(dir.path().join("vault"), "test").unwrap();
            vault.secret_set("fixture", "one").unwrap();
            let other = dir.path().join("other");
            fs::write(&other, b"keep this file").unwrap();
            if hard_link {
                fs::hard_link(&other, vault.secrets_path()).unwrap();
            } else {
                std::os::unix::fs::symlink(&other, vault.secrets_path()).unwrap();
            }
            let result = vault.secret_get("fixture");
            assert_eq!(fs::read(&other).unwrap(), b"keep this file");
            assert!(result.is_err());
            assert!(vault.secrets_path().symlink_metadata().is_ok());
        }
    }

    #[cfg(unix)]
    #[test]
    fn damaged_links_cannot_be_silently_replaced() {
        for target in ["device_ed25519.key", "secrets.enc.json", "dtls_cert.pem", ".vault.lock"] {
            let dir = tempfile::tempdir().unwrap();
            let vault = DeviceVault::open_host(dir.path().to_owned(), "test").unwrap();
            let path = dir.path().join(target);
            std::os::unix::fs::symlink(dir.path().join("missing"), &path).unwrap();
            match target {
                "secrets.enc.json" => assert!(vault.secret_set("fixture", "one").is_err()),
                "dtls_cert.pem" => assert!(vault.cert_and_key_pem().is_err()),
                _ => assert!(vault.load_or_create_signing_key().is_err()),
            }
            assert!(path.is_symlink());
            assert!(!dir.path().join("missing").exists());
        }
    }
}
