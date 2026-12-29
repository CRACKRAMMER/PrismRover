//! A swarm merge is a distinct, explicit Git commit. Preview and execution
//! must agree on the actor, both checkouts and the exact commit pair.
use rover_git::GitManager;
use rover_platform::process::ProcessTree;
use rover_protocol::Worktree;
use rover_store::canonical_json_digest;
use serde_json::json;
use std::{
    path::Path,
    process::{Output, Stdio},
    time::Duration,
};
use tokio::process::Command;

pub(super) async fn output(git: &str, cwd: &Path, args: &[&str]) -> Result<Output, String> {
    let mut child = Command::new(git);
    child
        .args(args)
        .current_dir(cwd)
        .kill_on_drop(true)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_EXTERNAL_DIFF")
        .env_remove("GIT_DIFF_OPTS")
        .env("GIT_CONFIG_COUNT", "2")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
        .env("GIT_CONFIG_VALUE_0", "false")
        .env("GIT_CONFIG_KEY_1", "core.quotePath")
        .env("GIT_CONFIG_VALUE_1", "false")
        .env("LC_ALL", "C")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    tokio::time::timeout(
        Duration::from_secs(60),
        ProcessTree::output(child, 4 * 1024 * 1024),
    )
    .await
    .map_err(|_| "Git operation timed out")?
    .map_err(|_| "Git operation unavailable or output too large".to_owned())
}

pub(super) async fn read(git: &str, dir: &Path, args: &[&str]) -> Result<String, String> {
    let out = output(git, dir, args).await?;
    if !out.status.success() {
        return Err("Git could not verify the selected checkout".into());
    }
    String::from_utf8(out.stdout)
        .map_err(|_| "Non-UTF8 Git output requires manual inspection".into())
}

pub(super) async fn pending_merge(git: &str, dir: &Path) -> Result<bool, String> {
    match output(
        git,
        dir,
        &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    )
    .await?
    .status
    .code()
    {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err("Cannot verify the target merge state".into()),
    }
}

fn object_id(value: &str) -> Result<String, String> {
    if matches!(value.len(), 40 | 64) && value.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(value.to_owned())
    } else {
        Err("Unable to identify the selected Git object".into())
    }
}

#[derive(Debug, PartialEq)]
pub(super) struct Side {
    physical: String,
    branch: String,
    pub(super) head: String,
    dirty: bool,
}

impl Side {
    pub(super) async fn inspect(manager: &GitManager, wt: &Worktree) -> Result<Self, String> {
        let (physical, branch) = manager
            .delivery_checkout(wt)
            .map_err(|_| "Workspace needs review")?;
        if branch.is_empty() || branch != wt.branch {
            return Err("The checked out branch changed. Review both workspaces.".into());
        }
        let git = manager.git_bin();
        let dir = Path::new(&wt.path);
        manager
            .check_git_idle(wt)
            .map_err(|_| "Check for an unfinished Git operation before merging.")?;
        let head = object_id(
            read(git, dir, &["rev-parse", "--verify", "HEAD^{commit}"])
                .await?
                .trim(),
        )?;
        let dirty = !read(
            git,
            dir,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
            ],
        )
        .await?
        .is_empty();
        Ok(Self {
            physical,
            branch,
            head,
            dirty,
        })
    }
}

pub(super) struct Review {
    pub(super) target: Side,
    pub(super) source: Side,
    pub(super) expected_tree: String,
    pub(super) revision: String,
    pub(super) stat: String,
    pub(super) patch: String,
    pub(super) conflicts: Vec<String>,
    pub(super) state: &'static str,
}

fn probe(status: Option<i32>, data: &[u8]) -> Result<(String, Vec<String>), String> {
    let unavailable = "Git could not check merge conflicts. Run a manual review before merging.";
    if !matches!(status, Some(0 | 1)) || !data.ends_with(&[0]) {
        return Err(unavailable.into());
    }
    let text = std::str::from_utf8(data).map_err(|_| unavailable)?;
    let mut fields = text.split('\0');
    let tree = object_id(fields.next().ok_or(unavailable)?)?;
    let files: Vec<_> = fields
        .take_while(|path| !path.is_empty())
        .map(str::to_owned)
        .collect();
    if (status == Some(0)) != files.is_empty() {
        return Err(unavailable.into());
    }
    Ok((tree, files))
}

// Show what this merge will change on the target, including the result of
// non-conflicting three-way merges. Do not send a partial or protected diff.
async fn delta(
    git: &GitManager,
    target: &Worktree,
    source: &Worktree,
    before: &str,
    after: &str,
) -> Result<Option<(String, String)>, String> {
    let bin = git.git_bin();
    let dir = Path::new(&target.path);
    let options = [
        "--no-color",
        "--no-textconv",
        "--no-ext-diff",
        "--no-renames",
        "--ignore-submodules=none",
    ];
    let diff = |mode: &[&'static str]| {
        let mut args = vec!["diff"];
        args.extend_from_slice(mode);
        args.extend_from_slice(&options);
        args.extend_from_slice(&[before, after, "--"]);
        args
    };
    let paths = read(bin, dir, &diff(&["--raw", "-z", "--no-abbrev"])).await?;
    if git.check_merge_paths(target, source, &paths).is_err() {
        return Ok(None);
    }
    let stat = read(bin, dir, &diff(&["--stat"])).await?;
    let patch = read(bin, dir, &diff(&["--patch", "--full-index"])).await?;
    if stat.len() + patch.len() > 512 * 1024
        || patch.lines().any(|s| s.starts_with("Binary files "))
        || patch.contains(['\0', '\x1b'])
    {
        return Ok(None);
    }
    Ok(Some((stat, patch)))
}

impl Review {
    pub(super) async fn prepare(
        git: &GitManager,
        target: &Worktree,
        source: &Worktree,
        swarm_id: &str,
        member_id: &str,
        actor: &str,
    ) -> Result<Self, String> {
        if target.repo_id != source.repo_id
            || target.id == source.id
            || target.branch == source.branch
        {
            return Err("Select distinct branches of the same repository".into());
        }
        let (left, right) =
            tokio::try_join!(Side::inspect(git, target), Side::inspect(git, source))?;
        let bin = git.git_bin();
        let dir = Path::new(&target.path);
        let out = output(
            bin,
            dir,
            &[
                "merge-tree",
                "--write-tree",
                "--name-only",
                "-z",
                &left.head,
                &right.head,
            ],
        )
        .await?;
        let (tree, conflicts) = probe(out.status.code(), &out.stdout)?;
        let state = if left.dirty {
            "dirtyTarget"
        } else if right.dirty {
            "dirtySource"
        } else if !conflicts.is_empty() {
            "conflicts"
        } else {
            match output(
                bin,
                dir,
                &["merge-base", "--is-ancestor", &right.head, &left.head],
            )
            .await?
            .status
            .code()
            {
                Some(0) => "integrated",
                Some(1) => "ready",
                _ => return Err("Cannot verify the Git merge base".into()),
            }
        };
        let (state, stat, patch) = if state == "ready" {
            match delta(git, target, source, &left.head, &tree).await? {
                Some((stat, patch)) => (state, stat, patch),
                None => ("manualReview", String::new(), String::new()),
            }
        } else {
            (state, String::new(), String::new())
        };
        let revision = if state == "ready" {
            canonical_json_digest(&json!([
                "swarm.commit.v1",
                actor,
                swarm_id,
                member_id,
                target.id,
                left.physical,
                left.head,
                left.branch,
                source.id,
                right.physical,
                right.head,
                right.branch,
                tree
            ]))
        } else {
            String::new()
        };
        Ok(Self {
            target: left,
            source: right,
            expected_tree: tree,
            revision,
            stat,
            patch,
            conflicts,
            state,
        })
    }

    pub(super) async fn recheck(
        &self,
        git: &GitManager,
        target: &Worktree,
        source: &Worktree,
    ) -> Result<(), String> {
        let (a, b) = tokio::try_join!(Side::inspect(git, target), Side::inspect(git, source))?;
        if self.target != a || self.source != b || self.state != "ready" {
            return Err("Merge preview expired. Review both branches again.".into());
        }
        Ok(())
    }

    pub(super) async fn verify_commit(
        &self,
        git: &GitManager,
        wt: &Worktree,
    ) -> Result<String, String> {
        let tip = Side::inspect(git, wt).await?;
        let identity = read(
            git.git_bin(),
            Path::new(&wt.path),
            &[
                "show",
                "-s",
                "--no-show-signature",
                "--format=%P %T",
                &tip.head,
            ],
        )
        .await?;
        if self.target.physical != tip.physical
            || tip.dirty
            || self.target.branch != tip.branch
            || identity.trim()
                != format!(
                    "{} {} {}",
                    self.target.head, self.source.head, self.expected_tree
                )
        {
            return Err("Git result does not match the reviewed commit pair".into());
        }
        Ok(tip.head)
    }
}

#[cfg(test)]
mod tests {
    use super::probe;

    #[test]
    fn ambiguous_merge_tree_output_never_counts_as_clean() {
        let id = "a".repeat(40);
        let clean = format!("{id}\0");
        let conflicts = format!("{id}\0a file\n2.txt\0b.md\0\0message\0");
        assert!(probe(Some(0), clean.as_bytes()).unwrap().1.is_empty());
        assert_eq!(
            probe(Some(1), conflicts.as_bytes()).unwrap().1,
            ["a file\n2.txt", "b.md"]
        );
        for (code, data) in [
            (None, clean.as_str()),
            (Some(129), "usage:"),
            (Some(0), ""),
            (Some(0), conflicts.as_str()),
            (Some(1), clean.as_str()),
            (Some(0), id.as_str()),
        ] {
            assert!(probe(code, data.as_bytes()).is_err());
        }
    }
}
