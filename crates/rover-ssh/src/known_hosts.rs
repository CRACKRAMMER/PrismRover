//! OpenSSH `known_hosts` host-key verification and atomic recording
//! (plain hostname, `[host]:port`, and SHA-1 HMAC `|1|salt|hash` entries).

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyPolicy {
    AcceptNew,
    Strict,
    InsecureIgnore,
}

impl HostKeyPolicy {
    pub fn from_ssh_config(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "yes" => Self::Strict,
            "no" | "off" => Self::InsecureIgnore,
            _ => Self::AcceptNew,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KnownHostStatus {
    Matched,
    Unknown,
    Mismatch { expected_key: String, line: usize },
}

pub fn default_known_hosts_path() -> Option<PathBuf> {
    crate::config_parser::home_dir().map(|h| h.join(".ssh").join("known_hosts"))
}

pub fn format_host_token(host: &str, port: u16) -> String {
    if port == 22 || port == 0 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    }
}

/// Checks whether `(host, port, key_type, key_base64)` matches an entry in `path`.
pub fn check_known_host(
    path: &Path,
    host: &str,
    port: u16,
    key_type: &str,
    key_base64: &str,
) -> Result<KnownHostStatus, String> {
    let raw = match std::fs::read_to_string(path) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(KnownHostStatus::Unknown),
        Err(e) => return Err(format!("read known_hosts {}: {e}", path.display())),
    };
    let target = format_host_token(host, port);
    let mut saw_host_mismatch: Option<(String, usize)> = None;

    for (idx, line) in raw.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('@') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hosts_col) = parts.next() else {
            continue;
        };
        let Some(ktype) = parts.next() else {
            continue;
        };
        let Some(kdata) = parts.next() else {
            continue;
        };
        if !host_column_matches(hosts_col, &target) {
            continue;
        }
        if ktype == key_type && kdata == key_base64 {
            return Ok(KnownHostStatus::Matched);
        }
        if ktype == key_type && saw_host_mismatch.is_none() {
            saw_host_mismatch = Some((format!("{ktype} {kdata}"), idx + 1));
        }
    }

    if let Some((expected_key, line)) = saw_host_mismatch {
        Ok(KnownHostStatus::Mismatch { expected_key, line })
    } else {
        Ok(KnownHostStatus::Unknown)
    }
}

/// Appends a verified host key to `known_hosts` creating parent `~/.ssh` (`0700`) if needed.
pub fn record_known_host(
    path: &Path,
    host: &str,
    port: u16,
    key_type: &str,
    key_base64: &str,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create ssh dir: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("open known_hosts: {e}"))?;
    let token = format_host_token(host, port);
    writeln!(file, "{token} {key_type} {key_base64}")
        .map_err(|e| format!("write known_hosts: {e}"))?;
    Ok(())
}

fn host_column_matches(hosts_col: &str, target: &str) -> bool {
    for pattern in hosts_col.split(',') {
        if let Some(hashed) = pattern.strip_prefix("|1|") {
            if let Some((salt_b64, hash_b64)) = hashed.split_once('|') {
                if let (Ok(salt), Ok(expected)) = (STANDARD.decode(salt_b64), STANDARD.decode(hash_b64))
                {
                    if hmac_sha1(&salt, target.as_bytes()).as_slice() == expected.as_slice() {
                        return true;
                    }
                }
            }
        } else if pattern.eq_ignore_ascii_case(target) {
            return true;
        }
    }
    false
}

/// Pure-Rust HMAC-SHA1 strictly for verifying OpenSSH `|1|salt|hash` known_hosts entries.
fn hmac_sha1(key: &[u8], data: &[u8]) -> [u8; 20] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        let digest = sha1_digest(key);
        k[..20].copy_from_slice(&digest);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Vec::with_capacity(64 + data.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(data);
    let inner_hash = sha1_digest(&inner);

    let mut outer = Vec::with_capacity(64 + 20);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1_digest(&outer)
}

fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let bit_len = (data.len() as u64) * 8;
    let mut padded = data.to_vec();
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in chunk.chunks_exact(4).take(16).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A827999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDCu32),
                _ => (b ^ c ^ d, 0xCA62C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}
