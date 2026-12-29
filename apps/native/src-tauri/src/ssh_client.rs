mod gateway;
use crate::storage::NativeVault;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
pub use gateway::Gateways;
use russh::client::{self, AuthResult};
use russh::keys::{decode_secret_key, load_secret_key, PrivateKeyWithHashAlg};
use russh::ChannelMsg;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::net::TcpStream;
use tokio::time::timeout;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedSshHost {
    pub alias: String,
    pub hostname: String,
    pub user: Option<String>,
    pub port: u16,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshProbeResult {
    pub reachable: bool,
    pub address: String,
    pub banner: Option<String>,
    pub rtt_ms: u64,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshBootstrapRequest {
    pub hostname: String,
    #[serde(default)]
    pub port: u16,
    pub user: String,
    #[serde(default)]
    pub private_key_pem: Option<String>,
    #[serde(default)]
    pub identity_file: Option<String>,
    #[serde(default)]
    pub passphrase: Option<String>,
    #[serde(default)]
    pub password: Option<String>,
    #[serde(default)]
    pub expected_host_key_sha256: Option<String>,
    #[serde(default)]
    pub remote_port: Option<u16>,
    #[serde(default)]
    pub coord_url: Option<String>,
    #[serde(default)]
    pub install_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshBootstrapResult {
    pub ok: bool,
    pub host_key_fingerprint: String,
    pub remote_os: String,
    pub remote_arch: String,
    pub proverd_path: String,
    pub proverd_version: String,
    pub started: bool,
    pub gateway_id: String,
    pub expected_host: String,
    pub dtls_fingerprint: String,
    pub device_id: String,
    pub access: String,
    pub logs: Vec<String>,
}

/// Parses ~/.ssh/config on desktop platforms (returns empty list on Android or when absent).
pub fn parse_local_ssh_config() -> Vec<ParsedSshHost> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Vec::new();
    };
    let path = PathBuf::from(home).join(".ssh").join("config");
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    parse_ssh_config_text(&raw)
}

pub fn parse_ssh_config_text(raw: &str) -> Vec<ParsedSshHost> {
    let mut hosts = Vec::new();
    let mut current: Option<ParsedSshHost> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let val = parts.collect::<Vec<_>>().join(" ");
        if val.is_empty() {
            continue;
        }
        match key.to_ascii_lowercase().as_str() {
            "host" => {
                if let Some(h) = current.take() {
                    if !h.alias.contains('*') && !h.alias.contains('?') {
                        hosts.push(h);
                    }
                }
                let first_alias = val.split_whitespace().next().unwrap_or("").to_string();
                current = Some(ParsedSshHost {
                    hostname: first_alias.clone(),
                    alias: first_alias,
                    user: None,
                    port: 22,
                    identity_file: None,
                    proxy_jump: None,
                });
            }
            "hostname" => {
                if let Some(h) = current.as_mut() {
                    h.hostname = val;
                }
            }
            "user" => {
                if let Some(h) = current.as_mut() {
                    h.user = Some(val);
                }
            }
            "port" => {
                if let Some(h) = current.as_mut() {
                    if let Ok(p) = val.parse::<u16>() {
                        h.port = p;
                    }
                }
            }
            "identityfile" => {
                if let Some(h) = current.as_mut() {
                    h.identity_file = Some(val);
                }
            }
            "proxyjump" => {
                if let Some(h) = current.as_mut() {
                    h.proxy_jump = Some(val);
                }
            }
            _ => {}
        }
    }
    if let Some(h) = current {
        if !h.alias.contains('*') && !h.alias.contains('?') {
            hosts.push(h);
        }
    }
    hosts
}

/// Probes direct TCP + SSH protocol banner reachability from any platform (including Android).
pub async fn probe_ssh_host(hostname: &str, port: u16) -> SshProbeResult {
    let addr = format!("{}:{}", hostname.trim(), if port == 0 { 22 } else { port });
    let start = Instant::now();
    match timeout(Duration::from_secs(5), TcpStream::connect(&addr)).await {
        Ok(Ok(mut stream)) => {
            let mut buf = [0u8; 256];
            let banner = match timeout(Duration::from_secs(3), stream.read(&mut buf)).await {
                Ok(Ok(n)) if n > 0 => Some(
                    String::from_utf8_lossy(&buf[..n])
                        .lines()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                ),
                _ => None,
            };
            SshProbeResult {
                reachable: true,
                address: addr,
                banner,
                rtt_ms: start.elapsed().as_millis() as u64,
                error: None,
            }
        }
        Ok(Err(e)) => SshProbeResult {
            reachable: false,
            address: addr,
            banner: None,
            rtt_ms: start.elapsed().as_millis() as u64,
            error: Some(e.to_string()),
        },
        Err(_) => SshProbeResult {
            reachable: false,
            address: addr,
            banner: None,
            rtt_ms: start.elapsed().as_millis() as u64,
            error: Some("SSH TCP connect timed out after 5s".to_string()),
        },
    }
}

fn format_ssh_sha256(key_openssh: &str) -> String {
    let raw = key_openssh.split_whitespace().nth(1).unwrap_or(key_openssh);
    let blob = BASE64
        .decode(raw)
        .unwrap_or_else(|_| raw.as_bytes().to_vec());
    let digest = Sha256::digest(&blob);
    let hex_bytes: Vec<String> = digest.iter().map(|b| format!("{b:02X}")).collect();
    format!("ssh-sha256 {}", hex_bytes.join(":"))
}

fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

struct NativeSshHandler {
    vault: Arc<NativeVault>,
    pin_key: String,
    expected: Option<String>,
    seen_fingerprint: Arc<std::sync::Mutex<String>>,
    reject_reason: Arc<std::sync::Mutex<Option<String>>>,
}

impl client::Handler for NativeSshHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::ssh_key::PublicKey,
    ) -> Result<bool, Self::Error> {
        let Ok(openssh) = server_public_key.to_openssh() else {
            return Ok(false);
        };
        let legacy = format_ssh_sha256(&openssh);
        let fp = server_public_key
            .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
            .to_string();
        let checked = self.check_and_record(&fp, &legacy);
        if let Err(reason) = checked {
            if let Ok(mut r) = self.reject_reason.lock() {
                *r = Some(reason);
            }
            return Ok(false);
        }
        if let Ok(mut seen) = self.seen_fingerprint.lock() {
            *seen = fp;
        }
        Ok(true)
    }
}

impl NativeSshHandler {
    fn check_and_record(&self, fp: &str, legacy: &str) -> Result<(), String> {
        let mismatch = "SSH host key changed. Verify it on the host before reconnecting.";
        let unavailable = "SSH trust storage unavailable";
        let expected = self
            .expected
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if expected.is_some_and(|s| s != fp && !s.eq_ignore_ascii_case(legacy)) {
            return Err(mismatch.into());
        }
        let old = self
            .vault
            .secret_get(&self.pin_key)
            .map_err(|_| unavailable)?;
        if old
            .as_deref()
            .is_some_and(|s| s != fp && !s.eq_ignore_ascii_case(legacy))
        {
            return Err(mismatch.into());
        }
        let binding = format!(
            "ssh-key:{}",
            hex::encode(Sha256::digest(self.pin_key.as_bytes()))
        );
        let pins = self.vault.list_pinned_hosts().map_err(|_| unavailable)?;
        let sha = legacy.trim_start_matches("ssh-sha256 ");
        if let Some(saved) = pins.get(&binding) {
            if !rover_crypto::verify_fingerprint(saved, sha) {
                return Err(mismatch.into());
            }
        } else if old.is_none() && expected.is_none() {
            return Err(format!("SSH_CONFIRM:{fp}"));
        }
        self.vault
            .pin_host(&binding, sha)
            .map_err(|_| unavailable)?;
        Ok(())
    }
}

async fn ssh_exec(
    session: &client::Handle<NativeSshHandler>,
    cmd: &str,
    input: &[u8],
) -> Result<(u32, String), String> {
    timeout(Duration::from_secs(10), async {
        let mut channel = session
            .channel_open_session()
            .await
            .map_err(|_| "SSH session unavailable")?;
        channel
            .exec(true, cmd)
            .await
            .map_err(|_| "SSH exec unavailable")?;
        if !input.is_empty() {
            channel
                .data(input)
                .await
                .map_err(|_| "SSH request failed")?;
        }
        channel.eof().await.map_err(|_| "SSH channel unavailable")?;
        let mut bytes = 0;
        let mut output = Vec::new();
        let mut status = None;
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    bytes += data.len();
                    if bytes > 32768 {
                        return Err("SSH response too large".into());
                    }
                    output.extend_from_slice(&data);
                }
                ChannelMsg::ExtendedData { data, .. } => {
                    bytes += data.len();
                    if bytes > 32768 {
                        return Err("SSH response too large".into());
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Failure | ChannelMsg::ExitSignal { .. } => {
                    return Err("SSH command failed".into())
                }
                // OpenSSH may deliver the status after EOF.
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((
            status.ok_or("SSH command did not complete")?,
            String::from_utf8(output).map_err(|_| "Invalid SSH response")?,
        ))
    })
    .await
    .map_err(|_| "SSH command timed out".to_string())?
}

fn expand_tilde(path: &str) -> PathBuf {
    let trimmed = path.trim();
    if let Some(rest) = trimmed.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Pure-Rust `russh` bare-metal SSH bootstrap usable identically on Android, Windows, macOS, and Linux.
/// Connects directly over SSH, verifies/pins the SSH host key fingerprint in `NativeVault`,
/// and returns an opaque reference to a loopback TLS tunnel.
/// SSH must attest the server key before we offer any user credential.
pub async fn bootstrap_ssh_host(
    vault: Arc<NativeVault>,
    req: SshBootstrapRequest,
    gateways: &Gateways,
) -> Result<SshBootstrapResult, String> {
    timeout(Duration::from_secs(50), bootstrap(vault, req, gateways))
        .await
        .map_err(|_| "SSH setup timed out".to_string())?
}

async fn bootstrap(
    vault: Arc<NativeVault>,
    req: SshBootstrapRequest,
    gateways: &Gateways,
) -> Result<SshBootstrapResult, String> {
    let host = req.hostname.trim().to_ascii_lowercase();
    let user = req.user.trim().to_string();
    if host.is_empty()
        || host.len() > 255
        || host.starts_with('-')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b':' | b'_' | b'-'))
        || user.is_empty()
        || user.len() > 128
        || user.chars().any(char::is_control)
    {
        return Err("SSH hostname and user are required".into());
    }
    if req.install_url.is_some() || req.coord_url.is_some() {
        return Err("Use the verified proverd installation on the host".into());
    }
    let port = if req.port == 0 { 22 } else { req.port };
    let remote_port = req.remote_port.unwrap_or(0);
    let mut logs = Vec::new();

    let seen_fp = Arc::new(std::sync::Mutex::new(String::new()));
    let reject_reason = Arc::new(std::sync::Mutex::new(None));
    let handler = NativeSshHandler {
        vault: vault.clone(),
        pin_key: format!("ssh_host:{host}:{port}"),
        expected: req.expected_host_key_sha256.clone(),
        seen_fingerprint: seen_fp.clone(),
        reject_reason: reject_reason.clone(),
    };

    let config = Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(45)),
        keepalive_interval: Some(Duration::from_secs(15)),
        keepalive_max: 3,
        ..Default::default()
    });
    let mut session = timeout(
        Duration::from_secs(12),
        client::connect(config, (host.as_str(), port), handler),
    )
    .await
    .map_err(|_| format!("SSH handshake with {host}:{port} timed out"))?
    .map_err(|e| {
        if let Ok(r) = reject_reason.lock() {
            if let Some(reason) = r.as_ref() {
                return reason.clone();
            }
        }
        format!("SSH connect failed: {e}")
    })?;

    let host_key_fp = seen_fp.lock().map(|g| g.clone()).unwrap_or_default();
    if host_key_fp.is_empty() {
        return Err("SSH host identity missing".into());
    }
    logs.push(format!("Verified SSH host {host}:{port} ({host_key_fp})"));

    // Authenticate via PEM key, local identity file, or password.
    let mut authed = false;
    let pass_ref = req.passphrase.as_deref().filter(|s| !s.is_empty());
    if let Some(pem) = req
        .private_key_pem
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
        let key = decode_secret_key(pem, pass_ref)
            .map_err(|_| "Invalid SSH private key or passphrase")?;
        let best_hash = session
            .best_supported_rsa_hash()
            .await
            .ok()
            .flatten()
            .flatten();
        let res = session
            .authenticate_publickey(&user, PrivateKeyWithHashAlg::new(Arc::new(key), best_hash))
            .await
            .map_err(|e| format!("SSH public-key auth failed: {e}"))?;
        authed = matches!(res, AuthResult::Success);
    }
    if !authed {
        if let Some(id_file) = req
            .identity_file
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let path = expand_tilde(id_file);
            if path.is_file() {
                let key = load_secret_key(&path, pass_ref)
                    .map_err(|_| "Invalid SSH identity file or passphrase")?;
                let best_hash = session
                    .best_supported_rsa_hash()
                    .await
                    .ok()
                    .flatten()
                    .flatten();
                let res = session
                    .authenticate_publickey(
                        &user,
                        PrivateKeyWithHashAlg::new(Arc::new(key), best_hash),
                    )
                    .await
                    .map_err(|e| format!("SSH key auth failed: {e}"))?;
                authed = matches!(res, AuthResult::Success);
            }
        }
    }
    if !authed {
        if let Some(pw) = req.password.as_deref().filter(|s| !s.is_empty()) {
            let res = session
                .authenticate_password(&user, pw)
                .await
                .map_err(|e| format!("SSH password auth failed: {e}"))?;
            authed = matches!(res, AuthResult::Success);
        }
    }
    if !authed {
        return Err(
            "SSH authentication failed: provide a valid OpenSSH private key, identityFile, or password"
                .into(),
        );
    }
    logs.push(format!("Authenticated as {user}@{host}"));

    let (status,info)=ssh_exec(&session,r#"uname -s; uname -m; if [ -x "$HOME/.prover/bin/proverd" ]; then echo "$HOME/.prover/bin/proverd"; elif command -v proverd >/dev/null 2>&1; then command -v proverd; else exit 1; fi"#,&[]).await?;
    let mut lines = info.lines().map(str::trim);
    let remote_os = lines.next().unwrap_or_default().to_ascii_lowercase();
    let remote_arch = lines.next().unwrap_or_default().to_owned();
    let proverd_path = lines.next().unwrap_or_default().to_owned();
    if status != 0
        || !proverd_path.starts_with('/')
        || proverd_path.chars().any(char::is_control)
        || lines.next().is_some()
    {
        return Err("Install proverd on the SSH host in PATH or ~/.prover/bin".into());
    }
    let bin = shell_single_quote(&proverd_path);
    let (status, version) = ssh_exec(&session, &format!("{bin} --version"), &[]).await?;
    let proverd_version = version
        .strip_prefix("proverd ")
        .and_then(|s| s.split_whitespace().next())
        .filter(|v| {
            status == 0
                && v.len() <= 48
                && v.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
        })
        .ok_or("Could not verify remote proverd version")?
        .to_owned();
    let binding = hex::encode(Sha256::digest(
        format!("{host}:{port}/{user}/{host_key_fp}").as_bytes(),
    ));
    let token = gateways.credential(&vault, &binding).await?;
    let digest = hex::encode(Sha256::digest(token.as_bytes()));
    let request = format!("{bin} --ssh-request");
    let mut reply = ssh_exec(&session, &request, digest.as_bytes()).await?;
    let started = reply.0 == 3;
    if started {
        let start_cmd=format!("umask 077; nohup {bin} --listen 127.0.0.1:{remote_port} --bind local --direct-only --tls </dev/null >/dev/null 2>&1 &");
        let (rc, _) = ssh_exec(&session, &start_cmd, &[]).await?;
        if rc != 0 {
            return Err("Could not start proverd".into());
        }
        for _ in 0..15 {
            tokio::time::sleep(Duration::from_millis(300)).await;
            reply = ssh_exec(&session, &request, digest.as_bytes()).await?;
            if reply.0 != 3 {
                break;
            }
        }
    }
    if reply.0 != 0 {
        return Err("Enable Local tunnel in Remote access or run an updated proverd with loopback TLS on the host".into());
    }
    let receipt = gateway::Receipt::parse(&reply.1)?;
    vault.check_host_pin("ssh", Some(&receipt.node_id), &receipt.fingerprint, None)?;
    let mut result = SshBootstrapResult {
        ok: true,
        host_key_fingerprint: host_key_fp,
        remote_os,
        remote_arch,
        proverd_path,
        proverd_version,
        started,
        expected_host: receipt.node_id.clone(),
        dtls_fingerprint: receipt.fingerprint.clone(),
        device_id: receipt.device_id.clone(),
        access: receipt.access.clone(),
        gateway_id: String::new(),
        logs,
    };
    result.gateway_id = gateways.register(session, receipt, token).await?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_ssh_config() {
        let cfg = r#"
# Comment
Host hk-bastion
  HostName 203.0.113.10
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  ProxyJump jump.internal

Host *
  ServerAliveInterval 60
"#;
        let parsed = parse_ssh_config_text(cfg);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].alias, "hk-bastion");
        assert_eq!(parsed[0].hostname, "203.0.113.10");
        assert_eq!(parsed[0].user.as_deref(), Some("deploy"));
        assert_eq!(parsed[0].port, 2222);
        assert_eq!(parsed[0].proxy_jump.as_deref(), Some("jump.internal"));
    }

    #[test]
    fn validates_shell_quoting() {
        assert_eq!(
            shell_single_quote("foo'bar;rm -rf /"),
            "'foo'\\''bar;rm -rf /'"
        );
    }

    #[test]
    fn formats_ssh_host_key_sha256_deterministically() {
        let fp = format_ssh_sha256("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyData comment");
        assert!(fp.starts_with("ssh-sha256 "));
        assert_eq!(fp.split(':').count(), 32);
    }
}
#[cfg(test)]
mod loopback_tests;
