//! Hidden per-turn Git ref checkpoints (`refs/prover/checkpoints/<threadId>/<turn>`).
//!
//! Captures tracked + untracked files via an isolated temporary `GIT_INDEX_FILE`
//! while explicitly excluding `prover.yaml` `sharedDirectories` (never packing
//! `node_modules`/`.venv` or touching the user's real index or HEAD).

use crate::config::rand_hex;
use crate::manager::{now_utc, CheckoutExclusiveGuard, GitError, GitManager, GitResult};
use regex::Regex;
use rover_protocol::{Checkpoint, GitDiffResult, Worktree};
use rover_store::StoreError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::path::{Component, Path};
use std::sync::LazyLock;
use std::time::Duration;

pub const CHECKPOINT_REF_PREFIX: &str = "refs/prover/checkpoints/";
const BACKUP_REF_PREFIX: &str = "refs/prover/backups/";
const CHECKPOINT_META_PREFIX: &str = "checkpoint:";

static REF_SAFE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").expect("static ref regex"));

const CHECKPOINT_IDENTITY: &[(&str, &str)] = &[
    ("GIT_AUTHOR_NAME", "PrismRover"),
    ("GIT_AUTHOR_EMAIL", "checkpoints@prism-rover.local"),
    ("GIT_COMMITTER_NAME", "PrismRover"),
    ("GIT_COMMITTER_EMAIL", "checkpoints@prism-rover.local"),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackPreview {
    pub checkpoint_id: String,
    pub worktree_id: String,
    pub turn: i32,
    pub revision: String,
    pub changed: usize,
    pub staged: usize,
    pub files_affected: usize,
    pub additions: i32,
    pub deletions: i32,
    pub diff: GitDiffResult,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackResult {
    pub checkpoint: Checkpoint,
    pub backup_ref: String,
    pub restored_files: usize,
    pub removed_files: usize,
}

struct RollbackDeltaPlan {
    paths_to_restore: Vec<String>,
    type_change_paths: HashSet<String>,
    paths_to_remove: Vec<String>,
    affected_paths: HashSet<String>,
}

fn normalize_shared_dir_entry(raw: &str) -> Option<String> {
    let normalized = raw.trim().replace('\\', "/");
    let stripped = normalized
        .trim_start_matches("./")
        .trim_matches('/');
    if stripped.is_empty() {
        None
    } else {
        Some(stripped.to_string())
    }
}

fn normalize_shared_dirs(dirs: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for d in dirs {
        if let Some(clean) = normalize_shared_dir_entry(&d) {
            if !out.contains(&clean) {
                out.push(clean);
            }
        }
    }
    out
}

fn path_in_shared_dirs(rel_path: &str, shared_dirs: &[String]) -> bool {
    let clean = rel_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .trim_matches('/')
        .to_string();
    if clean.is_empty() {
        return false;
    }
    shared_dirs.iter().any(|sd| {
        clean == *sd
            || clean
                .strip_prefix(sd.as_str())
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

fn find_leaked_shared_entries(indexed_raw: &str, shared_dirs: &[String]) -> Vec<String> {
    if shared_dirs.is_empty() {
        return Vec::new();
    }
    indexed_raw
        .split('\0')
        .filter(|entry| !entry.is_empty() && path_in_shared_dirs(entry, shared_dirs))
        .map(str::to_string)
        .collect()
}

fn is_safe_worktree_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.starts_with('/') || rel.starts_with('\\') {
        return false;
    }
    let p = Path::new(rel);
    if p.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in p.components() {
        match comp {
            Component::Normal(seg) => {
                if seg == ".git" {
                    return false;
                }
                has_normal = true;
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return false,
        }
    }
    has_normal
}

fn count_staged_from_porcelain_v2(raw: &str) -> usize {
    let mut staged = 0usize;
    let mut tokens = raw.split('\0');
    while let Some(entry) = tokens.next() {
        if entry.is_empty() {
            continue;
        }
        if entry.starts_with("1 ") || entry.starts_with("2 ") {
            let parts: Vec<&str> = entry.splitn(9, ' ').collect();
            if parts.len() >= 9 {
                let x = parts[1].chars().next().unwrap_or('.');
                if x != '.' {
                    staged += 1;
                }
                if entry.starts_with("2 ") {
                    let _ = tokens.next();
                }
            }
        }
    }
    staged
}

fn parse_nul_name_status(raw: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut it = raw.split('\0').filter(|s| !s.is_empty());
    while let Some(status) = it.next() {
        if let Some(path) = it.next() {
            out.push((status.to_string(), path.to_string()));
        }
    }
    out
}

fn remove_path_and_prune_empty_parents(root: &Path, rel: &str) -> GitResult<()> {
    let full = root.join(rel);
    if let Ok(meta) = std::fs::symlink_metadata(&full) {
        if meta.file_type().is_dir() && !meta.file_type().is_symlink() {
            std::fs::remove_dir_all(&full).map_err(|e| GitError::Fs(e.to_string()))?;
        } else {
            std::fs::remove_file(&full).map_err(|e| GitError::Fs(e.to_string()))?;
        }
    }
    let mut cur = full.parent();
    while let Some(parent) = cur {
        if parent == root || !parent.starts_with(root) {
            break;
        }
        match std::fs::remove_dir(parent) {
            Ok(()) => cur = parent.parent(),
            Err(_) => break,
        }
    }
    Ok(())
}

pub fn checkpoint_ref(thread_id: &str, turn: i32) -> String {
    format!("{CHECKPOINT_REF_PREFIX}{thread_id}/{turn}")
}

fn validate_thread_id(thread_id: &str) -> GitResult<()> {
    if !REF_SAFE_RE.is_match(thread_id)
        || thread_id.contains("..")
        || thread_id.ends_with(".lock")
    {
        return Err(GitError::InvalidParams(format!(
            "threadId {thread_id:?} is not safe for a git ref"
        )));
    }
    Ok(())
}

impl GitManager {
    async fn snapshot_tree(&self, wt: &Worktree) -> GitResult<(String, String)> {
        let tmp = tempfile::tempdir().map_err(|e| GitError::Fs(e.to_string()))?;
        let index_path = tmp.path().join("index");
        let index_str = index_path.to_string_lossy().into_owned();
        let env = [("GIT_INDEX_FILE", index_str.as_str())];
        let dir = Path::new(&wt.path);

        let head = self
            .run_git(
                dir,
                &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                None,
                &[],
                Duration::from_secs(15),
            )
            .await
            .map(|s| s.trim().to_string())
            .unwrap_or_default();

        if !head.is_empty() {
            self.run_git(dir, &["read-tree", &head], None, &env, Duration::from_secs(30))
                .await?;
            self.run_git(dir, &["add", "-u"], None, &env, Duration::from_secs(180))
                .await?;
        } else {
            self.run_git(dir, &["read-tree", "--empty"], None, &env, Duration::from_secs(15))
                .await?;
        }

        let shared_dirs = normalize_shared_dirs(self.shared_directories_for(wt)?);
        let mut ls_args: Vec<String> = vec![
            "ls-files".into(),
            "-z".into(),
            "--others".into(),
            "--exclude-standard".into(),
        ];
        for d in &shared_dirs {
            ls_args.push("-x".into());
            ls_args.push(format!("/{d}"));
            ls_args.push("-x".into());
            ls_args.push(format!("/{d}/**"));
        }
        let ls_refs: Vec<&str> = ls_args.iter().map(String::as_str).collect();
        let untracked = self
            .run_git(dir, &ls_refs, None, &env, Duration::from_secs(180))
            .await?;
        if !untracked.is_empty() {
            self.run_git(
                dir,
                &["update-index", "--add", "-z", "--stdin"],
                Some(untracked.as_bytes()),
                &env,
                Duration::from_secs(180),
            )
            .await?;
        }

        // Strict fail-closed removal + post-exclusion verification of all sharedDirectories.
        self.strip_and_verify_shared_dirs(dir, &env, &shared_dirs)
            .await?;

        let tree = self
            .run_git(dir, &["write-tree"], None, &env, Duration::from_secs(30))
            .await?
            .trim()
            .to_string();
        Ok((tree, head))
    }

    async fn strip_and_verify_shared_dirs(
        &self,
        dir: &Path,
        env: &[(&str, &str)],
        shared_dirs: &[String],
    ) -> GitResult<()> {
        if shared_dirs.is_empty() {
            return Ok(());
        }
        let literals: Vec<String> = shared_dirs
            .iter()
            .map(|d| format!(":(literal){d}"))
            .collect();
        let mut rm_args: Vec<&str> = Vec::with_capacity(6 + literals.len());
        rm_args.extend(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--"]);
        for lit in &literals {
            rm_args.push(lit.as_str());
        }
        self.run_git(dir, &rm_args, None, env, Duration::from_secs(30))
            .await
            .map_err(|e| {
                GitError::GitCommand(format!(
                    "checkpoint aborted: failed to exclude sharedDirectories ({}) from temporary index: {e}",
                    shared_dirs.join(", ")
                ))
            })?;

        let indexed_raw = self
            .run_git(dir, &["ls-files", "-z"], None, env, Duration::from_secs(60))
            .await
            .map_err(|e| {
                GitError::GitCommand(format!(
                    "checkpoint aborted: failed to verify temporary index after excluding sharedDirectories: {e}"
                ))
            })?;
        let leaked = find_leaked_shared_entries(&indexed_raw, shared_dirs);
        if !leaked.is_empty() {
            let sample = leaked
                .iter()
                .take(5)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ");
            return Err(GitError::Conflict(format!(
                "checkpoint aborted: sharedDirectories entries remained in temporary index after exclusion: {sample}"
            )));
        }
        Ok(())
    }

    async fn compute_workspace_revision(
        &self,
        wt: &Worktree,
        cur_tree: &str,
        head: &str,
    ) -> GitResult<(String, usize)> {
        let dir = Path::new(&wt.path);
        let status_raw = self
            .run_git(
                dir,
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                None,
                &[("GIT_OPTIONAL_LOCKS", "0"), ("GIT_NO_LAZY_FETCH", "1")],
                Duration::from_secs(30),
            )
            .await?;
        let staged = count_staged_from_porcelain_v2(&status_raw);
        let index_sig = match self.staged_tree(dir).await {
            Ok(tree) => format!("tree:{}", tree.trim()),
            Err(_) => {
                let stage = self
                    .run_git(
                        dir,
                        &["ls-files", "--stage", "-z"],
                        None,
                        &[],
                        Duration::from_secs(15),
                    )
                    .await?;
                format!("stage:{stage}")
            }
        };

        let mut hasher = Sha256::new();
        hasher.update(head.as_bytes());
        hasher.update([0u8]);
        hasher.update(index_sig.as_bytes());
        hasher.update([0u8]);
        hasher.update(cur_tree.as_bytes());
        hasher.update([0u8]);
        hasher.update(status_raw.as_bytes());
        let digest = hasher.finalize();
        let revision = format!("rev_{}", hex::encode(&digest[..16]));
        Ok((revision, staged))
    }

    async fn plan_rollback_delta(
        &self,
        wt: &Worktree,
        cp: &Checkpoint,
        cur_tree: &str,
        head: &str,
    ) -> GitResult<RollbackDeltaPlan> {
        let dir = Path::new(&wt.path);
        let shared_dirs = normalize_shared_dirs(self.shared_directories_for(wt)?);

        let head_tracked: HashSet<String> = if !head.is_empty() {
            let raw_head = self
                .run_git(
                    dir,
                    &["ls-tree", "-r", "-z", "--name-only", head],
                    None,
                    &[],
                    Duration::from_secs(30),
                )
                .await?;
            raw_head
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        } else {
            HashSet::new()
        };

        let name_status_raw = self
            .run_git(
                dir,
                &[
                    "diff",
                    "--name-status",
                    "-z",
                    "--no-renames",
                    cur_tree,
                    &cp.commit_sha,
                    "--",
                ],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;

        let mut paths_to_restore = Vec::new();
        let mut type_change_paths = HashSet::new();
        let mut paths_to_remove = Vec::new();
        let mut affected_paths = HashSet::new();

        for (status, path) in parse_nul_name_status(&name_status_raw) {
            if !is_safe_worktree_rel_path(&path) || path_in_shared_dirs(&path, &shared_dirs) {
                continue;
            }
            let code = status.chars().next().unwrap_or('?');
            match code {
                'A' | 'M' => {
                    affected_paths.insert(path.clone());
                    paths_to_restore.push(path);
                }
                'T' => {
                    affected_paths.insert(path.clone());
                    type_change_paths.insert(path.clone());
                    paths_to_restore.push(path);
                }
                'D' => {
                    // Only remove files tracked in HEAD that did not exist in the target
                    // checkpoint; preserve unrelated untracked and newly staged files!
                    if head_tracked.contains(&path) {
                        affected_paths.insert(path.clone());
                        paths_to_remove.push(path);
                    }
                }
                _ => {}
            }
        }

        Ok(RollbackDeltaPlan {
            paths_to_restore,
            type_change_paths,
            paths_to_remove,
            affected_paths,
        })
    }

    async fn commit_tree(
        &self,
        dir: &Path,
        tree: &str,
        parent: &str,
        message: &str,
    ) -> GitResult<String> {
        let mut args = vec!["commit-tree", "--no-gpg-sign", tree];
        if !parent.is_empty() {
            args.push("-p");
            args.push(parent);
        }
        args.push("-F");
        args.push("-");
        let msg = format!("{message}\n");
        let sha = self
            .run_git(
                dir,
                &args,
                Some(msg.as_bytes()),
                CHECKPOINT_IDENTITY,
                Duration::from_secs(30),
            )
            .await?;
        Ok(sha.trim().to_string())
    }

    pub async fn create_checkpoint(
        &self,
        thread_id: &str,
        worktree_id: &str,
        turn: i32,
        summary: &str,
    ) -> GitResult<Checkpoint> {
        self.capture_checkpoint(thread_id, worktree_id, turn, summary, false).await
    }

    /// A pre-merge backup belongs to the destination checkout. Do not
    /// replace the worker's ordinary checkpoint for the same turn.
    pub async fn create_merge_backup(
        &self,
        thread_id: &str,
        worktree_id: &str,
        turn: i32,
        summary: &str,
    ) -> GitResult<Checkpoint> {
        self.capture_checkpoint(thread_id, worktree_id, turn, summary, true).await
    }

    async fn capture_checkpoint(
        &self,
        thread_id: &str,
        worktree_id: &str,
        turn: i32,
        summary: &str,
        backup: bool,
    ) -> GitResult<Checkpoint> {
        validate_thread_id(thread_id)?;
        if turn < 0 {
            return Err(GitError::InvalidParams("turn must be >= 0".into()));
        }
        let wt = self.get_worktree(worktree_id)?;
        if !wt.git_enabled() {
            return Ok(Checkpoint::default());
        }
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);

        let (tree, head) = self.snapshot_tree(&wt).await?;
        let summary_clean = summary.trim();
        let git_ref = if backup {
            format!("{CHECKPOINT_REF_PREFIX}{thread_id}/merge-{turn}-{}", rand_hex(12))
        } else {
            checkpoint_ref(thread_id, turn)
        };

        let existing_cps = self.store.list_checkpoints(thread_id)?;
        let existing_same_turn = existing_cps
            .iter()
            .find(|c| c.turn == turn && c.worktree_id == wt.id && c.git_ref == git_ref)
            .cloned();
        let prev = existing_cps
            .into_iter()
            .filter(|c| c.worktree_id == wt.id && c.turn < turn)
            .max_by_key(|c| c.turn);

        // If this exact turn already has a checkpoint ref with an identical tree SHA,
        // skip redundant `commit-tree`, `update-ref`, and `diff --numstat` work.
        if let Some(mut cur_cp) = existing_same_turn.clone() {
            if !cur_cp.commit_sha.is_empty()
                && self.tree_sha_of(dir, &git_ref).await.as_deref() == Some(tree.as_str())
            {
                if cur_cp.summary != summary_clean {
                    cur_cp.summary = summary_clean.to_string();
                    self.store.save_checkpoint(cur_cp.clone())?;
                }
                self.store
                    .set_meta(&format!("{CHECKPOINT_META_PREFIX}{}", cur_cp.id), thread_id)?;
                return Ok(cur_cp);
            }
        }

        // If the previous turn's checkpoint already captured the exact same tree SHA,
        // reuse its commit object for this turn's ref (skipping `commit-tree` and `diff --numstat`).
        let reused_prev_sha = if let Some(ref prev_cp) = prev {
            if !prev_cp.commit_sha.is_empty()
                && self
                    .tree_sha_of(dir, &prev_cp.commit_sha)
                    .await
                    .as_deref()
                    == Some(tree.as_str())
            {
                Some(prev_cp.commit_sha.clone())
            } else {
                None
            }
        } else {
            None
        };

        let (sha, files_changed, additions, deletions) = if let Some(prev_sha) = reused_prev_sha {
            self.run_git(
                dir,
                &["update-ref", "-m", "prover checkpoint", &git_ref, &prev_sha],
                None,
                &[],
                Duration::from_secs(15),
            )
            .await?;
            (prev_sha, 0, 0, 0)
        } else {
            let mut msg = format!("prover checkpoint: thread {thread_id} turn {turn}");
            if !summary_clean.is_empty() {
                msg.push_str("\n\n");
                msg.push_str(summary_clean);
            }
            let sha = self.commit_tree(dir, &tree, &head, &msg).await?;
            self.run_git(
                dir,
                &["update-ref", "-m", "prover checkpoint", &git_ref, &sha],
                None,
                &[],
                Duration::from_secs(15),
            )
            .await?;

            let mut base = prev.map(|c| c.commit_sha).unwrap_or_else(|| head.clone());
            if base.is_empty() {
                base = self.empty_tree_sha(dir).await;
            }

            let mut files_changed = 0i32;
            let mut additions = 0i32;
            let mut deletions = 0i32;
            if let Ok(numstat) = self
                .run_git(
                    dir,
                    &["diff", "--numstat", "--no-textconv", "--no-ext-diff", "--find-renames", &base, &sha, "--"],
                    None,
                    &[],
                    Duration::from_secs(30),
                )
                .await
            {
                for line in numstat.lines() {
                    let parts: Vec<&str> = line.splitn(3, '\t').collect();
                    if parts.len() >= 3 {
                        files_changed += 1;
                        additions = additions.saturating_add(parts[0].parse::<i32>().unwrap_or(0));
                        deletions = deletions.saturating_add(parts[1].parse::<i32>().unwrap_or(0));
                    }
                }
            }
            (sha, files_changed, additions, deletions)
        };

        let mut cp = Checkpoint {
            id: format!("cp_{}", rand_hex(8)),
            thread_id: thread_id.to_string(),
            worktree_id: wt.id.clone(),
            turn,
            git_ref,
            commit_sha: sha,
            summary: summary_clean.to_string(),
            files_changed,
            additions,
            deletions,
            created_at: now_utc(),
        };
        if let Some(e) = existing_same_turn {
            cp.id = e.id;
            cp.created_at = e.created_at;
        }
        self.store.save_checkpoint(cp.clone())?;
        self.store
            .set_meta(&format!("{CHECKPOINT_META_PREFIX}{}", cp.id), thread_id)?;
        Ok(cp)
    }

    pub fn list_checkpoints(&self, thread_id: &str) -> GitResult<Vec<Checkpoint>> {
        if thread_id.is_empty() {
            return Err(GitError::InvalidParams("threadId is required".into()));
        }
        Ok(self.store.list_checkpoints(thread_id)?)
    }

    pub fn get_checkpoint(&self, checkpoint_id: &str) -> GitResult<Checkpoint> {
        if checkpoint_id.is_empty() {
            return Err(GitError::InvalidParams("checkpointId is required".into()));
        }
        let thread_id = self
            .store
            .get_meta(&format!("{CHECKPOINT_META_PREFIX}{checkpoint_id}"))
            .map_err(|e| match e {
                StoreError::NotFound => {
                    GitError::NotFound(format!("checkpoint {checkpoint_id} not found"))
                }
                other => GitError::Store(other),
            })?;
        self.store
            .list_checkpoints(&thread_id)?
            .into_iter()
            .find(|c| c.id == checkpoint_id)
            .ok_or_else(|| GitError::NotFound(format!("checkpoint {checkpoint_id} not found")))
    }

    pub async fn diff_checkpoint(&self, checkpoint_id: &str) -> GitResult<GitDiffResult> {
        self.checkpoint_preview(checkpoint_id, "").await
    }

    pub async fn checkpoint_preview(&self, checkpoint_id: &str, path: &str) -> GitResult<GitDiffResult> {
        let cp = self.get_checkpoint(checkpoint_id)?;
        let wt = self.git_worktree(&cp.worktree_id)?;
        let dir = Path::new(&wt.path);
        let base = if let Some(prev) = self.previous_checkpoint(&cp.thread_id, &cp.worktree_id, cp.turn) {
            prev.commit_sha
        } else if let Ok(parent) = self
            .run_git(
                dir,
                &["rev-parse", "--verify", "--quiet", &format!("{}^1", cp.commit_sha)],
                None,
                &[],
                Duration::from_secs(10),
            )
            .await
        {
            parent.trim().to_string()
        } else {
            self.empty_tree_sha(dir).await
        };

        let files = self.snapshot_review_files(dir, &base, &cp.commit_sha, path, false).await?;
        let total_additions = files.iter().fold(0_i32, |n,f| n.saturating_add(f.additions));
        let total_deletions = files.iter().fold(0_i32, |n,f| n.saturating_add(f.deletions));
        Ok(GitDiffResult {
            worktree_id: wt.id,
            base_ref: base,
            staged: false,
            files,
            total_additions,
            total_deletions,
        })
    }

    pub async fn preview_rollback(&self, checkpoint_id: &str) -> GitResult<RollbackPreview> {
        let cp = self.get_checkpoint(checkpoint_id)?;
        let wt = self.git_worktree(&cp.worktree_id)?;
        let dir = Path::new(&wt.path);
        self.run_git(
            dir,
            &["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", cp.commit_sha)],
            None,
            &[],
            Duration::from_secs(15),
        )
        .await
        .map_err(|e| GitError::NotFound(format!("checkpoint commit {} unavailable: {e}", cp.commit_sha)))?;

        let (cur_tree, head) = self.snapshot_tree(&wt).await?;
        let (revision, staged) = self.compute_workspace_revision(&wt, &cur_tree, &head).await?;
        let plan = self.plan_rollback_delta(&wt, &cp, &cur_tree, &head).await?;

        let files = if plan.affected_paths.is_empty() {
            Vec::new()
        } else {
            self.snapshot_review_files(dir, &cur_tree, &cp.commit_sha, "", true).await?
                .into_iter()
                .filter(|f| plan.affected_paths.contains(&f.path))
                .collect()
        };
        let additions = files.iter().fold(0_i32, |n,f| n.saturating_add(f.additions));
        let deletions = files.iter().fold(0_i32, |n,f| n.saturating_add(f.deletions));
        let changed = plan.affected_paths.len();
        Ok(RollbackPreview {
            checkpoint_id: cp.id,
            worktree_id: wt.id.clone(),
            turn: cp.turn,
            revision,
            changed,
            staged,
            files_affected: changed,
            additions,
            deletions,
            diff: GitDiffResult {
                worktree_id: wt.id,
                base_ref: cur_tree,
                staged: false,
                files,
                total_additions: additions,
                total_deletions: deletions,
            },
        })
    }

    /// Safely restores the working tree to `checkpoint_id` while saving a mandatory pre-rollback
    /// backup ref (`refs/prover/backups/...`), preserving the real Git index, unrelated untracked
    /// files, and shared directory links.
    pub async fn rollback_checkpoint(&self, checkpoint_id: &str) -> GitResult<Checkpoint> {
        self.rollback_checkpoint_checked(checkpoint_id, None, None, None)
            .await
            .map(|r| r.checkpoint)
    }

    pub async fn rollback_checkpoint_checked(
        &self,
        checkpoint_id: &str,
        expected_revision: Option<&str>,
        held_guard: Option<&CheckoutExclusiveGuard>,
        pre_write_check: Option<&(dyn Fn() -> GitResult<()> + Send + Sync)>,
    ) -> GitResult<RollbackResult> {
        let cp = self.get_checkpoint(checkpoint_id)?;
        let wt = self.git_worktree(&cp.worktree_id)?;
        let _checkout_lease = self.verify_or_acquire_checkout_lease(
            &wt.id,
            "checkpoint.rollback",
            held_guard,
        )?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);

        // Verify target checkpoint commit exists before touching anything.
        self.run_git(
            dir,
            &["rev-parse", "--verify", "--quiet", &format!("{}^{{commit}}", cp.commit_sha)],
            None,
            &[],
            Duration::from_secs(15),
        )
        .await
        .map_err(|e| GitError::NotFound(format!("checkpoint commit {} unavailable: {e}", cp.commit_sha)))?;

        let (cur_tree, head) = self.snapshot_tree(&wt).await?;
        let (current_revision, _staged) = self.compute_workspace_revision(&wt, &cur_tree, &head).await?;

        // Reject stale preview revision before writing backup ref or mutating working tree.
        if let Some(expected) = expected_revision {
            let exp = expected.trim();
            if exp.is_empty() {
                return Err(GitError::InvalidParams(
                    "expectedRevision cannot be empty".into(),
                ));
            }
            if current_revision != exp {
                return Err(GitError::Conflict(format!(
                    "workspace changed since rollback preview (expected {exp}, current {current_revision}); refresh preview before restoring"
                )));
            }
        }

        if let Some(check) = pre_write_check {
            check()?;
        }

        // Compute delta plan BEFORE creating backup/writing so any error aborts cleanly.
        let plan = self.plan_rollback_delta(&wt, &cp, &cur_tree, &head).await?;
        let shared_dirs = normalize_shared_dirs(self.shared_directories_for(&wt)?);

        // Mandatory undoable backup snapshot BEFORE mutating working tree: fail hard on error!
        let backup_sha = self
            .commit_tree(
                dir,
                &cur_tree,
                &head,
                &format!("prover backup before rollback to {}", cp.id),
            )
            .await
            .map_err(|e| {
                GitError::GitCommand(format!(
                    "rollback aborted: failed to create pre-rollback backup commit: {e}"
                ))
            })?;
        let backup_ref = format!("{BACKUP_REF_PREFIX}{}/{}", cp.thread_id, rand_hex(4));
        self.run_git(
            dir,
            &[
                "update-ref",
                "-m",
                "prover rollback backup",
                &backup_ref,
                &backup_sha,
            ],
            None,
            &[],
            Duration::from_secs(15),
        )
        .await
        .map_err(|e| {
            GitError::GitCommand(format!(
                "rollback aborted: failed to write pre-rollback backup ref {backup_ref}: {e}"
            ))
        })?;
        let verified_backup = self
            .run_git(
                dir,
                &["rev-parse", "--verify", "--quiet", &backup_ref],
                None,
                &[],
                Duration::from_secs(10),
            )
            .await
            .map_err(|e| {
                GitError::GitCommand(format!(
                    "rollback aborted: failed to verify pre-rollback backup ref {backup_ref}: {e}"
                ))
            })?;
        if verified_backup.trim() != backup_sha {
            return Err(GitError::GitCommand(format!(
                "rollback aborted: pre-rollback backup ref {backup_ref} resolved to unexpected object"
            )));
        }

        // Re-verify active-thread guard immediately before mutating working tree files.
        if let Some(check) = pre_write_check {
            check()?;
        }

        // Restore files present in target checkpoint via an isolated temp GIT_INDEX_FILE
        // so the user's real `.git/index` (staged changes) is NEVER touched!
        if !plan.paths_to_restore.is_empty() {
            let tmp = tempfile::tempdir().map_err(|e| GitError::Fs(e.to_string()))?;
            let restore_index = tmp.path().join("restore_index");
            let restore_index_str = restore_index.to_string_lossy().into_owned();
            let restore_env = [("GIT_INDEX_FILE", restore_index_str.as_str())];

            self.run_git(
                dir,
                &["read-tree", &cp.commit_sha],
                None,
                &restore_env,
                Duration::from_secs(30),
            )
            .await?;
            self.strip_and_verify_shared_dirs(dir, &restore_env, &shared_dirs)
                .await?;

            for rel in &plan.type_change_paths {
                remove_path_and_prune_empty_parents(dir, rel)?;
            }

            let mut stdin_buf = Vec::new();
            for rel in &plan.paths_to_restore {
                stdin_buf.extend_from_slice(rel.as_bytes());
                stdin_buf.push(0);
            }
            self.run_git(
                dir,
                &["checkout-index", "-f", "-z", "--stdin"],
                Some(&stdin_buf),
                &restore_env,
                Duration::from_secs(60),
            )
            .await?;
        }

        // Remove ONLY tracked HEAD files that did not exist in the target checkpoint
        // (preserving unrelated untracked files, newly staged files, and sharedDirectories).
        for rel in &plan.paths_to_remove {
            remove_path_and_prune_empty_parents(dir, rel)?;
        }

        Ok(RollbackResult {
            checkpoint: cp,
            backup_ref,
            restored_files: plan.paths_to_restore.len(),
            removed_files: plan.paths_to_remove.len(),
        })
    }

    async fn tree_sha_of(&self, dir: &Path, rev: &str) -> Option<String> {
        if rev.trim().is_empty() {
            return None;
        }
        let spec = format!("{rev}^{{tree}}");
        self.run_git(
            dir,
            &["rev-parse", "--verify", "--quiet", &spec],
            None,
            &[],
            Duration::from_secs(10),
        )
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    }

    fn previous_checkpoint(&self, thread_id: &str, worktree_id: &str, turn: i32) -> Option<Checkpoint> {
        let cps = self.store.list_checkpoints(thread_id).ok()?;
        cps.into_iter()
            .filter(|c| c.worktree_id == worktree_id && c.turn < turn)
            .max_by_key(|c| c.turn)
    }

    async fn empty_tree_sha(&self, dir: &Path) -> String {
        self.run_git(
            dir,
            &["hash-object", "-t", "tree", "--stdin"],
            Some(&[]),
            &[],
            Duration::from_secs(10),
        )
        .await
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "4b825dc642cb6eb9a060e54bf8d69288fbee4904".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CreateWorktreeOptions, DaemonConfig};
    use rover_platform::Product;
    use rover_store::Store;
    use std::process::Command as StdCommand;
    use std::sync::Arc;

    fn run_git_sync(dir: &Path, args: &[&str]) -> String {
        let out = StdCommand::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Tester")
            .env("GIT_AUTHOR_EMAIL", "test@prismrover.local")
            .env("GIT_COMMITTER_NAME", "Tester")
            .env("GIT_COMMITTER_EMAIL", "test@prismrover.local")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    #[tokio::test]
    async fn checkpoint_batches_shared_dirs_and_deduplicates_identical_trees() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(repo_dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(repo_dir.join(".cache/data")).unwrap();
        std::fs::create_dir_all(repo_dir.join(".venv/bin")).unwrap();
        run_git_sync(&repo_dir, &["init", "-b", "main"]);
        // Include a non-existent shared dir (`missing_dir`) plus tracked/untracked shared dirs
        // to ensure the batched `git rm --cached -r --ignore-unmatch` removes all matched ones cleanly.
        std::fs::write(
            repo_dir.join("prover.yaml"),
            "worktree:\n  sharedDirectories:\n    - node_modules\n    - .cache\n    - .venv\n    - missing_dir\n",
        )
        .unwrap();
        std::fs::write(repo_dir.join("app.txt"), "v1\n").unwrap();
        std::fs::write(repo_dir.join("node_modules/pkg/index.js"), "module.exports = 1;\n").unwrap();
        std::fs::write(repo_dir.join(".cache/data/entry.bin"), "cached").unwrap();
        std::fs::write(repo_dir.join(".venv/bin/activate"), "# venv").unwrap();
        // Deliberately track `.cache/data/entry.bin` to verify batched `git rm --cached` strips it!
        run_git_sync(
            &repo_dir,
            &["add", "prover.yaml", "app.txt", ".cache/data/entry.bin"],
        );
        run_git_sync(&repo_dir, &["commit", "-m", "init"]);

        let store = Arc::new(Store::open(":memory:").unwrap());
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
        let mgr = GitManager::new(store, cfg, Product::embedded_prism_rover(), None);
        let repo = mgr
            .open_workspace(repo_dir.to_str().unwrap(), "repo", "git")
            .await
            .unwrap();
        let wt = mgr
            .create_worktree(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                name: "cp-batch".into(),
                branch: "wt/cp-batch".into(),
                base_branch: "main".into(),
                ..Default::default()
            })
            .await
            .unwrap();

        mgr.write_file(&wt.id, "app.txt", "v2\n", "utf8", false)
            .unwrap();
        let cp1 = mgr
            .create_checkpoint("th_batch", &wt.id, 1, "turn 1")
            .await
            .unwrap();

        let tree_files = run_git_sync(
            Path::new(&wt.path),
            &["ls-tree", "-r", "--name-only", &cp1.commit_sha],
        );
        assert!(tree_files.contains("app.txt"));
        assert!(!tree_files.contains("node_modules"));
        assert!(!tree_files.contains(".cache"));
        assert!(!tree_files.contains(".venv"));

        // Re-running checkpoint for the same turn with no changes skips redundant commit-tree.
        let cp1_again = mgr
            .create_checkpoint("th_batch", &wt.id, 1, "turn 1")
            .await
            .unwrap();
        assert_eq!(cp1_again.id, cp1.id);
        assert_eq!(cp1_again.commit_sha, cp1.commit_sha);

        // Turn 2 with no file modifications reuses cp1's commit SHA cleanly while updating turn 2's ref.
        let cp2 = mgr
            .create_checkpoint("th_batch", &wt.id, 2, "turn 2 read-only")
            .await
            .unwrap();
        assert_eq!(cp2.commit_sha, cp1.commit_sha);
        assert_eq!(cp2.files_changed, 0);
        assert_eq!(cp2.additions, 0);
        assert_eq!(cp2.deletions, 0);
        let cp2_ref_sha = run_git_sync(Path::new(&wt.path), &["rev-parse", &cp2.git_ref]);
        assert_eq!(cp2_ref_sha.trim(), cp1.commit_sha);
        let cp2_diff = mgr.diff_checkpoint(&cp2.id).await.unwrap();
        assert!(cp2_diff.files.is_empty());

        let root=Path::new(&wt.path);
        std::fs::write(root.join("long.txt"),"a\n".repeat(100_000)).unwrap();
        std::fs::rename(root.join("app.txt"),root.join("a new name.txt")).unwrap();
        std::fs::write(root.join("small.txt"),"historical line\n").unwrap();
        let cp3=mgr.create_checkpoint("th_batch",&wt.id,3,"large turn").await.unwrap();
        std::fs::write(root.join("small.txt"),"live line\n").unwrap();
        let listing=mgr.diff_checkpoint(&cp3.id).await.unwrap();
        assert_eq!(listing.files.len(),3);
        assert_eq!(cp3.files_changed,3);
        assert!(listing.files.iter().all(|f| f.preview=="deferred" && f.hunks.is_empty()));
        assert_eq!(listing.total_additions,100_001);
        let small=mgr.checkpoint_preview(&cp3.id,"small.txt").await.unwrap();
        assert_eq!(small.files.len(),1);
        let lines=&small.files[0].hunks[0].lines;
        assert!(lines.iter().any(|l|l.content=="historical line"));
        assert!(!lines.iter().any(|l|l.content=="live line"));
        let large=mgr.checkpoint_preview(&cp3.id,"long.txt").await.unwrap();
        assert_eq!(large.files[0].preview,"large");
        let renamed=mgr.checkpoint_preview(&cp3.id,"a new name.txt").await.unwrap();
        assert_eq!(renamed.files[0].old_path,"app.txt");
        assert!(mgr.checkpoint_preview(&cp3.id,"../outside").await.is_err());
        let rollback=mgr.preview_rollback(&cp1.id).await.unwrap();
        assert!(rollback.diff.files.iter().all(|f|f.hunks.is_empty()));

    }
}
