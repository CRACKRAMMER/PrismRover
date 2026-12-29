//! OpenSSH `known_hosts` host-key verification and atomic recording
//! (plain hostname, `[host]:port`, and SHA-1 HMAC `|1|salt|hash` entries).

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKeyPolicy {
    Confirm,
    Strict,
}

impl HostKeyPolicy {
    /// This client always requires either a matching known key or a
    /// confirmation. In particular "no" must not disable host verification.
    pub fn from_ssh_config(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "ask" | "accept-new" | "no" | "off" => Self::Confirm,
            _ => Self::Strict,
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
    match std::fs::metadata(path) {
        Ok(m) if !m.is_file() || m.len() > 16 * 1024 * 1024 => {
            return Err("invalid known_hosts file".into())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && path.is_symlink() => {
            return Err("broken known_hosts link".into())
        }
        _ => {}
    }
    let raw = match std::fs::read_to_string(path) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(KnownHostStatus::Unknown),
        Err(e) => return Err(format!("read known_hosts {}: {e}", path.display())),
    };
    let target = format_host_token(host, port);
    let mut mismatch = None;
    let mut matched = false;
    for (idx, line) in raw.lines().enumerate() {
        let mut parts = line.split_whitespace();
        let Some(first) = parts.next() else { continue };
        if first.starts_with('#') {
            continue;
        }
        let (marker, patterns) = if first.starts_with('@') {
            (first, parts.next().ok_or("missing known_hosts pattern")?)
        } else {
            ("", first)
        };
        if !host_column_matches(patterns, &target) {
            continue;
        }
        let kind = parts.next().ok_or("missing known_hosts key type")?;
        let data = parts.next().ok_or("missing known_hosts key")?;
        // A revoked key wins even if a matching entry appeared earlier.
        if marker == "@revoked" && data == key_base64 {
            return Err("revoked SSH host key".into());
        }
        if marker.is_empty() && kind == key_type && data == key_base64 {
            matched = true;
        } else if mismatch.is_none() {
            mismatch = Some(KnownHostStatus::Mismatch {
                expected_key: format!("{kind} {data}"),
                line: idx + 1,
            });
        }
    }
    if matched {
        Ok(KnownHostStatus::Matched)
    } else {
        Ok(mismatch.unwrap_or(KnownHostStatus::Unknown))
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
    if !valid_host(host)
        || [key_type, key_base64]
            .iter()
            .any(|s| s.is_empty() || s.contains(char::is_whitespace))
    {
        return Err("invalid SSH host key".into());
    }
    if path.is_symlink() {
        return Err("refusing to append to a symbolic link".into());
    }
    match check_known_host(path, host, port, key_type, key_base64)? {
        KnownHostStatus::Matched => return Ok(()),
        KnownHostStatus::Mismatch { .. } => return Err("host key changed".into()),
        KnownHostStatus::Unknown => {}
    }
    if let Some(parent) = path.parent() {
        let mut dirs = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            dirs.mode(0o700);
        }
        dirs.recursive(true)
            .create(parent)
            .map_err(|e| format!("create ssh dir: {e}"))?;
    }
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("open known_hosts: {e}"))?;
    if file.metadata().is_ok_and(|m| m.len() > 0) {
        writeln!(file).map_err(|e| format!("write known_hosts: {e}"))?;
    }
    let token = format_host_token(host, port);
    writeln!(file, "{token} {key_type} {key_base64}")
        .map_err(|e| format!("write known_hosts: {e}"))?;
    Ok(())
}

pub(crate) fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return !ip.is_unspecified();
    }
    !host.starts_with(['-', '.'])
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
}

fn host_column_matches(hosts_col: &str, target: &str) -> bool {
    let mut matched = false;
    for raw in hosts_col.split(',') {
        let pattern = raw.strip_prefix('!').unwrap_or(raw);
        let hit = if let Some(hashed) = pattern.strip_prefix("|1|") {
            hashed.split_once('|').is_some_and(|(salt_b64, hash_b64)| {
                if let (Ok(salt), Ok(expected)) =
                    (STANDARD.decode(salt_b64), STANDARD.decode(hash_b64))
                {
                    hmac_sha1(&salt, target.as_bytes()).as_slice() == expected.as_slice()
                } else {
                    false
                }
            })
        } else {
            crate::config_parser::wildcard_match(
                &pattern.to_ascii_lowercase(),
                &target.to_ascii_lowercase(),
            )
        };
        if hit {
            if raw.starts_with('!') {
                return false;
            }
            matched = true;
        }
    }
    matched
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
        for (slot, &word) in w.iter_mut().zip(chunk.as_chunks::<4>().0) {
            *slot = u32::from_be_bytes(word);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn openssh_hashed_host_matches_only_the_expected_port_and_key() {
        // OpenSSH format fixture for [build.example.invalid]:2222, generated
        // independently with Python hmac.digest and the bytes 0..20 as salt.
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("known_hosts");
        std::fs::write(
            &file,
            "|1|AAECAwQFBgcICQoLDA0ODxAREhM=|krMJqPCysDcSUa85eP9Kch2F5bI= ssh-ed25519 original\n",
        )
        .unwrap();
        let lookup = |port, key| {
            check_known_host(&file, "build.example.invalid", port, "ssh-ed25519", key).unwrap()
        };
        assert_eq!(lookup(2222, "original"), KnownHostStatus::Matched);
        assert_eq!(lookup(22, "original"), KnownHostStatus::Unknown);
        assert!(matches!(
            lookup(2222, "other"),
            KnownHostStatus::Mismatch { line: 1, .. }
        ));
    }

    #[test]
    fn revocations_override_matches_and_unknown_algorithms_do_not_reset_trust() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("known_hosts");
        std::fs::write(
            &file,
            "server ssh-ed25519 original\n@revoked * ssh-ed25519 original\n",
        )
        .unwrap();
        assert!(check_known_host(&file, "server", 22, "ssh-ed25519", "original").is_err());
        assert!(matches!(
            check_known_host(&file, "server", 22, "ssh-rsa", "different").unwrap(),
            KnownHostStatus::Mismatch { .. }
        ));
        assert!(record_known_host(&file, "server", 22, "ssh-rsa", "different").is_err());
        assert!(record_known_host(&file, "host\nbad", 22, "ssh-rsa", "other").is_err());
        assert!(!host_column_matches("*,!server", "server"));
        assert_eq!(
            HostKeyPolicy::from_ssh_config("off"),
            HostKeyPolicy::Confirm
        );
    }

    #[cfg(unix)]
    #[test]
    fn recording_never_chmods_existing_directories_or_appends_through_symlinks() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let host_dir = dir.path().join("host");
        std::fs::create_dir(&host_dir).unwrap();
        std::fs::set_permissions(&host_dir, std::fs::Permissions::from_mode(0o750)).unwrap();
        let file = host_dir.join("known_hosts");
        record_known_host(&file, "server", 22, "ssh-ed25519", "fixture").unwrap();
        assert_eq!(
            std::fs::metadata(&host_dir).unwrap().permissions().mode() & 0o777,
            0o750
        );
        let link = host_dir.join("other");
        symlink(&file, &link).unwrap();
        assert!(record_known_host(&link, "test", 22, "ssh-ed25519", "fixture").is_err());
    }
}
