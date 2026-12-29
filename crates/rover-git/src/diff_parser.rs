//! Unified diff parser, hunk patch builder (for Hunk Stage / Unstage / Discard),
//! language classifier, and image diff helpers.

use rover_protocol::{GitDiffHunk, GitDiffLine, GitFileDiff};
use std::path::Path;

pub const DIFF_STATUS_MODIFIED: &str = "modified";
pub const DIFF_STATUS_ADDED: &str = "added";
pub const DIFF_STATUS_DELETED: &str = "deleted";
pub const DIFF_STATUS_RENAMED: &str = "renamed";
pub const DIFF_STATUS_BINARY: &str = "binary";

pub const DIFF_LINE_CONTEXT: &str = "context";
pub const DIFF_LINE_ADD: &str = "add";
pub const DIFF_LINE_DEL: &str = "del";
pub const DIFF_LINE_HUNK: &str = "hunk";

/// Parses `git diff` unified output into structured per-file diffs with hunks,
/// old/new line numbers, stats, language hint, and per-file `raw_patch`.
pub fn parse_unified_diff(raw: &str) -> Vec<GitFileDiff> {
    let mut files = Vec::new();
    if raw.trim().is_empty() {
        return files;
    }

    let mut cur: Option<GitFileDiff> = None;
    let mut raw_buf = String::new();
    let mut hunk: Option<GitDiffHunk> = None;
    let mut old_left = 0i32;
    let mut new_left = 0i32;
    let mut old_line = 0i32;
    let mut new_line = 0i32;
    let mut combined = false;
    let mut header_old = String::new();
    let mut header_new = String::new();
    let mut is_binary = false;

    let flush_hunk = |cur: &mut Option<GitFileDiff>,
                      hunk: &mut Option<GitDiffHunk>,
                      old_left: &mut i32,
                      new_left: &mut i32| {
        if let (Some(c), Some(h)) = (cur.as_mut(), hunk.take()) {
            c.hunks.push(h);
        }
        *old_left = 0;
        *new_left = 0;
    };

    let flush_file = |files: &mut Vec<GitFileDiff>,
                      cur: &mut Option<GitFileDiff>,
                      hunk: &mut Option<GitDiffHunk>,
                      raw_buf: &mut String,
                      old_left: &mut i32,
                      new_left: &mut i32,
                      combined: &mut bool,
                      header_old: &mut String,
                      header_new: &mut String,
                      is_binary: &mut bool| {
        flush_hunk(cur, hunk, old_left, new_left);
        let Some(mut c) = cur.take() else {
            return;
        };
        if c.path.is_empty() {
            c.path = if !header_new.is_empty() {
                header_new.clone()
            } else {
                header_old.clone()
            };
        }
        if c.status == DIFF_STATUS_RENAMED
            && c.old_path.is_empty()
            && !header_old.is_empty()
            && *header_old != c.path
        {
            c.old_path = header_old.clone();
        }
        if *is_binary {
            c.status = DIFF_STATUS_BINARY.to_string();
            c.hunks.clear();
            c.additions = 0;
            c.deletions = 0;
        }
        c.language = language_for_path(&c.path).to_string();
        if !raw_buf.ends_with('\n') {
            raw_buf.push('\n');
        }
        c.raw_patch = std::mem::take(raw_buf);
        files.push(c);
        *combined = false;
        header_old.clear();
        header_new.clear();
        *is_binary = false;
    };

    // Strip CR for structured display only. In a patch body CR is part of
    // the file and must survive indexing and reverse application.
    for raw_line in raw.split_terminator('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);

        if (old_left > 0 || new_left > 0) && !combined {
            if let (Some(h), Some(c)) = (hunk.as_mut(), cur.as_mut()) {
                raw_buf.push_str(raw_line);
                raw_buf.push('\n');
                if let Some(rest) = line.strip_prefix('+') {
                    h.lines.push(GitDiffLine {
                        kind: DIFF_LINE_ADD.to_string(),
                        old_line: 0,
                        new_line,
                        content: rest.to_string(),
                    });
                    new_line = new_line.saturating_add(1);
                    new_left -= 1;
                    c.additions += 1;
                } else if let Some(rest) = line.strip_prefix('-') {
                    h.lines.push(GitDiffLine {
                        kind: DIFF_LINE_DEL.to_string(),
                        old_line,
                        new_line: 0,
                        content: rest.to_string(),
                    });
                    old_line = old_line.saturating_add(1);
                    old_left -= 1;
                    c.deletions += 1;
                } else if line.starts_with('\\') {
                    // "\ No newline at end of file" — kept in raw_patch only.
                } else {
                    let content = line.strip_prefix(' ').unwrap_or(line);
                    h.lines.push(GitDiffLine {
                        kind: DIFF_LINE_CONTEXT.to_string(),
                        old_line,
                        new_line,
                        content: content.to_string(),
                    });
                    old_line = old_line.saturating_add(1);
                    new_line = new_line.saturating_add(1);
                    old_left -= 1;
                    new_left -= 1;
                }
                continue;
            }
        }

        if let Some(rest) = line.strip_prefix("diff --git ") {
            flush_file(
                &mut files,
                &mut cur,
                &mut hunk,
                &mut raw_buf,
                &mut old_left,
                &mut new_left,
                &mut combined,
                &mut header_old,
                &mut header_new,
                &mut is_binary,
            );
            let (a, b) = parse_diff_git_header(rest);
            header_old = a.clone();
            header_new = b.clone();
            cur = Some(GitFileDiff {
                path: b.clone(),
                old_path: if a != b { a } else { String::new() },
                status: DIFF_STATUS_MODIFIED.to_string(),
                additions: 0,
                deletions: 0,
                language: String::new(),
                hunks: Vec::new(),
                preview: String::new(),
                counts_unknown: false,
                raw_patch: String::new(),
                review_revision: String::new(),
                image_diff: None,
            });
        } else if line.starts_with("diff --cc ") || line.starts_with("diff --combined ") {
            flush_file(
                &mut files,
                &mut cur,
                &mut hunk,
                &mut raw_buf,
                &mut old_left,
                &mut new_left,
                &mut combined,
                &mut header_old,
                &mut header_new,
                &mut is_binary,
            );
            let name = line
                .strip_prefix("diff --cc ")
                .or_else(|| line.strip_prefix("diff --combined "))
                .unwrap_or("");
            cur = Some(GitFileDiff {
                path: unquote_git_path(name),
                old_path: String::new(),
                status: DIFF_STATUS_MODIFIED.to_string(),
                additions: 0,
                deletions: 0,
                language: String::new(),
                hunks: Vec::new(),
                preview: String::new(),
                counts_unknown: false,
                raw_patch: String::new(),
                review_revision: String::new(),
                image_diff: None,
            });
            combined = true;
        } else if cur.is_none() {
            continue;
        } else if line.starts_with('\\') || line.starts_with("@@@") {
            // Preserve in raw_buf below.
        } else if line.starts_with("@@ ") && !combined {
            flush_hunk(&mut cur, &mut hunk, &mut old_left, &mut new_left);
            if let Some(mut h) = parse_hunk_header(line) {
                h.lines.push(GitDiffLine {
                    kind: DIFF_LINE_HUNK.to_string(),
                    old_line: 0,
                    new_line: 0,
                    content: line.to_string(),
                });
                old_left = h.old_count;
                new_left = h.new_count;
                old_line = if h.old_count == 0 {
                    h.old_start + 1
                } else {
                    h.old_start
                };
                new_line = if h.new_count == 0 {
                    h.new_start + 1
                } else {
                    h.new_start
                };
                hunk = Some(h);
            }
        } else if line.starts_with("new file mode") {
            if let Some(c) = cur.as_mut() {
                c.status = DIFF_STATUS_ADDED.to_string();
                c.old_path.clear();
            }
        } else if line.starts_with("deleted file mode") {
            if let Some(c) = cur.as_mut() {
                c.status = DIFF_STATUS_DELETED.to_string();
                c.old_path.clear();
            }
        } else if let Some(rest) = line.strip_prefix("rename from ") {
            if let Some(c) = cur.as_mut() {
                c.status = DIFF_STATUS_RENAMED.to_string();
                c.old_path = unquote_git_path(rest);
            }
        } else if let Some(rest) = line.strip_prefix("rename to ") {
            if let Some(c) = cur.as_mut() {
                c.status = DIFF_STATUS_RENAMED.to_string();
                c.path = unquote_git_path(rest);
            }
        } else if let Some(rest) = line.strip_prefix("copy from ") {
            if let Some(c) = cur.as_mut() {
                c.status = DIFF_STATUS_ADDED.to_string();
                c.old_path = unquote_git_path(rest);
            }
        } else if let Some(rest) = line.strip_prefix("copy to ") {
            if let Some(c) = cur.as_mut() {
                c.path = unquote_git_path(rest);
            }
        } else if let Some(rest) = line.strip_prefix("--- ") {
            let p = strip_diff_prefix(rest);
            if !p.is_empty() {
                header_old = p.clone();
                if let Some(c) = cur.as_mut() {
                    if c.status == DIFF_STATUS_MODIFIED && c.old_path.is_empty() && c.path.is_empty() {
                        c.path = p;
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            let p = strip_diff_prefix(rest);
            if !p.is_empty() {
                header_new = p.clone();
                if let Some(c) = cur.as_mut() {
                    if c.status != DIFF_STATUS_RENAMED {
                        c.path = p;
                    }
                }
            }
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            is_binary = true;
        }

        if cur.is_some() {
            raw_buf.push_str(raw_line);
            raw_buf.push('\n');
        }
    }

    flush_file(
        &mut files,
        &mut cur,
        &mut hunk,
        &mut raw_buf,
        &mut old_left,
        &mut new_left,
        &mut combined,
        &mut header_old,
        &mut header_new,
        &mut is_binary,
    );
    files
}

/// Builds a standalone valid unified patch containing ONLY hunk `hunk_index`
/// of `file_diff`, suitable for `git apply --cached` (stage), `git apply --cached --reverse`
/// (unstage), or `git apply --reverse` (discard).
pub fn build_hunk_patch(file_diff: &GitFileDiff, hunk_index: usize) -> Option<String> {
    if hunk_index >= file_diff.hunks.len() {
        return None;
    }
    let mut header_lines = Vec::new();
    let mut hunk_blocks: Vec<Vec<&str>> = Vec::new();
    let mut in_hunk = false;

    for line in file_diff.raw_patch.split_terminator('\n') {
        if line.starts_with("@@ ") {
            in_hunk = true;
            hunk_blocks.push(vec![line]);
        } else if in_hunk {
            if let Some(last) = hunk_blocks.last_mut() {
                last.push(line);
            }
        } else {
            header_lines.push(line);
        }
    }

    let selected = hunk_blocks.get(hunk_index)?;
    let mut out = String::new();
    for h in header_lines {
        out.push_str(h);
        out.push('\n');
    }
    for l in selected {
        out.push_str(l);
        out.push('\n');
    }
    Some(out)
}

fn parse_hunk_header(line: &str) -> Option<GitDiffHunk> {
    let rest = line.strip_prefix("@@ ")?;
    let end = rest.find(" @@")?;
    let ranges: Vec<&str> = rest[..end].split_whitespace().collect();
    if ranges.len() != 2 || !ranges[0].starts_with('-') || !ranges[1].starts_with('+') {
        return None;
    }
    let (old_start, old_count) = parse_range(&ranges[0][1..])?;
    let (new_start, new_count) = parse_range(&ranges[1][1..])?;
    Some(GitDiffHunk {
        header: line.to_string(),
        old_start,
        old_count,
        new_start,
        new_count,
        lines: Vec::new(),
    })
}

fn parse_range(s: &str) -> Option<(i32, i32)> {
    let (a,b)=s.split_once(',').unwrap_or((s,"1"));
    let (start,count)=(a.parse::<i32>().ok()?,b.parse::<i32>().ok()?);
    if start < 0 || count < 0 || start.checked_add(count.max(1)).is_none() { return None; }
    Some((start,count))
}

fn parse_diff_git_header(s: &str) -> (String, String) {
    if s.starts_with('"') {
        if let Some((first, rest)) = split_quoted(s) {
            let rest = rest.strip_prefix(' ').unwrap_or(rest);
            let second = if rest.starts_with('"') {
                split_quoted(rest)
                    .map(|(q, _)| q)
                    .unwrap_or_else(|| rest.to_string())
            } else {
                rest.to_string()
            };
            return (trim_ab_prefix(&first), trim_ab_prefix(&second));
        }
    }
    if s.starts_with("a/") && s.len() >= 5 && (s.len() - 5).is_multiple_of(2) {
        let n = (s.len() - 5) / 2;
        if s.is_char_boundary(2 + n)
            && s.is_char_boundary(5 + n)
            && &s[2 + n..5 + n] == " b/"
            && s[2..2 + n] == s[5 + n..]
        {
            return (s[2..2 + n].to_string(), s[5 + n..].to_string());
        }
    }
    if let Some(idx) = s.rfind(" b/") {
        return (trim_ab_prefix(&s[..idx]), s[idx + 3..].to_string());
    }
    if let Some((a, b)) = s.split_once(' ') {
        return (trim_ab_prefix(a), trim_ab_prefix(b));
    }
    let clean = trim_ab_prefix(s);
    (clean.clone(), clean)
}

fn split_quoted(s: &str) -> Option<(String, &str)> {
    let bytes = s.as_bytes();
    if bytes.first() != Some(&b'"') {
        return None;
    }
    let mut i = 1;
    let mut out = String::new();
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'n' => out.push('\n'),
                b't' => out.push('\t'),
                b'\\' => out.push('\\'),
                b'"' => out.push('"'),
                other => out.push(other as char),
            }
            i += 2;
        } else if bytes[i] == b'"' {
            return Some((out, &s[i + 1..]));
        } else {
            let ch = s[i..].chars().next()?;
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    None
}

fn unquote_git_path(s: &str) -> String {
    let trimmed = s.trim();
    if trimmed.starts_with('"') {
        if let Some((q, _)) = split_quoted(trimmed) {
            return q;
        }
    }
    trimmed.to_string()
}

fn strip_diff_prefix(s: &str) -> String {
    let s = s.split('\t').next().unwrap_or(s).trim();
    if s == "/dev/null" {
        return String::new();
    }
    trim_ab_prefix(&unquote_git_path(s))
}

fn trim_ab_prefix(s: &str) -> String {
    s.strip_prefix("a/")
        .or_else(|| s.strip_prefix("b/"))
        .unwrap_or(s)
        .to_string()
}

pub fn language_for_path(p: &str) -> &'static str {
    let ext = Path::new(p)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("rs") => "rust",
        Some("go") => "go",
        Some("ts") | Some("tsx") => "typescript",
        Some("js") | Some("jsx") | Some("mjs") | Some("cjs") => "javascript",
        Some("py") => "python",
        Some("json") | Some("jsonc") => "json",
        Some("yaml") | Some("yml") => "yaml",
        Some("toml") => "toml",
        Some("md") | Some("markdown") => "markdown",
        Some("css") | Some("scss") => "css",
        Some("html") | Some("htm") => "html",
        Some("sql") => "sql",
        Some("sh") | Some("bash") | Some("zsh") => "shell",
        Some("c") | Some("h") => "c",
        Some("cpp") | Some("cc") | Some("hpp") => "cpp",
        Some("java") => "java",
        Some("kt") | Some("kts") => "kotlin",
        Some("swift") => "swift",
        _ => "plaintext",
    }
}

pub fn is_image_path(p: &str) -> bool {
    mime_for_image(p).is_some()
}

pub fn mime_for_image(p: &str) -> Option<&'static str> {
    let ext = Path::new(p)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase());
    match ext.as_deref() {
        Some("png") => Some("image/png"),
        Some("jpg") | Some("jpeg") => Some("image/jpeg"),
        Some("webp") => Some("image/webp"),
        Some("gif") => Some("image/gif"),
        Some("svg") => Some("image/svg+xml"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_multi_hunk_diff_and_extracts_single_hunk_patch() {
        let raw = "\
diff --git a/src/main.rs b/src/main.rs
index 1111111..2222222 100644
--- a/src/main.rs
+++ b/src/main.rs
@@ -1,3 +1,4 @@
 fn main() {
+    println!(\"hello\");
     run();
 }
@@ -10,3 +11,3 @@
 fn run() {
-    old();
+    new();
 }
";
        let files = parse_unified_diff(raw);
        assert_eq!(files.len(), 1);
        let f = &files[0];
        assert_eq!(f.path, "src/main.rs");
        assert_eq!(f.language, "rust");
        assert_eq!(f.hunks.len(), 2);
        assert_eq!(f.additions, 2);
        assert_eq!(f.deletions, 1);

        let hunk1 = build_hunk_patch(f, 1).unwrap();
        assert!(hunk1.contains("diff --git a/src/main.rs b/src/main.rs"));
        assert!(hunk1.contains("@@ -10,3 +11,3 @@"));
        assert!(!hunk1.contains("println!"));
    }
}
