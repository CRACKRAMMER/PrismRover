//! Profile metadata points at a versioned vault slot. Write a new slot first,
//! publish metadata atomically, and only then retire the previous slot.
//! A failed save or interruption cannot silently reassign an existing key.
use super::{is_env_var_ref, rand_hex, validate_endpoint, vault_secret_key, StoredApiProfile};
use rover_crypto::DeviceVault;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

pub(super) const LOCKED: &str =
    "API settings are locked. Check the host keyring and profile metadata, then restart the host.";
const UNAVAILABLE: &str =
    "Secure key storage unavailable. Unlock the host keyring or use a host environment variable.";
pub(super) type Revision = Option<[u8; 32]>;

pub(super) fn read(path: &Path) -> Result<(Vec<StoredApiProfile>, Revision), String> {
    let raw = match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() && m.len() <= 4 * 1024 * 1024 => fs::read(path).map_err(|_| LOCKED)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((vec![], None)),
        _ => return Err(LOCKED.into()),
    };
    let rows: Vec<StoredApiProfile> = serde_json::from_slice(&raw).map_err(|_| LOCKED)?;
    let mut ids = HashSet::new();
    for row in &rows {
        if row.id.trim().is_empty()
            || row.id.trim() != row.id
            || !ids.insert(&row.id)
            || (row.key_in_vault && !row.api_key.is_empty())
            || (!row.secret_slot.is_empty()
                && (!row.key_in_vault
                    || row.secret_slot.len() != 32
                    || !row.secret_slot.bytes().all(|c| c.is_ascii_hexdigit())))
        {
            return Err(LOCKED.into());
        }
        validate_endpoint(&row.base_url).map_err(|_| LOCKED)?;
    }
    Ok((rows, Some(Sha256::digest(raw).into())))
}

pub(super) fn replace(path: &Path, prev: &mut Revision, data: &[u8]) -> Result<(), String> {
    if data.len() > 4 * 1024 * 1024 {
        return Err("Profile metadata too large".into());
    }
    let lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
        .map_err(|_| LOCKED)?;
    lock.try_lock()
        .map_err(|_| "Another profile change is in progress. Try again.")?;
    if read(path)?.1 != *prev {
        return Err("Profile metadata changed on disk. Reopen the host before saving.".into());
    }
    rover_crypto::atomic::replace_private(path, data)
        .map_err(|_| "Unable to save profile metadata")?;
    *prev = Some(Sha256::digest(data).into());
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct BoundSecret {
    profile: String,
    protocol: String,
    endpoint: String,
    key: String,
}

impl StoredApiProfile {
    pub(super) fn vault_key(&self) -> String {
        if self.secret_slot.is_empty() {
            vault_secret_key(&self.id)
        } else {
            format!("api_profile_slot:{}", self.secret_slot)
        }
    }

    pub(super) fn load_key(&mut self, vault: &DeviceVault) -> Result<(), String> {
        if !self.key_in_vault {
            return Ok(());
        }
        let secret = vault.secret_get(&self.vault_key()).map_err(|_| LOCKED)?;
        let Some(raw) = secret else {
            // Older hosts could persist a reference to an in-memory key.
            // Preserve the profile for re-entry but never use it anonymously.
            if self.secret_slot.is_empty() {
                return Ok(());
            }
            return Err(LOCKED.into());
        };
        if self.secret_slot.is_empty() {
            self.api_key = raw;
        } else {
            let value: BoundSecret = serde_json::from_str(&raw).map_err(|_| LOCKED)?;
            if value.profile != self.id
                || value.protocol != self.protocol
                || value.endpoint != self.base_url
            {
                return Err(LOCKED.into());
            }
            self.api_key = value.key;
        }
        if self.api_key.trim().is_empty() || is_env_var_ref(&self.api_key) {
            return Err(LOCKED.into());
        }
        Ok(())
    }

    /// Called after all rows are validated and existing keys have been read.
    pub(super) fn stage_key(
        &mut self,
        vault: Option<&DeviceVault>,
        on_disk: bool,
        previous: Option<&Self>,
    ) -> Result<(), String> {
        if self.api_key.trim().is_empty() || is_env_var_ref(&self.api_key) {
            return Ok(());
        }
        let Some(vault) = vault else {
            if on_disk {
                return Err(UNAVAILABLE.into());
            }
            return Ok(());
        };
        if let Some(prev) = previous.filter(|p| {
            p.key_in_vault
                && !p.secret_slot.is_empty()
                && p.api_key == self.api_key
                && p.base_url == self.base_url
                && p.protocol == self.protocol
        }) {
            self.secret_slot.clone_from(&prev.secret_slot);
            self.key_in_vault = true;
            return Ok(());
        }
        self.secret_slot = rand_hex(16);
        let bound = BoundSecret {
            profile: self.id.clone(),
            protocol: self.protocol.clone(),
            endpoint: self.base_url.clone(),
            key: self.api_key.clone(),
        };
        let secret = serde_json::to_string(&bound).map_err(|_| UNAVAILABLE)?;
        vault
            .secret_set_persistent(&self.vault_key(), &secret)
            .map_err(|_| UNAVAILABLE)?;
        self.key_in_vault = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profiles::{ProfileStore, UpsertProfileInput, API_PROFILES_FILE};
    use rover_crypto::VaultSecurityBackend;
    use std::sync::Arc;
    use tempfile::tempdir;

    fn input() -> UpsertProfileInput {
        UpsertProfileInput {
            id: "first".into(),
            name: "host".into(),
            protocol: "openai_compat".into(),
            base_url: "https://offline.invalid/gateway".into(),
            api_key: Some("test-only-vault-marker".into()),
            ..Default::default()
        }
    }

    #[test]
    fn migration_requires_durable_storage_and_validates_all_rows_before_writing() {
        let dir = tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_owned(), "private").unwrap());
        vault.set_external_kek([31; 32], VaultSecurityBackend::SessionOnly);
        let file = dir.path().join(API_PROFILES_FILE);
        let row = serde_json::json!({"name":"test","model":"m","protocol":"openai_compat",
            "id":"legacy","baseUrl":"http://127.0.0.1:9","apiKey":"fixture-marker","createdAt":"","updatedAt":""});
        let raw = serde_json::to_vec(&[&row]).unwrap();
        fs::write(&file, &raw).unwrap();
        assert!(ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).is_err());
        assert_eq!(fs::read(&file).unwrap(), raw);
        assert!(!vault.secrets_enc_path().exists());
        assert!(ProfileStore::open(Some(dir.path())).is_err());
        vault.set_external_kek([31; 32], VaultSecurityBackend::SecretService);
        let duplicated = serde_json::to_vec(&[&row, &row]).unwrap();
        fs::write(&file, &duplicated).unwrap();
        assert!(ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).is_err());
        assert_eq!(fs::read(&file).unwrap(), duplicated);
        assert!(!vault.secrets_enc_path().exists());
        let locked = ProfileStore::locked();
        assert!(locked.upsert(input()).is_err());
        assert!(locked.delete("legacy").is_err());
    }

    #[test]
    fn stale_writers_cannot_reassign_credentials_or_overwrite_valid_metadata() {
        let dir = tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_owned(), "private").unwrap());
        vault.set_external_kek([32; 32], VaultSecurityBackend::SecretService);
        let file = dir.path().join(API_PROFILES_FILE);
        let open = || ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone()));
        let first = open().unwrap();
        first.upsert(input()).unwrap();
        let second = open().unwrap();
        first
            .upsert(UpsertProfileInput {
                api_key: Some("second-marker".into()),
                ..input()
            })
            .unwrap();
        let metadata = fs::read_to_string(&file).unwrap();
        assert!(!metadata.contains("marker"));
        assert!(second.upsert(input()).is_err());
        assert!(second.delete("first").is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), metadata);
        assert_eq!(
            open().unwrap().get_raw("first").unwrap().api_key,
            "second-marker"
        );
        fs::write(&file, metadata.replace("offline.invalid", "other.invalid")).unwrap();
        assert!(open().is_err());
        assert!(first.upsert(input()).is_err());
        fs::write(&file, &metadata).unwrap();
        assert_eq!(
            open().unwrap().get_raw("first").unwrap().api_key,
            "second-marker"
        );
    }

    #[test]
    fn legacy_vault_rows_upgrade_without_exposing_the_key() {
        let dir = tempdir().unwrap();
        let vault = Arc::new(DeviceVault::open_host(dir.path().to_owned(), "private").unwrap());
        vault.set_external_kek([33; 32], VaultSecurityBackend::SecretService);
        let file = dir.path().join(API_PROFILES_FILE);
        vault
            .secret_set_persistent(&vault_secret_key("old"), "legacy-fixture")
            .unwrap();
        let rows = serde_json::json!([{"name":"test","model":"m","protocol":"openai_compat",
            "id":"old","baseUrl":"http://localhost:8080","keyInVault":true,"createdAt":"","updatedAt":""}]);
        fs::write(&file, rows.to_string()).unwrap();
        let store = ProfileStore::open_with_vault(Some(dir.path()), Some(vault.clone())).unwrap();
        assert_eq!(store.get_raw("old").unwrap().api_key, "legacy-fixture");
        assert!(vault
            .secret_get(&vault_secret_key("old"))
            .unwrap()
            .is_none());
        let metadata = fs::read_to_string(&file).unwrap();
        assert!(!metadata.contains("legacy-fixture"));
        assert!(metadata.contains("secretSlot"));
    }
}
