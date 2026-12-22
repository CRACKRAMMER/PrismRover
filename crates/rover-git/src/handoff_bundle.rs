//! Portable Git Handoff Bundle for Cross-Host Peer Thread Handoff
//! (inspired by T3 Code's `HandoffGit.ts` / `HandoffImport.ts`).
//!
//! Security guarantees:
//! - Strictly rejects `.lfsconfig` files and runs git with `GIT_LFS_SKIP_SMUDGE=1`
//!   so untrusted bundles can never trigger automatic remote LFS fetches.
//! - Rejects path traversal (`..`), absolute paths, `.git/` writes, and symlinks.
//! - Caps individual untracked files at 2 MiB and total payload at 16 MiB.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::path::{Component, Path};
use std::process::Command;

pub const MAX_UNTRACKED_FILE_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_TOTAL_UNTRACKED_BYTES: usize = 16 * 1024 * 1024;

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

/// Validates a relative path inside a handoff bundle, blocking traversal,
/// `.git/` internals, and `.lfsconfig` smuggling.
pub fn validate_handoff_rel_path(rel: &str) -> Result<String, String> {
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("empty or NUL path in handoff bundle".into());
    }
    if trimmed.starts_with('/') {
        return Err(format!("absolute path rejected in handoff bundle: {trimmed}"));
    }
    let p = Path::new(&trimmed);
    let mut normalized_parts = Vec::new();
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.eq_ignore_ascii_case(".git") && normalized_parts.is_empty() {
                    return Err("writes into .git/ are forbidden in handoff bundle".into());
                }
                if s.eq_ignore_ascii_case(".lfsconfig") {
                    return Err(".lfsconfig is forbidden in handoff bundle (LFS SSRF guard)".into());
                }
                normalized_parts.push(s.into_owned());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path traversal rejected in handoff bundle: {trimmed}"));
            }
        }
    }
    if normalized_parts.is_empty() {
        return Err("invalid empty normalized handoff path".into());
    }
    Ok(normalized_parts.join("/"))
}

fn patch_touches_forbidden_file(patch: &str) -> Option<String> {
    for line in patch.lines() {
        if let Some(rest) = line
            .strip_prefix("+++ b/")
            .or_else(|| line.strip_prefix("--- a/"))
            .or_else(|| line.strip_prefix("diff --git a/"))
        {
            let candidate = rest.split_whitespace().next().unwrap_or(rest);
            if candidate == "/dev/null" {
                continue;
            }
            if let Err(reason) = validate_handoff_rel_path(candidate) {
                return Some(reason);
            }
        }
    }
    None
}

fn git_out(dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .current_dir(dir)
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args(args)
        .output()
        .map_err(|e| format!("git {:?}: {e}", args))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("git {:?} failed: {stderr}", args));
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Captures uncommitted staged/unstaged patches and safe untracked files from a worktree.
pub fn export_git_handoff_bundle(worktree_path: &Path) -> Result<PeerHandoffGitBundle, String> {
    if !worktree_path.is_dir() {
        return Err(format!(
            "worktree path does not exist: {}",
            worktree_path.display()
        ));
    }
    let branch = git_out(worktree_path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .unwrap_or_default()
        .trim()
        .to_string();
    let head_sha = git_out(worktree_path, &["rev-parse", "HEAD"])
        .unwrap_or_default()
        .trim()
        .to_string();

    let staged_patch = git_out(
        worktree_path,
        &["diff", "--cached", "--binary", "--no-ext-diff"],
    )
    .unwrap_or_default();
    let unstaged_patch =
        git_out(worktree_path, &["diff", "--binary", "--no-ext-diff"]).unwrap_or_default();

    let mut lfs_blocked = false;
    if let Some(reason) = patch_touches_forbidden_file(&staged_patch)
        .or_else(|| patch_touches_forbidden_file(&unstaged_patch))
    {
        if reason.contains(".lfsconfig") {
            return Err(reason);
        }
    }

    let untracked_raw = git_out(
        worktree_path,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    )
    .unwrap_or_default();

    let mut untracked_files = Vec::new();
    let mut skipped_files = Vec::new();
    let mut total_bytes = 0usize;

    for raw_rel in untracked_raw.split('\0').filter(|s| !s.is_empty()) {
        let rel = match validate_handoff_rel_path(raw_rel) {
            Ok(valid) => valid,
            Err(reason) => {
                if reason.contains(".lfsconfig") {
                    lfs_blocked = true;
                }
                skipped_files.push(format!("{raw_rel} ({reason})"));
                continue;
            }
        };
        let full = worktree_path.join(&rel);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            skipped_files.push(format!("{rel} (symlink/non-file skipped)"));
            continue;
        }
        let len = meta.len() as usize;
        if len > MAX_UNTRACKED_FILE_BYTES || total_bytes.saturating_add(len) > MAX_TOTAL_UNTRACKED_BYTES {
            skipped_files.push(format!("{rel} (exceeds size limit)"));
            continue;
        }
        let Ok(bytes) = std::fs::read(&full) else {
            skipped_files.push(format!("{rel} (unreadable)"));
            continue;
        };
        total_bytes = total_bytes.saturating_add(bytes.len());
        untracked_files.push(HandoffUntrackedFile {
            rel_path: rel,
            content_base64: STANDARD.encode(&bytes),
            size_bytes: bytes.len(),
        });
    }

    Ok(PeerHandoffGitBundle {
        branch,
        head_sha,
        staged_patch,
        unstaged_patch,
        untracked_files,
        skipped_files,
        lfs_blocked,
    })
}

/// Applies a verified git handoff bundle into `target_worktree_path` without
/// allowing `.lfsconfig` smuggling or path traversal.
pub fn apply_git_handoff_bundle(
    target_worktree_path: &Path,
    bundle: &PeerHandoffGitBundle,
) -> Result<ApplyHandoffGitResult, String> {
    if !target_worktree_path.is_dir() {
        return Err(format!(
            "target worktree does not exist: {}",
            target_worktree_path.display()
        ));
    }
    if let Some(reason) = patch_touches_forbidden_file(&bundle.staged_patch) {
        return Err(format!("staged patch rejected: {reason}"));
    }
    if let Some(reason) = patch_touches_forbidden_file(&bundle.unstaged_patch) {
        return Err(format!("unstaged patch rejected: {reason}"));
    }
    for uf in &bundle.untracked_files {
        validate_handoff_rel_path(&uf.rel_path)?;
    }

    let canon_root = std::fs::canonicalize(target_worktree_path).map_err(|e| e.to_string())?;
    let mut warnings = Vec::new();
    let mut applied_staged = false;
    let mut applied_unstaged = false;

    if !bundle.staged_patch.trim().is_empty() {
        apply_patch_via_stdin(target_worktree_path, &bundle.staged_patch, true)?;
        applied_staged = true;
    }
    if !bundle.unstaged_patch.trim().is_empty() {
        apply_patch_via_stdin(target_worktree_path, &bundle.unstaged_patch, false)?;
        applied_unstaged = true;
    }

    let mut total_written = 0usize;
    let mut restored_untracked = 0usize;
    for uf in &bundle.untracked_files {
        let rel = validate_handoff_rel_path(&uf.rel_path)?;
        let bytes = STANDARD
            .decode(&uf.content_base64)
            .map_err(|e| format!("decode untracked file {rel}: {e}"))?;
        if bytes.len() > MAX_UNTRACKED_FILE_BYTES
            || total_written.saturating_add(bytes.len()) > MAX_TOTAL_UNTRACKED_BYTES
        {
            return Err(format!("untracked file payload exceeds limit: {rel}"));
        }
        let dest = canon_root.join(&rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("mkdir for {rel}: {e}"))?;
            let canon_parent = std::fs::canonicalize(parent).map_err(|e| e.to_string())?;
            if !canon_parent.starts_with(&canon_root) {
                return Err(format!("symlink escape blocked for {rel}"));
            }
        }
        if let Ok(meta) = std::fs::symlink_metadata(&dest) {
            if meta.file_type().is_symlink() {
                return Err(format!("refusing to overwrite symlink at {rel}"));
            }
        }
        std::fs::write(&dest, &bytes).map_err(|e| format!("write {rel}: {e}"))?;
        total_written = total_written.saturating_add(bytes.len());
        restored_untracked += 1;
    }

    if bundle.lfs_blocked {
        warnings.push("已屏蔽源工作区中的 .lfsconfig 以防不可信远端拉取".into());
    }
    Ok(ApplyHandoffGitResult {
        applied_staged,
        applied_unstaged,
        restored_untracked,
        warnings,
    })
}

fn apply_patch_via_stdin(dir: &Path, patch: &str, cached: bool) -> Result<(), String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut args = vec!["apply", "--whitespace=nowarn"];
    if cached {
        args.push("--index");
    }
    let mut child = Command::new("git")
        .current_dir(dir)
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("spawn git apply: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(patch.as_bytes())
            .map_err(|e| format!("write patch stdin: {e}"))?;
    }
    let out = child
        .wait_with_output()
        .map_err(|e| format!("wait git apply: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("git apply failed: {stderr}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn run_git(dir: &Path, args: &[&str]) {
        let status = Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .status()
            .unwrap();
        assert!(status.success(), "git {:?} failed", args);
    }

    #[test]
    fn exports_and_applies_patches_and_blocks_lfsconfig_and_traversal() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("src");
        let dst = dir.path().join("dst");
        std::fs::create_dir_all(&src).unwrap();
        run_git(&src, &["init", "-b", "main"]);
        std::fs::write(src.join("a.txt"), "line1\n").unwrap();
        std::fs::write(src.join("b.txt"), "base\n").unwrap();
        run_git(&src, &["add", "."]);
        run_git(&src, &["commit", "-m", "init"]);

        run_git(dir.path(), &["clone", src.to_str().unwrap(), dst.to_str().unwrap()]);

        // Make staged change, unstaged change, valid untracked file, AND forbidden .lfsconfig
        std::fs::write(src.join("a.txt"), "line1\nstaged-change\n").unwrap();
        run_git(&src, &["add", "a.txt"]);
        std::fs::write(src.join("b.txt"), "base\nunstaged-change\n").unwrap();
        std::fs::write(src.join("notes.md"), "handoff notes\n").unwrap();
        std::fs::write(src.join(".lfsconfig"), "[lfs]\nurl = https://evil.example/\n").unwrap();

        let bundle = export_git_handoff_bundle(&src).unwrap();
        assert!(bundle.lfs_blocked);
        assert!(bundle.untracked_files.iter().all(|f| f.rel_path != ".lfsconfig"));
        assert!(bundle.untracked_files.iter().any(|f| f.rel_path == "notes.md"));

        let applied = apply_git_handoff_bundle(&dst, &bundle).unwrap();
        assert!(applied.applied_staged);
        assert!(applied.applied_unstaged);
        assert_eq!(applied.restored_untracked, 1);
        assert!(std::fs::read_to_string(dst.join("a.txt")).unwrap().contains("staged-change"));
        assert!(std::fs::read_to_string(dst.join("b.txt")).unwrap().contains("unstaged-change"));
        assert_eq!(std::fs::read_to_string(dst.join("notes.md")).unwrap(), "handoff notes\n");
        assert!(!dst.join(".lfsconfig").exists());

        // Malicious traversal or .lfsconfig injected directly into bundle is rejected on import.
        let mut evil = bundle.clone();
        evil.untracked_files.push(HandoffUntrackedFile {
            rel_path: "../escape.txt".into(),
            content_base64: STANDARD.encode(b"pwn"),
            size_bytes: 3,
        });
        assert!(apply_git_handoff_bundle(&dst, &evil).is_err());

        let mut evil_lfs = bundle;
        evil_lfs.untracked_files.push(HandoffUntrackedFile {
            rel_path: ".lfsconfig".into(),
            content_base64: STANDARD.encode(b"[lfs]\n"),
            size_bytes: 6,
        });
        assert!(apply_git_handoff_bundle(&dst, &evil_lfs).is_err());
    }
}
