//! A cached worktree row is not proof that the checkout still belongs
//! to the same repository and branch. Check before detaching shared links.
use super::{validate_git_ref_arg, GitError, GitManager, GitResult, Worktree};
use std::{path::Path, time::Duration};

const PROBE: Duration = Duration::from_secs(12);
const LOCAL: &[(&str, &str)] = &[("GIT_NO_LAZY_FETCH", "1"), ("GIT_OPTIONAL_LOCKS", "0")];

fn changed() -> GitError {
    GitError::Conflict(
        "checkout or branch changed. Switch back to the registered branch and retry.".into(),
    )
}

impl GitManager {
    pub(super) async fn check_removal(
        &self,
        wt: &Worktree,
        repo: &Path,
        default_branch: &str,
        delete_branch: bool,
        force: bool,
    ) -> GitResult<Option<String>> {
        let root = Path::new(&wt.path);
        if !wt.git_enabled()
            || root.canonicalize().as_deref().ok() != Some(root)
            || crate::shared::plain_directory(root).is_err()
            || wt.is_main
            || repo.canonicalize().as_deref().ok() == Some(root)
        {
            return Err(changed());
        }
        validate_git_ref_arg("branch", &wt.branch, true)?;
        let git_file = root.join(".git");
        if !git_file
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && !m.is_symlink())
        {
            return Err(changed());
        }
        let branch = format!("refs/heads/{}", wt.branch);
        let record = self
            .run_git(
                repo,
                &["worktree", "list", "--porcelain", "-z"],
                None,
                LOCAL,
                PROBE,
            )
            .await?;
        let entry = record
            .split("\0\0")
            .find(|item| {
                item.split('\0')
                    .next()
                    .and_then(|line| line.strip_prefix("worktree "))
                    .is_some_and(|p| {
                        Path::new(p) == root
                            || cfg!(windows)
                                && Path::new(p).canonicalize().as_deref().ok() == Some(root)
                    })
            })
            .ok_or_else(changed)?;
        let sha = entry
            .split('\0')
            .find_map(|line| line.strip_prefix("HEAD "))
            .ok_or_else(changed)?;
        if !entry
            .split('\0')
            .any(|line| line.strip_prefix("branch ") == Some(&branch))
            || entry
                .split('\0')
                .any(|line| line.starts_with("locked") || line.starts_with("prunable"))
            || !matches!(sha.len(), 40 | 64)
            || !sha.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(changed());
        }
        let anchor = self
            .run_git(
                root,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                None,
                LOCAL,
                PROBE,
            )
            .await?;
        let original = self
            .run_git(
                repo,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                None,
                LOCAL,
                PROBE,
            )
            .await?;
        if anchor.trim_end().is_empty()
            || anchor != original
            || self.current_branch(root).await.as_deref() != Some(&wt.branch)
        {
            return Err(changed());
        }
        if !delete_branch {
            return Ok(None);
        }
        if wt.branch == default_branch || default_branch.is_empty() {
            return Err(GitError::Conflict("the default branch must be kept".into()));
        }
        if !force {
            validate_git_ref_arg("default branch", default_branch, true)?;
            self.run_git(
                repo,
                &[
                    "merge-base",
                    "--is-ancestor",
                    sha,
                    &format!("refs/heads/{default_branch}"),
                ],
                None,
                LOCAL,
                PROBE,
            )
            .await
            .map_err(|_| {
                GitError::Conflict(
                    "branch not verified as merged. Keep the branch or merge it first.".into(),
                )
            })?;
        }
        Ok(Some(sha.to_owned()))
    }

    /// Refuse a moved tip or a new checkout of the same branch. Git also
    /// guards branches in use by other worktrees while removing tracking config.
    pub(super) async fn remove_original_branch(
        &self,
        repo: &Path,
        branch: &str,
        tip: &str,
        force: bool,
    ) -> GitResult<()> {
        let name = format!("refs/heads/{branch}");
        let current = self
            .run_git(repo, &["rev-parse", "--verify", &name], None, LOCAL, PROBE)
            .await?;
        if current.trim() != tip {
            return Err(changed());
        }
        let flag = if force { "-D" } else { "-d" };
        self.run_git(repo, &["branch", flag, "--", branch], None, LOCAL, PROBE)
            .await?;
        Ok(())
    }
}
