//! Shared discovery for the prompt menu and the Context Hub. The menu
//! resolves overrides for one checkout. The hub inventories each scope once.
use super::user_home_dir;
use crate::skill_hub::ManagedSkill;
use rover_protocol::AgentCommandItem;
use std::{
    collections::HashSet,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_ENTRIES: usize = 2048;
const MAX_HEADER: u64 = 16384;

fn parse_skill_frontmatter(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim_start();
    if let Some(after_open) = trimmed.strip_prefix("---") {
        let after_nl = after_open
            .strip_prefix("\r\n")
            .or_else(|| after_open.strip_prefix('\n'))
            .unwrap_or(after_open);
        if let Some(end_idx) = after_nl.find("\n---") {
            let block = &after_nl[..end_idx];
            let mut name: Option<String> = None;
            let mut desc: Option<String> = None;
            for line in block.lines() {
                let l = line.trim();
                if let Some(v) = l.strip_prefix("name:") {
                    let clean = v.trim().trim_matches('"').trim_matches('\'').trim();
                    if !clean.is_empty() {
                        name = Some(clean.to_string());
                    }
                } else if let Some(v) = l.strip_prefix("description:") {
                    let clean = v.trim().trim_matches('"').trim_matches('\'').trim();
                    if !clean.is_empty() {
                        desc = Some(clean.chars().take(160).collect());
                    }
                }
            }
            return (name, desc);
        }
    }
    // Fallback: first non-empty non-heading prose line as concise description.
    let first_desc = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with("---"))
        .map(|l| l.chars().take(140).collect());
    (None, first_desc)
}

#[derive(Default)]
struct Index {
    seen: HashSet<String>,
    items: Vec<AgentCommandItem>,
}

fn plain_dir(path: &Path) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    meta.is_dir() && !meta.is_symlink()
}

impl Index {
    fn insert(&mut self, slug: &str, provider: &str, kind: &str, description: String, path: &Path) {
        let slug = slug.trim().trim_start_matches('/');
        if slug.is_empty()
            || slug.chars().count() > 128
            || slug.chars().any(|c| {
                c.is_control()
                    || c.is_whitespace()
                    || matches!(c, '/' | '\\' | '!' | '$' | '#' | '@')
            })
        {
            return;
        }
        let name = format!("/{slug}");
        if self.items.len() < MAX_ENTRIES && self.seen.insert(name.to_ascii_lowercase()) {
            self.items.push(AgentCommandItem {
                name,
                provider: provider.to_owned(),
                category: kind.to_owned(),
                description: description.chars().take(160).collect(),
                source_path: path.to_string_lossy().into_owned(),
                server_name: String::new(),
            });
        }
    }

    fn scan(&mut self, root: &Path, folder: &str, provider: &str, skills: bool) {
        if self.items.len() >= MAX_ENTRIES || !root.is_absolute() || !plain_dir(root) {
            return;
        }
        let mut dir = root.to_path_buf();
        for segment in Path::new(folder).components() {
            dir.push(segment);
            if !plain_dir(&dir) {
                return;
            }
        }
        let Ok(rd) = dir.read_dir() else { return };
        let mut entries: Vec<_> = rd
            .take(MAX_ENTRIES)
            .flatten()
            .map(|d| d.file_name())
            .collect();
        entries.sort_unstable();
        for entry in entries {
            if self.items.len() >= MAX_ENTRIES {
                break;
            }
            let Some(entry) = entry.to_str() else {
                continue;
            };
            let (rel, stem, kind) = if skills {
                (format!("{folder}/{entry}/SKILL.md"), entry, "skill")
            } else {
                let Some(stem) = entry.strip_suffix(".md") else {
                    continue;
                };
                (format!("{folder}/{entry}"), stem, "command")
            };
            // The directory listing is only a hint. Re-open each file from
            // the authorized root, also rejecting links in parent components.
            let Ok(file) = rover_git::open_regular_file(root, &rel) else {
                continue;
            };
            let mut bytes = Vec::new();
            if file.take(MAX_HEADER).read_to_end(&mut bytes).is_err() || bytes.contains(&0) {
                continue;
            }
            let (name, desc) = parse_skill_frontmatter(&String::from_utf8_lossy(&bytes));
            let slug = if skills {
                name.as_deref().unwrap_or(stem)
            } else {
                stem
            };
            self.insert(
                slug,
                provider,
                kind,
                desc.unwrap_or_else(|| format!("{kind} ({folder})")),
                &root.join(&rel),
            );
        }
    }
    fn project(&mut self, root: &Path, provider: Option<&str>) {
        if let Some(provider) = provider {
            self.scan(root, ".claude/commands", provider, false);
        }
        self.scan(
            root,
            ".claude/skills",
            provider.unwrap_or("claude_code"),
            true,
        );
        self.scan(root, ".codex/skills", provider.unwrap_or("codex"), true);
        self.scan(root, ".agents/skills", provider.unwrap_or("*"), true);
    }
    fn global(&mut self, provider: Option<&str>, extra: &[(String, PathBuf)]) {
        let config = |name: &str, default: &str| {
            std::env::var_os(name)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
                .or_else(|| user_home_dir().map(|h| h.join(default)))
        };
        if let Some(root) = config("CLAUDE_CONFIG_DIR", ".claude") {
            if let Some(provider) = provider {
                self.scan(&root, "commands", provider, false);
            }
            self.scan(&root, "skills", provider.unwrap_or("claude_code"), true);
        }
        if let Some(root) = config("CODEX_HOME", ".codex") {
            self.scan(&root, "skills", provider.unwrap_or("codex"), true);
        }
        if let Some(root) = user_home_dir() {
            self.scan(&root, ".agents/skills", provider.unwrap_or("*"), true);
        }
        for (_, root) in extra {
            self.scan(root, "skills", provider.unwrap_or("*"), true);
            if let Some(provider) = provider {
                self.scan(root, "commands", provider, false);
            }
        }
    }
    fn managed(&mut self, managed: &[ManagedSkill]) {
        for skill in managed.iter().filter(|s| s.enabled) {
            let description = if skill.description.trim().is_empty() {
                format!("{} (PrismRover Hub · {})", skill.name, skill.scope)
            } else {
                skill.description.clone()
            };
            self.insert(
                &skill.id,
                "prismrover",
                "skill",
                description,
                Path::new(&skill.path),
            );
        }
    }
}

/// Inventory only. No absolute paths, built-ins, disabled items or command
/// templates are exported. Do not scan the daemon's cwd as an implicit project.
pub fn scoped_skill_inventory(
    root: Option<&Path>,
    extra: &[(String, PathBuf)],
    managed: &[ManagedSkill],
) -> Vec<AgentCommandItem> {
    let mut idx = Index::default();
    if let Some(root) = root {
        idx.project(root, None);
    } else {
        idx.global(None, extra);
    }
    idx.managed(managed);
    for item in &mut idx.items {
        item.source_path.clear();
    }
    idx.items
}

pub fn list_agent_commands(worktree_path: &Path, provider: &str) -> Vec<AgentCommandItem> {
    list_agent_commands_with_extras(worktree_path, provider, &[], &[])
}

pub fn list_agent_commands_with_extras(
    worktree_path: &Path,
    provider: &str,
    extra_config_homes: &[(String, PathBuf)],
    managed_skills: &[ManagedSkill],
) -> Vec<AgentCommandItem> {
    let effective_provider = if provider.trim().is_empty() {
        "*"
    } else {
        provider.trim()
    };
    let mut cmds = Vec::new();
    let mut seen = HashSet::new();

    // 1. Core built-in slash commands (always available across providers, including /plan & /btw).
    let builtins: &[(&str, &str)] = &[
        (
            "/plan",
            "Enter Plan mode and open a dedicated Plan document tab",
        ),
        (
            "/btw",
            "Ask an ephemeral side question without polluting main context",
        ),
        (
            "/review",
            "Review current worktree changes for bugs and regressions",
        ),
        ("/diff", "Inspect current Git diff in the right pane"),
        (
            "/compact",
            "Compact session context (native or L1/L2 cascade)",
        ),
        ("/clear", "Start a fresh conversation turn"),
        (
            "/model",
            "Switch active provider, model, or reasoning effort",
        ),
        ("/approvals", "Inspect or update execution approval policy"),
        ("/mcp", "Inspect connected MCP servers and tools"),
        ("/doctor", "Run Environment Doctor diagnostics"),
        ("/status", "Show session context usage and workspace status"),
        ("/new", "Start a new conversation"),
    ];
    for (name, desc) in builtins {
        seen.insert(name.to_ascii_lowercase());
        cmds.push(AgentCommandItem {
            name: (*name).to_string(),
            provider: effective_provider.to_string(),
            category: "builtin".into(),
            description: (*desc).to_string(),
            source_path: String::new(),
            server_name: String::new(),
        });
    }

    // Workbench `!` commands (tagged "*" so UI filters never hide them).
    let wb_builtins: &[(&str, &str)] = &[
        (
            "!grill-me",
            "Interactive requirements interview with structured option cards",
        ),
        (
            "!compact",
            "Compact session context (native or L1/L2 cascade)",
        ),
        (
            "!verify",
            "Run prover.yaml Verification Gates on the active worktree",
        ),
        (
            "!handoff",
            "Transfer branch context and progress to another Agent provider",
        ),
        (
            "!race",
            "Launch parallel multi-agent racing across isolated worktrees",
        ),
        (
            "!doctor",
            "Open Environment Doctor to inspect PATH, CLI auth, and workspace health",
        ),
    ];
    for (name, desc) in wb_builtins {
        cmds.push(AgentCommandItem {
            name: (*name).to_string(),
            provider: "prismrover".into(),
            category: "builtin".into(),
            description: (*desc).to_string(),
            source_path: String::new(),
            server_name: String::new(),
        });
    }

    let mut idx = Index { items: cmds, seen };
    idx.project(worktree_path, Some(effective_provider));
    idx.global(Some(effective_provider), extra_config_homes);
    idx.managed(managed_skills);
    idx.items
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[test]
    fn metadata_is_bounded_and_never_invented_from_the_current_directory() {
        let t = tempfile::tempdir().unwrap();
        let a = t.path().join(".codex/skills/example");
        fs::create_dir_all(&a).unwrap();
        fs::write(
            a.join("SKILL.md"),
            format!("{}\nTOO_LATE", " ".repeat(MAX_HEADER as usize)),
        )
        .unwrap();
        let got = scoped_skill_inventory(Some(t.path()), &[], &[]);
        assert_eq!(got.len(), 1);
        assert!(got[0].source_path.is_empty());
        assert_eq!(got[0].name, "/example");
        assert!(!got[0].description.contains("TOO_LATE"));
        assert!(scoped_skill_inventory(Some(Path::new("")), &[], &[]).is_empty());
        fs::write(a.join("SKILL.md"), "---\nname: abc\n---\n").unwrap();
        let b = t.path().join(".claude/skills/check");
        fs::create_dir_all(&b).unwrap();
        fs::write(
            b.join("SKILL.md"),
            "---\nname: ABC\ndescription: One skill\n---\n",
        )
        .unwrap();
        let got = scoped_skill_inventory(Some(t.path()), &[], &[]);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "/ABC");
        assert_eq!(got[0].description, "One skill");
    }
    #[cfg(unix)]
    #[test]
    fn no_linked_ancestors_or_files_in_command_discovery() {
        use std::os::unix::fs::symlink;
        let t = tempfile::tempdir().unwrap();
        let outside = t.path().join("external/skills/private");
        fs::create_dir_all(&outside).unwrap();
        let file = outside.join("SKILL.md");
        fs::write(&file, "EXTERNAL_MARKER").unwrap();
        let root = t.path().join("checkout");
        fs::create_dir_all(root.join(".claude/commands")).unwrap();
        fs::create_dir_all(root.join(".agents/skills")).unwrap();
        symlink(t.path().join("external"), root.join(".codex")).unwrap();
        symlink(outside, root.join(".agents/skills/link")).unwrap();
        symlink(file, root.join(".claude/commands/install.md")).unwrap();
        let mut idx = Index::default();
        idx.project(&root, Some("codex"));
        assert!(idx.items.is_empty());
    }
}
