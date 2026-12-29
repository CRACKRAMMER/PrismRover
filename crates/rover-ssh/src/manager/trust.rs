//! Read the host's trust sources before user authentication. Explicit trust is
//! local to this PrismRover profile. Never rewrite the user's SSH files.
use super::*;
use crate::known_hosts::{format_host_token, valid_host};
use russh::keys::ssh_key::{HashAlg, PublicKey};

#[derive(Clone)]
pub(super) struct VerifiedKey {
    fingerprint: String,
    kind: String,
    encoded: String,
}
type Observation = Arc<StdMutex<Option<SshResult<VerifiedKey>>>>;

#[derive(Clone)]
pub(super) struct ClientHandler {
    host: String,
    port: u16,
    policy: HostKeyPolicy,
    files: Vec<PathBuf>,
    store: Arc<Store>,
    observed: Observation,
    confirmation: Option<String>,
    jump: bool,
}

impl ClientHandler {
    pub(super) fn new(
        hc: &HostConfig,
        store: Arc<Store>,
        confirmation: Option<&str>,
        jump: bool,
    ) -> SshResult<Self> {
        let host = if hc.hostname.is_empty() {
            &hc.alias
        } else {
            &hc.hostname
        };
        if !valid_host(host) || hc.user.is_empty() || hc.user.contains(char::is_control) {
            return Err(SshError::InvalidParams("invalid SSH endpoint".into()));
        }
        let files = if hc.user_known_hosts_files.is_empty() {
            vec![default_known_hosts_path()
                .ok_or_else(|| SshError::Auth("missing SSH trust directory".into()))?]
        } else {
            hc.user_known_hosts_files
                .iter()
                .map(PathBuf::from)
                .collect()
        };
        if files
            .iter()
            .any(|file| !file.is_absolute() || file.to_string_lossy().contains('%'))
        {
            return Err(SshError::Auth("unsupported UserKnownHostsFile".into()));
        }
        Ok(Self {
            host: host.to_ascii_lowercase(),
            port: hc.port,
            policy: HostKeyPolicy::from_ssh_config(&hc.strict_host_key_checking),
            files,
            store,
            confirmation: confirmation.map(str::to_owned),
            jump,
            observed: Arc::default(),
        })
    }

    fn pin_key(&self) -> String {
        format!("ssh-key-v1:{}", format_host_token(&self.host, self.port))
    }

    fn verify(&self, key: &VerifiedKey, remember: bool) -> SshResult<()> {
        let changed = || SshError::Auth("host key changed".into());
        let unavailable = || SshError::Auth("cannot verify SSH host key".into());
        let mut known = false;
        for path in &self.files {
            match check_known_host(path, &self.host, self.port, &key.kind, &key.encoded) {
                Ok(KnownHostStatus::Matched) => known = true,
                Ok(KnownHostStatus::Unknown) => {}
                Ok(KnownHostStatus::Mismatch { .. }) | Err(_) => return Err(changed()),
            }
        }
        if self
            .confirmation
            .as_ref()
            .is_some_and(|fp| fp != &key.fingerprint)
        {
            return Err(changed());
        }
        let pin = self.pin_key();
        match self.store.get_meta(&pin) {
            Ok(fp) if fp != key.fingerprint => return Err(changed()),
            Ok(_) => return Ok(()),
            Err(rover_store::StoreError::NotFound) => {}
            Err(_) => return Err(unavailable()),
        }
        if known {
            return Ok(());
        }
        if self.jump || self.policy == HostKeyPolicy::Strict {
            return Err(SshError::Auth(
                "verify this host or jump in known_hosts first".into(),
            ));
        }
        if self.confirmation.is_none() {
            return Err(SshError::ConfirmKey(key.fingerprint.clone()));
        }
        if remember
            && !self
                .store
                .compare_and_set_meta(&pin, None, &key.fingerprint)
                .map_err(|_| unavailable())?
            && self.store.get_meta(&pin).map_err(|_| unavailable())? != key.fingerprint
        {
            return Err(changed());
        }
        Ok(())
    }

    pub(super) fn recheck(&self, key: &VerifiedKey) -> bool {
        self.verify(key, false).is_ok()
    }

    pub(super) fn finish(&self) -> SshResult<VerifiedKey> {
        let key = self
            .observed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| SshError::Transport("SSH handshake failed".into()))??;
        self.verify(&key, true)?;
        Ok(key)
    }

    pub(super) fn failure(&self, err: russh::Error) -> SshError {
        match self
            .observed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            Some(Err(e)) => e,
            _ => SshError::Transport(format!("SSH handshake failed: {err}")),
        }
    }
}

impl client::Handler for ClientHandler {
    type Error = russh::Error;
    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool, Self::Error> {
        let Ok(openssh) = key.to_openssh() else {
            return Ok(false);
        };
        let mut fields = openssh.split_whitespace();
        let (Some(kind), Some(encoded)) = (fields.next(), fields.next()) else {
            return Ok(false);
        };
        let key = VerifiedKey {
            fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
            kind: kind.to_owned(),
            encoded: encoded.to_owned(),
        };
        let state = self.verify(&key, false).map(|_| key);
        let accepted = state.is_ok();
        *self.observed.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
        Ok(accepted)
    }
}
