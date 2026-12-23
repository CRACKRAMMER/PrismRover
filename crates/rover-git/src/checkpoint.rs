//! Hidden per-turn Git ref checkpoints (`refs/prover/checkpoints/<threadId>/<turn>`).
//!
//! Captures tracked + untracked files via an isolated temporary `GIT_INDEX_FILE`
//! while explicitly excluding `prover.yaml` `sharedDirectories` (never packing
//! `node_modules`/`.venv` or touching the user's real index or HEAD).

use crate::config::rand_hex;
use crate::diff_parser::parse_unified_diff;
use crate::manager::{now_utc, GitError, GitManager, GitResult};
use regex::Regex;
use rover_protocol::{Checkpoint, GitDiffResult, Worktree};
use rover_store::StoreError;
use serde::{Deserialize, Serialize};
use std::path::Path;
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
    pub files_affected: usize,
    pub additions: i32,
    pub deletions: i32,
    pub diff: GitDiffResult,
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

        let shared_dirs = self.shared_directories_for(wt);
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

        // Defensive removal of any shared directory entries from temp index.
        for d in &shared_dirs {
            let lit = format!(":(literal){d}");
            let _ = self
                .run_git(
                    dir,
                    &["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", &lit],
                    None,
                    &env,
                    Duration::from_secs(30),
                )
                .await;
        }

        let tree = self
            .run_git(dir, &["write-tree"], None, &env, Duration::from_secs(30))
            .await?
            .trim()
            .to_string();
        Ok((tree, head))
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
        let mut msg = format!("prover checkpoint: thread {thread_id} turn {turn}");
        if !summary_clean.is_empty() {
            msg.push_str("\n\n");
            msg.push_str(summary_clean);
        }
        let sha = self.commit_tree(dir, &tree, &head, &msg).await?;
        let git_ref = checkpoint_ref(thread_id, turn);
        self.run_git(
            dir,
            &["update-ref", "-m", "prover checkpoint", &git_ref, &sha],
            None,
            &[],
            Duration::from_secs(15),
        )
        .await?;

        let prev = self.previous_checkpoint(thread_id, &wt.id, turn);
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
                &["diff", "--numstat", "--no-renames", &base, &sha, "--"],
                None,
                &[],
                Duration::from_secs(30),
            )
            .await
        {
            for line in numstat.lines() {
                let parts: Vec<&str> = line.split('\t').collect();
                if parts.len() >= 3 {
                    files_changed += 1;
                    additions += parts[0].parse::<i32>().unwrap_or(0);
                    deletions += parts[1].parse::<i32>().unwrap_or(0);
                }
            }
        }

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
        if let Ok(existing) = self.store.list_checkpoints(thread_id) {
            for e in existing {
                if e.turn == turn && e.worktree_id == wt.id {
                    cp.id = e.id;
                    cp.created_at = e.created_at;
                }
            }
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

        let raw = self
            .run_git(
                dir,
                &["diff", "--no-color", "--no-ext-diff", "--find-renames", "-U3", &base, &cp.commit_sha, "--"],
                None,
                &[],
                Duration::from_secs(90),
            )
            .await?;
        let files = parse_unified_diff(&raw);
        let total_additions = files.iter().map(|f| f.additions).sum();
        let total_deletions = files.iter().map(|f| f.deletions).sum();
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
        let (cur_tree, _) = self.snapshot_tree(&wt).await?;
        let raw = self
            .run_git(
                dir,
                &["diff", "--no-color", "--no-ext-diff", "-U3", &cur_tree, &cp.commit_sha, "--"],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;
        let files = parse_unified_diff(&raw);
        let additions: i32 = files.iter().map(|f| f.additions).sum();
        let deletions: i32 = files.iter().map(|f| f.deletions).sum();
        let files_affected = files.len();
        Ok(RollbackPreview {
            checkpoint_id: cp.id,
            worktree_id: wt.id.clone(),
            turn: cp.turn,
            files_affected,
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

    /// Safely restores the working tree to `checkpoint_id` while saving a pre-rollback
    /// backup ref (`refs/prover/backups/...`) and never touching shared directory links.
    pub async fn rollback_checkpoint(&self, checkpoint_id: &str) -> GitResult<Checkpoint> {
        let cp = self.get_checkpoint(checkpoint_id)?;
        let wt = self.git_worktree(&cp.worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);

        // Save undoable backup snapshot before touching working tree.
        if let Ok((cur_tree, head)) = self.snapshot_tree(&wt).await {
            if let Ok(backup_sha) = self
                .commit_tree(dir, &cur_tree, &head, &format!("prover backup before rollback to {}", cp.id))
                .await
            {
                let backup_ref = format!("{BACKUP_REF_PREFIX}{}/{}", cp.thread_id, rand_hex(4));
                let _ = self
                    .run_git(
                        dir,
                        &["update-ref", "-m", "prover rollback backup", &backup_ref, &backup_sha],
                        None,
                        &[],
                        Duration::from_secs(15),
                    )
                    .await;
            }
        }

        // Remove tracked/untracked files NOT in target checkpoint (excluding sharedDirectories).
        let shared_dirs = self.shared_directories_for(&wt);
        let mut clean_args: Vec<String> = vec!["clean".into(), "-fd".into()];
        for d in &shared_dirs {
            clean_args.push("-e".into());
            clean_args.push(format!("/{d}"));
        }
        let clean_refs: Vec<&str> = clean_args.iter().map(String::as_str).collect();
        let _ = self
            .run_git(dir, &clean_refs, None, &[], Duration::from_secs(60))
            .await;

        self.run_git(
            dir,
            &["checkout", &cp.commit_sha, "--", "."],
            None,
            &[],
            Duration::from_secs(60),
        )
        .await?;
        let _ = self
            .run_git(dir, &["reset", "HEAD"], None, &[], Duration::from_secs(30))
            .await;

        Ok(cp)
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
