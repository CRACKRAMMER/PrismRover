//! AI Guided Code Review Tour (inspired by T3 Code's `GuideTour` / `GuideRail` / `GuideStop`).
//!
//! Groups large multi-file diffs into an ordered architectural narrative of review Stops
//! (`protocol -> security -> core_logic -> ui -> tests -> config`), tracks per-stop read
//! progress bound to `(worktree_id, head_sha, diff_hash)`, extracts focused `GuideExcerpt`
//! hunks, and constructs focused per-stop follow-up prompts for the Agent.

use crate::diff_parser::{language_for_path, parse_unified_diff};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};

const MAX_EXCERPT_LINES_PER_FILE: usize = 36;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGuideExcerpt {
    pub path: String,
    pub language: String,
    pub start_line: i32,
    pub header: String,
    pub lines: Vec<String>,
    pub additions: i32,
    pub deletions: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewTourStop {
    pub stop_id: String,
    pub index: usize,
    pub category: String,
    pub title: String,
    pub summary: String,
    pub risk_level: String, // "high" | "medium" | "low"
    pub files: Vec<String>,
    pub additions: i32,
    pub deletions: i32,
    pub read: bool,
    pub excerpts: Vec<ReviewGuideExcerpt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewTour {
    pub tour_key: String,
    pub repo_id: String,
    pub worktree_id: String,
    pub head_sha: String,
    pub total_files: usize,
    pub total_additions: i32,
    pub total_deletions: i32,
    pub read_count: usize,
    pub stops: Vec<ReviewTourStop>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum StopCategory {
    Protocol = 1,
    Security = 2,
    CoreLogic = 3,
    Ui = 4,
    Tests = 5,
    ConfigDocs = 6,
}

impl StopCategory {
    fn key(self) -> &'static str {
        match self {
            Self::Protocol => "protocol",
            Self::Security => "security",
            Self::CoreLogic => "core_logic",
            Self::Ui => "ui",
            Self::Tests => "tests",
            Self::ConfigDocs => "config",
        }
    }

    fn title(self) -> &'static str {
        match self {
            Self::Protocol => "协议契约与数据库结构",
            Self::Security => "安全边界、权限与网络控制",
            Self::CoreLogic => "核心引擎与业务逻辑",
            Self::Ui => "前端界面与移动端交互",
            Self::Tests => "自动化测试与回归验证",
            Self::ConfigDocs => "配置、构建脚本与文档",
        }
    }

    fn default_risk(self) -> &'static str {
        match self {
            Self::Protocol | Self::Security => "high",
            Self::CoreLogic | Self::Ui => "medium",
            Self::Tests | Self::ConfigDocs => "low",
        }
    }
}

fn classify_path(path: &str) -> StopCategory {
    let lower = path.to_ascii_lowercase();
    if lower.contains("test")
        || lower.ends_with(".spec.ts")
        || lower.ends_with(".spec.tsx")
        || lower.ends_with(".test.ts")
        || lower.ends_with(".test.tsx")
        || lower.ends_with("_test.rs")
        || lower.ends_with("_test.go")
    {
        return StopCategory::Tests;
    }
    if lower.contains("protocol/")
        || lower.contains("migrations")
        || lower.ends_with("schema.ts")
        || lower.ends_with("methods.rs")
        || lower.ends_with("types.rs")
        || lower.ends_with(".sql")
        || lower.ends_with(".proto")
    {
        return StopCategory::Protocol;
    }
    if lower.contains("vault")
        || lower.contains("crypto")
        || lower.contains("auth")
        || lower.contains("access.rs")
        || lower.contains("policy")
        || lower.contains("sandbox")
        || lower.contains("p2p")
        || lower.contains("ssrf")
        || lower.contains("security")
        || lower.contains("handoff")
    {
        return StopCategory::Security;
    }
    if lower.starts_with("apps/web/")
        || lower.ends_with(".tsx")
        || lower.ends_with(".jsx")
        || lower.ends_with(".css")
        || lower.ends_with(".scss")
        || lower.ends_with(".kt")
        || lower.ends_with(".swift")
    {
        return StopCategory::Ui;
    }
    if lower.ends_with(".md")
        || lower.ends_with(".yaml")
        || lower.ends_with(".yml")
        || lower.ends_with(".toml")
        || lower.ends_with(".json")
        || lower.starts_with("docs/")
        || lower.starts_with("scripts/")
        || lower == ".gitignore"
        || lower == "makefile"
    {
        return StopCategory::ConfigDocs;
    }
    StopCategory::CoreLogic
}

pub fn compute_tour_key(worktree_id: &str, head_sha: &str, diff_text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(worktree_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(head_sha.as_bytes());
    hasher.update(b"\0");
    hasher.update(diff_text.as_bytes());
    let digest = hex::encode(hasher.finalize());
    format!("tour_{}", &digest[..16])
}

/// Builds a deterministic, narrative-ordered review tour from a unified diff.
pub fn build_review_tour(
    repo_id: &str,
    worktree_id: &str,
    head_sha: &str,
    diff_text: &str,
    read_stops: &HashSet<String>,
) -> ReviewTour {
    let tour_key = compute_tour_key(worktree_id, head_sha, diff_text);
    let parsed_files = parse_unified_diff(diff_text);

    let mut grouped: BTreeMap<StopCategory, Vec<rover_protocol::GitFileDiff>> = BTreeMap::new();
    let mut total_additions = 0i32;
    let mut total_deletions = 0i32;

    for file in parsed_files {
        total_additions += file.additions;
        total_deletions += file.deletions;
        let cat = classify_path(&file.path);
        grouped.entry(cat).or_default().push(file);
    }

    let mut stops = Vec::new();
    let mut total_files = 0usize;
    let mut read_count = 0usize;

    for (cat, files) in grouped {
        let stop_id = format!("stop_{}", cat.key());
        let mut file_paths = Vec::with_capacity(files.len());
        let mut excerpts = Vec::new();
        let mut stop_add = 0i32;
        let mut stop_del = 0i32;

        for f in files {
            total_files += 1;
            stop_add += f.additions;
            stop_del += f.deletions;
            file_paths.push(f.path.clone());
            if let Some(first_hunk) = f.hunks.first() {
                let mut lines = Vec::new();
                for dl in first_hunk.lines.iter().take(MAX_EXCERPT_LINES_PER_FILE) {
                    let prefix = match dl.kind.as_str() {
                        "add" => "+",
                        "del" => "-",
                        _ => " ",
                    };
                    lines.push(format!("{prefix}{}", dl.content));
                }
                excerpts.push(ReviewGuideExcerpt {
                    path: f.path.clone(),
                    language: language_for_path(&f.path).to_string(),
                    start_line: first_hunk.new_start,
                    header: first_hunk.header.clone(),
                    lines,
                    additions: f.additions,
                    deletions: f.deletions,
                });
            }
        }

        let is_read = read_stops.contains(&stop_id);
        if is_read {
            read_count += 1;
        }
        let risk = if stop_add + stop_del >= 250 && cat != StopCategory::Tests {
            "high"
        } else {
            cat.default_risk()
        };
        let summary = format!(
            "涉及 {} 个文件（+{} -{}）：{}",
            file_paths.len(),
            stop_add,
            stop_del,
            file_paths
                .iter()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .join(", ")
        );
        stops.push(ReviewTourStop {
            stop_id,
            index: stops.len() + 1,
            category: cat.key().to_string(),
            title: cat.title().to_string(),
            summary,
            risk_level: risk.to_string(),
            files: file_paths,
            additions: stop_add,
            deletions: stop_del,
            read: is_read,
            excerpts,
        });
    }

    ReviewTour {
        tour_key,
        repo_id: repo_id.to_string(),
        worktree_id: worktree_id.to_string(),
        head_sha: head_sha.to_string(),
        total_files,
        total_additions,
        total_deletions,
        read_count,
        stops,
    }
}

/// Formats a focused follow-up prompt when the user asks the Agent about a specific review stop.
pub fn build_review_stop_prompt(stop: &ReviewTourStop, question: &str) -> String {
    let mut out = format!(
        "[Review Guide Stop #{}: {}]\n涉及文件: {}\n变更统计: +{} -{}\n\n用户追问:\n{}\n",
        stop.index,
        stop.title,
        stop.files.join(", "),
        stop.additions,
        stop.deletions,
        question.trim()
    );
    if !stop.excerpts.is_empty() {
        out.push_str("\n关键变更摘录:\n");
        for ex in stop.excerpts.iter().take(3) {
            out.push_str(&format!("--- {} ({}) ---\n", ex.path, ex.header));
            for line in ex.lines.iter().take(16) {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_diff_in_architectural_order_and_tracks_read_progress() {
        let sample_diff = r#"diff --git a/README.md b/README.md
--- a/README.md
+++ b/README.md
@@ -1,1 +1,2 @@
 # PrismRover
+Updated guide
diff --git a/crates/rover-crypto/src/vault.rs b/crates/rover-crypto/src/vault.rs
--- a/crates/rover-crypto/src/vault.rs
+++ b/crates/rover-crypto/src/vault.rs
@@ -10,2 +10,3 @@
 fn encrypt() {
+  assert!(true);
 }
diff --git a/packages/protocol/schema.ts b/packages/protocol/schema.ts
--- a/packages/protocol/schema.ts
+++ b/packages/protocol/schema.ts
@@ -1,1 +1,2 @@
 export const VERSION = "1.0.0";
+export type ReviewTour = {};
diff --git a/apps/web/src/components/Diff.tsx b/apps/web/src/components/Diff.tsx
--- a/apps/web/src/components/Diff.tsx
+++ b/apps/web/src/components/Diff.tsx
@@ -1,2 +1,3 @@
 export function Diff() {
+  return null;
 }
"#;
        let mut read = HashSet::new();
        read.insert("stop_protocol".to_string());
        let tour = build_review_tour("repo_1", "wt_1", "abc123", sample_diff, &read);
        assert_eq!(tour.total_files, 4);
        assert_eq!(tour.read_count, 1);
        let cats: Vec<&str> = tour.stops.iter().map(|s| s.category.as_str()).collect();
        assert_eq!(cats, vec!["protocol", "security", "ui", "config"]);
        assert!(tour.stops[0].read);
        assert!(!tour.stops[1].read);

        let prompt = build_review_stop_prompt(&tour.stops[1], "这里加密有重放风险吗？");
        assert!(prompt.contains("vault.rs"));
        assert!(prompt.contains("重放风险"));
    }
}
