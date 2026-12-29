//! Read-only, literal content search. Never pass a user pattern to Git or a shell.
//! The continuation carries offsets and a change detector, never a caller path.

use super::{fs_roots, GitError, GitManager, GitResult};
use regex::{Regex, RegexBuilder};
use rover_protocol::Worktree;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::Read,
    path::Path,
    time::{Duration, Instant},
};

const FILE_LIMIT: usize = 2 << 20;
const PAGE_BYTES: usize = 32 << 20;
const PAGE_FILES: usize = 2_000;
const MAX_TIME: Duration = Duration::from_millis(750);
static SEARCH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TextQuery {
    pub worktree_id: String,
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextPage {
    pub matches: Vec<SearchHit>,
    pub skipped: usize,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: usize,
    pub before: String,
    pub matched: String,
    pub after: String,
}

fn bad_cursor() -> GitError {
    GitError::InvalidParams("Search results changed. Restart your search.".into())
}

impl TextQuery {
    fn validate(&self) -> GitResult<()> {
        if self.worktree_id.is_empty()
            || self.query.trim().is_empty()
            || self.query.len() > 256
            || self.query.contains(['\0', '\n', '\r'])
            || !matches!(self.limit, None | Some(1..=100))
            || self.cursor.as_ref().is_some_and(|s| s.len() > 180)
        {
            return Err(GitError::InvalidParams(
                "Enter a single line of 1–256 bytes and request 1–100 results".into(),
            ));
        }
        Ok(())
    }

    fn matcher(&self) -> GitResult<Regex> {
        RegexBuilder::new(&regex::escape(&self.query))
            .case_insensitive(!self.case_sensitive)
            .build()
            .map_err(|_| GitError::InvalidParams("Invalid search text".into()))
    }

    fn revision(&self, files: &[String]) -> String {
        let mut hash = Sha256::new();
        for field in [
            self.worktree_id.as_bytes(),
            self.query.as_bytes(),
            &[self.case_sensitive as u8],
        ] {
            hash.update(field);
            hash.update([0]);
        }
        for file in files {
            hash.update(file);
            hash.update([0]);
        }
        hex::encode(hash.finalize())
    }

    fn offset<'a>(&'a self, revision: &str, count: usize) -> GitResult<(usize, usize, &'a str)> {
        let Some(cursor) = &self.cursor else {
            return Ok((0, 0, ""));
        };
        let mut parts = cursor.split(':');
        let (Some(rev), Some(index), Some(line), Some(version), None) = (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
        ) else {
            return Err(bad_cursor());
        };
        let index = index.parse::<usize>().map_err(|_| bad_cursor())?;
        let line = line.parse::<usize>().map_err(|_| bad_cursor())?;
        if rev != revision
            || index >= count
            || line > FILE_LIMIT
            || (line == 0 && !version.is_empty())
            || (line > 0 && version.len() != 64)
        {
            return Err(bad_cursor());
        }
        Ok((index, line, version))
    }
}

fn ordinary_file(file: &File) -> Option<usize> {
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > FILE_LIMIT as u64 {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 {
            return None;
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the handle throughout the call; info is writable.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
        {
            return None;
        }
    }
    Some(metadata.len() as usize)
}

fn snippet(path: &str, line: usize, hit: regex::Match<'_>, text: &str) -> SearchHit {
    let prefix = &text[..hit.start()];
    let suffix = &text[hit.end()..];
    let before = match prefix.char_indices().rev().nth(79) {
        Some((start, _)) if start > 0 => format!("…{}", &prefix[start..]),
        _ => prefix.to_owned(),
    };
    let after = match suffix.char_indices().nth(120) {
        Some((end, _)) => format!("{}…", &suffix[..end]),
        _ => suffix.to_owned(),
    };
    SearchHit {
        path: path.to_owned(),
        line,
        before,
        after,
        matched: hit.as_str().to_owned(),
    }
}

fn scan(
    wt: &Worktree,
    files: &[String],
    query: &TextQuery,
    truncated: bool,
) -> GitResult<TextPage> {
    let (root, _) = fs_roots(wt)?;
    let shared: Vec<_> = wt
        .shared_links
        .iter()
        .map(|l| l.relative_path.to_ascii_lowercase())
        .collect();
    let matcher = query.matcher()?;
    let revision = query.revision(files);
    let (start, mut skip, version) = query.offset(&revision, files.len())?;
    let limit = query.limit.unwrap_or(50);
    let mut result = TextPage {
        matches: Vec::new(),
        skipped: 0,
        truncated,
        next_cursor: None,
    };
    let now = Instant::now();
    let mut remaining = PAGE_BYTES;
    let mut buffer = Vec::new();
    for (i, path) in files.iter().enumerate().skip(start) {
        if i > start
            && (i - start >= PAGE_FILES || now.elapsed() >= MAX_TIME || remaining < FILE_LIMIT + 1)
        {
            result.next_cursor = Some(format!("{revision}:{i}:0:"));
            break;
        }
        if path.len() > 4096
            || crate::delivery::excluded(path, &shared)
            || !read_text(&root, path, &mut buffer, &mut remaining)
        {
            if skip > 0 {
                return Err(bad_cursor());
            }
            result.skipped += 1;
            continue;
        }
        if skip > 0 && version != hex::encode(Sha256::digest(&buffer)) {
            return Err(bad_cursor());
        }
        let Ok(text) = std::str::from_utf8(&buffer) else {
            result.skipped += 1;
            continue;
        };
        // One hit per matching line. Capture the original case, preserving
        // character boundaries in the two bounded, display-only excerpts.
        for (line, content) in text.lines().enumerate().skip(skip) {
            if let Some(hit) = matcher.find(content) {
                if result.matches.len() >= limit {
                    let v = if line > 0 {
                        hex::encode(Sha256::digest(&buffer))
                    } else {
                        String::new()
                    };
                    result.next_cursor = Some(format!("{revision}:{i}:{line}:{v}"));
                    return Ok(result);
                }
                result.matches.push(snippet(path, line + 1, hit, content));
            }
        }
        skip = 0;
    }
    Ok(result)
}

fn read_text(root: &Path, path: &str, buffer: &mut Vec<u8>, remaining: &mut usize) -> bool {
    let Ok(file) = crate::confined::open(root, path) else {
        return false;
    };
    let Some(len) = ordinary_file(&file) else {
        return false;
    };
    buffer.clear();
    let status = file.take((len + 1) as u64).read_to_end(buffer);
    *remaining = remaining.saturating_sub(buffer.len());
    status.is_ok() && buffer.len() == len && !buffer.contains(&0)
}

impl GitManager {
    pub async fn search_text(&self, query: TextQuery) -> GitResult<TextPage> {
        query.validate()?;
        // Keep the permit until the blocking task exits, even on disconnect.
        let permit = SEARCH_SLOTS
            .try_acquire()
            .map_err(|_| GitError::Fs("Search busy".into()))?;
        let wt = self.get_worktree(&query.worktree_id)?;
        if wt.status != "ready" {
            return Err(GitError::InvalidParams("Workspace is not ready".into()));
        }
        let (files, truncated) = self.search_candidates(&wt).await?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            scan(&wt, &files, &query, truncated)
        })
        .await
        .map_err(|_| GitError::Fs("Search interrupted".into()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn query() -> TextQuery {
        TextQuery {
            worktree_id: "test".into(),
            query: "A.[字]".into(),
            case_sensitive: false,
            limit: Some(1),
            cursor: None,
        }
    }

    #[test]
    fn only_the_same_search_and_unmodified_file_can_continue() {
        let dir = tempfile::tempdir().unwrap();
        let wt = Worktree {
            path: dir.path().canonicalize().unwrap().to_str().unwrap().into(),
            ..Default::default()
        };
        let path = dir.path().join("工作.txt");
        let original = format!(
            "a 字\r\n{}a.[字]{}\r\nA.[字]\n",
            "前".repeat(200),
            "后".repeat(300)
        );
        std::fs::write(&path, &original).unwrap();
        let files = vec!["工作.txt".into()];
        let mut q = query();
        let first = scan(&wt, &files, &q, false).unwrap();
        let hit = &first.matches[0];
        assert_eq!(hit.line, 2);
        assert_eq!(hit.before.chars().count(), 81);
        assert_eq!(hit.after.chars().count(), 121);
        assert_eq!(hit.matched, "a.[字]");
        q.cursor = first.next_cursor;
        let next = scan(&wt, &files, &q, false).unwrap();
        assert_eq!(next.matches[0].line, 3);
        assert!(next.next_cursor.is_none());
        assert!(scan(&wt, &[], &q, false).is_err());
        q.case_sensitive = true;
        assert!(scan(&wt, &files, &q, false).is_err());
        q.case_sensitive = false;
        std::fs::write(&path, format!("\n{original}")).unwrap();
        assert!(scan(&wt, &files, &q, false).is_err());
    }

    #[test]
    fn bounded_pages_do_not_mistake_skipped_paths_for_end_of_results() {
        let dir = tempfile::tempdir().unwrap();
        let wt = Worktree {
            path: dir.path().canonicalize().unwrap().to_str().unwrap().into(),
            ..Default::default()
        };
        std::fs::write(dir.path().join("last"), "A.[字]").unwrap();
        let mut paths: Vec<_> = (0..PAGE_FILES).map(|i| format!(".env.{i}")).collect();
        paths.push("last".to_owned());
        let mut q = query();
        let first = scan(&wt, &paths, &q, true).unwrap();
        assert!(first.matches.is_empty() && first.truncated);
        assert!(first.skipped <= PAGE_FILES);
        q.cursor = first.next_cursor;
        assert!(q.cursor.is_some());
        let next = scan(&wt, &paths, &q, true).unwrap();
        assert_eq!(next.matches[0].path, "last");
        assert!(next.next_cursor.is_none());
        assert!(next.truncated);
    }
}
