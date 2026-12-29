//! Resolve hunk indices only against the reviewed file revision, under the
//! checkout lease and per-tree lock. Never reconstruct a patch from UI lines.
use super::{CheckoutExclusiveGuard, DiffOptions, GitError, GitManager, GitResult};
use crate::diff_parser::{build_hunk_patch, DIFF_STATUS_MODIFIED};
use rover_protocol::GitFileDiff;
use serde::Deserialize;
use std::{path::Path, time::Duration};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HunkAction {
    Stage,
    Unstage,
    Discard,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewedHunk {
    pub worktree_id: String,
    pub path: String,
    pub hunk_index: usize,
    pub review_revision: String,
    #[serde(default)]
    pub base_ref: String,
}

impl GitManager {
    pub async fn apply_reviewed_hunk(
        &self,
        action: HunkAction,
        review: &ReviewedHunk,
        held: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<()> {
        if review.review_revision.is_empty()
            || !matches!(review.base_ref.as_str(), "" | "HEAD")
            || action == HunkAction::Unstage && !review.base_ref.is_empty()
        {
            return Err(GitError::InvalidParams(
                "Refresh the review before editing a hunk".into(),
            ));
        }
        self.edit_hunk(
            action,
            &review.worktree_id,
            &review.path,
            review.hunk_index,
            Some(review),
            held,
        )
        .await
    }

    // Direct host calls operate on the current diff. The RPC boundary always
    // requires the exact version that was rendered to the reviewer.
    pub async fn stage_hunk(&self, id: &str, path: &str, idx: usize) -> GitResult<()> {
        self.edit_hunk(HunkAction::Stage, id, path, idx, None, None)
            .await
    }

    pub async fn unstage_hunk(&self, id: &str, path: &str, idx: usize) -> GitResult<()> {
        self.edit_hunk(HunkAction::Unstage, id, path, idx, None, None)
            .await
    }

    pub async fn discard_hunk(&self, id: &str, path: &str, idx: usize) -> GitResult<()> {
        self.discard_hunk_with_guard(id, path, idx, None).await
    }

    pub async fn discard_hunk_with_guard(
        &self,
        id: &str,
        path: &str,
        idx: usize,
        held: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<()> {
        self.edit_hunk(HunkAction::Discard, id, path, idx, None, held)
            .await
    }

    async fn hunk_file(
        &self,
        id: &str,
        path: &str,
        staged: bool,
        base: &str,
    ) -> GitResult<GitFileDiff> {
        self.diff(DiffOptions {
            worktree_id: id.into(),
            path: path.into(),
            staged,
            base_ref: base.into(),
            ..Default::default()
        })
        .await?
        .files
        .into_iter()
        .find(|file| file.path == path)
        .ok_or_else(|| {
            GitError::Conflict("Diff no longer available. Refresh and review again.".into())
        })
    }

    async fn edit_hunk(
        &self,
        action: HunkAction,
        id: &str,
        path: &str,
        idx: usize,
        review: Option<&ReviewedHunk>,
        held: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<()> {
        if !crate::confined::literal(path) {
            return Err(GitError::InvalidParams("choose a single file".into()));
        }
        let wt = self.git_worktree(id)?;
        let (_lease, _writer) = if action == HunkAction::Discard {
            (
                self.verify_or_acquire_checkout_lease(id, "discard hunk", held)?,
                None,
            )
        } else {
            (
                None,
                Some(self.try_checkout_activity(&wt.path, "index hunk")?),
            )
        };
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let staged = action == HunkAction::Unstage;
        let base = review.map(|r| r.base_ref.as_str()).unwrap_or_default();
        let file = self.hunk_file(id, path, staged, base).await?;
        if review.is_some_and(|r| r.review_revision != file.review_revision) {
            return Err(GitError::Conflict(
                "Diff changed. Refresh and review again.".into(),
            ));
        }
        // A combined HEAD view may include staged edits that must not be
        // discarded or re-staged by an action on an unstaged hunk.
        if base == "HEAD" && file.raw_patch != self.hunk_file(id, path, false, "").await?.raw_patch
        {
            return Err(GitError::Conflict(
                "Index changed. Review the unstaged diff.".into(),
            ));
        }
        if file.status != DIFF_STATUS_MODIFIED
            || file.raw_patch.contains('\u{fffd}')
            || file
                .raw_patch
                .lines()
                .take_while(|s| !s.starts_with("@@ "))
                .any(|s| {
                    s.starts_with("old mode ")
                        || s.starts_with("new mode ")
                        || (s.starts_with("index ")
                            && (s.ends_with(" 120000") || s.ends_with(" 160000")))
                })
        {
            return Err(GitError::InvalidParams(
                "Review this change as a whole file.".into(),
            ));
        }
        let patch = build_hunk_patch(&file, idx)
            .ok_or_else(|| GitError::InvalidParams("invalid hunk index".into()))?;
        let mut args = vec!["apply", "--whitespace=nowarn"];
        if action != HunkAction::Discard {
            args.push("--cached");
        }
        if action != HunkAction::Stage {
            args.push("--reverse");
        }
        args.push("-");
        self.run_git(
            Path::new(&wt.path),
            &args,
            Some(patch.as_bytes()),
            &[],
            Duration::from_secs(30),
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DaemonConfig;
    use rover_platform::Product;
    use rover_store::Store;
    use std::{process::Command, sync::Arc};

    #[tokio::test]
    async fn review_binds_both_index_and_contents_including_crlf_and_eof() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("repo");
        std::fs::create_dir(&dir).unwrap();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .current_dir(&dir)
                .args([
                    "-c",
                    "user.name=Tester",
                    "-c",
                    "user.email=test@example.invalid",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            out.stdout
        };
        git(&["init", "-b", "main"]);
        git(&["config", "core.autocrlf", "false"]);
        let path = "a b.txt";
        let text = (0..24)
            .map(|i| format!("n{i}"))
            .collect::<Vec<_>>()
            .join("\r\n");
        std::fs::write(dir.join(path), &text).unwrap();
        git(&["add", "--", path]);
        git(&["commit", "-m", "initial"]);
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
        let mgr = GitManager::new(
            Arc::new(Store::open_in_memory().unwrap()),
            cfg,
            Product::embedded_prism_rover(),
            None,
        );
        let repo = mgr
            .open_workspace(&dir.to_string_lossy(), "demo", "git")
            .await
            .unwrap();
        let id = mgr
            .list_worktrees(&repo.id)
            .unwrap()
            .first()
            .unwrap()
            .id
            .clone();
        let one = text.replace("n0", "first");
        let both = one.replace("n23", "last");
        std::fs::write(dir.join(path), &both).unwrap();
        let revision = mgr.hunk_file(&id, path, false, "HEAD").await.unwrap();
        assert_eq!(revision.hunks.len(), 2);
        assert!(revision.raw_patch.contains("first\r\n"));
        let mut review = ReviewedHunk {
            worktree_id: id.clone(),
            path: path.into(),
            hunk_index: 1,
            review_revision: revision.review_revision,
            base_ref: "HEAD".into(),
        };
        std::fs::write(dir.join(path), both.replace("last", "late change")).unwrap();
        assert!(mgr
            .apply_reviewed_hunk(HunkAction::Discard, &review, None)
            .await
            .is_err());
        assert!(std::fs::read_to_string(dir.join(path))
            .unwrap()
            .ends_with("late change"));
        std::fs::write(dir.join(path), &both).unwrap();
        mgr.apply_reviewed_hunk(HunkAction::Stage, &review, None)
            .await
            .unwrap();
        assert_eq!(
            git(&["show", ":a b.txt"]),
            text.replace("n23", "last").as_bytes()
        );
        // HEAD vs working file has not changed. The staging area has.
        assert!(mgr
            .apply_reviewed_hunk(HunkAction::Discard, &review, None)
            .await
            .is_err());
        review.hunk_index = 0;
        review.base_ref.clear();
        review.review_revision = mgr
            .hunk_file(&id, path, true, "")
            .await
            .unwrap()
            .review_revision;
        mgr.apply_reviewed_hunk(HunkAction::Unstage, &review, None)
            .await
            .unwrap();
        assert_eq!(git(&["show", ":a b.txt"]), text.as_bytes());
        review.hunk_index = 1;
        review.review_revision = mgr
            .hunk_file(&id, path, false, "")
            .await
            .unwrap()
            .review_revision;
        mgr.apply_reviewed_hunk(HunkAction::Discard, &review, None)
            .await
            .unwrap();
        assert_eq!(std::fs::read(dir.join(path)).unwrap(), one.as_bytes());
    }
}
