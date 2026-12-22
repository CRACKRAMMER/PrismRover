//! Git-friendly Repo Memory (`.prover/memory/*.md` with YAML frontmatter).
//!
//! Stores project decisions, common commands, pitfalls, and conventions as
//! human-editable Markdown files, matches `path_globs` against edited files,
//! and renders compact pinned/matched blocks for Agent prompt injection.

use crate::manager::{now_utc, GitError, GitResult};
use rover_crypto::atomic;
use rover_protocol::RepoMemoryEntry;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const REPO_MEMORY_DIR: &str = ".prover/memory";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryFrontmatter {
    #[serde(default)]
    id: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    path_globs: Vec<String>,
    #[serde(default)]
    pinned: bool,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default)]
    updated_at: String,
}

fn default_category() -> String {
    "decision".to_string()
}

fn default_true() -> bool {
    true
}

pub fn load_repo_memories_from_disk(repo_root: &Path, repo_id: &str) -> GitResult<Vec<RepoMemoryEntry>> {
    let dir = repo_root.join(REPO_MEMORY_DIR);
    if !dir.is_dir() {
        return Ok(Vec::new());
    }
    let mut entries = Vec::new();
    for dent in std::fs::read_dir(&dir).map_err(|e| GitError::Fs(e.to_string()))? {
        let Ok(dent) = dent else { continue };
        let path = dent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&path) else { continue };
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "note".to_string());
        let (fm, body) = parse_frontmatter(&raw);
        entries.push(RepoMemoryEntry {
            id: if fm.id.is_empty() { stem.clone() } else { fm.id },
            repo_id: repo_id.to_string(),
            category: fm.category,
            title: if fm.title.is_empty() { stem } else { fm.title },
            content: body.trim().to_string(),
            path_globs: fm.path_globs,
            pinned: fm.pinned,
            enabled: fm.enabled,
            updated_at: if fm.updated_at.is_empty() {
                now_utc()
            } else {
                fm.updated_at
            },
        });
    }
    entries.sort_by(|a, b| b.pinned.cmp(&a.pinned).then_with(|| a.title.cmp(&b.title)));
    Ok(entries)
}

pub fn write_repo_memory_to_disk(repo_root: &Path, entry: &RepoMemoryEntry) -> GitResult<PathBuf> {
    let dir = repo_root.join(REPO_MEMORY_DIR);
    std::fs::create_dir_all(&dir).map_err(|e| GitError::Fs(e.to_string()))?;
    let safe_id: String = entry
        .id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let filename = format!("{}.md", if safe_id.is_empty() { "memory" } else { &safe_id });
    let fm = MemoryFrontmatter {
        id: entry.id.clone(),
        category: entry.category.clone(),
        title: entry.title.clone(),
        path_globs: entry.path_globs.clone(),
        pinned: entry.pinned,
        enabled: entry.enabled,
        updated_at: if entry.updated_at.is_empty() {
            now_utc()
        } else {
            entry.updated_at.clone()
        },
    };
    let yaml = serde_yaml_ng::to_string(&fm).map_err(|e| GitError::Fs(e.to_string()))?;
    let full_text = format!("---\n{yaml}---\n\n{}\n", entry.content.trim());
    let path = dir.join(filename);
    atomic::replace(&path, full_text.as_bytes()).map_err(|e| GitError::Fs(e.to_string()))?;
    Ok(path)
}

/// Returns enabled memories that are either pinned or whose `path_globs` match any of `paths`.
pub fn match_memories_for_paths<'a>(
    entries: &'a [RepoMemoryEntry],
    paths: &[String],
) -> Vec<&'a RepoMemoryEntry> {
    entries
        .iter()
        .filter(|e| {
            if !e.enabled {
                return false;
            }
            if e.pinned || e.path_globs.is_empty() {
                return true;
            }
            paths
                .iter()
                .any(|p| e.path_globs.iter().any(|g| simple_glob_match(g, p)))
        })
        .collect()
}

fn parse_frontmatter(raw: &str) -> (MemoryFrontmatter, &str) {
    let trimmed = raw.trim_start();
    if let Some(after_open) = trimmed.strip_prefix("---\n").or_else(|| trimmed.strip_prefix("---\r\n")) {
        if let Some(end_idx) = after_open.find("\n---") {
            let yaml_str = &after_open[..end_idx];
            let body_start = end_idx + 4;
            let body = after_open[body_start..].trim_start_matches(['\r', '\n']);
            if let Ok(fm) = serde_yaml_ng::from_str::<MemoryFrontmatter>(yaml_str) {
                return (fm, body);
            }
        }
    }
    (MemoryFrontmatter::default(), raw)
}

fn simple_glob_match(pattern: &str, text: &str) -> bool {
    let pat = pattern.trim().replace('\\', "/");
    let txt = text.trim().replace('\\', "/");
    if pat == "*" || pat == "**" {
        return true;
    }
    if let Some(prefix) = pat.strip_suffix("/**") {
        return txt.starts_with(prefix);
    }
    if let Some(suffix) = pat.strip_prefix("**/") {
        return txt.ends_with(suffix) || txt.contains(&format!("/{suffix}"));
    }
    if let Some((pre, suf)) = pat.split_once('*') {
        return txt.starts_with(pre) && txt.ends_with(suf);
    }
    txt == pat
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::DaemonConfig;
    use crate::manager::{CommitOptions, CreateWorktreeOptions, DiffOptions, GitManager};
    use crate::verification::{format_verification_failure_prompt, run_verification_gates};
    use rover_platform::Product;
    use rover_protocol::{VerificationCheckConfig, VerificationProjectConfig};
    use rover_store::Store;
    use std::process::Command;
    use std::sync::Arc;

    fn git_init(dir: &Path) {
        for args in [
            vec!["init", "-b", "main"],
            // Compare checkpoint bytes independently of the runner’s checkout policy.
            vec!["config", "core.autocrlf", "false"],
            vec!["config", "user.name", "Test"],
            vec!["config", "user.email", "test@example.com"],
        ] {
            assert!(Command::new("git")
                .current_dir(dir)
                .args(&args)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(dir.join("README.md"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n").unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::write(dir.join("node_modules/pkg/index.js"), "module.exports = 1;\n").unwrap();
        std::fs::write(
            dir.join("prover.yaml"),
            "worktree:\n  sharedDirectories:\n    - node_modules\n",
        )
        .unwrap();
        assert!(Command::new("git")
            .current_dir(dir)
            .args(["add", "README.md", "prover.yaml"])
            .status()
            .unwrap()
            .success());
        assert!(Command::new("git")
            .current_dir(dir)
            .args(["commit", "-m", "initial"])
            .status()
            .unwrap()
            .success());
    }

    #[tokio::test]
    async fn worktree_shared_dirs_hunk_stage_checkpoint_verification_and_memory() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        git_init(&repo_dir);

        let store = Arc::new(Store::open_in_memory().unwrap());
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
        let mgr = GitManager::new(store.clone(), cfg, Product::embedded_prism_rover(), None);

        let repo = mgr
            .open_workspace(&repo_dir.to_string_lossy(), "demo", "git")
            .await
            .unwrap();
        assert_eq!(repo.kind, "git");

        // Create worktree -> node_modules linked via symlink/junction!
        let wt = mgr
            .create_worktree(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                name: "feat-hunks".into(),
                branch: "wt/feat-hunks".into(),
                base_branch: "main".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(wt.shared_links.len(), 1);
        assert!(Path::new(&wt.path).join("node_modules/pkg/index.js").exists());

        // Edit two separate regions so we get 2 hunks, stage ONLY hunk 1!
        let edited = "LINE1_MOD\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nLINE10_MOD\n";
        mgr.write_file(&wt.id, "README.md", edited, "utf8", false)
            .unwrap();
        let diff = mgr
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].hunks.len(), 2);

        mgr.stage_hunk(&wt.id, "README.md", 1).await.unwrap();
        let staged_diff = mgr
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                staged: true,
                ..Default::default()
            })
            .await
            .unwrap();
        assert_eq!(staged_diff.files[0].hunks.len(), 1);
        assert!(staged_diff.files[0].raw_patch.contains("LINE10_MOD"));
        assert!(!staged_diff.files[0].raw_patch.contains("LINE1_MOD"));

        // Hidden checkpoint excludes shared node_modules and restores cleanly on rollback!
        let cp1 = mgr
            .create_checkpoint("th_test", &wt.id, 1, "after partial edit")
            .await
            .unwrap();
        assert!(cp1.git_ref.starts_with("refs/prover/checkpoints/th_test/1"));

        // Verify node_modules is NOT in checkpoint tree.
        let ls_tree = Command::new("git")
            .current_dir(&wt.path)
            .args(["ls-tree", "--name-only", &cp1.commit_sha])
            .output()
            .unwrap();
        assert!(!String::from_utf8_lossy(&ls_tree.stdout).contains("node_modules"));

        // Mutate file further, then rollback to cp1.
        mgr.write_file(&wt.id, "README.md", "broken\n", "utf8", false)
            .unwrap();
        mgr.rollback_checkpoint(&cp1.id).await.unwrap();
        let after_rb = mgr.read_file(&wt.id, "README.md").unwrap();
        assert_eq!(after_rb.content, edited);

        // Commit staged changes.
        mgr.stage(&wt.id, &["README.md".into()], false).await.unwrap();
        let commit_res = mgr
            .commit(CommitOptions {
                worktree_id: wt.id.clone(),
                message: "feat: update readme".into(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(!commit_res.commit_sha.is_empty());

        // Path traversal rejected by worktree-confined FS.
        assert!(mgr.read_file(&wt.id, "../outside").is_err());
        assert!(mgr.read_file(&wt.id, ".git/config").is_err());

        // Verification Gates pass + failure prompt formatting.
        let ver_cfg = VerificationProjectConfig {
            run_after_turn: true,
            max_auto_fix_rounds: 2,
            checks: vec![
                VerificationCheckConfig {
                    name: "ok".into(),
                    command: "echo VERIFIED_OK".into(),
                    timeout_sec: 10,
                    required: true,
                },
                VerificationCheckConfig {
                    name: "fail".into(),
                    command: if cfg!(windows) {
                        "echo BAD_LINT 1>&2 & exit /b 2"
                    } else {
                        "echo BAD_LINT >&2; exit 2"
                    }
                    .into(),
                    timeout_sec: 10,
                    required: true,
                },
            ],
        };
        let report = run_verification_gates(Path::new(&wt.path), &wt.id, "th_test", 1, 0, &ver_cfg)
            .await
            .unwrap();
        assert!(!report.passed);
        assert_eq!(report.checks.len(), 2);
        assert!(report.checks[0].passed);
        assert!(!report.checks[1].passed);
        let prompt = format_verification_failure_prompt(&report);
        assert!(prompt.contains("BAD_LINT"));

        // Repo Memory (.prover/memory/*.md) roundtrip + glob matching.
        let mem = RepoMemoryEntry {
            id: "use-prism-design".into(),
            repo_id: repo.id.clone(),
            category: "convention".into(),
            title: "Use PrismDesign 1.1.0".into(),
            content: "Always import UI controls from @crackrammer/prism-design-*.".into(),
            path_globs: vec!["apps/web/**".into()],
            pinned: false,
            enabled: true,
            updated_at: String::new(),
        };
        write_repo_memory_to_disk(&repo_dir, &mem).unwrap();
        let loaded = load_repo_memories_from_disk(&repo_dir, &repo.id).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(
            match_memories_for_paths(&loaded, &["apps/web/src/App.tsx".into()]).len(),
            1
        );
        assert_eq!(
            match_memories_for_paths(&loaded, &["crates/rover-git/src/lib.rs".into()]).len(),
            0
        );

        // Clean worktree removal preserves repo node_modules!
        assert!(mgr.remove_worktree(&wt.id, true, true).await.unwrap());
        assert!(repo_dir.join("node_modules/pkg/index.js").exists());
    }
}
