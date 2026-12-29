//! Portable Git transfer. Only the uncommitted changes from one verified
//! checkout are exported. The receiver verifies the base and both index
//! transitions before materializing anything in a new private worktree.
mod checkout;
pub use checkout::TransferCheckout;
mod index;
mod probe;
use crate::{delivery, GitManager};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use probe::{check_root, read};
use rover_protocol::Worktree;
use serde::{Deserialize, Serialize};
use std::path::Path;

pub const MAX_UNTRACKED_FILE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TOTAL_UNTRACKED_BYTES: usize = 5 * 1024 * 1024;
const MAX_FILES: usize = 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffUntrackedFile {
    pub rel_path: String,
    pub content_base64: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerHandoffGitBundle {
    pub branch: String,
    pub head_sha: String,
    pub staged_patch: String,
    pub unstaged_patch: String,
    pub untracked_files: Vec<HandoffUntrackedFile>,
    pub skipped_files: Vec<String>,
    pub lfs_blocked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyHandoffGitResult {
    pub applied_staged: bool,
    pub applied_unstaged: bool,
    pub restored_untracked: usize,
    pub warnings: Vec<String>,
}

fn reserved(segment: &str) -> bool {
    let part = segment.to_ascii_lowercase();
    let stem = part.split('.').next().unwrap_or("").trim_end();
    matches!(
        part.as_str(),
        ".lfsconfig"
            | ".gitmodules"
            | ".gitattributes"
            | "prover.yaml"
            | ".gitconfig"
            | ".git-credentials"
    ) || matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
        || stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|d| d.chars().count() == 1 && "0123456789¹²³".contains(d))
        || part.contains(['<', '>', '"', '|', '?', '*'])
}

fn path_allowed(path: &str, shared: &[String]) -> bool {
    !delivery::excluded(path, shared) && !path.split('/').any(reserved)
}

pub fn validate_handoff_rel_path(path: &str) -> Result<String, String> {
    if !path_allowed(path, &[]) {
        return Err("Unsupported, protected or non-portable transfer path.".into());
    }
    Ok(path.to_owned())
}

#[cfg(test)]
fn local_rules(root: &Path) -> Result<Vec<String>, String> {
    let mut rules = Vec::new();
    if let Some((cfg, _)) = crate::config::project_snapshot(root)? {
        if let Some(tree) = cfg.worktree {
            for dir in tree.shared_directories {
                rules.push(crate::config::protected_directory(&dir)?.to_ascii_lowercase());
            }
        }
    }
    Ok(rules)
}

// Parse Git's NUL-separated, no-rename output. Never infer a destination
// from a textual patch header; paths there can be quoted or escaped.
fn tracked(raw: &str, shared: &[String]) -> Result<(), String> {
    delivery::validate_merge_paths(raw, shared)
        .map_err(|_| "Protected or unsupported tracked changes. Transfer the conversation only.")?;
    if raw
        .split_terminator('\0')
        .skip(1)
        .step_by(2)
        .any(|p| !path_allowed(p, shared))
    {
        return Err("Project settings or protected files cannot be transferred.".into());
    }
    Ok(())
}

fn text_patch(patch: &str) -> Result<(), String> {
    if patch
        .lines()
        .any(|line| line == "GIT binary patch" || line.starts_with("Binary files "))
    {
        return Err(
            "Commit tracked binary changes locally or transfer the conversation only.".into(),
        );
    }
    Ok(())
}

fn diff(root: &Path, shared: &[String], cached: bool) -> Result<String, String> {
    let mut args = vec![
        "diff",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--no-relative",
        "--ignore-submodules=none",
    ];
    if cached {
        args.push("--cached");
    }
    let mut stat = args.clone();
    stat.extend(["--raw", "-z", "--no-abbrev", "--"]);
    let checked = read(root, &stat)?;
    tracked(&checked, shared)?;
    args.extend([
        "--full-index",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--binary",
        "--",
    ]);
    let patch = read(root, &args)?;
    text_patch(&patch)?;
    if checked != read(root, &stat)? {
        return Err("Files changed during export. Retry when the checkout is idle.".into());
    }
    Ok(patch)
}

impl GitManager {
    fn handoff_rules(&self, wt: &Worktree) -> Result<Vec<String>, String> {
        let repo = self
            .store
            .get_repository(&wt.repo_id)
            .map_err(|_| "Cannot verify transfer project.")?;
        if repo.kind != "git" {
            return Err("File transfer requires a local Git project.".into());
        }
        self.check_delivery_root(wt)
            .map_err(|_| "Check the selected Git worktree.")?;
        self.delivery_rules(wt)
            .map_err(|_| "Cannot confirm project sharing rules.".to_string())
    }

    pub fn export_transfer(&self, wt: &Worktree) -> Result<PeerHandoffGitBundle, String> {
        let shared = self.handoff_rules(wt)?;
        let bundle = capture(Path::new(&wt.path), &shared)?;
        if shared != self.handoff_rules(wt)? {
            return Err("Project sharing rules changed. Retry the transfer.".into());
        }
        Ok(bundle)
    }
}

#[cfg(test)]
fn export_git_handoff_bundle(root: &Path) -> Result<PeerHandoffGitBundle, String> {
    capture(root, &local_rules(root)?)
}

fn capture(root: &Path, shared: &[String]) -> Result<PeerHandoffGitBundle, String> {
    let head_sha = check_root(root)?;
    let branch = read(root, &["rev-parse", "--abbrev-ref", "HEAD"])?
        .trim_end()
        .to_owned();
    let mut bundle = PeerHandoffGitBundle {
        branch,
        head_sha,
        staged_patch: diff(root, shared, true)?,
        unstaged_patch: diff(root, shared, false)?,
        ..Default::default()
    };
    let raw = read(root, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    let mut total = 0;
    for (i, path) in raw.split_terminator('\0').enumerate() {
        if i >= MAX_FILES {
            return Err("Too many untracked files. Narrow the transfer.".into());
        }
        let mut skip = |reason: &str| {
            if path
                .split('/')
                .any(|s| s.eq_ignore_ascii_case(".lfsconfig"))
            {
                bundle.lfs_blocked = true;
            }
            // Report counts/reasons, never names of omitted private files.
            bundle.skipped_files.push(reason.to_owned());
        };
        if !path_allowed(path, shared) {
            skip("protected");
            continue;
        }
        let Ok(file) = crate::confined::open(root, path) else {
            skip("unavailable");
            continue;
        };
        let meta = file
            .metadata()
            .map_err(|_| "Cannot inspect an untracked file.")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.nlink() != 1 {
                skip("linked");
                continue;
            }
        }
        if meta.len() > MAX_UNTRACKED_FILE_BYTES as u64 {
            skip("large");
            continue;
        }
        use std::io::Read;
        let mut bytes = Vec::new();
        file.take(MAX_UNTRACKED_FILE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Cannot read an untracked file.")?;
        if meta.len() != bytes.len() as u64 || bytes.len() > MAX_UNTRACKED_FILE_BYTES {
            return Err("File changed during transfer.".into());
        }
        total += bytes.len();
        if total > MAX_TOTAL_UNTRACKED_BYTES {
            return Err("Untracked changes exceed 5 MiB. Export without files.".into());
        }
        bundle.untracked_files.push(HandoffUntrackedFile {
            rel_path: path.to_owned(),
            content_base64: STANDARD.encode(&bytes),
            size_bytes: bytes.len(),
        });
    }
    if check_root(root)? != bundle.head_sha {
        return Err("The base commit changed. Restart the transfer.".into());
    }
    Ok(bundle)
}

#[cfg(test)]
mod bundle_tests;
