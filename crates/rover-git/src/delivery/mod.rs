//! Host-owned snapshots and compare-and-swap delivery. Clients supply only
//! workspace IDs and selection IDs, never patch bodies, file contents or paths to write.
mod baseline;
mod evidence;
pub use evidence::CandidateVerification;
mod journal;
mod merge;
mod verify;
pub use baseline::{Baseline, SnapshotProposal};
pub use journal::{DeliveryReceipt, Recovery, RestorePreview};
pub use merge::{Choice, Comparison, Composition};
pub use verify::{script_environment, Suite, Validation};

use crate::config::rand_hex;
use crate::{GitError, GitManager, GitResult};
use rover_protocol::Worktree;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    time::Duration,
};

const MAX_FILE: usize = 1_048_576;
const MAX_BATCH: usize = 8 * MAX_FILE;
const MAX_PATHS: usize = 1024;
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct Image {
    text: String,
    executable: bool,
}
type Contents = BTreeMap<String, Option<Image>>;

fn changed() -> GitError {
    GitError::Conflict("Files or selection changed. Refresh the comparison before applying.".into())
}
fn unsafe_file() -> GitError {
    GitError::PermissionDenied(
        "Unsupported, shared, linked, binary or protected file in selection".into(),
    )
}
fn limit() -> GitError {
    GitError::InvalidParams("Selection too large. Narrow the comparison.".into())
}
fn digest<T: Serialize>(v: &T) -> GitResult<String> {
    let data = serde_json::to_vec(v).map_err(|_| changed())?;
    Ok(hex::encode(Sha256::digest(data)))
}
fn safe_path(path: &str) -> bool {
    crate::confined::literal(path)
        && !path.contains(['\\', ':'])
        && path.len() <= 1024
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part.trim() == part
                && !part.ends_with('.')
                && !matches!(
                    part.to_ascii_lowercase().as_str(),
                    ".git" | "git~1" | ".hg" | ".svn"
                )
        })
}
pub(crate) fn excluded(path: &str, shared: &[String]) -> bool {
    let lower = path.to_ascii_lowercase();
    !safe_path(path)
        || shared.iter().any(|s| {
            lower == *s
                || lower
                    .strip_prefix(s)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
        || lower.split('/').any(|part| {
            part.starts_with(".env")
                || part.starts_with(".prism-delivery-")
                || matches!(
                    part,
                    "node_modules"
                        | ".ssh"
                        | ".gnupg"
                        | ".aws"
                        | ".config"
                        | ".npmrc"
                        | ".netrc"
                        | ".pypirc"
                        | ".docker"
                        | ".kube"
                        | ".bih"
                        | ".venv"
                        | "target"
                        | "__pycache__"
                        | "credentials.json"
                        | "auth.json"
                        | "id_rsa"
                        | "id_ed25519"
                        | "id_ecdsa"
                )
                || [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]
                    .iter()
                    .any(|s| part.ends_with(s))
        })
}

pub(crate) fn validate_merge_paths(raw: &str, shared: &[String]) -> GitResult<()> {
    if raw.is_empty() {
        return Ok(());
    }
    let mut entries = raw.strip_suffix('\0').ok_or_else(changed)?.split('\0');
    let mut count = 0;
    while let Some(header) = entries.next() {
        let mut fields = header.strip_prefix(':').ok_or_else(changed)?.split(' ');
        for _ in 0..2 {
            if !matches!(fields.next(), Some("000000" | "100644" | "100755")) {
                return Err(unsafe_file());
            }
        }
        for _ in 0..2 {
            if !fields.next().is_some_and(|s| {
                matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
            }) {
                return Err(changed());
            }
        }
        if !matches!(fields.next(), Some("M" | "A" | "D")) || fields.next().is_some() {
            return Err(unsafe_file());
        }
        let path = entries.next().ok_or_else(changed)?;
        if excluded(path, shared) {
            return Err(unsafe_file());
        }
        count += 1;
        if count > MAX_PATHS {
            return Err(limit());
        }
    }
    Ok(())
}

fn read_image(root: &Path, path: &str) -> GitResult<Option<Image>> {
    use std::io::Read;
    if !safe_path(path) {
        return Err(unsafe_file());
    }
    let file = match crate::confined::open(root, path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut p = root.to_owned();
            for part in path.split('/') {
                p.push(part);
                match p.symlink_metadata() {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Ok(m) if m.is_dir() && !m.is_symlink() => {}
                    _ => return Err(unsafe_file()),
                }
            }
            return Err(changed());
        }
        _ => return Err(unsafe_file()),
    };
    let meta = file.metadata().map_err(|_| unsafe_file())?;
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 || meta.mode() & 0o7000 != 0 {
            return Err(unsafe_file());
        }
        meta.mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    if meta.len() > MAX_FILE as u64 {
        return Err(limit());
    }
    let mut text = String::new();
    file.take(MAX_FILE as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| unsafe_file())?;
    if text.contains('\0') || text.len() > MAX_FILE {
        return Err(unsafe_file());
    }
    Ok(Some(Image { text, executable }))
}

impl GitManager {
    pub(crate) fn delivery_rules(&self, wt: &Worktree) -> GitResult<Vec<String>> {
        let repo = self.store.get_repository(&wt.repo_id)?;
        let mut dirs = Vec::new();
        for path in [&repo.path, &wt.path] {
            let root = Path::new(path);
            let raw = match crate::confined::read(root, "prover.yaml", 512 * 1024) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(unsafe_file()),
            };
            let cfg: rover_protocol::ProverProjectConfig = serde_yaml_ng::from_slice(&raw)
                .map_err(|_| {
                    GitError::InvalidParams("Cannot validate project sharing rules".into())
                })?;
            if let Some(tree) = cfg.worktree {
                dirs.extend(tree.shared_directories);
            }
        }
        dirs.extend(
            wt.shared_links
                .iter()
                .map(|link| link.relative_path.clone()),
        );
        for s in &mut dirs {
            *s = s.trim().trim_end_matches('/').to_ascii_lowercase();
            if !safe_path(s) {
                return Err(unsafe_file());
            }
        }
        dirs.sort();
        dirs.dedup();
        Ok(dirs)
    }

    async fn delivery_git(&self, root: &Path, args: &[&str]) -> GitResult<Vec<u8>> {
        let mut safe = vec![
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
        ];
        safe.extend_from_slice(args);
        self.run_git_bytes(root, &safe, Duration::from_secs(25))
            .await
    }

    /// Apply the delivery exclusions to both sides of a no-rename raw Git diff.
    /// A merge commit cannot safely omit a protected path while keeping both parents.
    pub fn check_merge_paths(
        &self,
        target: &Worktree,
        source: &Worktree,
        raw: &str,
    ) -> GitResult<()> {
        let mut shared = self.delivery_rules(target)?;
        shared.extend(self.delivery_rules(source)?);
        validate_merge_paths(raw, &shared)
    }

    pub(crate) fn check_delivery_root(&self, wt: &Worktree) -> GitResult<()> {
        self.check_git_idle(wt)?;
        let root = Path::new(&wt.path);
        if !root.is_absolute()
            || root.canonicalize().map_err(|_| unsafe_file())? != root
            || !root.is_dir()
            || !matches!(wt.target_id.as_str(), "" | "local")
        {
            return Err(unsafe_file());
        }
        Ok(())
    }
}

#[cfg(test)]
mod delivery_tests;
