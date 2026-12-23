//! Strict worktree-confined filesystem access (`listTree`, `searchFiles`,
//! `readFile`, `writeFile`, `createFile`) and `notify`-based File Watcher.

use crate::manager::{GitError, GitManager, GitResult};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use rover_protocol::{Worktree, EVENT_FS_CHANGED};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

pub const MAX_READ_FILE_BYTES: usize = 10 << 20; // 10 MiB
pub const MAX_WRITE_FILE_BYTES: usize = 16 << 20; // 16 MiB

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    #[serde(default)]
    pub size: u64,
    pub mod_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FsReadFileResult {
    pub worktree_id: String,
    pub path: String,
    pub content: String,
    pub encoding: String, // "utf-8" | "base64"
    pub size: u64,
    pub sha256: String,
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FsWriteFileResult {
    pub worktree_id: String,
    pub path: String,
    pub size: u64,
    pub bytes_written: u64,
    pub sha256: String,
    pub revision: String,
}

fn clean_rel_path(rel: &str) -> GitResult<PathBuf> {
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::from("."));
    }
    let p = Path::new(&trimmed);
    if p.is_absolute() {
        return Err(GitError::PermissionDenied("absolute paths are not allowed".into()));
    }
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(s) => {
                if s.eq_ignore_ascii_case(".git") {
                    return Err(GitError::PermissionDenied(
                        "access to .git internals is not allowed".into(),
                    ));
                }
                clean.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitError::PermissionDenied(format!(
                    "path traversal outside worktree rejected: {rel:?}"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        Ok(PathBuf::from("."))
    } else {
        Ok(clean)
    }
}

fn fs_roots(wt: &Worktree) -> GitResult<(PathBuf, Vec<PathBuf>)> {
    let root = std::fs::canonicalize(&wt.path)
        .map_err(|e| GitError::Fs(format!("worktree path unavailable: {e}")))?;
    let mut extra = Vec::new();
    for link in &wt.shared_links {
        if !link.source_path.is_empty() {
            if let Ok(real) = std::fs::canonicalize(&link.source_path) {
                extra.push(real);
            }
        }
    }
    Ok((root, extra))
}

fn within_any(target: &Path, root: &Path, extra: &[PathBuf]) -> bool {
    if target.starts_with(root) {
        return true;
    }
    extra.iter().any(|e| target.starts_with(e))
}

fn resolve_read(wt: &Worktree, rel: &str) -> GitResult<(PathBuf, PathBuf)> {
    let clean = clean_rel_path(rel)?;
    let (root, extra) = fs_roots(wt)?;
    let joined = if clean == Path::new(".") {
        root.clone()
    } else {
        root.join(&clean)
    };
    let real = std::fs::canonicalize(&joined).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            GitError::NotFound(format!("path not found: {}", clean.to_string_lossy()))
        } else {
            GitError::Fs(format!("resolve {}: {e}", clean.to_string_lossy()))
        }
    })?;
    if !within_any(&real, &root, &extra) {
        return Err(GitError::PermissionDenied(format!(
            "path {rel:?} resolves outside the worktree"
        )));
    }
    Ok((real, clean))
}

fn resolve_write(wt: &Worktree, rel: &str) -> GitResult<(PathBuf, PathBuf)> {
    let clean = clean_rel_path(rel)?;
    if clean == Path::new(".") {
        return Err(GitError::InvalidParams("path must name a file".into()));
    }
    let (root, extra) = fs_roots(wt)?;
    let full = root.join(&clean);
    if let Ok(meta) = std::fs::symlink_metadata(&full) {
        if meta.is_dir() {
            return Err(GitError::InvalidParams(format!(
                "path is a directory: {}",
                clean.to_string_lossy()
            )));
        }
        let real = std::fs::canonicalize(&full).map_err(|_| {
            GitError::PermissionDenied(format!("refusing to write through dangling symlink {rel:?}"))
        })?;
        if !within_any(&real, &root, &extra) {
            return Err(GitError::PermissionDenied(format!(
                "path {rel:?} resolves outside the worktree"
            )));
        }
        return Ok((real, clean));
    }

    let mut ancestor = full.parent().unwrap_or(&root);
    while std::fs::symlink_metadata(ancestor).is_err() {
        match ancestor.parent() {
            Some(p) => ancestor = p,
            None => break,
        }
    }
    let real_ancestor = std::fs::canonicalize(ancestor)
        .map_err(|e| GitError::Fs(format!("resolve ancestor: {e}")))?;
    if !within_any(&real_ancestor, &root, &extra) {
        return Err(GitError::PermissionDenied(format!(
            "path {rel:?} resolves outside the worktree"
        )));
    }
    Ok((full, clean))
}

impl GitManager {
    pub fn list_tree(&self, worktree_id: &str, rel_path: &str) -> GitResult<Vec<FileEntry>> {
        let wt = self.get_worktree(worktree_id)?;
        let (full, clean) = resolve_read(&wt, rel_path)?;
        if !full.is_dir() {
            return Err(GitError::InvalidParams(format!(
                "not a directory: {}",
                clean.to_string_lossy()
            )));
        }
        let mut entries = Vec::new();
        for dent in std::fs::read_dir(&full).map_err(|e| GitError::Fs(e.to_string()))? {
            let Ok(dent) = dent else { continue };
            let name = dent.file_name().to_string_lossy().into_owned();
            if name.eq_ignore_ascii_case(".git") {
                continue;
            }
            let rel_entry = if clean == Path::new(".") {
                name.clone()
            } else {
                format!("{}/{name}", clean.to_string_lossy().replace('\\', "/"))
            };
            let meta = std::fs::metadata(full.join(&name)).or_else(|_| dent.metadata());
            let Ok(meta) = meta else { continue };
            let mod_time = meta
                .modified()
                .ok()
                .map(|t| DateTime::<Utc>::from(t).to_rfc3339())
                .unwrap_or_default();
            entries.push(FileEntry {
                path: rel_entry,
                name,
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
                mod_time,
            });
        }
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
        });
        Ok(entries)
    }

    pub async fn search_files(
        &self,
        worktree_id: &str,
        query: &str,
        limit: usize,
    ) -> GitResult<Vec<String>> {
        let wt = self.get_worktree(worktree_id)?;
        let lim = if limit == 0 || limit > 200 { 50 } else { limit };
        let q = query.trim().to_ascii_lowercase();

        let candidates: Vec<String> = if wt.git_enabled() {
            let out = self
                .run_git(
                    Path::new(&wt.path),
                    &["ls-files", "--cached", "--others", "--exclude-standard"],
                    None,
                    &[],
                    Duration::from_secs(20),
                )
                .await
                .unwrap_or_default();
            out.lines()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        } else {
            walk_plain_files(Path::new(&wt.path), 5000)
        };

        let mut scored: Vec<(i32, String)> = Vec::new();
        for p in candidates {
            if q.is_empty() {
                scored.push((0, p));
            } else if let Some(score) = fuzzy_score(&q, &p.to_ascii_lowercase()) {
                scored.push((score, p));
            }
        }
        scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        scored.truncate(lim);
        Ok(scored.into_iter().map(|(_, p)| p).collect())
    }

    pub fn read_file(&self, worktree_id: &str, rel_path: &str) -> GitResult<FsReadFileResult> {
        if rel_path.trim().is_empty() {
            return Err(GitError::InvalidParams("path is required".into()));
        }
        let wt = self.get_worktree(worktree_id)?;
        let (full, clean) = resolve_read(&wt, rel_path)?;
        let meta = std::fs::metadata(&full).map_err(|e| GitError::Fs(e.to_string()))?;
        if !meta.is_file() {
            return Err(GitError::InvalidParams("not a regular file".into()));
        }
        if meta.len() as usize > MAX_READ_FILE_BYTES {
            return Err(GitError::Fs(format!(
                "file too large ({} > {})",
                meta.len(),
                MAX_READ_FILE_BYTES
            )));
        }
        let bytes = std::fs::read(&full).map_err(|e| GitError::Fs(e.to_string()))?;
        if bytes.len() > MAX_READ_FILE_BYTES {
            return Err(GitError::Fs("file exceeds 10 MiB limit".into()));
        }
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let (encoding, content) = if !bytes.contains(&0) {
            match String::from_utf8(bytes.clone()) {
                Ok(text) => ("utf-8".to_string(), text),
                Err(_) => ("base64".to_string(), STANDARD.encode(&bytes)),
            }
        } else {
            ("base64".to_string(), STANDARD.encode(&bytes))
        };
        Ok(FsReadFileResult {
            worktree_id: wt.id,
            path: clean.to_string_lossy().replace('\\', "/"),
            content,
            encoding,
            size: bytes.len() as u64,
            revision: sha256.clone(),
            sha256,
        })
    }

    pub fn write_file(
        &self,
        worktree_id: &str,
        rel_path: &str,
        content: &str,
        encoding: &str,
        create_only: bool,
    ) -> GitResult<FsWriteFileResult> {
        let wt = self.get_worktree(worktree_id)?;
        self.commit_file(&wt, rel_path, content, encoding, create_only, None)
    }

    pub fn write_checked(
        &self,
        worktree_id: &str,
        path: &str,
        content: &str,
        encoding: &str,
        revision: Option<&str>,
    ) -> GitResult<FsWriteFileResult> {
        let wt = self.get_worktree(worktree_id)?;
        self.commit_file(&wt, path, content, encoding, false, revision)
    }

    fn commit_file(
        &self,
        wt: &Worktree,
        rel_path: &str,
        content: &str,
        encoding: &str,
        create_only: bool,
        revision: Option<&str>,
    ) -> GitResult<FsWriteFileResult> {
        let (full, clean) = resolve_write(wt, rel_path)?;
        if create_only && full.exists() {
            return Err(GitError::Conflict(format!(
                "file already exists: {}",
                clean.to_string_lossy()
            )));
        }
        let bytes = if encoding == "base64" {
            STANDARD
                .decode(content)
                .map_err(|e| GitError::InvalidParams(format!("invalid base64: {e}")))?
        } else {
            content.as_bytes().to_vec()
        };
        if bytes.len() > MAX_WRITE_FILE_BYTES {
            return Err(GitError::InvalidParams("file exceeds 16 MiB limit".into()));
        }
        if let Some(parent) = full.parent() {
            if revision.is_some() && !parent.is_dir() {
                return Err(GitError::Conflict(
                    "file revision conflict: missing parent".into(),
                ));
            }
            std::fs::create_dir_all(parent).map_err(|e| GitError::Fs(e.to_string()))?;
        }
        let io_error = |e: std::io::Error| GitError::Fs(e.to_string());
        let parent = full
            .parent()
            .ok_or_else(|| GitError::Fs("cannot resolve parent directory for target file".into()))?;
        let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(io_error)?;
        temp.write_all(&bytes).map_err(io_error)?;
        temp.as_file().sync_all().map_err(io_error)?;
        // Stage outside the critical section. Serialize compare + publish across
        // worktrees, including links that refer to the same physical file.
        static COMMIT: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let guard = COMMIT
            .lock()
            .map_err(|_| GitError::Fs("file commit lock poisoned".into()))?;
        if resolve_write(wt, rel_path)?.0 != full {
            return Err(GitError::Conflict("file path changed".into()));
        }
        if create_only {
            temp.persist_noclobber(&full)
                .map_err(|e| GitError::Conflict(e.error.to_string()))?;
        } else {
            if let Some(expected) = revision {
                let current = self.read_file(&wt.id, rel_path).map_err(|_| {
                    GitError::Conflict("file revision conflict: missing or unreadable".into())
                })?;
                if expected != current.revision {
                    return Err(GitError::Conflict(
                        "file revision conflict: file changed".into(),
                    ));
                }
            }
            #[cfg(unix)]
            if let Ok(meta) = full.metadata() {
                use std::os::unix::fs::PermissionsExt;
                temp.as_file()
                    .set_permissions(std::fs::Permissions::from_mode(
                        meta.permissions().mode() & 0o777,
                    ))
                    .map_err(io_error)?;
            }
            temp.persist(&full).map_err(|e| io_error(e.error))?;
        }
        drop(guard);
        let sha256 = hex::encode(Sha256::digest(&bytes));
        let len = bytes.len() as u64;
        Ok(FsWriteFileResult {
            worktree_id: wt.id.clone(),
            path: clean.to_string_lossy().replace('\\', "/"),
            size: len,
            bytes_written: len,
            revision: sha256.clone(),
            sha256,
        })
    }

    /// Starts a debounced `notify` file watcher for `worktree_id`, emitting
    /// ephemeral `fs.changed` events onto `EventPublisher`.
    pub fn watch_worktree(&self, worktree_id: &str) -> GitResult<()> {
        let wt = self.get_worktree(worktree_id)?;
        let mut guard = self.watchers.lock().expect("watchers lock poisoned");
        if guard.contains_key(&wt.id) {
            return Ok(());
        }
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        guard.insert(wt.id.clone(), stop_tx);
        drop(guard);

        let root = PathBuf::from(&wt.path);
        let wid = wt.id.clone();
        let bus = self.bus.clone();
        tokio::spawn(async move {
            let (ev_tx, mut ev_rx) = tokio::sync::mpsc::channel::<Vec<String>>(32);
            let root_for_cb = root.clone();
            let mut watcher: RecommendedWatcher = match notify::recommended_watcher(
                move |res: notify::Result<Event>| {
                    if let Ok(ev) = res {
                        let paths: Vec<String> = ev
                            .paths
                            .iter()
                            .filter_map(|p| p.strip_prefix(&root_for_cb).ok())
                            .map(|p| p.to_string_lossy().replace('\\', "/"))
                            .filter(|p| !p.starts_with(".git/") && p != ".git")
                            .collect();
                        if !paths.is_empty() {
                            let _ = ev_tx.try_send(paths);
                        }
                    }
                },
            ) {
                Ok(w) => w,
                Err(_) => return,
            };
            if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
                return;
            }
            let mut pending: Vec<String> = Vec::new();
            let mut interval = tokio::time::interval(Duration::from_millis(600));
            loop {
                tokio::select! {
                    _ = stop_rx.changed() => {
                        if *stop_rx.borrow() { break; }
                    }
                    maybe_paths = ev_rx.recv() => {
                        match maybe_paths {
                            Some(ps) => {
                                for p in ps {
                                    if !pending.contains(&p) && pending.len() < 100 {
                                        pending.push(p);
                                    }
                                }
                            }
                            None => break,
                        }
                    }
                    _ = interval.tick() => {
                        if !pending.is_empty() {
                            let batch = std::mem::take(&mut pending);
                            if let Some(ref b) = bus {
                                b.publish_ephemeral(EVENT_FS_CHANGED, json!({
                                    "worktreeId": wid,
                                    "paths": batch,
                                }));
                            }
                        }
                    }
                }
            }
        });
        Ok(())
    }

    pub fn stop_watchers(&self) {
        let mut guard = self.watchers.lock().expect("watchers lock poisoned");
        for (_, tx) in guard.drain() {
            let _ = tx.send(true);
        }
    }
}

fn walk_plain_files(root: &Path, cap: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for dent in rd.flatten() {
            let name = dent.file_name().to_string_lossy().into_owned();
            if name == ".git" || name == "node_modules" || name == "target" {
                continue;
            }
            let p = dent.path();
            if p.is_dir() {
                stack.push(p);
            } else if let Ok(rel) = p.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= cap {
                    return out;
                }
            }
        }
    }
    out
}

fn fuzzy_score(needle: &str, haystack: &str) -> Option<i32> {
    if haystack == needle {
        return Some(1000);
    }
    if haystack.ends_with(&format!("/{needle}")) {
        return Some(800);
    }
    if let Some(idx) = haystack.find(needle) {
        return Some(500 - (idx as i32).min(400));
    }
    let mut h_chars = haystack.chars();
    let mut matched = 0i32;
    for nc in needle.chars() {
        let mut found = false;
        for hc in h_chars.by_ref() {
            if hc == nc {
                matched += 10;
                found = true;
                break;
            }
        }
        if !found {
            return None;
        }
    }
    Some(matched)
}
