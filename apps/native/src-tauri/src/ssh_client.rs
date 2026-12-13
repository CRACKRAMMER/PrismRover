use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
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
}
