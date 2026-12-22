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
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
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

fn normalized_shared_dirs(repo_root: &Path) -> HashSet<String> {
    let mut set = HashSet::new();
    if let Ok(Some(cfg)) = load_project_config(repo_root) {
        if let Some(wt_cfg) = cfg.worktree {
            for entry in wt_cfg.shared_directories {
                let trimmed = entry.trim().trim_matches('/').replace('\\', "/");
                if !trimmed.is_empty() {
                    set.insert(trimmed);
                }
            }
        }
    }
    set
}

#[allow(clippy::too_many_arguments)]
fn scan_dir_no_symlinks(
    root: &Path,
    dir: &Path,
    shared_dirs: &HashSet<String>,
    in_artifact: bool,
    total_bytes: &mut u64,
    file_count: &mut u64,
    artifacts: &mut HashMap<String, (u64, u64)>,
    skipped_shared: &mut Vec<String>,
    depth: usize,
) {
    if depth > 48 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let rel = path
            .strip_prefix(root)
            .ok()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();

        // Never follow symlinks or touch configured sharedDirectories.
        if meta.file_type().is_symlink() || shared_dirs.contains(&rel) {
            if shared_dirs.contains(&rel) && !skipped_shared.contains(&rel) {
                skipped_shared.push(rel);
            }
            continue;
        }

        if meta.is_file() {
            let len = meta.len();
            *total_bytes = total_bytes.saturating_add(len);
            *file_count = file_count.saturating_add(1);
            if in_artifact {
                if let Some(bucket) = top_artifact_bucket(&rel) {
                    let slot = artifacts.entry(bucket).or_insert((0, 0));
                    slot.0 = slot.0.saturating_add(len);
                    slot.1 = slot.1.saturating_add(1);
                }
            }
        } else if meta.is_dir() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name == ".git" {
                continue;
            }
            let child_is_artifact =
                in_artifact || ARTIFACT_DIR_NAMES.iter().any(|candidate| *candidate == name);
            if child_is_artifact && !in_artifact {
                artifacts.entry(rel).or_insert((0, 0));
            }
            scan_dir_no_symlinks(
                root,
                &path,
                shared_dirs,
                child_is_artifact,
                total_bytes,
                file_count,
                artifacts,
                skipped_shared,
                depth + 1,
            );
        }
    }
}

fn top_artifact_bucket(rel: &str) -> Option<String> {
    let mut prefix = String::new();
    for seg in rel.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(seg);
        if ARTIFACT_DIR_NAMES.contains(&seg) {
            return Some(prefix);
        }
    }
    None
}

fn git_cmd(dir: &Path, args: &[&str]) -> Result<(bool, String), String> {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .map_err(|e| format!("git {:?}: {e}", args))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok((out.status.success(), stdout))
}

/// Checks whether `wt_dir`'s HEAD is merged into `default_branch` via either
/// normal ancestry OR squash-merge (`git commit-tree` + `git cherry`).
fn is_branch_merged_or_squashed(wt_dir: &Path, default_branch: &str) -> Result<bool, String> {
    if default_branch.trim().is_empty() {
        return Err("default branch is empty".into());
    }
    // 1. Direct ancestor check (`git merge-base --is-ancestor HEAD <default>`)
    let (anc_ok, _) = git_cmd(wt_dir, &["merge-base", "--is-ancestor", "HEAD", default_branch])?;
    if anc_ok {
        return Ok(true);
    }
    // 2. Squash-merge check: synthesize a dangling single-commit tree at merge-base
    //    and ask `git cherry <default>` whether that exact patch-id is already in `<default>`.
    let (mb_ok, merge_base) = git_cmd(wt_dir, &["merge-base", default_branch, "HEAD"])?;
    if !mb_ok || merge_base.is_empty() {
        return Err("failed to resolve merge-base".into());
    }
    let (tree_ok, head_tree) = git_cmd(wt_dir, &["rev-parse", "HEAD^{tree}"])?;
    if !tree_ok || head_tree.is_empty() {
        return Err("failed to resolve HEAD tree".into());
    }
    let (commit_ok, dangling_commit) = git_cmd(
        wt_dir,
        &[
            "-c",
            "user.name=PrismRover",
            "-c",
            "user.email=rover@local",
            "commit-tree",
            &head_tree,
            "-p",
            &merge_base,
            "-m",
            "probe-squash",
        ],
    )?;
    if !commit_ok || dangling_commit.is_empty() {
        return Err("failed to synthesize squash probe commit".into());
    }
    let (cherry_ok, cherry_out) = git_cmd(wt_dir, &["cherry", default_branch, &dangling_commit])?;
    if !cherry_ok {
        return Err("git cherry failed".into());
    }
    // `git cherry` outputs `- <sha>` when the patch-id is already present on default_branch.
    Ok(cherry_out.starts_with('-'))
}

pub fn evaluate_worktree_holds(
    wt: &Worktree,
    default_branch: &str,
    shared_dirs: &HashSet<String>,
    ctx: &CleanupRuntimeContext,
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

    if !wt_path.is_dir() {
        return holds;
    }

    // Dirty working tree check (Fail-Closed if git fails; ignores untracked sharedDirectories symlinks)
    match git_cmd(wt_path, &["status", "--porcelain"]) {
        Ok((true, out)) if !out.is_empty() => {
            let count = out
                .lines()
                .filter(|line| {
                    if let Some(rest) = line.strip_prefix("?? ") {
                        let norm = rest.trim().trim_matches('/').replace('\\', "/");
                        if shared_dirs.contains(&norm) {
                            return false;
                        }
                    }
                    !line.trim().is_empty()
                })
                .count();
            if count > 0 {
                holds.push(WorktreeSafetyHold {
                    code: "dirty_working_tree".into(),
                    severity: "soft".into(),
                    message: format!("存在 {count} 项未提交修改或未跟踪文件"),
                });
            }
        }
        Ok((true, _)) => {}
        _ => {
            holds.push(WorktreeSafetyHold {
                code: "unverifiable_git_state".into(),
                severity: "hard".into(),
                message: "无法读取 Git 状态（Fail-Closed 安全持锁）".into(),
            });
            return holds;
        }
    }

    // Unmerged branch check (skip for main checkout itself or when branch == default_branch)
    if !wt.is_main && !default_branch.trim().is_empty() && wt.branch != default_branch {
        match is_branch_merged_or_squashed(wt_path, default_branch) {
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
    let shared_dirs = normalized_shared_dirs(repo_root);
    let mut entries = Vec::with_capacity(worktrees.len());
    let mut repo_total_bytes = 0u64;
    let mut repo_reclaimable_bytes = 0u64;

    for wt in worktrees {
        let wt_path = Path::new(&wt.path);
        let exists = wt_path.is_dir();
        let mut total_bytes = 0u64;
        let mut file_count = 0u64;
        let mut art_map: HashMap<String, (u64, u64)> = HashMap::new();
        let mut skipped_shared = Vec::new();
        if exists {
            scan_dir_no_symlinks(
                wt_path,
                wt_path,
                &shared_dirs,
                false,
                &mut total_bytes,
                &mut file_count,
                &mut art_map,
                &mut skipped_shared,
                0,
            );
        }
        let mut artifacts: Vec<ArtifactDirBreakdown> = art_map
            .into_iter()
            .filter(|(_, (b, _))| *b > 0)
            .map(|(rel_path, (bytes, file_count))| ArtifactDirBreakdown {
                rel_path,
                bytes,
                file_count,
            })
            .collect();
        artifacts.sort_by_key(|a| std::cmp::Reverse(a.bytes));
        let artifact_bytes: u64 = artifacts.iter().map(|a| a.bytes).sum();
        let holds = evaluate_worktree_holds(wt, default_branch, &shared_dirs, ctx);
        let has_hard = holds.iter().any(|h| h.severity == "hard");
        let has_any = !holds.is_empty();
        let can_prune_artifacts = exists
            && artifact_bytes > 0
            && !ctx.active_thread_worktree_ids.contains(&wt.id)
            && !ctx.active_pty_worktree_ids.contains(&wt.id);
        let can_remove_worktree = !wt.is_main && !has_hard && !has_any;

        repo_total_bytes = repo_total_bytes.saturating_add(total_bytes);
        repo_reclaimable_bytes = repo_reclaimable_bytes.saturating_add(if can_remove_worktree {
            total_bytes
        } else {
            artifact_bytes
        });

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

pub fn execute_worktree_cleanup(
    repo_root: &Path,
    default_branch: &str,
    wt: &Worktree,
    mode: &str,
    acknowledged_holds: &[String],
    ctx: &CleanupRuntimeContext,
) -> Result<CleanupExecuteResult, String> {
    let mode = mode.trim();
    if mode != "prune_artifacts" && mode != "remove_worktree" {
        return Err(format!("invalid cleanup mode: {mode}"));
    }
    let wt_path = PathBuf::from(&wt.path);
    if !wt_path.is_dir() {
        return Err(format!("worktree directory does not exist: {}", wt.path));
    }

    let report = analyze_repo_worktrees_space(
        &wt.repo_id,
        repo_root,
        default_branch,
        std::slice::from_ref(wt),
        ctx,
    );
    let entry = report
        .entries
        .into_iter()
        .next()
        .ok_or_else(|| "worktree analysis empty".to_string())?;

    let ack: HashSet<&str> = acknowledged_holds.iter().map(String::as_str).collect();

    if mode == "prune_artifacts" {
        for hold in &entry.holds {
            if matches!(
                hold.code.as_str(),
                "active_agent_thread" | "active_pty_session" | "pending_workflow_hold"
            ) {
                return Err(format!("safety hold blocks artifact prune: {}", hold.message));
            }
        }
        let shared_dirs = normalized_shared_dirs(repo_root);
        let canon_wt = std::fs::canonicalize(&wt_path).map_err(|e| e.to_string())?;
        let mut reclaimed = 0u64;
        let mut removed_paths = Vec::new();
        for art in &entry.artifacts {
            if shared_dirs.contains(&art.rel_path) {
                continue;
            }
            let target = wt_path.join(&art.rel_path);
            let Ok(meta) = std::fs::symlink_metadata(&target) else {
                continue;
            };
            // Never delete symlinks or anything outside the worktree.
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
            let Ok(canon_target) = std::fs::canonicalize(&target) else {
                continue;
            };
            if !canon_target.starts_with(&canon_wt) || canon_target == canon_wt {
                continue;
            }
            std::fs::remove_dir_all(&canon_target)
                .map_err(|e| format!("remove artifact {}: {e}", art.rel_path))?;
            reclaimed = reclaimed.saturating_add(art.bytes);
            removed_paths.push(art.rel_path.clone());
        }
        return Ok(CleanupExecuteResult {
            worktree_id: wt.id.clone(),
            mode: mode.to_string(),
            reclaimed_bytes: reclaimed,
            removed_paths,
            removed_worktree: false,
        });
    }

    // mode == "remove_worktree"
    for hold in &entry.holds {
        if hold.severity == "hard" {
            return Err(format!(
                "hard safety hold `{}` blocks worktree removal: {}",
                hold.code, hold.message
            ));
        }
        if !ack.contains(hold.code.as_str()) {
            return Err(format!(
                "safety hold `{}` requires explicit acknowledgement: {}",
                hold.code, hold.message
            ));
        }
    }

    let (ok, out) = git_cmd(
        repo_root,
        &["worktree", "remove", "--force", &wt.path],
    )?;
    if !ok {
        return Err(format!("git worktree remove failed: {out}"));
    }

    Ok(CleanupExecuteResult {
        worktree_id: wt.id.clone(),
        mode: mode.to_string(),
        reclaimed_bytes: entry.total_bytes,
        removed_paths: vec![wt.path.clone()],
        removed_worktree: true,
    })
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

    fn mk_wt(id: &str, path: &Path, branch: &str, is_main: bool) -> Worktree {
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

        // Create shared node_modules on main repo
        let shared_nm = repo.join("node_modules");
        std::fs::create_dir_all(&shared_nm).unwrap();
        std::fs::write(shared_nm.join("pkg.js"), vec![b'a'; 8192]).unwrap();

        // Create secondary worktree on feature branch
        let wt_dir = root.path().join("wt-feat");
        run_git(
            &repo,
            &["worktree", "add", "-b", "feat/demo", wt_dir.to_str().unwrap()],
        );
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
        let rep = analyze_repo_worktrees_space(
            "repo_1",
            &repo,
            "main",
            std::slice::from_ref(&wt),
            &ctx,
        );
        let e = &rep.entries[0];
        // Shared node_modules symlink must NOT be counted as artifact or deleted!
        assert!(e.artifacts.iter().all(|a| a.rel_path != "node_modules"));
        assert!(e.artifacts.iter().any(|a| a.rel_path == "target" && a.bytes == 4096));
        assert!(e.holds.iter().any(|h| h.code == "dirty_working_tree"));
        assert!(e.holds.iter().any(|h| h.code == "unmerged_branch"));

        // Prune artifacts deletes `target` while leaving shared `node_modules` intact!
        let prune = execute_worktree_cleanup(&repo, "main", &wt, "prune_artifacts", &[], &ctx).unwrap();
        assert_eq!(prune.reclaimed_bytes, 4096);
        assert!(!wt_dir.join("target").exists());
        assert!(shared_nm.join("pkg.js").is_file());

        // Remove dirty file and squash-merge feat/demo into main -> unmerged_branch clears!
        std::fs::remove_file(wt_dir.join("wip.tmp")).unwrap();
        run_git(&repo, &["merge", "--squash", "feat/demo"]);
        run_git(&repo, &["commit", "-m", "squash feat"]);

        let rep2 = analyze_repo_worktrees_space(
            "repo_1",
            &repo,
            "main",
            std::slice::from_ref(&wt),
            &ctx,
        );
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
        let removed = execute_worktree_cleanup(&repo, "main", &wt, "remove_worktree", &[], &ctx).unwrap();
        assert!(removed.removed_worktree);
        assert!(!wt_dir.exists());
    }
}
