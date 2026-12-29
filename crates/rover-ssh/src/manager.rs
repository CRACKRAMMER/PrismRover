//! Pooled pure-Rust `russh` SSH client manager: `known_hosts` host-key
//! enforcement, key & ssh-agent authentication, multi-hop `ProxyJump` via
//! `direct-tcpip`, remote `proverd` SFTP Auto-Bootstrap & lifecycle management,
//! SSH-tunneled port forwarding, and `RemoteSshPty` implementing `rover_pty::CustomPty`.

use crate::config_parser::{
    default_ssh_config_path, home_dir, parse_ssh_config_file, HostConfig, SshConfig,
    CONFIG_TARGET_ID_PREFIX,
};
use crate::known_hosts::{
    check_known_host, default_known_hosts_path, HostKeyPolicy, KnownHostStatus,
};
use crate::ports::{PortForwardManager, PREVIEW_PATH_PREFIX};
use chrono::Utc;
use rand::RngCore;
use rover_protocol::{PortForward, SshTargetConfig};
use rover_pty::{CreateOptions, CustomPty, PtyError, PtyManager, PtyResult, PtySessionHandle};
use rover_store::Store;
use russh::client::{self, AuthResult, Handle};
use russh::keys::{load_secret_key, PrivateKeyWithHashAlg};
use russh::{ChannelMsg, Disconnect};
use russh_sftp::client::SftpSession;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tokio::sync::{mpsc, watch, Mutex};

#[derive(Debug, Error)]
pub enum SshError {
    #[error("ssh: target not found: {0}")]
    NotFound(String),
    #[error("ssh: invalid params: {0}")]
    InvalidParams(String),
    #[error("ssh: auth failed: {0}")]
    Auth(String),
    #[error("ssh: host key confirmation required: {0}")]
    ConfirmKey(String),
    #[error("ssh: host key mismatch for {host} (line {line}): {expected}")]
    HostKeyMismatch {
        host: String,
        line: usize,
        expected: String,
    },
    #[error("ssh: {0}")]
    Transport(String),
    #[error("ssh: bootstrap failed: {0}")]
    Bootstrap(String),
}

pub type SshResult<T> = Result<T, SshError>;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapOptions {
    pub target_id: String,
    #[serde(default)]
    pub local_binary_path: String,
    #[serde(default)]
    pub force_upgrade: bool,
    #[serde(default)]
    pub remote_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapResult {
    pub target_id: String,
    pub remote_os: String,
    pub remote_arch: String,
    pub remote_bin_path: String,
    pub remote_version: String,
    pub uploaded: bool,
    pub started: bool,
    pub status: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteServiceAction {
    Status,
    Start,
    Stop,
    Upgrade,
    Clean,
}

mod bootstrap;
mod trust;
use trust::{ClientHandler, VerifiedKey};

struct PooledSession {
    handle: Arc<Handle<ClientHandler>>,
    config: HostConfig,
    key: VerifiedKey,
    rtt_ms: i64,
    connection_id: String,
}

fn validate_endpoint(target: &SshTargetConfig) -> SshResult<()> {
    if target.id.starts_with(CONFIG_TARGET_ID_PREFIX) && target.source != "ssh_config" {
        return Err(SshError::InvalidParams("reserved SSH target".into()));
    }
    if !crate::known_hosts::valid_host(&target.hostname)
        || !crate::known_hosts::valid_host(&target.host)
        || !(1..=65535).contains(&target.port)
        || target.user.is_empty()
        || target.user.len() > 256
        || target.user.contains(char::is_whitespace)
        || target.name.len() > 256
        || [
            &target.user,
            &target.name,
            &target.identity_file,
            &target.proxy_jump,
        ]
        .iter()
        .any(|s| s.len() > 4096 || s.contains(char::is_control))
        || (!target.proxy_jump.is_empty() && !crate::known_hosts::valid_host(&target.proxy_jump))
    {
        return Err(SshError::InvalidParams(
            "invalid SSH endpoint or jump alias".into(),
        ));
    }
    Ok(())
}

pub struct SshManager {
    store: Arc<Store>,
    pty_mgr: Arc<PtyManager>,
    ports: Arc<PortForwardManager>,
    config_path: Option<PathBuf>,
    pool: Mutex<HashMap<String, PooledSession>>,
    deployment: Mutex<()>,
}

impl SshManager {
    pub fn new(
        store: Arc<Store>,
        pty_mgr: Arc<PtyManager>,
        ports: Arc<PortForwardManager>,
        config_path: Option<PathBuf>,
    ) -> Self {
        Self {
            store,
            pty_mgr,
            ports,
            config_path,
            pool: Mutex::new(HashMap::new()),
            deployment: Mutex::new(()),
        }
    }

    pub fn ports(&self) -> &Arc<PortForwardManager> {
        &self.ports
    }

    fn load_ssh_config(&self) -> SshConfig {
        let path = self.config_path.clone().or_else(default_ssh_config_path);
        match path {
            Some(p) => parse_ssh_config_file(&p).unwrap_or_default(),
            None => SshConfig::default(),
        }
    }

    /// Merges stored manual SSH targets with hosts discovered in `~/.ssh/config`.
    pub async fn list_targets(&self) -> SshResult<Vec<SshTargetConfig>> {
        let mut by_id: HashMap<String, SshTargetConfig> = HashMap::new();
        let cfg = self.load_ssh_config();
        for hc in cfg.explicit_hosts() {
            let t = hc.to_target_config();
            by_id.insert(t.id.clone(), t);
        }
        let saved = self
            .store
            .list_ssh_targets()
            .map_err(|e| SshError::Transport(e.to_string()))?;
        {
            for t in saved {
                by_id.insert(t.id.clone(), t);
            }
        }
        let pool = self.pool.lock().await;
        let mut out: Vec<SshTargetConfig> = by_id
            .into_values()
            .map(|mut t| {
                if let Some(sess) = pool.get(&t.id) {
                    if !sess.handle.is_closed()
                        && sess.config.hostname == t.hostname
                        && sess.config.user == t.user
                        && i32::from(sess.config.port) == t.port
                    {
                        t.status = "online".to_string();
                        t.rtt_ms = sess.rtt_ms;
                    }
                }
                t
            })
            .collect();
        out.sort_by_cached_key(|a| a.name.to_ascii_lowercase());
        Ok(out)
    }

    fn normalize_manual(mut target: SshTargetConfig) -> SshResult<SshTargetConfig> {
        if target.host.trim().is_empty() && target.hostname.trim().is_empty() {
            return Err(SshError::InvalidParams(
                "host or hostname is required".into(),
            ));
        }
        if target.id.is_empty() {
            target.id = format!("ssh_{}", rand_hex(6));
        }
        if target.name.is_empty() {
            target.name = if !target.host.is_empty() {
                target.host.clone()
            } else {
                target.hostname.clone()
            };
        }
        if target.hostname.is_empty() {
            target.hostname = target.host.clone();
        }
        if target.host.is_empty() {
            target.host = target.hostname.clone();
        }
        if !target.id.starts_with("ssh_")
            || target.id.len() > 96
            || !target
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err(SshError::InvalidParams("invalid SSH target id".into()));
        }
        target.source = "manual".into();
        target.status = "offline".into();
        target.rtt_ms = 0;
        if target.port == 0 {
            target.port = 22;
        }
        validate_endpoint(&target)?;
        if target.remote_bin_path.is_empty() {
            target.remote_bin_path = "~/.prover/bin/proverd".to_string();
        }
        target.updated_at = Utc::now().to_rfc3339();
        Ok(target)
    }

    pub fn upsert_target(&self, target: SshTargetConfig) -> SshResult<SshTargetConfig> {
        let target = Self::normalize_manual(target)?;
        self.store
            .upsert_ssh_target(target.clone())
            .map_err(|e| SshError::Transport(e.to_string()))?;
        Ok(target)
    }

    pub async fn delete_target(&self, id: &str) -> SshResult<bool> {
        self.disconnect(id).await;
        self.store
            .delete_ssh_target(id)
            .map_err(|e| SshError::Transport(e.to_string()))
    }

    pub async fn disconnect(&self, id: &str) {
        let previous = self.pool.lock().await.remove(id);
        if let Some(sess) = previous {
            let _ = sess
                .handle
                .disconnect(Disconnect::ByApplication, "closed", "en")
                .await;
        }
    }

    pub async fn resolve_target(
        &self,
        id_or_host: &str,
    ) -> SshResult<(SshTargetConfig, HostConfig)> {
        let targets = self.list_targets().await?;
        let by_id = targets.iter().find(|t| t.id == id_or_host);
        let mut names = targets
            .iter()
            .filter(|t| t.host == id_or_host || t.name == id_or_host);
        if let Some(t) = by_id.or_else(|| names.next()).cloned() {
            if by_id.is_none() && names.next().is_some() {
                return Err(SshError::InvalidParams(
                    "ambiguous SSH alias, use target id".into(),
                ));
            }
            let hc = self.target_config(&t)?;
            return Ok((t, hc));
        }
        Err(SshError::NotFound(id_or_host.to_string()))
    }

    fn target_config(&self, t: &SshTargetConfig) -> SshResult<HostConfig> {
        let cfg = self.load_ssh_config();
        validate_endpoint(t)?;
        let alias =
            t.id.strip_prefix(CONFIG_TARGET_ID_PREFIX)
                .unwrap_or(&t.host);
        let mut hc = cfg.resolve(alias);
        if !t.hostname.is_empty() {
            hc.hostname = t.hostname.clone();
        }
        if !t.user.is_empty() {
            hc.user = t.user.clone();
        }
        if t.port > 0 {
            hc.port = t.port as u16;
        }
        if !t.identity_file.is_empty() && t.source == "manual" {
            let identity = crate::config_parser::expand_tilde(
                &t.identity_file,
                &home_dir().ok_or_else(|| SshError::Auth("missing home".into()))?,
            );
            if !identity.is_absolute() {
                return Err(SshError::InvalidParams(
                    "absolute identity path required".into(),
                ));
            }
            hc.identity_files = vec![identity.to_string_lossy().into_owned()];
        }
        if !t.proxy_jump.is_empty() {
            hc.proxy_jump = t.proxy_jump.clone();
        }
        Ok(hc)
    }

    /// Connects (or reuses a live pooled connection) to an SSH target, supporting `ProxyJump`.
    pub async fn connect(&self, target_id: &str) -> SshResult<SshTargetConfig> {
        self.connect_verified(target_id, None)
            .await
            .map(|(target, _)| target)
    }

    pub async fn connect_verified(
        &self,
        target_id: &str,
        confirmation: Option<&str>,
    ) -> SshResult<(SshTargetConfig, String)> {
        let (target, hc) = self.resolve_target(target_id).await?;
        self.connect_target(target, hc, confirmation).await
    }

    /// Never persist a provisional target if its host key or credentials fail.
    pub async fn connect_manual(
        &self,
        mut target: SshTargetConfig,
        confirmation: Option<&str>,
    ) -> SshResult<(SshTargetConfig, String)> {
        target.id.clear();
        let target = Self::normalize_manual(target)?;
        let hc = self.target_config(&target)?;
        let existing = self
            .store
            .list_ssh_targets()
            .map_err(|e| SshError::Transport(e.to_string()))?
            .into_iter()
            .find(|old| {
                old.host == target.host
                    && old.hostname == target.hostname
                    && old.user == target.user
                    && old.port == target.port
                    && old.identity_file == target.identity_file
                    && old.proxy_jump == target.proxy_jump
            });
        if let Some(existing) = existing {
            return self.connect_target(existing, hc, confirmation).await;
        }
        let (online, connection) = self.connect_target(target, hc, confirmation).await?;
        if let Err(e) = self.store.upsert_ssh_target(online.clone()) {
            self.disconnect(&online.id).await;
            return Err(SshError::Transport(e.to_string()));
        }
        Ok((online, connection))
    }

    async fn connect_target(
        &self,
        mut target: SshTargetConfig,
        hc: HostConfig,
        confirmation: Option<&str>,
    ) -> SshResult<(SshTargetConfig, String)> {
        let started = Instant::now();
        let handle = self
            .connect_handle(&target.id, &hc, 0, confirmation)
            .await?;
        let rtt_ms = started.elapsed().as_millis() as i64;
        target.status = "online".to_string();
        target.rtt_ms = rtt_ms;

        // Interactive-only accounts may not support an exec channel.
        if let Ok(Ok(out)) = tokio::time::timeout(
            Duration::from_secs(2),
            self.exec_on_handle(&handle, "uname -s && uname -m"),
        )
        .await
        {
            let mut lines = out.lines();
            if let Some(os) = lines.next() {
                target.remote_os = os.trim().to_ascii_lowercase();
            }
            if let Some(arch) = lines.next() {
                target.remote_arch = normalize_arch(arch.trim());
            }
        }
        let pool = self.pool.lock().await;
        let connection_id = pool
            .get(&target.id)
            .filter(|s| Arc::ptr_eq(&handle, &s.handle))
            .ok_or_else(|| SshError::Transport("SSH target changed".into()))?
            .connection_id
            .clone();
        Ok((target, connection_id))
    }

    async fn get_or_connect_handle(
        &self,
        pool_key: &str,
        hc: &HostConfig,
        depth: usize,
    ) -> SshResult<Arc<Handle<ClientHandler>>> {
        self.connect_handle(pool_key, hc, depth, None).await
    }

    async fn connect_handle(
        &self,
        pool_key: &str,
        hc: &HostConfig,
        depth: usize,
        confirmation: Option<&str>,
    ) -> SshResult<Arc<Handle<ClientHandler>>> {
        tokio::time::timeout(
            Duration::from_secs(30),
            self.establish(pool_key, hc, depth, confirmation),
        )
        .await
        .map_err(|_| SshError::Transport("SSH connection timeout".into()))?
    }

    async fn establish(
        &self,
        pool_key: &str,
        hc: &HostConfig,
        depth: usize,
        confirmation: Option<&str>,
    ) -> SshResult<Arc<Handle<ClientHandler>>> {
        if depth > 4
            || (!hc.proxy_jump.is_empty() && !crate::known_hosts::valid_host(&hc.proxy_jump))
        {
            return Err(SshError::Transport(
                "use one verified ProxyJump alias per host".into(),
            ));
        }
        let handler = ClientHandler::new(hc, self.store.clone(), confirmation, depth != 0)?;
        {
            let pool = self.pool.lock().await;
            if let Some(sess) = pool.get(pool_key) {
                if !sess.handle.is_closed() && &sess.config == hc && handler.recheck(&sess.key) {
                    return Ok(sess.handle.clone());
                }
            }
        }

        let started = Instant::now();
        let ssh_cfg = Arc::new(client::Config {
            inactivity_timeout: Some(Duration::from_secs(300)),
            keepalive_interval: Some(Duration::from_secs(30)),
            keepalive_max: 3,
            ..Default::default()
        });
        let trust = handler.clone();
        let mut handle = if !hc.proxy_jump.trim().is_empty() {
            let jump_alias = hc
                .proxy_jump
                .split(',')
                .next()
                .unwrap_or("")
                .trim()
                .to_string();
            let jump_hc = self.load_ssh_config().resolve(&jump_alias);
            let jump_handle = Box::pin(self.get_or_connect_handle(
                &format!("jump:{jump_alias}"),
                &jump_hc,
                depth + 1,
            ))
            .await?;
            let dest_host = if hc.hostname.is_empty() {
                hc.alias.clone()
            } else {
                hc.hostname.clone()
            };
            let dest_port = if hc.port == 0 { 22 } else { hc.port } as u32;
            let channel = jump_handle
                .channel_open_direct_tcpip(dest_host, dest_port, "127.0.0.1", 0)
                .await
                .map_err(|e| SshError::Transport(format!("ProxyJump tunnel failed: {e}")))?;
            client::connect_stream(ssh_cfg, channel.into_stream(), handler)
                .await
                .map_err(|e| trust.failure(e))?
        } else {
            client::connect(ssh_cfg, hc.address(), handler)
                .await
                .map_err(|e| trust.failure(e))?
        };

        let key = trust.finish()?;
        authenticate_handle(&mut handle, hc).await?;

        let arc = Arc::new(handle);
        let rtt_ms = started.elapsed().as_millis() as i64;
        self.pool.lock().await.insert(
            pool_key.to_string(),
            PooledSession {
                handle: arc.clone(),
                config: hc.clone(),
                key,
                connection_id: rand_hex(16),
                rtt_ms,
            },
        );
        Ok(arc)
    }

    pub async fn exec(&self, target_id: &str, command: &str) -> SshResult<String> {
        let (target, hc) = self.resolve_target(target_id).await?;
        let handle = self.get_or_connect_handle(&target.id, &hc, 0).await?;
        self.exec_on_handle(&handle, command).await
    }

    async fn exec_on_handle(
        &self,
        handle: &Handle<ClientHandler>,
        command: &str,
    ) -> SshResult<String> {
        tokio::time::timeout(Duration::from_secs(15), Self::read_command(handle, command))
            .await
            .map_err(|_| SshError::Transport("remote command timed out".into()))?
    }

    async fn read_command(handle: &Handle<ClientHandler>, command: &str) -> SshResult<String> {
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| SshError::Transport(format!("open ssh session: {e}")))?;
        channel
            .exec(true, command)
            .await
            .map_err(|e| SshError::Transport(format!("ssh exec: {e}")))?;
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut exit_code: Option<u32> = None;
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. }
                    if stdout.len() + stderr.len() + data.len() > 1024 * 1024 =>
                {
                    return Err(SshError::Transport("remote output exceeded 1 MiB".into()))
                }
                ChannelMsg::Data { data } => stdout.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } => stderr.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::Close => break,
                ChannelMsg::Failure | ChannelMsg::ExitSignal { .. } => {
                    return Err(SshError::Transport("remote command failed".into()))
                }
                _ => {}
            }
        }
        match exit_code {
            Some(0) => {}
            Some(code) => return Err(SshError::Transport(format!("remote command exited {code}"))),
            None => return Err(SshError::Transport("missing remote exit status".into())),
        }
        Ok(String::from_utf8_lossy(&stdout).into_owned())
    }

    /// Opens an interactive SSH PTY session bridged directly into `PtyManager`'s
    /// 8 MiB ring buffer and multi-client attach/replay pipeline!
    pub async fn open_remote_pty(
        &self,
        target_id: &str,
        worktree_id: &str,
        cols: u16,
        rows: u16,
    ) -> SshResult<Arc<PtySessionHandle>> {
        self.open_pty_bound(target_id, worktree_id, cols, rows, None)
            .await
    }

    pub async fn open_pty_bound(
        &self,
        target_id: &str,
        worktree_id: &str,
        cols: u16,
        rows: u16,
        connection_id: Option<&str>,
    ) -> SshResult<Arc<PtySessionHandle>> {
        let (target, hc) = self.resolve_target(target_id).await?;
        let cols = if cols == 0 { 120 } else { cols };
        let rows = if rows == 0 { 36 } else { rows };
        if rows > 1000 || cols > 1000 {
            return Err(SshError::InvalidParams("invalid terminal size".into()));
        }
        let handle = if let Some(id) = connection_id {
            let pool = self.pool.lock().await;
            let existing = pool
                .get(&target.id)
                .filter(|s| s.connection_id == id && s.config == hc && !s.handle.is_closed())
                .ok_or_else(|| SshError::Transport("SSH connection changed".into()))?;
            if !ClientHandler::new(&hc, self.store.clone(), None, false)?.recheck(&existing.key) {
                return Err(SshError::Auth("host key changed".into()));
            }
            existing.handle.clone()
        } else {
            self.get_or_connect_handle(&target.id, &hc, 0).await?
        };
        let mut channel = tokio::time::timeout(Duration::from_secs(15), async {
            let mut channel = handle
                .channel_open_session()
                .await
                .map_err(|e| SshError::Transport(format!("open ssh pty channel: {e}")))?;
            channel
                .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
                .await
                .map_err(|e| SshError::Transport(format!("request ssh pty: {e}")))?;
            expect_success(&mut channel).await?;
            channel
                .request_shell(true)
                .await
                .map_err(|e| SshError::Transport(format!("request ssh shell: {e}")))?;
            expect_success(&mut channel).await?;
            Ok::<_, SshError>(channel)
        })
        .await
        .map_err(|_| SshError::Transport("SSH terminal timed out".into()))??;

        let (cmd_tx, mut cmd_rx) = mpsc::channel::<SshPtyCmd>(32);
        let (pipe_tx, pipe_rx) = mpsc::channel::<Vec<u8>>(32);
        let (stop, mut stopped) = watch::channel(false);
        let exit_state = Arc::new(StdMutex::new((-1i32, String::from("disconnected"))));
        let exit_clone = exit_state.clone();
        tokio::spawn(async move {
            // Cancellation is separate from the command queue and can interrupt
            // writes blocked by the peer's SSH window.
            let pump = async {
                let mut eof_at = None;
                loop {
                    tokio::select! {
                        _ = async {if let Some(at)=eof_at {tokio::time::sleep_until(at).await}else{std::future::pending::<()>().await}} => break,
                        msg = channel.wait() => {
                            match msg {
                                Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                                    if !data.is_empty() && pipe_tx.send(data.to_vec()).await.is_err() {break;}
                                }
                                Some(ChannelMsg::ExitStatus { exit_status }) => {
                                    *exit_clone.lock().unwrap_or_else(|e| e.into_inner()) =
                                        (exit_status as i32, String::new());
                                    eof_at.get_or_insert(tokio::time::Instant::now()+Duration::from_secs(5));
                                }
                                Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                                    *exit_clone.lock().unwrap_or_else(|e| e.into_inner()) =
                                        (-1, format!("{signal_name:?}"));
                                    break;
                                }
                                Some(ChannelMsg::Eof) => {
                                    eof_at.get_or_insert(tokio::time::Instant::now()+Duration::from_secs(5));
                                }
                                Some(ChannelMsg::Failure|ChannelMsg::Close)|None=>break,
                                _=>{}
                            }
                        }
                        cmd=cmd_rx.recv()=>match cmd {
                            Some(SshPtyCmd::Input(bytes))=>if channel.data(&bytes[..]).await.is_err(){break;},
                            Some(SshPtyCmd::Resize(c,r))=>if channel.window_change(c as u32,r as u32,0,0).await.is_err(){break;},
                            None=>break,
                        }
                    }
                }
            };
            tokio::select! { _=stopped.changed()=>{}, _=pump=>{} }
            drop(pipe_tx);
            let _ = tokio::time::timeout(Duration::from_secs(2), channel.close()).await;
        });

        let custom = Arc::new(RemoteSshPty {
            reader: StdMutex::new(Some(Box::new(ChannelByteReader {
                rx: pipe_rx,
                pending: Vec::new(),
                pos: 0,
            }))),
            cmd_tx,
            stop,
            exit_state,
        });

        self.pty_mgr
            .create_custom(
                CreateOptions {
                    worktree_id: worktree_id.to_string(),
                    target_id: target.id,
                    title: format!("ssh:{}", target.name),
                    shell: format!("ssh://{}", target.host),
                    cols,
                    rows,
                    ..Default::default()
                },
                custom,
            )
            .map_err(|e| SshError::Transport(e.to_string()))
    }

    /// Creates an SSH `direct-tcpip` port forward mapped to local loopback and registered for preview.
    pub async fn forward_remote_port(
        &self,
        target_id: &str,
        worktree_id: &str,
        remote_host: &str,
        remote_port: u16,
        local_port: u16,
        label: &str,
    ) -> SshResult<PortForward> {
        let (target, hc) = self.resolve_target(target_id).await?;
        let handle = self.get_or_connect_handle(&target.id, &hc, 0).await?;
        let listener = TcpListener::bind(("127.0.0.1", local_port))
            .await
            .map_err(|e| SshError::Transport(format!("bind local tunnel port: {e}")))?;
        let bound_port = listener
            .local_addr()
            .map_err(|e| SshError::Transport(e.to_string()))?
            .port();
        let rhost = if remote_host.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            remote_host.trim().to_string()
        };
        let stop_tx = crate::ports::start_tunnel(listener, {
            let remote_host = rhost.clone();
            move || {
                let handle = handle.clone();
                let host = remote_host.clone();
                async move {
                    let channel = handle.channel_open_direct_tcpip(host, remote_port as u32,
                        "127.0.0.1", bound_port as u32).await.ok()?;
                    Some(channel.into_stream())
                }
            }
        });

        let id = format!("pf_{}", rand_hex(6));
        let pf = PortForward {
            id: id.clone(),
            target_id: target.id,
            worktree_id: worktree_id.to_string(),
            remote_host: rhost,
            remote_port: remote_port as i32,
            local_port: bound_port as i32,
            proxy_url: format!("{PREVIEW_PATH_PREFIX}{id}/"),
            label: if label.is_empty() {
                format!("{}:{remote_port}", target.name)
            } else {
                label.to_string()
            },
            auto_detected: false,
            share_with_devices: false,
            status: "active".to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        self.ports
            .register_external_forward(pf.clone(), Some(stop_tx)).map_err(SshError::Transport)?;
        Ok(pf)
    }
}

async fn expect_success(channel: &mut russh::Channel<client::Msg>) -> SshResult<()> {
    if matches!(channel.wait().await, Some(ChannelMsg::Success)) {
        Ok(())
    } else {
        Err(SshError::Transport(
            "SSH server refused interactive terminal".into(),
        ))
    }
}

enum SshPtyCmd {
    Input(Vec<u8>),
    Resize(u16, u16),
}

struct ChannelByteReader {
    rx: mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
    pos: usize,
}

impl Read for ChannelByteReader {
    fn read(&mut self, mut buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pos >= self.pending.len() {
            match self.rx.blocking_recv() {
                Some(chunk) => {
                    self.pending = chunk;
                    self.pos = 0;
                }
                None => return Ok(0),
            }
        }
        let avail = &self.pending[self.pos..];
        let n = buf.write(avail)?;
        self.pos += n;
        Ok(n)
    }
}

struct RemoteSshPty {
    reader: StdMutex<Option<Box<dyn Read + Send>>>,
    cmd_tx: mpsc::Sender<SshPtyCmd>,
    stop: watch::Sender<bool>,
    exit_state: Arc<StdMutex<(i32, String)>>,
}

impl CustomPty for RemoteSshPty {
    fn take_reader(&self) -> PtyResult<Box<dyn Read + Send>> {
        self.reader
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
            .ok_or_else(|| PtyError::Io("remote ssh pty reader already taken".into()))
    }

    fn write_input(&self, data: &[u8]) -> PtyResult<()> {
        if data.len() > 1024 * 1024 {
            return Err(PtyError::Io("SSH input larger than 1 MiB".into()));
        }
        self.cmd_tx
            .try_send(SshPtyCmd::Input(data.to_vec()))
            .map_err(|_| PtyError::Io("ssh pty closed or busy".into()))
    }

    fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        self.cmd_tx
            .try_send(SshPtyCmd::Resize(cols, rows))
            .map_err(|_| PtyError::Io("ssh pty closed or busy".into()))
    }

    fn kill(&self) -> PtyResult<()> {
        let _ = self.stop.send(true);
        Ok(())
    }

    fn wait_exit(&self) -> (i32, String) {
        self.exit_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

async fn authenticate_handle(handle: &mut Handle<ClientHandler>, hc: &HostConfig) -> SshResult<()> {
    let mut candidate_keys: Vec<PathBuf> = hc.identity_files.iter().map(PathBuf::from).collect();
    if let Some(home) = home_dir().filter(|_| candidate_keys.is_empty()) {
        for default_name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
            let p = home.join(".ssh").join(default_name);
            if p.is_file() && !candidate_keys.contains(&p) {
                candidate_keys.push(p);
            }
        }
    }

    let hash_alg = handle
        .best_supported_rsa_hash()
        .await
        .ok()
        .flatten()
        .flatten();
    for key_path in candidate_keys {
        if !key_path.is_file() {
            continue;
        }
        let Ok(secret) = load_secret_key(&key_path, None) else {
            continue;
        };
        let key_with_alg = PrivateKeyWithHashAlg::new(Arc::new(secret), hash_alg);
        if let Ok(AuthResult::Success) = handle.authenticate_publickey(&hc.user, key_with_alg).await
        {
            return Ok(());
        }
    }

    Err(SshError::Auth(format!(
        "publickey authentication failed for {}@{}",
        hc.user,
        hc.address()
    )))
}

fn normalize_arch(raw: &str) -> String {
    match raw {
        "x86_64" | "amd64" => "amd64".to_string(),
        "aarch64" | "arm64" => "arm64".to_string(),
        other => other.to_string(),
    }
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

fn sanitize_remote_bin_path(raw: &str) -> SshResult<(bool, String, String)> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\n')
        || trimmed.contains('\r')
        || trimmed.split('/').any(|seg| seg == "..")
    {
        return Err(SshError::InvalidParams(format!(
            "unsafe remote_bin_path: {raw:?}"
        )));
    }
    if trimmed.starts_with('/') {
        let norm = trimmed.to_string();
        Ok((true, norm.clone(), norm))
    } else {
        let rel = trimmed
            .strip_prefix("~/")
            .unwrap_or(trimmed)
            .trim_start_matches('/')
            .to_string();
        if rel.is_empty() {
            return Err(SshError::InvalidParams("remote_bin_path is empty".into()));
        }
        Ok((false, rel.clone(), rel))
    }
}

#[cfg(test)]
mod tests {
    use crate::config_parser::parse_ssh_config;
    use crate::known_hosts::{check_known_host, record_known_host, KnownHostStatus};
    use crate::ports::detect_urls_in_output;
    use crate::wol::{build_magic_packet, parse_mac_address};

    #[test]
    fn ssh_config_parser_handles_wildcards_negation_include_and_proxy_jump() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("extra.conf"),
            "Host hk-gpu\n  HostName 10.20.0.8\n  User ubuntu\n  Port 2222\n  ProxyJump hk-bastion\n",
        )
        .unwrap();

        let raw = "Include extra.conf\n\
             Host hk-bastion\n\
               HostName 203.0.113.10\n\
               User ops\n\
               IdentityFile ~/.ssh/id_bastion\n\
             Host hk-* !hk-bastion\n\
               ControlMaster auto\n\
             Host *\n\
               User fallback\n\
               Port 22\n";
        let cfg = parse_ssh_config(raw, Some(dir.path())).unwrap();
        let hosts = cfg.explicit_hosts();
        assert_eq!(hosts.len(), 2);

        let gpu = cfg.resolve("hk-gpu");
        assert_eq!(gpu.hostname, "10.20.0.8");
        assert_eq!(gpu.user, "ubuntu");
        assert_eq!(gpu.port, 2222);
        assert_eq!(gpu.proxy_jump, "hk-bastion");
        assert!(gpu.control_master_enabled());

        let bastion = cfg.resolve("hk-bastion");
        assert_eq!(bastion.hostname, "203.0.113.10");
        assert_eq!(bastion.port, 22);
        assert!(!bastion.control_master_enabled());
    }

    #[test]
    fn known_hosts_detects_unknown_match_and_mitm_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let kh = dir.path().join("known_hosts");
        assert_eq!(
            check_known_host(&kh, "10.0.0.5", 2222, "ssh-ed25519", "AAAAC3KEY1").unwrap(),
            KnownHostStatus::Unknown
        );
        record_known_host(&kh, "10.0.0.5", 2222, "ssh-ed25519", "AAAAC3KEY1").unwrap();
        assert_eq!(
            check_known_host(&kh, "10.0.0.5", 2222, "ssh-ed25519", "AAAAC3KEY1").unwrap(),
            KnownHostStatus::Matched
        );
        assert!(matches!(
            check_known_host(&kh, "10.0.0.5", 2222, "ssh-ed25519", "AAAAC3MITM").unwrap(),
            KnownHostStatus::Mismatch { .. }
        ));
    }

    #[test]
    fn dev_server_url_capture_port_discovery_and_wol_packet() {
        let log =
            "  ➜  Local:   http://localhost:5173/\nAPI ready at http://127.0.0.1:8080/health\n";
        let urls = detect_urls_in_output(log, "wt_1");
        assert_eq!(urls.len(), 2);
        assert_eq!(urls[0].port, 5173);
        assert_eq!(urls[1].port, 8080);

        let mac = parse_mac_address("AA:BB:CC:DD:EE:FF").unwrap();
        let pkt = build_magic_packet(mac);
        assert_eq!(&pkt[..6], &[0xFF; 6]);
        assert_eq!(&pkt[6..12], &mac);
        assert_eq!(&pkt[96..102], &mac);
    }

    #[test]
    fn sanitize_remote_bin_path_blocks_shell_injection_and_traversal() {
        use super::sanitize_remote_bin_path;
        assert_eq!(
            sanitize_remote_bin_path("~/.prover/bin/proverd").unwrap(),
            (
                false,
                ".prover/bin/proverd".into(),
                ".prover/bin/proverd".into()
            )
        );
        assert_eq!(
            sanitize_remote_bin_path("/usr/local/bin/proverd").unwrap(),
            (
                true,
                "/usr/local/bin/proverd".into(),
                "/usr/local/bin/proverd".into()
            )
        );
        for bad in [
            "",
            "../etc/passwd",
            "/tmp/a/../../etc/shadow",
            "~/.prover/bin/proverd\nwhoami",
            "~/.prover/bin/proverd\0evil",
        ] {
            assert!(
                sanitize_remote_bin_path(bad).is_err(),
                "expected unsafe path rejected: {bad:?}"
            );
        }
    }

    #[test]
    fn parses_macos_lsof_and_windows_netstat_listening_ports() {
        use crate::ports::{parse_lsof_listen_output, parse_netstat_windows_output};
        use std::collections::HashSet;

        let excluded: HashSet<i32> = [7420].into_iter().collect();
        let lsof = "\
COMMAND   PID USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
node    12345 dev   21u  IPv4 0x1234567890      0t0  TCP 127.0.0.1:5173 (LISTEN)
proverd 22222 dev   10u  IPv4 0x1234567891      0t0  TCP 127.0.0.1:7420 (LISTEN)
httpd     100 root   4u  IPv6 0x1234567892      0t0  TCP *:80 (LISTEN)
python3 33333 dev   11u  IPv6 0x1234567893      0t0  TCP [::1]:8000 (LISTEN)
";
        let mac_ports = parse_lsof_listen_output(lsof, &excluded);
        assert_eq!(mac_ports.len(), 2);
        assert_eq!(mac_ports[0].port, 5173);
        assert_eq!(mac_ports[0].process_name, "node");
        assert_eq!(mac_ports[0].pid, 12345);
        assert_eq!(mac_ports[1].port, 8000);
        assert_eq!(mac_ports[1].host, "::1");

        let netstat = "\
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:80             0.0.0.0:0              LISTENING       4
  TCP    127.0.0.1:3000         0.0.0.0:0              LISTENING       4512
  TCP    127.0.0.1:7420         0.0.0.0:0              LISTENING       8888
  TCP    [::]:5173              [::]:0                 LISTENING       9001
  TCP    127.0.0.1:50000        127.0.0.1:3000         ESTABLISHED     4512
";
        let win_ports = parse_netstat_windows_output(netstat, &excluded);
        assert_eq!(win_ports.len(), 2);
        assert_eq!(win_ports[0].port, 3000);
        assert_eq!(win_ports[0].pid, 4512);
        assert_eq!(win_ports[1].port, 5173);
        assert_eq!(win_ports[1].host, "127.0.0.1");
    }

    #[tokio::test]
    async fn preview_proxy_blocks_raw_port_requires_hmac_ticket_and_preserves_query() {
        use crate::ports::PortForwardManager;
        use axum::extract::{ConnectInfo, OriginalUri};
        use axum::routing::get;
        use axum::Router;
        use std::net::SocketAddr;
        use std::sync::Arc;
        use tokio::net::TcpListener;

        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_port = upstream_listener.local_addr().unwrap().port();
        let upstream_app =
            Router::new().fallback(get(|OriginalUri(uri): OriginalUri| async move {
                uri.to_string()
            }));
        tokio::spawn(async move {
            let _ = axum::serve(upstream_listener, upstream_app).await;
        });

        let ports = Arc::new(PortForwardManager::new());
        let pf = ports
            .create_local_forward("wt_1", "127.0.0.1", upstream_port, 0, "dev", false)
            .await
            .unwrap();
        assert!(pf.id.starts_with("pf_"));
        assert!(!pf.proxy_url.contains("?pt="));
        let ticket = ports.issue_preview_ticket(&pf.id, 300);

        let remote_addr: SocketAddr = "198.51.100.10:50000".parse().unwrap();
        let preview_app = ports
            .clone()
            .router_with_auth(Some(Arc::new(|tok: &str| tok == "valid-bearer")))
            .layer(axum::middleware::from_fn(
                move |mut req: axum::http::Request<axum::body::Body>,
                      next: axum::middleware::Next| async move {
                    req.extensions_mut().insert(ConnectInfo(remote_addr));
                    next.run(req).await
                },
            ));
        let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = proxy_listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(proxy_listener, preview_app).await;
        });

        let client = reqwest::Client::new();

        // A. Raw numeric port SSRF must return 404.
        let r_raw = client
            .get(format!("http://{proxy_addr}/preview/{upstream_port}/api"))
            .send()
            .await
            .unwrap();
        assert_eq!(r_raw.status(), reqwest::StatusCode::NOT_FOUND);

        // B. Non-loopback access to registered pf_* without ticket/cookie/bearer -> 401.
        let r_unauth = client
            .get(format!("http://{proxy_addr}/preview/{}/api?a=1&b=2", pf.id))
            .send()
            .await
            .unwrap();
        assert_eq!(r_unauth.status(), reqwest::StatusCode::UNAUTHORIZED);

        // C. Valid HMAC ?pt= ticket -> 200 + Set-Cookie + preserved query string!
        let r_ticket = client
            .get(format!(
                "http://{proxy_addr}/preview/{}/api?a=1&pt={ticket}&b=2",
                pf.id
            ))
            .send()
            .await
            .unwrap();
        assert_eq!(r_ticket.status(), reqwest::StatusCode::OK);
        let set_cookie = r_ticket
            .headers()
            .get(reqwest::header::SET_COOKIE)
            .expect("Set-Cookie issued on ticket auth")
            .to_str()
            .unwrap()
            .to_string();
        assert!(set_cookie.contains(&format!("prover_pt_{}={ticket}", pf.id)));
        assert!(set_cookie.contains("HttpOnly"));
        assert_eq!(r_ticket.text().await.unwrap(), "/api?a=1&b=2");

        // D. Follow-up subresource request using scoped cookie (no ?pt=) succeeds!
        let cookie_pair = set_cookie.split(';').next().unwrap();
        let r_cookie = client
            .get(format!(
                "http://{proxy_addr}/preview/{}/assets/app.js?v=9",
                pf.id
            ))
            .header(reqwest::header::COOKIE, cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(r_cookie.status(), reqwest::StatusCode::OK);
        assert_eq!(r_cookie.text().await.unwrap(), "/assets/app.js?v=9");
    }
}
