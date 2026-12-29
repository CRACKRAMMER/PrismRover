//! Shared, bounded, non-following content marker for local automation.
use sha2::{Digest,Sha256};
use std::{io::Read,path::Path};

pub fn file_mark(root: &Path, path: &str) -> Result<String, String> {
    // Never read a path supplied by an event. Only a single local root file
    // explicitly selected at publication, and never credentials/metadata.
    if path.starts_with('.')
        || path.len() > 160
        || path.contains(['\\', '/', ':'])
        || path.chars().any(char::is_control)
        || ![".csv", ".bihx", ".md", ".txt", ".json", ".xlsx"]
            .iter()
            .any(|s| path.ends_with(s))
    {
        return Err("select a supported non-hidden file in the project root".into());
    }
    let mut file =
        crate::open_regular_file(root, path).map_err(|_| "source file missing or unsafe")?;
    let prev = file.metadata().map_err(|_| "file metadata unavailable")?;
    const MAX: u64 = 8 * 1024 * 1024;
    if prev.len() > MAX {
        return Err("watch files up to 8 MiB".into());
    }
    let mut sha = Sha256::new();
    let mut buf = [0u8; 16384];
    let mut total = 0;
    loop {
        let n = file.read(&mut buf).map_err(|_| "cannot inspect source")?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > MAX {
            return Err("source is changing".into());
        }
        sha.update(&buf[..n]);
    }
    let after = file.metadata().map_err(|_| "file metadata unavailable")?;
    if prev.len() != total || prev.modified().ok() != after.modified().ok() {
        return Err("source is changing".into());
    }
    Ok(hex::encode(sha.finalize()))
}

