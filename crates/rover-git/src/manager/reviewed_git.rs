//! The review screen approves one immutable index tree on a specific HEAD.
//! Do not substitute a cached branch, or a newer tip on a retry.
use super::{
    validate_git_ref_arg, CommitOptions, CommitResult, GitError, GitManager, GitResult,
    PushOptions, PushResult, Worktree,
};
pub use rover_protocol::CommitReview;
use std::{path::Path, time::Duration};

const PROBE: Duration = Duration::from_secs(15);
const LOCAL: &[(&str, &str)] = &[("GIT_NO_LAZY_FETCH", "1")];

fn object_id(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit())
}

fn changed() -> GitError {
    GitError::Conflict(
        "branch, HEAD or staged files changed; review again before committing".into(),
    )
}

impl GitManager {
    pub(super) async fn require_merged_index(&self, dir: &Path) -> GitResult<()> {
        if !self
            .run_git(dir, &["ls-files", "--unmerged", "-z"], None, LOCAL, PROBE)
            .await?
            .is_empty()
        {
            return Err(GitError::Conflict(
                "resolve merge conflicts before changing the entire index".into(),
            ));
        }
        Ok(())
    }

    pub async fn commit_from_review(
        &self,
        opts: CommitOptions,
        review: CommitReview,
    ) -> GitResult<CommitResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "commit")?;
        self.commit_inner(&wt, opts, Some(&review)).await
    }

    pub(super) async fn commit_inner(
        &self,
        wt: &Worktree,
        opts: CommitOptions,
        review: Option<&CommitReview>,
    ) -> GitResult<CommitResult> {
        if review.is_some_and(|r| {
            r.branch.is_empty()
                || !object_id(&r.index_tree)
                || (!r.head_sha.is_empty() && !object_id(&r.head_sha))
                || r.index_tree != opts.expected_index_tree
        }) {
            return Err(GitError::InvalidParams(
                "a current branch and reviewed HEAD and index are required".into(),
            ));
        }
        let msg = opts.message.trim();
        if msg.is_empty() || msg.len() > 64 * 1024 || msg.contains('\0') {
            return Err(GitError::InvalidParams(
                "provide a commit message up to 64 KiB".into(),
            ));
        }
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);
        let branch = self
            .current_branch(dir)
            .await
            .ok_or_else(|| GitError::Conflict("choose a branch before committing".into()))?;

        // Give Git and the normal commit hooks a private index for exactly the
        // reviewed files. A concurrent external git add must remain staged,
        // never become part of this commit. Keep the TempDir alive until exit.
        let index;
        let index_path;
        let mut env = LOCAL.to_vec();
        if !opts.expected_index_tree.is_empty() {
            let seen = self.status_with_index_tree(&wt.id, true).await?;
            if seen.detached
                || seen.branch != branch
                || seen.index_tree != opts.expected_index_tree
                || !seen.files.iter().any(|f| f.staged) && !opts.amend
                || review.is_some_and(|r| r.branch != branch || r.head_sha != seen.head_sha)
            {
                return Err(changed());
            }
            index = tempfile::Builder::new()
                .prefix("prover-git-")
                .tempdir()
                .map_err(|_| GitError::Fs("review index unavailable".into()))?;
            index_path = index.path().join("index");
            env.push((
                "GIT_INDEX_FILE",
                index_path
                    .to_str()
                    .ok_or_else(|| GitError::Fs("review index path unavailable".into()))?,
            ));
            self.run_git(dir, &["read-tree", &seen.index_tree], None, &env, PROBE)
                .await?;
            let live = self.staged_tree(dir).await?;
            if live.trim() != seen.index_tree
                || self.current_branch(dir).await.as_deref() != Some(branch.as_str())
            {
                return Err(changed());
            }
            let head = self
                .run_git(
                    dir,
                    &["rev-parse", "--verify", "--quiet", "HEAD"],
                    None,
                    LOCAL,
                    PROBE,
                )
                .await;
            if seen.head_sha.is_empty() {
                // Unborn branches have no HEAD. Only accept an empty set of
                // matching refs, not an arbitrary failure to read the tip.
                let heads = self
                    .run_git(
                        dir,
                        &[
                            "for-each-ref",
                            "--format=%(refname)",
                            &format!("refs/heads/{branch}"),
                        ],
                        None,
                        LOCAL,
                        PROBE,
                    )
                    .await?;
                if head.is_ok() || !heads.is_empty() {
                    return Err(changed());
                }
            } else if head?.trim() != seen.head_sha {
                return Err(changed());
            }
        }
        let mut args = vec!["commit", "-F", "-"];
        if opts.amend {
            args.push("--amend");
        }
        self.run_git(
            dir,
            &args,
            Some(msg.as_bytes()),
            &env,
            Duration::from_secs(60),
        )
        .await?;
        let receipt = self
            .run_git(
                dir,
                &[
                    "show",
                    "-s",
                    "--no-notes",
                    "--no-show-signature",
                    "--format=%H%n%T%n%P",
                    "HEAD",
                ],
                None,
                LOCAL,
                PROBE,
            )
            .await?;
        let mut fields = receipt.lines();
        let sha = fields.next().unwrap_or_default();
        let tree = fields.next().unwrap_or_default();
        let parent = fields
            .next()
            .and_then(|s| s.split_whitespace().next())
            .unwrap_or_default();
        if !object_id(sha)
            || (!opts.expected_index_tree.is_empty() && tree != opts.expected_index_tree)
            || !opts.amend && review.is_some_and(|r| r.head_sha != parent)
            || self.current_branch(dir).await.as_deref() != Some(branch.as_str())
        {
            return Err(GitError::Conflict(
                "Git completed with a different result. Inspect HEAD and the index before pushing."
                    .into(),
            ));
        }
        Ok(CommitResult {
            commit_sha: sha.to_owned(),
            branch,
            summary: msg.lines().next().unwrap_or_default().to_owned(),
        })
    }

    pub async fn push(&self, opts: PushOptions) -> GitResult<PushResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "push")?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);
        let remote = if opts.remote.is_empty() {
            "origin".to_owned()
        } else {
            opts.remote
        };
        // Never accept a repository URL, path, arbitrary refspec or remote
        // helper from a client. The host configures named remotes in Git.
        if !remote
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || matches!(remote.as_str(), "." | "..")
            || remote.starts_with('-')
            || opts.force_with_lease
        {
            return Err(GitError::InvalidParams(
                "choose a configured remote and a normal push".into(),
            ));
        }
        let branch = opts.branch;
        validate_git_ref_arg("branch", &branch, true)?;
        if !object_id(&opts.expected_commit_sha) {
            return Err(GitError::InvalidParams("reviewed commit required".into()));
        }
        let remotes = self.run_git(dir, &["remote"], None, LOCAL, PROBE).await?;
        if !remotes.lines().any(|r| r == remote) {
            return Err(GitError::InvalidParams(
                "configure the selected remote in Git before pushing".into(),
            ));
        }
        let head = self
            .run_git(dir, &["rev-parse", "--verify", "HEAD"], None, LOCAL, PROBE)
            .await?;
        if self.current_branch(dir).await.as_deref() != Some(branch.as_str())
            || head.trim() != opts.expected_commit_sha
        {
            return Err(GitError::Conflict(
                "branch or HEAD changed since commit; review again before pushing".into(),
            ));
        }
        // Never let a newer tip ride along, even if Git changes branches
        // between the last validation and the child process starting.
        let refspec = format!("{}:refs/heads/{branch}", opts.expected_commit_sha);
        self.run_git(dir,&["push","--no-follow-tags","--recurse-submodules=no","--",&remote,&refspec],None,&[],Duration::from_secs(120))
            .await.map_err(|_| GitError::GitCommand("push was not confirmed. Check the configured remote and its branch before retrying.".into()))?;
        let mut output = "Pushed".to_owned();
        if opts.set_upstream {
            let target = format!("--set-upstream-to=refs/remotes/{remote}/{branch}");
            if self
                .run_git(dir, &["branch", &target, "--", &branch], None, LOCAL, PROBE)
                .await
                .is_err()
            {
                output.push_str(". Upstream tracking could not be configured.");
            }
        }
        Ok(PushResult {
            remote,
            branch,
            output,
            pushed: true,
        })
    }
}
