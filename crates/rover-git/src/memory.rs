//! Git-friendly Repo Memory (`.prover/memory/*.md` with YAML frontmatter).
//!
//! Stores project decisions, common commands, pitfalls, and conventions as
//! human-editable Markdown files, matches `path_globs` against edited files,
//! and renders compact pinned/matched blocks for Agent prompt injection.

use crate::manager::{now_utc, GitError, GitResult};
use rover_protocol::RepoMemoryEntry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const REPO_MEMORY_DIR: &str = ".prover/memory";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MemoryFrontmatter {
    #[serde(default)]
    id: String,
    #[serde(default = "default_category")]
    category: String,
    #[serde(default)]
    title: String,
    #[serde(default, alias = "path_globs", alias = "globs")]
    path_globs: Vec<String>,
    #[serde(default)]
    pinned: bool,
    #[serde(default = "default_true")]
    enabled: bool,
    #[serde(default, alias = "updated_at")]
    updated_at: String,
}

impl Default for MemoryFrontmatter {
    fn default() -> Self {
        Self { id: String::new(), title: String::new(), category: default_category(),
            path_globs: Vec::new(), pinned: false, enabled: true, updated_at: String::new() }
    }
}

const MEMORY_LIMIT: u64 = 256 * 1024;

fn fs_error(e: impl Into<std::io::Error>) -> GitError {
    GitError::Fs(e.into().to_string())
}

fn validate_name(file: &str) -> GitResult<()> {
    if !file.ends_with(".md") || file.starts_with('.') || file.len() > 180 ||
        file.contains(['/', '\\', ':']) || file.chars().any(char::is_control)
    {
        return Err(GitError::InvalidParams("expected a single Markdown file name".into()));
    }
    Ok(())
}

fn default_category() -> String {
    "decision".to_string()
}

fn default_true() -> bool {
    true
}

pub fn load_repo_memories_from_disk(repo_root: &Path, repo_id: &str) -> GitResult<Vec<RepoMemoryEntry>> {
    crate::shared::plain_directory(repo_root).map_err(fs_error)?;
    let dir = repo_root.join(REPO_MEMORY_DIR);
    let _parent = match crate::shared::descend(repo_root, Path::new(REPO_MEMORY_DIR), false) {
        Ok(dir) => dir,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(fs_error(e)),
    };
    let mut remaining = 8 * 1024 * 1024usize;
    let mut entries = Vec::new();
    for dent in std::fs::read_dir(&dir).map_err(|e| GitError::Fs(e.to_string()))? {
        let Ok(dent) = dent else { continue };
        let path = dent.path();
        if path.extension().and_then(|e| e.to_str()) != Some("md") {
            continue;
        }
        let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else { continue };
        if validate_name(file_name).is_err() { continue; }
        let rel = format!("{REPO_MEMORY_DIR}/{file_name}");
        let Ok(bytes) = crate::read_regular_file(repo_root, &rel, MEMORY_LIMIT as usize) else { continue };
        if bytes.len() > remaining || entries.len() >= 1024 {
            return Err(GitError::InvalidParams("repository memory size limit exceeded".into()));
        }
        remaining -= bytes.len();
        let Ok(raw) = String::from_utf8(bytes) else { continue };
        let stem = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "note".to_string());
        let parsed = parse_frontmatter(&raw);
        let metadata_invalid = parsed.is_none();
        let (fm, body) = parsed.unwrap_or_else(|| (MemoryFrontmatter {
            enabled: false, ..Default::default()
        }, ""));
        entries.push(RepoMemoryEntry {
            metadata_invalid,
            file_name: file_name.to_owned(),
            revision: format!("{:x}", Sha256::digest(raw.as_bytes())),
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

/// Merge Markdown with legacy notes only. Once a note has a file revision,
/// its SQLite projection can never resurrect deleted or disabled content.
pub fn read_repo_memories(store: &rover_store::Store, repo_id: &str, root: &Path) -> Result<Vec<RepoMemoryEntry>, String> {
    let mut entries = load_repo_memories_from_disk(root, repo_id).map_err(|e| e.to_string())?;
    let mut ids = std::collections::HashSet::new();
    if entries.iter().any(|e| !ids.insert(e.id.clone())) {
        return Err("duplicate Markdown memory id in this project".into());
    }
    let cached = store.list_repo_memories(repo_id).map_err(|e| e.to_string())?;
    for old in cached {
        if old.revision.is_empty() && !ids.contains(&old.id) {
            entries.push(old);
        }
    }
    Ok(entries)
}

pub fn write_repo_memory_to_disk(repo_root: &Path, entry: &RepoMemoryEntry) -> GitResult<PathBuf> {
    let filename = if entry.file_name.trim().is_empty() {
        format!("{}.md", entry.id)
    } else {
        entry.file_name.trim().to_string()
    };
    validate_name(&filename)?;
    if entry.metadata_invalid {
        return Err(GitError::Conflict("repair the Markdown header before editing".into()));
    }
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
    if full_text.len() as u64 > MEMORY_LIMIT {
        return Err(GitError::InvalidParams("memory exceeds 256 KiB".into()));
    }
    let rel = format!("{REPO_MEMORY_DIR}/{filename}");
    let revision = (!entry.revision.is_empty()).then_some(entry.revision.as_str());
    crate::save_regular_file(repo_root, &rel, full_text.as_bytes(), revision.is_none(), revision)?;
    Ok(repo_root.join(rel))
}

pub fn remove_repo_memory_file(repo_root: &Path, entry: &RepoMemoryEntry) -> GitResult<()> {
    validate_name(&entry.file_name)?;
    if entry.metadata_invalid || entry.revision.is_empty() {
        return Err(GitError::Conflict("cannot delete memory without a valid header and revision".into()));
    }
    crate::file_commit::remove_regular_file(
        repo_root, &format!("{REPO_MEMORY_DIR}/{}", entry.file_name), &entry.revision, MEMORY_LIMIT,
    )
}

/// Returns enabled memories that are either pinned or whose `path_globs` match any of `paths`.
pub fn match_memories_for_paths<'a>(
    entries: &'a [RepoMemoryEntry],
    paths: &[String],
) -> Vec<&'a RepoMemoryEntry> {
    entries
        .iter()
        .filter(|e| {
            if !e.enabled || e.metadata_invalid {
                return false;
            }
            if e.pinned || e.path_globs.is_empty() {
                return true;
            }
            if paths.is_empty() {
                return false;
            }
            let patterns = e.path_globs.iter().filter_map(|glob| scope_pattern(glob));
            let Ok(set) = regex::RegexSetBuilder::new(patterns).size_limit(512 * 1024).build() else {
                return false;
            };
            paths.iter().any(|p| {
                let path = p.replace('\\', "/");
                valid_path(&path) && set.is_match(&path)
            })
        })
        .collect()
}

// A missing header is a plain Markdown note. An *invalid* header must
// never drop an enabled flag or a scope and promote the body to all turns.
fn parse_frontmatter(raw: &str) -> Option<(MemoryFrontmatter, &str)> {
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let trimmed = raw.trim_start();
    let mut lines = trimmed.split_inclusive('\n');
    let Some(first) = lines.next().filter(|line| line.trim_end() == "---") else {
        return Some((MemoryFrontmatter::default(), raw));
    };
    let rest = &trimmed[first.len()..];
    let mut end = 0;
    for line in lines {
        if line.trim_end() == "---" {
            let fm = serde_yaml_ng::from_str::<MemoryFrontmatter>(&rest[..end]).ok()?;
            return Some((fm, &rest[end + line.len()..]));
        }
        end += line.len();
    }
    None
}

fn valid_path(path: &str) -> bool {
    !path.contains([':', '\0', '\r', '\n'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

// Match whole components. In particular **/name must not match surname,
// and a single star cannot cross a directory separator.
fn scope_pattern(pattern: &str) -> Option<String> {
    let pattern = pattern.trim().replace('\\', "/");
    if !valid_path(&pattern) {
        return None;
    }
    let mut re = String::from(r"\A");
    let mut parts = pattern.split('/').peekable();
    while let Some(part) = parts.next() {
        if part == "**" {
            if parts.peek().is_some() {
                re.push_str("(?:[^/]+/)*");
            } else {
                re.push_str(".*");
            }
        } else {
            re.push_str(&regex::escape(part).replace(r"\*", "[^/]*").replace(r"\?", "[^/]"));
            if parts.peek() == Some(&"**") && parts.clone().nth(1).is_none() {
                re.push_str("(?:/.*)?");
                break;
            }
            if parts.peek().is_some() {
                re.push('/');
            }
        }
    }
    re.push_str(r"\z");
    Some(re)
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

    #[cfg(unix)]
    #[test]
    fn memory_is_bounded_rejects_links_and_preserves_concurrent_edits() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let other = dir.path().join("other");
        std::fs::create_dir_all(repo.join(REPO_MEMORY_DIR)).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::write(other.join("private.md"), "private").unwrap();
        let root = repo.join(REPO_MEMORY_DIR);
        std::os::unix::fs::symlink(other.join("private.md"), root.join("link.md")).unwrap();
        std::fs::write(root.join("real.md"), "original").unwrap();
        let loaded = load_repo_memories_from_disk(&repo, "project").unwrap();
        assert_eq!(loaded.len(), 1);
        let mut item = loaded[0].clone();
        assert!(item.enabled);
        std::fs::write(root.join("real.md"), "different").unwrap();
        assert!(write_repo_memory_to_disk(&repo, &item).is_err());
        assert!(remove_repo_memory_file(&repo, &item).is_err());
        item.file_name = "../private.md".into();
        assert!(write_repo_memory_to_disk(&repo, &item).is_err());
        std::fs::rename(&root, repo.join("saved")).unwrap();
        std::os::unix::fs::symlink(&other, &root).unwrap();
        assert!(load_repo_memories_from_disk(&repo, "project").is_err());
        item.file_name = "new.md".into();
        item.revision.clear();
        assert!(write_repo_memory_to_disk(&repo, &item).is_err());
        assert!(!other.join("new.md").exists());
    }

    #[test]
    fn invalid_or_disabled_metadata_never_becomes_unscoped() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join(REPO_MEMORY_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        for (i, s) in [
            "---\nenabled: false\npathGlobs: [\n---\nprivate",
            "---\nenabled: false\nprivate",
            "---\nenabeld: false\n---\nprivate",
            "---  \nenabled: false\n---maybe\nprivate",
            "---\nenabled: true\nenabled: false\n---\nprivate",
            "---\npath_globs: null\n---\nprivate",
        ].iter().enumerate() {
            std::fs::write(dir.join(format!("broken-{i}.md")), s).unwrap();
        }
        let entries = load_repo_memories_from_disk(root.path(), "a").unwrap();
        assert_eq!(entries.len(), 6);
        for e in &entries {
            assert!(e.metadata_invalid && e.content.is_empty() && !e.enabled && !e.pinned);
            assert!(write_repo_memory_to_disk(root.path(), e).is_err());
            assert!(remove_repo_memory_file(root.path(), e).is_err());
        }
        assert!(match_memories_for_paths(&entries, &["README.md".to_string()]).is_empty());
        assert!(!parse_frontmatter("\u{feff}---\r\nenabled: false\r\n---\r\nhidden").unwrap().0.enabled);
        assert!(parse_frontmatter("plain Markdown").unwrap().0.enabled);
    }

    #[test]
    fn paths_match_whole_segments_with_recursive_globs() {
        let matches = |pattern, text: &str| {
            regex::Regex::new(&scope_pattern(pattern).unwrap()).unwrap().is_match(text)
        };
        assert!(!matches("**/public.md", "notpublic.md"));
        assert!(!matches("**/public.md", "public.md/other.txt"));
        assert!(matches("**/public.md", "public.md"));
        assert!(!matches("src/*.ts", "src/lib/main.ts"));
        assert!(matches("src/**/*.ts", "src/main.ts"));
        assert!(matches("src/**/a?.ts", "src/lib/bin/a1.ts"));
        assert!(matches("a+b/**", "a+b"));
        assert!(!matches("a+b/**", "aaaab/main.ts"));
        assert!(matches("src/**", "src/main.ts"));
        assert!(!matches("src/**", "src2/main.ts"));
        assert!(scope_pattern("../**").is_none());
        assert!(!valid_path("src/../a.ts"));
    }

    #[cfg(unix)]
    #[test]
    fn memory_rejects_replaced_checkout_root() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("project");
        let alias = dir.path().join("redirect");
        std::fs::create_dir_all(repo.join(REPO_MEMORY_DIR)).unwrap();
        std::fs::write(repo.join(REPO_MEMORY_DIR).join("secret.md"), "outside").unwrap();
        std::os::unix::fs::symlink(&repo, &alias).unwrap();
        let item = &load_repo_memories_from_disk(&repo, "p").unwrap()[0];
        assert!(load_repo_memories_from_disk(&alias, "p").is_err());
        assert!(write_repo_memory_to_disk(&alias, item).is_err());
        assert!(remove_repo_memory_file(&alias, item).is_err());
        assert_eq!(std::fs::read_to_string(repo.join(REPO_MEMORY_DIR).join("secret.md")).unwrap(), "outside");
    }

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
            metadata_invalid: false,
            file_name: "workbench.md".into(),
            revision: String::new(),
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
