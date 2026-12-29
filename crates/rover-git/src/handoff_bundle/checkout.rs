//! A transfer owns an unpublished checkout until the conversation and
//! worktree records commit. Never remove or reuse a branch supplied by a peer.
use super::*;
use crate::{config::rand_hex, shared};
use std::{fs::File, io::Write, path::PathBuf};

#[must_use = "keep the checkout only after its store transaction commits"]
pub struct TransferCheckout {
    root: PathBuf,
    worktree: Worktree,
    applied: ApplyHandoffGitResult,
    keep: bool,
}

impl TransferCheckout {
    pub fn worktree(&self) -> &Worktree {
        &self.worktree
    }
    pub fn accept(mut self) -> ApplyHandoffGitResult {
        self.keep = true;
        self.applied.clone()
    }
}

impl Drop for TransferCheckout {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        let tree = &self.worktree;
        let path = Path::new(&tree.path);
        let Ok(destination) = crate::git_path::argument(path) else {
            return;
        };
        let reference = format!("refs/heads/{}", tree.branch);
        // Roll back only our own unpublished registration at the exact
        // original commit. Never prune or reset any other worktree.
        if path.canonicalize().ok().as_deref() == Some(path)
            && check_root(path).as_deref() == Ok(tree.base_branch.as_str())
            && read(path, &["symbolic-ref", "HEAD"]).is_ok_and(|s| s.trim_end() == reference)
            && read(
                &self.root,
                &["worktree", "remove", "--force", "--", destination],
            )
            .is_ok()
        {
            let _ = read(
                &self.root,
                &["update-ref", "-d", &reference, &tree.base_branch],
            );
        }
    }
}

fn create_exclusive(root: &Path, name: &str) -> std::io::Result<File> {
    let path = Path::new(name);
    let parent = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
    let dir = shared::descend(root, parent, true)?;
    let file = path.file_name().ok_or(std::io::ErrorKind::InvalidInput)?;
    #[cfg(unix)]
    {
        use rustix::fs::{openat, Mode, OFlags};
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        Ok(File::from(openat(
            dir,
            file,
            flags,
            Mode::from_raw_mode(0o600),
        )?))
    }
    #[cfg(not(unix))]
    {
        if dir.canonicalize()? != root.join(parent) {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        File::create_new(dir.join(file))
    }
}

pub(super) fn stage(
    target: &Worktree,
    managed: &Path,
    bundle: &PeerHandoffGitBundle,
    shared: &[String],
) -> Result<TransferCheckout, String> {
    let root = Path::new(&target.path);
    let prepared = index::prepare(root, bundle, shared)?;
    let dir = tempfile::Builder::new()
        .prefix("transfer-")
        .tempdir_in(managed)
        .map_err(|_| "Cannot create a private transfer checkout.")?;
    let path = dir
        .path()
        .to_str()
        .ok_or("Unsupported transfer destination.")?
        .to_owned();
    let id = rand_hex(8);
    let branch = format!("transfer/{id}");
    let tree = Worktree {
        id: format!("wt_{id}"),
        repo_id: target.repo_id.clone(),
        name: format!("Transfer · {}", &bundle.head_sha[..8]),
        base_branch: bundle.head_sha.clone(),
        branch,
        path,
        target_id: "local".into(),
        status: "ready".into(),
        kind: "git".into(),
        created_at: chrono::Utc::now().to_rfc3339(),
        ..Default::default()
    };
    read(
        root,
        &[
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            &tree.branch,
            "--",
            crate::git_path::argument(dir.path()).map_err(|_| "Unsupported transfer destination.")?,
            &tree.base_branch,
        ],
    )?;
    let path = dir.keep();
    let mut receipt = TransferCheckout {
        root: root.to_owned(),
        worktree: tree,
        applied: ApplyHandoffGitResult {
            applied_staged: !bundle.staged_patch.is_empty(),
            applied_unstaged: !bundle.unstaged_patch.is_empty(),
            restored_untracked: 0,
            warnings: if bundle.lfs_blocked {
                vec!["Excluded .lfsconfig".into()]
            } else {
                vec![]
            },
        },
        keep: false,
    };
    if path.canonicalize().ok().as_deref() != Some(&path) || check_root(&path)? != bundle.head_sha {
        return Err("Cannot confirm a new checkout at the transfer commit.".into());
    }
    // Materialize only the validated tree, then restore its staged index.
    // Do not install shared links or execute project initialization scripts.
    read(
        &path,
        &["read-tree", "--no-sparse-checkout", &prepared.working_tree],
    )?;
    read(
        &path,
        &["checkout-index", "--all", "--ignore-skip-worktree-bits"],
    )?;
    read(
        &path,
        &["read-tree", "--no-sparse-checkout", &prepared.index_tree],
    )?;
    for (file, body) in prepared.extra {
        create_exclusive(&path, &file)
            .and_then(|mut f| f.write_all(&body))
            .map_err(|_| "Cannot safely restore a new file. No existing file was replaced.")?;
        receipt.applied.restored_untracked += 1;
    }
    if check_root(root)? != bundle.head_sha {
        return Err("Destination commit changed. Review the transfer again.".into());
    }
    Ok(receipt)
}

impl GitManager {
    /// Called under the checkout lease, on a blocking worker. Ignore
    /// project-supplied baseDir, since the transfer root must be private.
    pub fn stage_transfer(
        &self,
        target: &Worktree,
        bundle: &PeerHandoffGitBundle,
    ) -> Result<TransferCheckout, String> {
        let shared = self.handoff_rules(target)?;
        let data = Path::new(&self.cfg.data_dir);
        let inside = Path::new("worktrees").join(&target.repo_id);
        if !crate::confined::literal(&target.repo_id) || target.repo_id.contains(['/', '\\']) {
            return Err("Cannot verify project identifier.".into());
        }
        let root = data
            .canonicalize()
            .map_err(|_| "Cannot confirm private root.")?;
        shared::descend(&root, &inside, true).map_err(|_| "Cannot prepare transfer root.")?;
        let result = stage(target, &root.join(inside), bundle, &shared)?;
        if self.handoff_rules(target)? != shared {
            return Err("Project sharing rules changed during the transfer.".into());
        }
        Ok(result)
    }
}
