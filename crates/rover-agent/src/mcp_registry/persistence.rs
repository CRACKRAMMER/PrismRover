//! Keep registrations and write-only secrets a consistent pair across a host
//! upgrade. A partial write must never attach one service's keys to another.
//! The private map retains its v1 shape. Its reserved key cannot be a valid id.
use super::*;
use crate::settings_lock::SettingsLock;
use sha2::{Digest, Sha256};
use std::fs::TryLockError;

type Secrets = BTreeMap<String, BTreeMap<String, String>>;
const BINDINGS: &str = "__prism_bindings_v1";
const LIMIT: u64 = 4 * 1024 * 1024;
pub(super) const LOCKED: &str = "Cannot read the MCP registry and its private settings as a pair. Check the host files and refresh.";
const BUSY: &str = "Another MCP update is in progress. Try again.";
const STALE: &str = "MCP settings changed on disk. Refresh before editing.";

fn optional_file(path: &Path) -> Result<Option<String>, String> {
    match atomic::read_private(path, LIMIT) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(LOCKED.into()),
    }
}

// Only the destination and non-secret registration revision participate.
// Never publish a hash of secret material in the public registry.
fn bindings(
    servers: &BTreeMap<String, StoredMcpServer>,
    secrets: &Secrets,
) -> Result<BTreeMap<String, String>, String> {
    secrets
        .keys()
        .map(|id| {
            let s = servers.get(id).ok_or(LOCKED)?;
            let definition = serde_json::to_vec(&(
                &s.id,
                &s.scope,
                &s.repo_id,
                &s.transport,
                &s.command,
                &s.args,
                &s.env,
                &s.url,
                &s.headers,
                &s.updated_at,
            ))
            .map_err(|_| LOCKED)?;
            Ok((id.clone(), format!("{:x}", Sha256::digest(definition))))
        })
        .collect()
}

fn bytes(value: &impl Serialize) -> Result<Vec<u8>, String> {
    let data = serde_json::to_vec_pretty(value).map_err(|_| LOCKED)?;
    if data.len() as u64 > LIMIT {
        return Err("MCP settings too large".into());
    }
    Ok(data)
}

impl McpRegistry {
    fn file_lock(&self) -> Result<SettingsLock, String> {
        atomic::prepare_private_dir(self.registry_path.parent().ok_or(LOCKED)?)
            .map_err(|_| LOCKED)?;
        SettingsLock::acquire(&self.registry_path.with_extension("lock")).map_err(|e| match e {
            TryLockError::WouldBlock => BUSY.into(),
            TryLockError::Error(_) => LOCKED.into(),
        })
    }

    fn read_pair(&self) -> Result<RegistryState, String> {
        let registry = optional_file(&self.registry_path)?
            .map(|raw| serde_json::from_str::<McpRegistryFile>(&raw))
            .transpose()
            .map_err(|_| LOCKED)?
            .unwrap_or_default();
        if registry.version != MCP_REGISTRY_VERSION {
            return Err(LOCKED.into());
        }
        for (id, s) in &registry.servers {
            if id != &s.id
                || validate_mcp_server_id(id).is_err()
                || !matches!(
                    (s.scope.as_str(), s.repo_id.is_empty()),
                    (SCOPE_REPO, false) | (SCOPE_GLOBAL, true)
                )
                || match s.transport.as_str() {
                    TRANSPORT_STDIO => {
                        s.command.is_empty()
                            || rover_platform::adapter_guard::check_command(&s.command, &s.args)
                                .is_err()
                    }
                    TRANSPORT_HTTP => validate_http_url(&s.url).is_err(),
                    _ => true,
                }
            {
                return Err(LOCKED.into());
            }
        }
        let mut secrets = optional_file(&self.secrets_path)?
            .map(|raw| serde_json::from_str::<Secrets>(&raw))
            .transpose()
            .map_err(|_| LOCKED)?
            .unwrap_or_default();
        let saved = secrets.remove(BINDINGS);
        let expected = bindings(&registry.servers, &secrets)?;
        // Legacy unbound pairs stay readable and are bound on the next save.
        if registry.bound_secrets != saved.is_some()
            || saved.is_some_and(|s| s.is_empty() || s != expected)
        {
            return Err(LOCKED.into());
        }
        Ok(RegistryState {
            servers: registry.servers,
            secrets,
            blocked: false,
        })
    }

    pub(super) fn reload(&self) -> Result<(), String> {
        let mut guard = self.state.write().map_err(|_| LOCKED)?;
        let result = self.file_lock().and_then(|_file| self.read_pair());
        match result {
            Ok(state) => {
                *guard = state;
                Ok(())
            }
            Err(error) => {
                *guard = RegistryState {
                    blocked: true,
                    ..Default::default()
                };
                Err(error)
            }
        }
    }

    /// Hold the process write lock throughout. Compare with disk under the
    /// second lock so a draining daemon cannot overwrite its successor.
    pub(super) fn persist(
        &self,
        previous: &RegistryState,
        servers: &BTreeMap<String, StoredMcpServer>,
        secrets: &Secrets,
    ) -> Result<(), String> {
        if previous.blocked {
            return Err(LOCKED.into());
        }
        let _file = self.file_lock()?;
        if self.read_pair()? != *previous {
            return Err(STALE.into());
        }
        let file = McpRegistryFile {
            version: MCP_REGISTRY_VERSION,
            servers: servers.clone(),
            bound_secrets: !secrets.is_empty(),
        };
        let mut private = secrets.clone();
        if file.bound_secrets {
            private.insert(BINDINGS.into(), bindings(servers, secrets)?);
        }
        let public_bytes = bytes(&file)?;
        let private_bytes = bytes(&private)?;
        let before = optional_file(&self.secrets_path)?.unwrap_or_else(|| "{}".into());
        atomic::replace_private(&self.secrets_path, &private_bytes)
            .map_err(|_| "Cannot save MCP private settings")?;
        if atomic::replace_private(&self.registry_path, &public_bytes).is_err() {
            atomic::replace_private(&self.secrets_path, before.as_bytes()).map_err(|_| LOCKED)?;
            return Err("Cannot save MCP registry".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    #[test]
    fn helper_descriptor_cannot_keep_the_registry_locked() {
        use super::*;
        let dir = tempfile::tempdir().unwrap();
        let registry = McpRegistry::open(dir.path());
        registry
            .upsert(UpsertManagedMcpServerInput {
                id: "one".into(),
                command: "original".into(),
                transport: "stdio".into(),
                ..Default::default()
            })
            .unwrap();

        let owner = registry.file_lock().unwrap();
        // Model a helper between fork and exec without forking the test runner.
        let duplicate = owner.duplicate_descriptor().unwrap();
        assert_eq!(registry.refresh(None).unwrap_err(), BUSY);
        assert!(registry.get("one").is_none());
        drop(owner);
        assert!(McpRegistry::open(dir.path()).get("one").is_some());
        assert_eq!(registry.refresh(None).unwrap().len(), 1);

        let replacement = registry.file_lock().unwrap();
        drop(duplicate);
        assert_eq!(registry.refresh(None).unwrap_err(), BUSY);
        drop(replacement);
        assert!(registry.refresh(None).is_ok());
    }
}
