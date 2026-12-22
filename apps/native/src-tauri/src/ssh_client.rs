use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use crate::storage::NativeVault;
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    #[serde(default = "default_true")]
    pub trust_on_first_use: bool,
    #[serde(default)]
    pub remote_port: Option<u16>,
    #[serde(default)]
    pub coord_url: Option<String>,
    #[serde(default)]
    pub install_url: Option<String>,
}

fn default_true() -> bool {
    true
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
    pub remote_ws_url: Option<String>,
    pub dtls_fingerprint: Option<String>,
    pub auth_token: Option<String>,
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

fn validate_https_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = url::Url::parse(trimmed).map_err(|e| format!("invalid URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("install/coord URL must use https://".into());
    }
    Ok(parsed.to_string())
}

struct NativeSshHandler {
    vault: Arc<NativeVault>,
    pin_key: String,
    expected: Option<String>,
    tofu: bool,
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
        let fp = format_ssh_sha256(&openssh);
        if let Ok(mut g) = self.seen_fingerprint.lock() {
            *g = fp.clone();
        }
        if let Some(ref exp) = self.expected {
            if !exp.trim().is_empty() && !exp.trim().eq_ignore_ascii_case(&fp) {
                if let Ok(mut r) = self.reject_reason.lock() {
                    *r = Some(format!(
                        "SSH host key mismatch: expected {}, got {fp}",
                        exp.trim()
                    ));
                }
                return Ok(false);
            }
        }
        if let Ok(Some(saved)) = self.vault.secret_get(&self.pin_key) {
            if !saved.eq_ignore_ascii_case(&fp) {
                if let Ok(mut r) = self.reject_reason.lock() {
                    *r = Some(format!(
                        "SSH host key changed (possible MITM): pinned {saved}, got {fp}"
                    ));
                }
                return Ok(false);
            }
            return Ok(true);
        }
        if !self.tofu {
            if let Ok(mut r) = self.reject_reason.lock() {
                *r = Some(format!(
                    "SSH host key {fp} is unknown and trustOnFirstUse is disabled"
                ));
            }
            return Ok(false);
        }
        let _ = self.vault.secret_set(&self.pin_key, &fp);
        Ok(true)
    }
}

async fn ssh_exec(
    session: &client::Handle<NativeSshHandler>,
    cmd: &str,
    timeout_secs: u64,
) -> Result<(i32, String, String), String> {
    let mut channel = session
        .channel_open_session()
        .await
        .map_err(|e| format!("open ssh channel: {e}"))?;
    channel
        .exec(true, cmd)
        .await
        .map_err(|e| format!("ssh exec: {e}"))?;

    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut exit_code = 0i32;

    let read_fut = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { ref data } => stdout.extend_from_slice(data),
                ChannelMsg::ExtendedData { ref data, ext } => {
                    if ext == 1 {
                        stderr.extend_from_slice(data);
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => exit_code = exit_status as i32,
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    };
    timeout(Duration::from_secs(timeout_secs), read_fut)
        .await
        .map_err(|_| format!("SSH command timed out after {timeout_secs}s"))?;

    Ok((
        exit_code,
        String::from_utf8_lossy(&stdout).into_owned(),
        String::from_utf8_lossy(&stderr).into_owned(),
    ))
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
/// probes remote OS/Arch, ensures `proverd` is installed and running with TLS, and returns
/// the host's pinned ECDSA P-256 `dtlsFingerprint` and `authToken` so the client can immediately connect.
pub async fn bootstrap_ssh_host(
    vault: Arc<NativeVault>,
    req: SshBootstrapRequest,
) -> Result<SshBootstrapResult, String> {
    let host = req.hostname.trim().to_string();
    let user = req.user.trim().to_string();
    if host.is_empty() || user.is_empty() {
        return Err("SSH hostname and user are required".into());
    }
    let port = if req.port == 0 { 22 } else { req.port };
    let remote_port = req.remote_port.unwrap_or(7420);
    let mut logs = Vec::new();

    let seen_fp = Arc::new(std::sync::Mutex::new(String::new()));
    let reject_reason = Arc::new(std::sync::Mutex::new(None));
    let handler = NativeSshHandler {
        vault: vault.clone(),
        pin_key: format!("ssh_host:{host}:{port}"),
        expected: req.expected_host_key_sha256.clone(),
        tofu: req.trust_on_first_use,
        seen_fingerprint: seen_fp.clone(),
        reject_reason: reject_reason.clone(),
    };

    let config = Arc::new(client::Config {
        inactivity_timeout: Some(Duration::from_secs(30)),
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
    logs.push(format!("Verified SSH host {host}:{port} ({host_key_fp})"));

    // Authenticate via PEM key, local identity file, or password.
    let mut authed = false;
    let pass_ref = req.passphrase.as_deref().filter(|s| !s.is_empty());
    if let Some(pem) = req.private_key_pem.as_deref().filter(|s| !s.trim().is_empty()) {
        let key = decode_secret_key(pem, pass_ref)
            .map_err(|e| format!("decode SSH private key: {e}"))?;
        let best_hash = session.best_supported_rsa_hash().await.ok().flatten().flatten();
        let res = session
            .authenticate_publickey(&user, PrivateKeyWithHashAlg::new(Arc::new(key), best_hash))
            .await
            .map_err(|e| format!("SSH public-key auth failed: {e}"))?;
        authed = matches!(res, AuthResult::Success);
    }
    if !authed {
        if let Some(id_file) = req.identity_file.as_deref().filter(|s| !s.trim().is_empty()) {
            let path = expand_tilde(id_file);
            if path.is_file() {
                let key = load_secret_key(&path, pass_ref)
                    .map_err(|e| format!("load SSH key {}: {e}", path.display()))?;
                let best_hash = session.best_supported_rsa_hash().await.ok().flatten().flatten();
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

    // Probe remote OS / Arch
    let (_, uname_out, _) = ssh_exec(&session, "uname -s; uname -m", 10).await?;
    let mut lines = uname_out.lines().map(str::trim);
    let remote_os = lines.next().unwrap_or("unknown").to_lowercase();
    let remote_arch = match lines.next().unwrap_or("unknown") {
        "x86_64" | "amd64" => "amd64",
        "aarch64" | "arm64" => "arm64",
        other => other,
    }
    .to_string();
    logs.push(format!("Detected remote platform: {remote_os}/{remote_arch}"));

    // Locate proverd binary
    let (_, bin_out, _) = ssh_exec(
        &session,
        "if [ -x \"$HOME/.prover/bin/proverd\" ]; then echo \"$HOME/.prover/bin/proverd\"; elif command -v proverd >/dev/null 2>&1; then command -v proverd; fi",
        10,
    )
    .await?;
    let mut proverd_path = bin_out
        .lines()
        .last()
        .unwrap_or("")
        .trim()
        .to_string();
    if proverd_path.chars().any(|c| c.is_control()) {
        return Err("unexpected control characters in remote proverd path".into());
    }

    if proverd_path.is_empty() {
        if let Some(raw_url) = req.install_url.as_deref().filter(|s| !s.trim().is_empty()) {
            let safe_url = validate_https_url(raw_url)?;
            let quoted = shell_single_quote(&safe_url);
            let install_cmd = format!(
                "mkdir -p \"$HOME/.prover/bin\" && (curl -fsSL {quoted} -o \"$HOME/.prover/bin/proverd\" || wget -qO \"$HOME/.prover/bin/proverd\" {quoted}) && chmod 755 \"$HOME/.prover/bin/proverd\" && echo \"$HOME/.prover/bin/proverd\""
            );
            let (code, out, err) = ssh_exec(&session, &install_cmd, 90).await?;
            if code != 0 {
                return Err(format!("Remote proverd download failed ({code}): {err}"));
            }
            proverd_path = out.trim().to_string();
            logs.push(format!("Installed proverd to {proverd_path}"));
        } else {
            return Err(format!(
                "proverd not found on {host} ({remote_os}/{remote_arch}). Install proverd to ~/.prover/bin/proverd or supply an HTTPS installUrl."
            ));
        }
    }

    let (_, ver_out, _) = ssh_exec(
        &session,
        &format!("{} --version 2>&1 || true", shell_single_quote(&proverd_path)),
        10,
    )
    .await?;
    let proverd_version = ver_out.lines().next().unwrap_or("").trim().to_string();
    logs.push(format!("Found proverd: {proverd_path} ({proverd_version})"));

    // Start proverd if not already active (TLS enabled for zero-CA pinned direct connection).
    let mut extra_flags = format!("--listen 0.0.0.0:{remote_port} --tls");
    if let Some(raw_coord) = req.coord_url.as_deref().filter(|s| !s.trim().is_empty()) {
        let safe_coord = validate_https_url(raw_coord)?;
        extra_flags.push_str(&format!(" --coord {}", shell_single_quote(&safe_coord)));
    }
    let start_cmd = format!(
        "if ! pgrep -x proverd >/dev/null 2>&1; then nohup {} {extra_flags} >/tmp/proverd-bootstrap.log 2>&1 </dev/null & sleep 1.2; echo STARTED; else echo RUNNING; fi",
        shell_single_quote(&proverd_path)
    );
    let (_, start_out, _) = ssh_exec(&session, &start_cmd, 15).await?;
    let started = start_out.contains("STARTED") || start_out.contains("RUNNING");
    logs.push(format!("Remote proverd state: {}", start_out.trim()));

    // Read remote daemon.json to discover pinned ECDSA P-256 fingerprint & auth token
    let (_, rt_out, _) = ssh_exec(
        &session,
        "for p in \"$HOME/.local/share/prism-rover/daemon.json\" \"$HOME/.prover/daemon.json\" \"$HOME/Library/Application Support/prism-rover/daemon.json\"; do if [ -f \"$p\" ]; then cat \"$p\"; break; fi; done",
        10,
    )
    .await?;

    let mut dtls_fp = None;
    let mut auth_token = None;
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(rt_out.trim()) {
        dtls_fp = v
            .get("dtlsFingerprint")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        auth_token = v
            .get("authToken")
            .and_then(|x| x.as_str())
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        if let Some(ref fp) = dtls_fp {
            let _ = vault.pin_host(&host, fp);
            logs.push(format!("Pinned remote TLS certificate fingerprint: {fp}"));
        }
    }

    let _ = session
        .disconnect(russh::Disconnect::ByApplication, "", "en")
        .await;

    Ok(SshBootstrapResult {
        ok: true,
        host_key_fingerprint: host_key_fp,
        remote_os,
        remote_arch,
        proverd_path,
        proverd_version,
        started,
        remote_ws_url: Some(format!("wss://{host}:{remote_port}/ws")),
        dtls_fingerprint: dtls_fp,
        auth_token,
        logs,
    })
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
    fn validates_https_and_shell_quoting() {
        assert!(validate_https_url("https://github.com/CRACKRAMMER/PrismRover/releases/download/v0.2.0/proverd").is_ok());
        assert!(validate_https_url("http://insecure.example.com/proverd").is_err());
        assert!(validate_https_url("file:///etc/passwd").is_err());
        assert_eq!(shell_single_quote("foo'bar;rm -rf /"), "'foo'\\''bar;rm -rf /'");
    }

    #[test]
    fn formats_ssh_host_key_sha256_deterministically() {
        let fp = format_ssh_sha256("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyData comment");
        assert!(fp.starts_with("ssh-sha256 "));
        assert_eq!(fp.split(':').count(), 32);
    }
}
