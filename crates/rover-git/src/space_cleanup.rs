//! Worktree Disk Space Analysis & Fail-Closed Safety Hold Cleanup
//! (inspired by Orca's `workspaces/space-analysis` and `workspace-cleanup-bot-holds`).
//!
//! Safety guarantees:
//! - Never follows symlinks or counts/deletes `prover.yaml` `sharedDirectories`.
//! - Evaluates Fail-Closed safety holds (`dirty_working_tree`, `unmerged_branch`
//!   including squash-merge detection, `active_agent_thread`, `active_pty_session`,
//!   `pending_workflow_hold`, `main_worktree_protected`, `unverifiable_git_state`).
//! - Hard holds (`main_worktree_protected`, `active_agent_thread`, `active_pty_session`,
//!   `unverifiable_git_state`) cannot be bypassed for `remove_worktree`.

use crate::config::load_project_config;
use rover_protocol::Worktree;
use serde::{Deserialize, Serialize};
mod probe;
mod scan;
use sha2::Digest;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::process::Command;

const ARTIFACT_DIR_NAMES: &[&str] = &[
    "target",
    "node_modules",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    "dist",
    "build",
    ".turbo",
    ".parcel-cache",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactDirBreakdown {
    pub rel_path: String,
    pub bytes: u64,
    pub file_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSafetyHold {
    pub code: String,
    pub severity: String, // "hard" | "soft"
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSpaceEntry {
    pub worktree_id: String,
    pub repo_id: String,
    pub name: String,
    pub branch: String,
    pub path: String,
    pub is_main: bool,
    pub exists: bool,
    pub total_bytes: u64,
    pub artifact_bytes: u64,
    pub file_count: u64,
    pub revision: String,
    pub skipped_shared_dirs: Vec<String>,
    pub artifacts: Vec<ArtifactDirBreakdown>,
    pub holds: Vec<WorktreeSafetyHold>,
    pub can_prune_artifacts: bool,
    pub can_remove_worktree: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeSpaceReport {
    pub repo_id: String,
    pub default_branch: String,
    pub total_bytes: u64,
    pub total_reclaimable_bytes: u64,
    pub entries: Vec<WorktreeSpaceEntry>,
}

#[derive(Debug, Clone, Default)]
pub struct CleanupRuntimeContext {
    pub active_thread_worktree_ids: HashSet<String>,
    pub active_pty_worktree_ids: HashSet<String>,
    pub active_workflow_worktree_ids: HashSet<String>,
    pub queued_worktree_ids: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupExecuteResult {
    pub worktree_id: String,
    pub mode: String, // "prune_artifacts" | "remove_worktree"
    pub reclaimed_bytes: u64,
    pub removed_paths: Vec<String>,
    pub removed_worktree: bool,
}

fn normalized_shared_dirs(repo_root: &Path, wt: &Worktree) -> Result<HashSet<String>, String> {
    let mut set = HashSet::new();
    for link in &wt.shared_links {
        set.insert(crate::config::protected_directory(&link.relative_path)?);
    }
    for path in [repo_root, Path::new(&wt.path)] {
        if let Some(worktree) = load_project_config(path)?.and_then(|c| c.worktree) {
            for name in worktree.shared_directories {
                set.insert(crate::config::protected_directory(&name)?);
            }
        }
        if repo_root == Path::new(&wt.path) {
            break;
        }
    }
    Ok(set)
}

fn shared_overlap(dirs: &HashSet<String>, artifact: &str) -> bool {
    let path = Path::new(artifact);
    dirs.iter()
        .any(|shared| path.starts_with(shared) || Path::new(shared).starts_with(path))
}

fn hard(code: &str, message: &str) -> WorktreeSafetyHold {
    WorktreeSafetyHold {
        code: code.into(),
        severity: "hard".into(),
        message: message.into(),
    }
}

fn git_status(
    wt: &Worktree,
    shared: &HashSet<String>,
    scan: &mut scan::Scan,
) -> Result<(usize, bool), String> {
    let root = Path::new(&wt.path);
    scan.record(probe::identity(root)?.as_bytes());
    if !wt.is_main {
        let branch = probe::read(root, &["symbolic-ref", "-q", "--short", "HEAD"])?;
        if branch.strip_suffix(b"\n") != Some(wt.branch.as_bytes()) {
            return Err("checkout changed branch".into());
        }
    }
    let status = probe::read(
        root,
        &[
            "status",
            "--porcelain=v1",
            "-z",
            "--no-renames",
            "--untracked-files=all",
            "--ignored=matching",
        ],
    )?;
    scan.record(&status);
    let mut dirty = 0;
    let mut ignored = false;
    for file in status.split(|c| *c == 0).filter(|v| !v.is_empty()) {
        let rel = std::str::from_utf8(file.get(3..).ok_or("invalid status")?)
            .map_err(|_| "non-UTF8 git path")?;
        if (file.starts_with(b"?? ") || file.starts_with(b"!! "))
            && shared.contains(rel.trim_end_matches('/'))
            && wt
                .shared_links
                .iter()
                .any(|link| link.relative_path == rel.trim_end_matches('/'))
        {
            continue;
        }
        if file.starts_with(b"!! ") {
            ignored = true;
        } else {
            dirty += 1;
        }
    }
    Ok((dirty, ignored))
}

fn evaluate_worktree_holds(
    wt: &Worktree,
    default_branch: &str,
    shared_dirs: &HashSet<String>,
    ctx: &CleanupRuntimeContext,
    scan: &mut scan::Scan,
) -> Vec<WorktreeSafetyHold> {
    let mut holds = Vec::new();
    let wt_path = Path::new(&wt.path);

    if wt.is_main {
        holds.push(WorktreeSafetyHold {
            code: "main_worktree_protected".into(),
            severity: "hard".into(),
            message: "主仓库工作区不可移除（仅允许清理构建缓存）".into(),
        });
    }
    if ctx.active_thread_worktree_ids.contains(&wt.id) {
        holds.push(WorktreeSafetyHold {
            code: "active_agent_thread".into(),
            severity: "hard".into(),
            message: "该 Worktree 仍有运行中或待审批的 Agent 线程".into(),
        });
    }
    if ctx.active_pty_worktree_ids.contains(&wt.id) {
        holds.push(WorktreeSafetyHold {
            code: "active_pty_session".into(),
            severity: "hard".into(),
            message: "该 Worktree 仍有活跃的 PTY 终端会话".into(),
        });
    }
    if ctx.active_workflow_worktree_ids.contains(&wt.id) {
        holds.push(WorktreeSafetyHold {
            code: "pending_workflow_hold".into(),
            severity: "hard".into(),
            message: "该 Worktree 正被未完成的持久化工作流占用".into(),
        });
    }

    if ctx.queued_worktree_ids.contains(&wt.id) {
        holds.push(hard("queued_input", "A session still has unsent messages."));
    }
    if !wt.git_enabled() || crate::shared::plain_directory(wt_path).is_err() {
        holds.push(hard(
            "unverifiable_git_state",
            "Cannot verify this checkout.",
        ));
        return holds;
    }
    match git_status(wt, shared_dirs, scan) {
        Ok((count, ignored)) => {
            if count > 0 {
                holds.push(WorktreeSafetyHold {
                    code: "dirty_working_tree".into(),
                    severity: "soft".into(),
                    message: format!("存在 {count} 项未提交修改或未跟踪文件"),
                });
            }
            if ignored && !wt.is_main {
                holds.push(WorktreeSafetyHold {
                    code: "ignored_files".into(),
                    severity: "soft".into(),
                    message: "Ignored files will also be deleted.".into(),
                });
            }
        }
        Err(_) => {
            holds.push(hard(
                "unverifiable_git_state",
                "Cannot verify the current branch and working tree.",
            ));
            return holds;
        }
    }
    if !wt.is_main {
        match probe::merged(wt_path, default_branch) {
            Ok(true) => {}
            Ok(false) => {
                holds.push(WorktreeSafetyHold {
                    code: "unmerged_branch".into(),
                    severity: "soft".into(),
                    message: format!("分支 `{}` 尚未合入 `{default_branch}`", wt.branch),
                });
            }
            Err(_) => {
                holds.push(WorktreeSafetyHold {
                    code: "unverifiable_git_state".into(),
                    severity: "hard".into(),
                    message: format!(
                        "无法核实分支 `{}` 是否已合入 `{default_branch}`（Fail-Closed 保护）",
                        wt.branch
                    ),
                });
            }
        }
    }

    holds
}

pub fn analyze_repo_worktrees_space(
    repo_id: &str,
    repo_root: &Path,
    default_branch: &str,
    worktrees: &[Worktree],
    ctx: &CleanupRuntimeContext,
) -> WorktreeSpaceReport {
    let mut entries = Vec::with_capacity(worktrees.len());
    let mut repo_total_bytes = 0u64;
    let mut repo_reclaimable_bytes = 0u64;

    for wt in worktrees {
        let wt_path = Path::new(&wt.path);
        let exists = wt_path.is_dir();
        let configured = normalized_shared_dirs(repo_root, wt);
        let unreadable = configured.is_err();
        let shared_dirs = configured.unwrap_or_default();
        let mut scan = scan::Scan::default();
        for label in [
            "worktree-cleanup-v1",
            &wt.id,
            &wt.path,
            &wt.repo_id,
            &wt.branch,
            default_branch,
        ] {
            scan.record(label.as_bytes());
        }
        let mut holds = evaluate_worktree_holds(wt, default_branch, &shared_dirs, ctx, &mut scan);
        if unreadable {
            holds.push(hard(
                "unverifiable_project_config",
                "Cannot verify shared directories in prover.yaml",
            ));
        }
        if !unreadable
            && exists
            && !holds.iter().any(|h| h.code == "unverifiable_git_state")
            && scan.walk(wt_path, &shared_dirs).is_err()
        {
            scan.artifacts.clear();
            holds.push(hard(
                "unverifiable_files",
                "Cannot verify every file in the checkout.",
            ));
        }
        if scan.nested && !wt.is_main {
            holds.push(hard(
                "nested_repository",
                "A nested repository is still present.",
            ));
        }
        if scan.physical_shared && !wt.is_main {
            holds.push(hard(
                "shared_directory_present",
                "This checkout contains a physical shared directory.",
            ));
        }
        let mut artifacts: Vec<_> = scan.artifacts.into_values().collect();
        artifacts.sort_by(|a, b| {
            b.bytes
                .cmp(&a.bytes)
                .then_with(|| a.rel_path.cmp(&b.rel_path))
        });
        let artifact_bytes = artifacts
            .iter()
            .fold(0u64, |sum, a| sum.saturating_add(a.bytes));
        for item in &artifacts {
            scan.hash.update(item.rel_path.as_bytes());
            scan.hash.update([0]);
        }
        for h in &holds {
            scan.hash.update(h.code.as_bytes());
            scan.hash.update([0]);
        }
        let revision = hex::encode(scan.hash.finalize());
        let can_prune_artifacts = exists && artifact_bytes > 0 && !holds.iter().any(blocks_prune);
        let can_remove_worktree = exists && !wt.is_main && holds.is_empty();
        let total_bytes = scan.bytes;
        let file_count = scan.count;
        let skipped_shared = scan.skipped;
        repo_total_bytes = repo_total_bytes.saturating_add(total_bytes);
        if can_remove_worktree || can_prune_artifacts {
            repo_reclaimable_bytes =
                repo_reclaimable_bytes.saturating_add(if can_remove_worktree {
                    total_bytes
                } else {
                    artifact_bytes
                });
        }

        entries.push(WorktreeSpaceEntry {
            worktree_id: wt.id.clone(),
            repo_id: repo_id.to_string(),
            name: wt.name.clone(),
            branch: wt.branch.clone(),
            path: wt.path.clone(),
            is_main: wt.is_main,
            exists,
            total_bytes,
            artifact_bytes,
            file_count,
            revision,
            skipped_shared_dirs: skipped_shared,
            artifacts,
            holds,
            can_prune_artifacts,
            can_remove_worktree,
        });
    }

    entries.sort_by_key(|a| std::cmp::Reverse(a.total_bytes));
    WorktreeSpaceReport {
        repo_id: repo_id.to_string(),
        default_branch: default_branch.to_string(),
        total_bytes: repo_total_bytes,
        total_reclaimable_bytes: repo_reclaimable_bytes,
        entries,
    }
}

fn blocks_prune(hold: &WorktreeSafetyHold) -> bool {
    hold.severity == "hard"
        && !matches!(
            hold.code.as_str(),
            "main_worktree_protected" | "nested_repository" | "shared_directory_present"
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewedCleanup {
    pub mode: String,
    pub expected_revision: String,
    #[serde(default)]
    pub acknowledged_holds: Vec<String>,
}

fn check_review(entry: &WorktreeSpaceEntry, review: &ReviewedCleanup) -> Result<(), String> {
    match review.mode.as_str() {
        "prune_artifacts" => {
            if let Some(hold) = entry.holds.iter().find(|h| blocks_prune(h)) {
                return Err(format!("safety hold blocks artifact prune: {}", hold.code));
            }
        }
        "remove_worktree" => {
            if let Some(hold) = entry.holds.iter().find(|h| h.severity == "hard") {
                return Err(format!(
                    "hard safety hold blocks worktree removal: {}",
                    hold.code
                ));
            }
            if let Some(hold) = entry
                .holds
                .iter()
                .find(|h| !review.acknowledged_holds.contains(&h.code))
            {
                return Err(format!(
                    "safety hold requires explicit acknowledgement: {}",
                    hold.code
                ));
            }
        }
        _ => return Err("invalid cleanup mode".into()),
    }
    if !entry.exists || entry.revision != review.expected_revision {
        return Err("cleanup preview expired. Refresh and review the current files.".into());
    }
    Ok(())
}

fn prune(entry: WorktreeSpaceEntry) -> Result<CleanupExecuteResult, String> {
    if !entry.can_prune_artifacts {
        return Err("no verified artifacts to remove".into());
    }
    let root = PathBuf::from(&entry.path)
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let mut paths = Vec::with_capacity(entry.artifacts.len());
    for candidate in &entry.artifacts {
        let dir = root.join(&candidate.rel_path);
        if !crate::confined::literal(&candidate.rel_path)
            || crate::shared::plain_directory(&dir).is_err()
            || dir.canonicalize().as_ref().ok() != Some(&dir)
        {
            return Err("artifact changed during cleanup. Review the current files.".into());
        }
        paths.push(dir);
    }
    let mut removed_paths = Vec::new();
    for (item, path) in entry.artifacts.into_iter().zip(paths) {
        std::fs::remove_dir_all(path).map_err(|e| {
            format!(
                "{} paths removed. Refresh before retrying: {e}",
                removed_paths.len()
            )
        })?;
        removed_paths.push(item.rel_path);
    }
    Ok(CleanupExecuteResult {
        worktree_id: entry.worktree_id,
        mode: "prune_artifacts".into(),
        reclaimed_bytes: entry.artifact_bytes,
        removed_paths,
        removed_worktree: false,
    })
}

impl crate::GitManager {
    /// The worker owns the exclusive lease while it scans or prunes, even if
    /// the client disconnects. Full removal uses the same manager as the
    /// worktree RPC so watchers, links and stored metadata stay in sync.
    pub async fn execute_reviewed_cleanup(
        &self,
        id: &str,
        ctx: CleanupRuntimeContext,
        review: ReviewedCleanup,
        guard: crate::manager::CheckoutExclusiveGuard,
    ) -> Result<CleanupExecuteResult, String> {
        self.verify_or_acquire_checkout_lease(id, "cleanup", Some(&guard))
            .map_err(|e| e.to_string())?;
        guard
            .require_no_local_terminal()
            .map_err(|e| e.to_string())?;
        let wt = self.git_worktree(id).map_err(|e| e.to_string())?;
        let repo = self
            .store
            .get_repository(&wt.repo_id)
            .map_err(|e| e.to_string())?;
        enum Checked {
            Pruned(CleanupExecuteResult),
            Remove(WorktreeSpaceEntry),
        }
        let (guard, checked) = tokio::task::spawn_blocking(move || {
            let mut report = analyze_repo_worktrees_space(
                &wt.repo_id,
                Path::new(&repo.path),
                &repo.default_branch,
                std::slice::from_ref(&wt),
                &ctx,
            );
            let entry = report.entries.pop().ok_or("worktree analysis empty")?;
            check_review(&entry, &review)?;
            let action = if review.mode == "prune_artifacts" {
                Checked::Pruned(prune(entry)?)
            } else {
                Checked::Remove(entry)
            };
            Ok::<_, String>((guard, action))
        })
        .await
        .map_err(|e| e.to_string())??;
        let entry = match checked {
            Checked::Pruned(result) => return Ok(result),
            Checked::Remove(entry) => entry,
        };
        let force = entry.holds.iter().any(|h| h.code == "dirty_working_tree");
        if !self
            .remove_worktree_with_guard(id, force, false, Some(&guard))
            .await
            .map_err(|e| e.to_string())?
        {
            return Err(
                "worktree removal could not be confirmed. Refresh and check its status.".into(),
            );
        }
        Ok(CleanupExecuteResult {
            worktree_id: entry.worktree_id,
            mode: "remove_worktree".into(),
            reclaimed_bytes: entry.total_bytes,
            removed_paths: vec![entry.path],
            removed_worktree: true,
        })
    }
}

#[cfg(test)]
pub(crate) fn execute_worktree_cleanup(
    repo_root: &Path,
    default_branch: &str,
    wt: &Worktree,
    mode: &str,
    ack: &[String],
    ctx: &CleanupRuntimeContext,
) -> Result<CleanupExecuteResult, String> {
    use rover_protocol::Repository;
    use std::sync::Arc;
    let store = Arc::new(rover_store::Store::open_in_memory().unwrap());
    store
        .upsert_repository(Repository {
            id: wt.repo_id.clone(),
            kind: "git".into(),
            path: repo_root.to_string_lossy().into_owned(),
            default_branch: default_branch.into(),
            ..Default::default()
        })
        .unwrap();
    store.upsert_worktree(wt.clone()).unwrap();
    let git = crate::GitManager::new(
        store,
        crate::DaemonConfig::default_for_product("prism-rover").unwrap(),
        rover_platform::Product::embedded_prism_rover(),
        None,
    );
    let report = analyze_repo_worktrees_space(
        &wt.repo_id,
        repo_root,
        default_branch,
        std::slice::from_ref(wt),
        ctx,
    );
    let review = ReviewedCleanup {
        mode: mode.into(),
        acknowledged_holds: ack.to_vec(),
        expected_revision: report.entries[0].revision.clone(),
    };
    let guard = git.try_acquire_checkout_lease(&wt.id, "cleanup").unwrap();
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(git.execute_reviewed_cleanup(&wt.id, ctx.clone(), review, guard))
}

#[cfg(test)]
mod scan_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    pub(super) fn run_git(dir: &Path, args: &[&str]) {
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

    pub(super) fn mk_wt(id: &str, path: &Path, branch: &str, is_main: bool) -> Worktree {
        Worktree {
            id: id.into(),
            repo_id: "repo_1".into(),
            target_id: "local".into(),
            name: branch.into(),
            branch: branch.into(),
            path: path.to_string_lossy().into_owned(),
            is_main,
            created_at: "2026-12-22T00:00:00Z".into(),
            ..Default::default()
        }
    }

    #[test]
    fn protected_sources_under_artifact_names_survive_pruning_and_invalid_config() {
        let root = tempfile::tempdir().unwrap();
        let repo = root.path();
        run_git(repo, &["init", "-b", "main"]);
        run_git(repo, &["config", "user.name", "Test"]);
        run_git(repo, &["config", "user.email", "test@example.invalid"]);
        for path in [
            "build/source.rs",
            "dist/shared/schema.sql",
            "dist/asset",
            "target/cache",
        ] {
            let file = repo.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "data").unwrap();
        }
        run_git(repo, &["add", "build/source.rs"]);
        run_git(repo, &["commit", "-m", "base"]);
        let yaml = repo.join("prover.yaml");
        let wt = mk_wt("wt", repo, "main", true);
        let prune = || {
            execute_worktree_cleanup(
                repo,
                "main",
                &wt,
                "prune_artifacts",
                &[],
                &CleanupRuntimeContext::default(),
            )
        };
        std::fs::write(&yaml, "broken: [").unwrap();
        assert!(prune().is_err());
        assert!(repo.join("target/cache").exists());
        std::fs::write(&yaml, "worktree:\n  sharedDirectories: [dist/shared]\n").unwrap();
        let result = prune().unwrap();
        assert_eq!(result.removed_paths, ["target"]);
        for path in ["build/source.rs", "dist/shared/schema.sql", "dist/asset"] {
            assert!(repo.join(path).exists());
        }
    }

    #[test]
    fn skips_symlinked_shared_dirs_detects_dirty_and_squash_merge_holds() {
        let root = tempdir().unwrap();
        let repo = root.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        run_git(&repo, &["init", "-b", "main"]);
        std::fs::write(
            repo.join("prover.yaml"),
            "worktree:\n  sharedDirectories:\n    - node_modules\n",
        )
        .unwrap();
        std::fs::write(repo.join("app.txt"), "base\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "init"]);

        let repo = repo.canonicalize().unwrap();
        // Create shared node_modules on main repo
        let shared_nm = repo.join("node_modules");
        std::fs::create_dir_all(&shared_nm).unwrap();
        std::fs::write(shared_nm.join("pkg.js"), vec![b'a'; 8192]).unwrap();

        // Create secondary worktree on feature branch
        let wt_dir = root.path().join("wt-feat");
        run_git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feat/demo",
                wt_dir.to_str().unwrap(),
            ],
        );
        let wt_dir = wt_dir.canonicalize().unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&shared_nm, wt_dir.join("node_modules")).unwrap();
        // Add non-shared artifact dir `target/`
        std::fs::create_dir_all(wt_dir.join("target")).unwrap();
        std::fs::write(wt_dir.join("target/bin.o"), vec![b'x'; 4096]).unwrap();

        // Add unmerged commit on feat/demo
        std::fs::write(wt_dir.join("feat.txt"), "hello feature\n").unwrap();
        run_git(&wt_dir, &["add", "feat.txt"]);
        run_git(&wt_dir, &["commit", "-m", "feat work"]);

        // Also leave a dirty untracked file
        std::fs::write(wt_dir.join("wip.tmp"), "dirty").unwrap();

        let wt = mk_wt("wt_feat", &wt_dir, "feat/demo", false);
        let ctx = CleanupRuntimeContext::default();
        #[cfg(unix)]
        let wt = {
            let mut wt = wt;
            wt.shared_links.push(rover_protocol::SharedDirectoryLink {
                relative_path: "node_modules".into(),
                source_path: shared_nm.to_str().unwrap().to_owned(),
                link_path: wt_dir.join("node_modules").to_str().unwrap().to_owned(),
                kind: "symlink".into(),
            });
            wt
        };
        let rep =
            analyze_repo_worktrees_space("repo_1", &repo, "main", std::slice::from_ref(&wt), &ctx);
        let e = &rep.entries[0];
        // Shared node_modules symlink must NOT be counted as artifact or deleted!
        assert!(e.artifacts.iter().all(|a| a.rel_path != "node_modules"));
        assert!(e
            .artifacts
            .iter()
            .any(|a| a.rel_path == "target" && a.bytes == 4096));
        assert!(e.holds.iter().any(|h| h.code == "dirty_working_tree"));
        assert!(e.holds.iter().any(|h| h.code == "unmerged_branch"));

        // Prune artifacts deletes `target` while leaving shared `node_modules` intact!
        let prune =
            execute_worktree_cleanup(&repo, "main", &wt, "prune_artifacts", &[], &ctx).unwrap();
        assert_eq!(prune.reclaimed_bytes, 4096);
        assert!(!wt_dir.join("target").exists());
        assert!(shared_nm.join("pkg.js").is_file());

        // Remove dirty file and squash-merge feat/demo into main -> unmerged_branch clears!
        std::fs::remove_file(wt_dir.join("wip.tmp")).unwrap();
        run_git(&repo, &["merge", "--squash", "feat/demo"]);
        run_git(&repo, &["commit", "-m", "squash feat"]);

        #[cfg(unix)]
        {
            let mut unknown = wt.clone();
            unknown.shared_links.clear();
            assert!(execute_worktree_cleanup(
                &repo,
                "main",
                &unknown,
                "remove_worktree",
                &[],
                &ctx
            )
            .unwrap_err()
            .contains("requires explicit acknowledgement"));
            assert!(wt_dir.join("node_modules").is_symlink());
        }
        let rep2 =
            analyze_repo_worktrees_space("repo_1", &repo, "main", std::slice::from_ref(&wt), &ctx);
        assert!(
            rep2.entries[0].holds.is_empty(),
            "squash-merged clean worktree should have zero holds, got {:?}",
            rep2.entries[0].holds
        );
        assert!(rep2.entries[0].can_remove_worktree);

        // Hard hold (active agent thread) cannot be bypassed even with acknowledge list.
        let mut busy = CleanupRuntimeContext::default();
        busy.active_thread_worktree_ids.insert("wt_feat".into());
        let blocked = execute_worktree_cleanup(
            &repo,
            "main",
            &wt,
            "remove_worktree",
            &["active_agent_thread".into()],
            &busy,
        );
        assert!(blocked.is_err());

        // With no active holds, worktree removes cleanly.
        let removed =
            execute_worktree_cleanup(&repo, "main", &wt, "remove_worktree", &[], &ctx).unwrap();
        assert!(removed.removed_worktree);
        assert!(!wt_dir.exists());
    }
}
