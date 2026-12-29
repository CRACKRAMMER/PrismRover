//! Bound live diff expansion on both sides of the wire. Full-patch callers
//! either receive the complete result or an explicit error. Only the review
//! RPC may fall back to a file index with on-demand file previews.
use super::{DiffOptions, GitError, GitManager, GitResult};
use crate::diff_parser::{language_for_path, parse_unified_diff};
use rover_protocol::{GitDiffResult, GitFileDiff};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Duration,
};

pub(super) const MAX_PATCH_LINES: usize = 6_000;
const MAX_PATCH_BYTES: usize = 1024 * 1024;
const MAX_UNTRACKED: usize = 48;
pub(super) const MAX_INDEX: usize = 10_000;
pub(super) const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;
const LITERAL: &[(&str, &str)] = &[("GIT_LITERAL_PATHSPECS", "1"), ("GIT_NO_LAZY_FETCH", "1")];

fn file_row(path: &str, status: &str, preview: &str) -> GitFileDiff {
    GitFileDiff {
        path: path.into(),
        old_path: String::new(),
        status: status.into(),
        review_revision: String::new(),
        preview: preview.into(),
        counts_unknown: true,
        language: language_for_path(path).into(),
        additions: 0,
        deletions: 0,
        raw_patch: String::new(),
        hunks: vec![],
        image_diff: None,
    }
}

fn malformed() -> GitError {
    GitError::GitCommand("invalid Git diff listing".into())
}

/// --raw --numstat -z emits one NUL-delimited status section followed by
/// a count section. A rename uses two NUL records, not a display arrow.
fn parse_index(value: &str, preview: &str, ignore_space: bool) -> GitResult<Vec<GitFileDiff>> {
    let mut files = Vec::new();
    let mut positions = HashMap::new();
    let mut tokens = value.split_terminator('\0').peekable();
    while tokens.peek().is_some_and(|s| s.starts_with(':')) {
        let header = tokens.next().ok_or_else(malformed)?;
        let code = header
            .rsplit(' ')
            .next()
            .and_then(|s| s.as_bytes().first())
            .copied()
            .ok_or_else(malformed)?;
        let first = tokens.next().ok_or_else(malformed)?;
        let (old, path) = if code == b'R' || code == b'C' {
            (first, tokens.next().ok_or_else(malformed)?)
        } else {
            ("", first)
        };
        if positions.contains_key(path) {
            continue;
        }
        if files.len() >= MAX_INDEX {
            return Err(GitError::ReviewLimit);
        }
        let mut file = file_row(
            path,
            match code {
                b'R' => "renamed",
                b'A' | b'C' => "added",
                b'D' => "deleted",
                _ => "modified",
            },
            preview,
        );
        file.old_path = old.into();
        positions.insert(path, files.len());
        files.push(file);
    }
    for_count_records(&mut tokens, |path, added, deleted, binary| {
        let Some(&pos) = positions.get(path) else {
            return Err(malformed());
        };
        let file = &mut files[pos];
        file.additions = added;
        file.deletions = deleted;
        file.counts_unknown = false;
        if binary {
            file.status = "binary".into();
        }
        Ok(())
    })?;
    if ignore_space {
        files.retain(|f| !f.counts_unknown || f.status != "modified");
    }
    Ok(files)
}

fn for_count_records<'a>(
    tokens: &mut impl Iterator<Item = &'a str>,
    mut visit: impl FnMut(&'a str, i32, i32, bool) -> GitResult<()>,
) -> GitResult<()> {
    while let Some(entry) = tokens.next() {
        let mut fields = entry.splitn(3, '\t');
        let adds = fields.next().ok_or_else(malformed)?;
        let dels = fields.next().ok_or_else(malformed)?;
        let mut path = fields.next().ok_or_else(malformed)?;
        if path.is_empty() {
            tokens.next().ok_or_else(malformed)?;
            path = tokens.next().ok_or_else(malformed)?;
        }
        let binary = adds == "-" && dels == "-";
        let count = |s: &str| {
            if binary {
                Ok(0)
            } else {
                s.parse::<i32>()
                    .ok()
                    .filter(|n| *n >= 0)
                    .ok_or_else(malformed)
            }
        };
        visit(path, count(adds)?, count(dels)?, binary)?;
    }
    Ok(())
}

#[derive(Default)]
struct Budget {
    bytes: usize,
    lines: usize,
}
impl Budget {
    fn add(&mut self, raw: &str) -> GitResult<()> {
        self.bytes += raw.len();
        if self.bytes > MAX_PATCH_BYTES {
            return Err(GitError::ReviewLimit);
        }
        self.lines += raw.as_bytes().iter().filter(|&&c| c == b'\n').count();
        if self.lines > MAX_PATCH_LINES {
            return Err(GitError::ReviewLimit);
        }
        Ok(())
    }
}

impl GitManager {
    /// Diffs between immutable snapshots must not fall through to the worktree or
    /// include untracked files on a later request. Preserve both sides of a rename.
    pub(crate) async fn snapshot_review_files(
        &self,
        dir: &Path,
        from: &str,
        to: &str,
        path: &str,
        rollback: bool,
    ) -> GitResult<Vec<GitFileDiff>> {
        if !path.is_empty() && !crate::confined::literal(path) {
            return Err(GitError::InvalidParams("invalid review path".into()));
        }
        let rename = if rollback {
            "--no-renames"
        } else {
            "--find-renames"
        };
        let args = [
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            rename,
        ];
        let mut listing = args.to_vec();
        listing.extend(["--raw", "--numstat", "-z", from, to, "--"]);
        let list = || {
            self.run_git_limited(
                dir,
                &listing,
                None,
                LITERAL,
                Duration::from_secs(45),
                MAX_INDEX_BYTES,
            )
        };
        let selected = if path.is_empty() {
            None
        } else {
            let mut files = parse_index(&list().await?, "large", false)?;
            let Some(pos) = files.iter().position(|f| f.path == path) else {
                return Err(GitError::NotFound("file unavailable in this turn".into()));
            };
            Some(files.swap_remove(pos))
        };
        let mut patch = args.to_vec();
        patch.extend(["--full-index", "-U3", from, to, "--"]);
        if let Some(f) = &selected {
            if !f.old_path.is_empty() {
                patch.push(f.old_path.as_str());
            }
            patch.push(path);
        }
        let raw = self
            .run_git_limited(
                dir,
                &patch,
                None,
                LITERAL,
                Duration::from_secs(45),
                MAX_PATCH_BYTES,
            )
            .await;
        match raw {
            Ok(raw) if Budget::default().add(&raw).is_ok() => {
                let mut files = parse_unified_diff(&raw);
                if !path.is_empty() {
                    files.retain(|f| f.path == path);
                }
                for f in &mut files {
                    f.raw_patch.clear();
                }
                Ok(files)
            }
            Ok(_) | Err(GitError::ReviewLimit) => {
                if let Some(file) = selected {
                    return Ok(vec![file]);
                }
                // A rollback preview is informational, never a live worktree index.
                parse_index(
                    &list().await?,
                    if rollback { "large" } else { "deferred" },
                    false,
                )
            }
            Err(err) => Err(err),
        }
    }

    /// Read line counts for the checkout overview without parsing hunks or
    /// opening untracked files. Internal checks only need status, never numstat.
    pub async fn status_for_overview(
        &self,
        worktree_id: &str,
    ) -> GitResult<rover_protocol::GitStatusResult> {
        let mut status = self.status(worktree_id).await?;
        if !status.files.iter().any(|f| f.worktree_status != "?")
            || status.files.iter().any(|f| !f.conflict.is_empty())
        {
            return Ok(status);
        }
        let wt = self.git_worktree(worktree_id)?;
        let dir = Path::new(&wt.path);
        let base = if status.head_sha.is_empty() {
            self.run_git(
                dir,
                &["hash-object", "-t", "tree", "--stdin"],
                Some(&[]),
                LITERAL,
                Duration::from_secs(5),
            )
            .await?
        } else {
            status.head_sha.clone()
        };
        let args = [
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
            "--numstat",
            "-z",
            base.trim(),
            "--",
        ];
        // Counts are supplementary. Unavailable objects in a partial clone
        // shouldn't hide a perfectly usable status or index identity.
        if let Ok(counts) = self
            .run_git_limited(
                dir,
                &args,
                None,
                LITERAL,
                Duration::from_secs(5),
                MAX_INDEX_BYTES,
            )
            .await
        {
            let mut positions: HashMap<_, _> = status
                .files
                .iter_mut()
                .map(|f| (f.path.clone(), f))
                .collect();
            for_count_records(
                &mut counts.split_terminator('\0'),
                |path, adds, dels, binary| {
                    if let Some(file) = positions.get_mut(path) {
                        file.additions = adds;
                        file.deletions = dels;
                        file.binary = binary;
                    }
                    Ok(())
                },
            )?;
        }
        Ok(status)
    }

    pub async fn review_preview(
        &self,
        opts: DiffOptions,
        summary_only: bool,
    ) -> GitResult<GitDiffResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        if !summary_only || !opts.path.is_empty() {
            match self.diff(opts.clone()).await {
                Ok(mut diff) => {
                    // The UI sends a revision and a hunk number, never a
                    // reconstructed patch. Avoid transporting the lines twice.
                    for file in &mut diff.files {
                        file.raw_patch.clear();
                    }
                    return Ok(diff);
                }
                Err(GitError::ReviewLimit) => {}
                Err(err) => return Err(err),
            }
        }
        let preview = if opts.path.is_empty() {
            "deferred"
        } else {
            "large"
        };
        let files = self
            .load_review_files(Path::new(&wt.path), &opts, Some(preview))
            .await?;
        let total_additions = files
            .iter()
            .fold(0_i32, |n, f| n.saturating_add(f.additions));
        let total_deletions = files
            .iter()
            .fold(0_i32, |n, f| n.saturating_add(f.deletions));
        Ok(GitDiffResult {
            worktree_id: wt.id,
            base_ref: opts.base_ref,
            staged: opts.staged,
            files,
            total_additions,
            total_deletions,
        })
    }

    pub(super) async fn load_review_files(
        &self,
        dir: &Path,
        opts: &DiffOptions,
        listing: Option<&str>,
    ) -> GitResult<Vec<GitFileDiff>> {
        let base = opts.base_ref.trim();
        if base.starts_with('-')
            || base.chars().any(char::is_control)
            || base.contains(':')
            || (!opts.path.is_empty() && !crate::confined::literal(&opts.path))
        {
            return Err(GitError::InvalidParams(
                "invalid diff reference or file path".into(),
            ));
        }
        let mut args = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--find-renames",
        ];
        if listing.is_some() {
            args.extend(["--raw", "--numstat", "-z"])
        } else {
            args.extend(["--full-index", "-U3"])
        }
        if opts.ignore_whitespace {
            args.push("-w");
        }
        if opts.staged {
            args.push("--cached");
        }
        let empty_tree;
        if base == "HEAD"
            && self
                .run_git(
                    dir,
                    &["rev-parse", "--verify", "HEAD"],
                    None,
                    LITERAL,
                    Duration::from_secs(5),
                )
                .await
                .is_err()
        {
            empty_tree = self
                .run_git(
                    dir,
                    &["hash-object", "-t", "tree", "--stdin"],
                    Some(&[]),
                    LITERAL,
                    Duration::from_secs(5),
                )
                .await?;
            args.push(empty_tree.trim());
        } else if !base.is_empty() {
            args.push(base);
        }
        args.push("--");
        let old_path;
        if !opts.path.is_empty() {
            // A path-only Git diff would show a renamed file as a new file.
            if opts.staged || base == "HEAD" {
                old_path = self
                    .status(&opts.worktree_id)
                    .await?
                    .files
                    .into_iter()
                    .find(|f| f.path == opts.path && f.index_status == "R")
                    .map(|f| f.old_path);
                if let Some(from) = old_path.as_deref().filter(|p| crate::confined::literal(p)) {
                    args.push(from);
                }
            }
            args.push(&opts.path);
        }
        let max = if listing.is_some() {
            MAX_INDEX_BYTES
        } else {
            MAX_PATCH_BYTES
        };
        let raw = self
            .run_git_limited(dir, &args, None, LITERAL, Duration::from_secs(60), max)
            .await?;
        let mut budget = Budget::default();
        let mut files = if let Some(preview) = listing {
            parse_index(&raw, preview, opts.ignore_whitespace)?
        } else {
            budget.add(&raw)?;
            parse_unified_diff(&raw)
        };
        if !opts.path.is_empty() {
            files.retain(|file| file.path == opts.path)
        }
        if opts.staged || (!base.is_empty() && base != "HEAD") {
            return Ok(files);
        }
        let mut ls = vec!["ls-files", "--others", "--exclude-standard", "-z"];
        if !opts.path.is_empty() {
            ls.extend(["--", &opts.path]);
        }
        let others = self
            .run_git_limited(
                dir,
                &ls,
                None,
                LITERAL,
                Duration::from_secs(30),
                MAX_INDEX_BYTES,
            )
            .await?;
        let known: HashSet<_> = files.iter().map(|f| f.path.as_str()).collect();
        let paths: Vec<_> = others
            .split_terminator('\0')
            .filter(|p| {
                !p.is_empty() && !known.contains(p) && (opts.path.is_empty() || *p == opts.path)
            })
            .take(MAX_INDEX + 1)
            .collect();
        if files.len() + paths.len() > MAX_INDEX {
            return Err(GitError::ReviewLimit);
        }
        if let Some(mode) = listing {
            files.extend(paths.into_iter().map(|path| file_row(path, "added", mode)));
        } else if !paths.is_empty() {
            if paths.len() > MAX_UNTRACKED {
                return Err(GitError::ReviewLimit);
            }
            let root = dir.to_owned();
            let paths = paths.into_iter().map(str::to_owned).collect::<Vec<_>>();
            files = tokio::task::spawn_blocking(move || -> GitResult<_> {
                for path in paths {
                    match Self::synthesize_untracked_diff(&root, &path) {
                        Ok(file) => {
                            budget.add(&file.raw_patch)?;
                            files.push(file);
                        }
                        Err(GitError::ReviewLimit) => return Err(GitError::ReviewLimit),
                        // A symlink, FIFO or newly removed file has no readable
                        // worktree patch. Never follow it outside the checkout.
                        Err(_) => continue,
                    }
                }
                Ok(files)
            })
            .await
            .map_err(|_| GitError::Fs("preview unavailable".into()))??;
        }
        Ok(files)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nul_index_preserves_tabs_unicode_and_renames() {
        let rows=parse_index(
          ":100644 100644 a b R100\0旧 name\0新\tname\0:100644 100644 b c M\0file.bin\0:100644 100644 d e M\0a\tb\0\
          8\t2\t\0旧 name\0新\tname\0-\t-\tfile.bin\x0045\t123\ta\tb\0",
        "deferred",false).unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].old_path, "旧 name");
        assert_eq!(rows[0].path, "新\tname");
        assert_eq!(rows[0].status, "renamed");
        assert_eq!(rows[0].additions, 8);
        assert_eq!(rows[1].status, "binary");
        assert_eq!(rows[2].path, "a\tb");
        assert_eq!(rows[2].deletions, 123);
        for invalid in [
            ":100644 100644 a b R100\0old\0",
            ":a M\0path\0x\t1\tpath\0",
            "1\t5\tunknown\0",
        ] {
            assert!(parse_index(invalid, "deferred", false).is_err());
        }
    }
}
