//! Strict worktree-confined filesystem access (`listTree`, `searchFiles`,
//! `readFile`, `writeFile`, `createFile`) and `notify`-based File Watcher.

mod search;
pub use search::{SearchHit, TextPage, TextQuery};

use crate::manager::{GitError, GitManager, GitResult};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::{DateTime, Utc};
use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use rover_protocol::{Worktree, EVENT_FS_CHANGED};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const MAX_READ_FILE_BYTES: usize = 10 << 20; // 10 MiB
pub const MAX_WRITE_FILE_BYTES: usize = 16 << 20; // 16 MiB
const LS_FILES_CACHE_TTL: Duration = Duration::from_secs(8);
const WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(350);
const MAX_WATCHED_DIRS: usize = 2048;

const IGNORED_WATCH_DIRS: &[&str] = &[
    ".git",
    "target",
    "node_modules",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".venv",
    "venv",
    "__pycache__",
    ".cache",
    ".turbo",
    ".parcel-cache",
    ".pytest_cache",
    ".mypy_cache",
];

fn is_ignored_dir_name(name: &str) -> bool {
    name.eq_ignore_ascii_case(".git") || IGNORED_WATCH_DIRS.contains(&name)
}

/// Returns `true` if `rel_or_path` contains any ignored build, dependency, cache, or VCS directory segment.
pub fn is_ignored_watch_path(rel_or_path: &Path) -> bool {
    rel_or_path.components().any(|comp| match comp {
        Component::Normal(seg) => seg.to_str().is_some_and(is_ignored_dir_name),
        _ => false,
    })
}

fn is_relevant_watch_event(kind: &EventKind) -> bool {
    matches!(
        kind,
        EventKind::Create(_)
            | EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Name(_) | ModifyKind::Any)
            | EventKind::Remove(_)
    )
}

pub(crate) struct WatchHandle {
    stop_tx: tokio::sync::watch::Sender<bool>,
}

impl WatchHandle {
    pub(crate) fn new(stop_tx: tokio::sync::watch::Sender<bool>) -> Self {
        Self { stop_tx }
    }

    pub(crate) fn stop(&self) {
        let _ = self.stop_tx.send(true);
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.stop_tx.is_closed()
    }
}

impl Drop for WatchHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

struct WatchBatch {
    rel_paths: Vec<String>,
    maybe_new_dirs: Vec<PathBuf>,
    removed_paths: Vec<PathBuf>,
}

pub(crate) type LsFilesCacheEntry = (Instant, Arc<Vec<String>>, usize);
pub(crate) type LsFilesCache = Arc<Mutex<HashMap<String, LsFilesCacheEntry>>>;

fn invalidate_ls_files_cache_map(
    cache: &Mutex<HashMap<String, LsFilesCacheEntry>>,
    worktree_id: &str,
) {
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(worktree_id);
}

fn watch_non_ignored_tree(
    watcher: &mut RecommendedWatcher,
    start_dir: &Path,
    root: &Path,
    watched_dirs: &mut HashSet<PathBuf>,
) {
    let mut stack = vec![start_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if watched_dirs.len() >= MAX_WATCHED_DIRS {
            break;
        }
        if let Ok(rel) = dir.strip_prefix(root) {
            if !rel.as_os_str().is_empty() && is_ignored_watch_path(rel) {
                continue;
            }
        } else if dir != root {
            continue;
        }
        if dir != root {
            let Ok(meta) = std::fs::symlink_metadata(&dir) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_dir() {
                continue;
            }
        }
        if watched_dirs.insert(dir.clone())
            && watcher.watch(&dir, RecursiveMode::NonRecursive).is_err()
        {
            watched_dirs.remove(&dir);
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for dent in entries.flatten() {
            if watched_dirs.len() >= MAX_WATCHED_DIRS {
                break;
            }
            let Ok(ft) = dent.file_type() else {
                continue;
            };
            if ft.is_symlink() || !ft.is_dir() {
                continue;
            }
            if dent.file_name().to_str().is_some_and(is_ignored_dir_name) {
                continue;
            }
            let child = dent.path();
            if !watched_dirs.contains(&child) {
                stack.push(child);
            }
        }
    }
}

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
    let trimmed = rel.replace('\\', "/");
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
    let path = Path::new(&wt.path);
    crate::shared::plain_directory(path).map_err(|_| GitError::PermissionDenied("worktree root changed".into()))?;
    let root = path.canonicalize().map_err(|e| GitError::Fs(format!("worktree path unavailable: {e}")))?;
    #[cfg(unix)]
    if root != path {
        return Err(GitError::PermissionDenied("worktree root changed".into()));
    }
    let mut extra = Vec::new();
    for link in &wt.shared_links {
        // The registered source was a real directory at installation. If it
        // has since become a link it cannot grant access to its new target.
        let source = Path::new(&link.source_path);
        if crate::confined::literal(&link.relative_path)
            && root.join(&link.relative_path) == Path::new(&link.link_path)
            && source.ends_with(&link.relative_path)
            && crate::shared::plain_directory(source).is_ok()
            && source.canonicalize().is_ok_and(|real|real == source)
        {
            extra.push(source.to_path_buf());
        }
    }
    Ok((root, extra))
}

fn contains_target(root: &Path, target: &Path) -> bool {
    target.strip_prefix(root).is_ok_and(|rel| {
        rel.as_os_str().is_empty() || rel.to_str().is_some_and(crate::confined::literal)
    })
}

fn within_any(target: &Path, root: &Path, extra: &[PathBuf]) -> bool {
    contains_target(root,target) || extra.iter().any(|e|contains_target(e,target))
}

fn bound_file(wt:&Worktree, full:&Path) -> GitResult<(PathBuf,String)> {
    let (root,extra)=fs_roots(wt)?;
    for base in std::iter::once(root).chain(extra) {
        if let Ok(tail)=full.strip_prefix(&base) {
            if let Some(rel)=tail.to_str().filter(|s|crate::confined::literal(s)) {
                return Ok((base,rel.to_owned()));
            }
        }
    }
    Err(GitError::PermissionDenied("invalid or changed file location".into()))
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
        if !meta.is_file() && !meta.is_symlink() {
            return Err(GitError::InvalidParams(format!(
                "path is not an ordinary file: {}",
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
    let tail = full.strip_prefix(ancestor)
        .map_err(|_|GitError::PermissionDenied("invalid file location".into()))?;
    Ok((real_ancestor.join(tail), clean))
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
            let meta = if dent.file_type().is_ok_and(|t|t.is_symlink()) {
                let Ok((real,_))=resolve_read(&wt,&rel_entry) else {continue};
                std::fs::symlink_metadata(real)
            } else { dent.metadata() };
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

    pub fn invalidate_ls_files_cache(&self, worktree_id: &str) {
        invalidate_ls_files_cache_map(&self.ls_files_cache, worktree_id);
    }

    async fn search_candidates(&self, wt: &Worktree) -> GitResult<(Arc<Vec<String>>, bool)> {
        fs_roots(wt)?;
        let candidates = if wt.git_enabled() {
            let cached = {
                let guard = self
                    .ls_files_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.get(&wt.id).and_then(|(ts, files, _)| {
                    if ts.elapsed() < LS_FILES_CACHE_TTL {
                        Some(files.clone())
                    } else {
                        None
                    }
                })
            };
            if let Some(files) = cached {
                files
            } else {
                // NUL delimiters keep UTF-8 names literal, including spaces.
                let output = self.run_git(
                    Path::new(&wt.path),
                    &["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                    None, &[], Duration::from_secs(20)
                ).await?;
                let size = output.len();
                let files = tokio::task::spawn_blocking(move || {
                    let mut files=Vec::new();
                    for path in output.split_terminator('\0') {
                        if !crate::confined::literal(path) || path.contains('\\') || files.last().is_some_and(|s:&String|s==path) {
                            continue;
                        }
                        if files.len()>=500_000 {
                            return Err(GitError::Fs("Too many entries for file search. Browse a directory instead.".into()));
                        }
                        files.push(path.to_owned());
                    }
                    files.sort_unstable();
                    files.dedup();
                    Ok(Arc::new(files))
                }).await.map_err(|_|GitError::Fs("file search unavailable".into()))??;
                // Never clone the entire repository per keystroke. Expire
                // inactive worktrees and keep the combined memory bounded.
                const CACHE_BYTES:usize=32*1024*1024;
                let cost=size+files.len()*std::mem::size_of::<String>();
                let mut guard = self.ls_files_cache.lock().unwrap_or_else(|e|e.into_inner());
                guard.retain(|_,(ts,_,_)|ts.elapsed()<LS_FILES_CACHE_TTL);
                if cost<=CACHE_BYTES {
                    while guard.len()>=64 || guard.values().map(|v|v.2).sum::<usize>()+cost>CACHE_BYTES {
                        let Some(first)=guard.iter().min_by_key(|(_,v)|v.0).map(|(k,_)|k.clone()) else {break};
                        guard.remove(&first);
                    }
                    guard.insert(wt.id.clone(),(Instant::now(),Arc::clone(&files),cost));
                }
                files
            }
        } else {
            let path=wt.path.clone();
            return tokio::task::spawn_blocking(move||walk_plain_files(Path::new(&path),5000))
                .await.map_err(|_|GitError::Fs("file search unavailable".into()));
        };
        Ok((candidates, false))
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

        let (candidates, _) = self.search_candidates(&wt).await?;
        tokio::task::spawn_blocking(move || {
            let mut scored = Vec::new();
            for path in candidates.iter(){
                let score = if q.is_empty(){Some(0)}else{fuzzy_score(&q,&path.to_ascii_lowercase())};
                if let Some(score)=score {scored.push((std::cmp::Reverse(score),path))}
            }
            if scored.len()>lim {
                scored.select_nth_unstable(lim);
                scored.truncate(lim);
            }
            scored.sort_unstable();
            scored.into_iter().filter_map(|(_,p)|{
                let (file,_)=resolve_read(&wt,p).ok()?;
                file.symlink_metadata().ok()?.is_file().then(||p.clone())
            }).collect()
        }).await.map_err(|_|GitError::Fs("file search unavailable".into()))
    }

    pub fn read_file(&self, worktree_id: &str, rel_path: &str) -> GitResult<FsReadFileResult> {
        if rel_path.trim().is_empty() {
            return Err(GitError::InvalidParams("path is required".into()));
        }
        let wt = self.get_worktree(worktree_id)?;
        let (full, clean) = resolve_read(&wt, rel_path)?;
        let (root,relative)=bound_file(&wt,&full)?;
        let bytes=crate::confined::read(&root,&relative,MAX_READ_FILE_BYTES).map_err(|e|
            if e.kind()==std::io::ErrorKind::InvalidData {
                GitError::Fs("file exceeds 10 MiB limit".into())
            } else {
                GitError::Fs(format!("ordinary file unavailable: {e}"))
            }
        )?;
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
        let _activity=self.try_checkout_activity(&wt.path,"save file")?;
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
        let (root,relative)=bound_file(wt,&full)?;
        crate::save_regular_file(&root,&relative,&bytes,create_only,revision)?;
        self.invalidate_ls_files_cache(&wt.id);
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

    /// Starts an event-driven debounced `notify` file watcher for `worktree_id`,
    /// ignoring heavy build/dependency directories and emitting ephemeral
    /// `fs.changed` events onto `EventPublisher`.
    pub fn watch_worktree(&self, worktree_id: &str) -> GitResult<()> {
        let wt = self.get_worktree(worktree_id)?;
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return Ok(());
        };
        let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(&wt.id).is_some_and(|h| !h.is_closed()) {
            return Ok(());
        }
        let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
        guard.insert(wt.id.clone(), WatchHandle::new(stop_tx));
        drop(guard);

        let root = std::fs::canonicalize(&wt.path).unwrap_or_else(|_| PathBuf::from(&wt.path));
        let wid = wt.id.clone();
        let bus = self.bus.clone();
        let ls_files_cache = Arc::clone(&self.ls_files_cache);

        rt.spawn(async move {
            let (ev_tx, mut ev_rx) = tokio::sync::mpsc::channel::<WatchBatch>(64);
            let root_for_init = root.clone();
            let init = tokio::task::spawn_blocking(move || {
                let root_for_cb = root_for_init.clone();
                let mut watcher: RecommendedWatcher = notify::recommended_watcher(
                    move |res: notify::Result<Event>| {
                        let Ok(ev) = res else {
                            return;
                        };
                        if !is_relevant_watch_event(&ev.kind) {
                            return;
                        }
                        let check_new_dir = matches!(
                            ev.kind,
                            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
                        );
                        let is_remove = matches!(ev.kind, EventKind::Remove(_));
                        let mut rel_paths = Vec::new();
                        let mut maybe_new_dirs = Vec::new();
                        let mut removed_paths = Vec::new();

                        for p in &ev.paths {
                            let Ok(rel) = p.strip_prefix(&root_for_cb) else {
                                continue;
                            };
                            if rel.as_os_str().is_empty() || is_ignored_watch_path(rel) {
                                continue;
                            }
                            if check_new_dir
                                && std::fs::symlink_metadata(p)
                                    .is_ok_and(|m| !m.file_type().is_symlink() && m.is_dir())
                            {
                                maybe_new_dirs.push(p.clone());
                            }
                            if is_remove {
                                removed_paths.push(p.clone());
                            }
                            rel_paths.push(rel.to_string_lossy().replace('\\', "/"));
                        }

                        if !rel_paths.is_empty()
                            || !maybe_new_dirs.is_empty()
                            || !removed_paths.is_empty()
                        {
                            let _ = ev_tx.try_send(WatchBatch {
                                rel_paths,
                                maybe_new_dirs,
                                removed_paths,
                            });
                        }
                    },
                )
                .ok()?;

                let mut watched_dirs = HashSet::new();
                watch_non_ignored_tree(&mut watcher, &root_for_init, &root_for_init, &mut watched_dirs);
                if watched_dirs.is_empty() {
                    return None;
                }
                Some((watcher, watched_dirs))
            })
            .await
            .ok()
            .flatten();

            let Some((mut watcher, mut watched_dirs)) = init else {
                return;
            };
            if *stop_rx.borrow() {
                return;
            }

            let debounce = tokio::time::sleep(Duration::ZERO);
            tokio::pin!(debounce);
            let mut debounce_active = false;
            let mut pending: Vec<String> = Vec::new();

            loop {
                tokio::select! {
                    changed = stop_rx.changed() => {
                        if changed.is_err() || *stop_rx.borrow() {
                            break;
                        }
                    }
                    maybe_batch = ev_rx.recv() => {
                        match maybe_batch {
                            Some(batch) => {
                                for dir in batch.maybe_new_dirs {
                                    watch_non_ignored_tree(&mut watcher, &dir, &root, &mut watched_dirs);
                                }
                                for removed in batch.removed_paths {
                                    watched_dirs.retain(|d| !d.starts_with(&removed));
                                }
                                for p in batch.rel_paths {
                                    if !pending.contains(&p) && pending.len() < 100 {
                                        pending.push(p);
                                    }
                                }
                                if !pending.is_empty() && !debounce_active {
                                    debounce
                                        .as_mut()
                                        .reset(tokio::time::Instant::now() + WATCH_DEBOUNCE_WINDOW);
                                    debounce_active = true;
                                }
                            }
                            None => break,
                        }
                    }
                    _ = &mut debounce, if debounce_active => {
                        debounce_active = false;
                        if !pending.is_empty() {
                            let batch = std::mem::take(&mut pending);
                            invalidate_ls_files_cache_map(&ls_files_cache, &wid);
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

    pub(crate) fn has_watcher(&self, worktree_id: &str) -> bool {
        let guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(worktree_id).is_some_and(|h| !h.is_closed())
    }

    /// Stops and removes the file watcher (and cached file index) for a single worktree.
    pub fn stop_watcher(&self, worktree_id: &str) {
        let handle = {
            let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(worktree_id)
        };
        if let Some(h) = handle {
            h.stop();
        }
        self.invalidate_ls_files_cache(worktree_id);
    }

    pub fn stop_watchers(&self) {
        let handles: Vec<WatchHandle> = {
            let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, h)| h).collect()
        };
        for h in handles {
            h.stop();
        }
    }
}

fn walk_plain_files(root: &Path, cap: usize) -> (Arc<Vec<String>>, bool) {
    let mut out = Vec::new();
    if cap == 0 {
        return (Arc::new(out), true);
    }
    let Ok(canonical_root) = std::fs::canonicalize(root) else {
        return (Arc::new(out), true);
    };
    let mut stack = vec![canonical_root.clone()];
    let mut budget = cap.saturating_mul(8);
    let mut truncated = false;
    'walk: while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for dent in rd.flatten() {
            if budget == 0 { truncated = true; break 'walk; }
            budget -= 1;
            let name = dent.file_name().to_string_lossy().into_owned();
            if name == ".git" || name == "node_modules" || name == "target" {
                continue;
            }
            let Ok(ft) = dent.file_type() else { continue };
            let p = dent.path();
            if ft.is_symlink() {
                // Never traverse symlinked directories (prevents symlink loops and
                // host filesystem traversal). For file symlinks, only include if the
                // canonical target stays strictly inside the worktree root and outside `.git`.
                let Ok(real) = std::fs::canonicalize(&p) else { continue };
                if !real.starts_with(&canonical_root) || !real.is_file() {
                    continue;
                }
                let enters_git = real.strip_prefix(&canonical_root).ok().is_some_and(|r| {
                    r.components()
                        .any(|c| matches!(c, Component::Normal(s) if s.eq_ignore_ascii_case(".git")))
                });
                if enters_git {
                    continue;
                }
                let Ok(rel) = p.strip_prefix(&canonical_root) else {
                    continue;
                };
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= cap {
                    truncated = true;
                    break 'walk;
                }
                continue;
            }
            if ft.is_dir() {
                stack.push(p);
            } else if ft.is_file() {
                let Ok(rel) = p.strip_prefix(&canonical_root) else {
                    continue;
                };
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= cap {
                    truncated = true;
                    break 'walk;
                }
            }
        }
    }
    out.sort_unstable();
    (Arc::new(out), truncated)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn walk_plain_files_skips_symlinks_pointing_outside_worktree() {
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("host_secret.txt");
        std::fs::write(&outside_file, "secret").unwrap();

        let worktree = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(worktree.path().join("src")).unwrap();
        std::fs::write(worktree.path().join("src/main.rs"), "fn main() {}").unwrap();
        std::os::unix::fs::symlink(outside.path(), worktree.path().join("ext_dir")).unwrap();
        std::os::unix::fs::symlink(&outside_file, worktree.path().join("ext_file.txt")).unwrap();
        std::os::unix::fs::symlink(worktree.path(), worktree.path().join("self_loop")).unwrap();

        let (files, _) = walk_plain_files(worktree.path(), 100);
        assert!(files.contains(&"src/main.rs".to_string()));
        assert!(
            !files
                .iter()
                .any(|f| f.contains("host_secret") || f.contains("ext_dir") || f.contains("ext_file")),
            "walk_plain_files leaked external symlink entries: {files:?}"
        );
    }

    #[test]
    fn is_ignored_watch_path_filters_heavy_dirs_and_allows_source_files() {
        for ignored in [
            ".git",
            ".git/HEAD",
            "target/debug/proverd",
            "crates/foo/target/release/lib.rlib",
            "node_modules/react/index.js",
            "apps/web/node_modules/vite/bin/vite.js",
            "dist/bundle.js",
            "build/output.o",
            ".next/cache/webpack",
            ".nuxt/types.d.ts",
            ".venv/lib/python3.11/site.py",
            "venv/bin/python",
            "pkg/__pycache__/mod.cpython-311.pyc",
            ".cache/turbo.json",
            ".turbo/runs/123",
            ".parcel-cache/abc",
            ".pytest_cache/v/cache",
            ".mypy_cache/3.11/mod.meta.json",
        ] {
            assert!(
                is_ignored_watch_path(Path::new(ignored)),
                "expected {ignored:?} to be ignored"
            );
        }

        for allowed in [
            "src/main.rs",
            "crates/rover-git/src/fs.rs",
            "apps/web/src/App.tsx",
            "src/target_utils.rs",
            "docs/build_guide.md",
            "README.md",
        ] {
            assert!(
                !is_ignored_watch_path(Path::new(allowed)),
                "expected {allowed:?} to be allowed"
            );
        }
    }

    #[test]
    fn relevant_watch_event_drops_access_and_metadata_only_events() {
        use notify::event::{AccessKind, CreateKind, DataChange, MetadataKind, RemoveKind, RenameMode};

        assert!(is_relevant_watch_event(&EventKind::Create(CreateKind::File)));
        assert!(is_relevant_watch_event(&EventKind::Create(CreateKind::Folder)));
        assert!(is_relevant_watch_event(&EventKind::Modify(ModifyKind::Data(DataChange::Content))));
        assert!(is_relevant_watch_event(&EventKind::Modify(ModifyKind::Name(RenameMode::Any))));
        assert!(is_relevant_watch_event(&EventKind::Modify(ModifyKind::Any)));
        assert!(is_relevant_watch_event(&EventKind::Remove(RemoveKind::File)));

        assert!(!is_relevant_watch_event(&EventKind::Access(AccessKind::Read)));
        assert!(!is_relevant_watch_event(&EventKind::Modify(ModifyKind::Metadata(
            MetadataKind::Any
        ))));
        assert!(!is_relevant_watch_event(&EventKind::Modify(ModifyKind::Other)));
        assert!(!is_relevant_watch_event(&EventKind::Other));
    }

    #[tokio::test]
    async fn search_files_caches_ls_files_and_invalidates_cleanly() {
        use crate::DaemonConfig;
        use rover_platform::Product;
        use rover_store::Store;
        use std::process::Command as StdCommand;

        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(repo_dir.join("src")).unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@prismrover.local"],
            vec!["config", "user.name", "Test"],
        ] {
            assert!(StdCommand::new("git")
                .args(&args)
                .current_dir(&repo_dir)
                .status()
                .unwrap()
                .success());
        }
        std::fs::write(repo_dir.join("src/alpha.rs"), "pub fn a() {}\n").unwrap();
        assert!(StdCommand::new("git")
            .args(["add", "."])
            .current_dir(&repo_dir)
            .status()
            .unwrap()
            .success());
        assert!(StdCommand::new("git")
            .args(["commit", "-m", "init"])
            .current_dir(&repo_dir)
            .status()
            .unwrap()
            .success());

        let store = Arc::new(Store::open(":memory:").unwrap());
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
        let mgr = GitManager::new(store, cfg, Product::embedded_prism_rover(), None);
        let repo = mgr
            .open_workspace(repo_dir.to_str().unwrap(), "repo", "git")
            .await
            .unwrap();
        let wt = mgr.list_worktrees(&repo.id).unwrap().pop().unwrap();

        let first = mgr.search_files(&wt.id, "alpha", 10).await.unwrap();
        assert_eq!(first, vec!["src/alpha.rs"]);

        // Create a file directly on disk (bypassing write_file); within 8s TTL cache serves cached view.
        std::fs::write(repo_dir.join("src/beta.rs"), "pub fn b() {}\n").unwrap();
        let cached = mgr.search_files(&wt.id, "beta", 10).await.unwrap();
        assert!(cached.is_empty(), "expected cached ls-files result before invalidation");

        // Explicit invalidation refreshes immediately.
        mgr.invalidate_ls_files_cache(&wt.id);
        let refreshed = mgr.search_files(&wt.id, "beta", 10).await.unwrap();
        assert_eq!(refreshed, vec!["src/beta.rs"]);
        for file in ["src/每日 收入.csv","src/保留空格 "] {
            if cfg!(windows) && file.ends_with(' ') {continue;}
            mgr.write_file(&wt.id,file,"你好","utf-8",true).unwrap();
            assert_eq!(mgr.search_files(&wt.id,file,10).await.unwrap(),vec![file]);
            assert_eq!(mgr.read_file(&wt.id,file).unwrap().content,"你好");
        }
    }

    #[tokio::test]
    async fn watch_worktree_ignores_target_emits_for_src_and_stops_cleanly() {
        use crate::{DaemonConfig, EventPublisher};
        use rover_platform::Product;
        use rover_protocol::StoredEvent;
        use rover_store::Store;
        use serde_json::Value;

        struct CaptureBus {
            events: Mutex<Vec<(String, Value)>>,
        }
        impl EventPublisher for CaptureBus {
            fn publish_durable(&self, _: &str, _: &str, _: Value) -> Option<StoredEvent> {
                None
            }
            fn publish_ephemeral(&self, method: &str, payload: Value) {
                self.events
                    .lock()
                    .unwrap()
                    .push((method.to_string(), payload));
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("ws");
        std::fs::create_dir_all(folder.join("src")).unwrap();
        std::fs::create_dir_all(folder.join("target/debug")).unwrap();
        std::fs::write(folder.join("src/main.rs"), "fn main() {}\n").unwrap();

        let bus = Arc::new(CaptureBus {
            events: Mutex::new(Vec::new()),
        });
        let store = Arc::new(Store::open(":memory:").unwrap());
        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = tmp.path().join("data").to_string_lossy().into_owned();
        let mgr = GitManager::new(
            store,
            cfg,
            Product::embedded_prism_rover(),
            Some(bus.clone()),
        );
        let repo = mgr
            .open_workspace(folder.to_str().unwrap(), "ws", "folder")
            .await
            .unwrap();
        let wt = mgr.list_worktrees(&repo.id).unwrap().pop().unwrap();

        mgr.watch_worktree(&wt.id).unwrap();
        assert!(mgr.has_watcher(&wt.id));

        // Validate every batch, including late events delivered with the next
        // source change. Windows can report directory metadata for src/ while
        // attaching watches; the entire event bus need not be silent.
        let saw_source = |expected: &str| {
            let events = bus.events.lock().unwrap();
            let mut found = false;
            for (method, payload) in events.iter() {
                assert_eq!(method, EVENT_FS_CHANGED);
                assert_eq!(payload["worktreeId"], wt.id);
                let paths = payload["paths"].as_array().unwrap();
                assert!(!paths.is_empty());
                for path in paths {
                    let path = path.as_str().unwrap();
                    assert!(
                        (path == "src" || path.starts_with("src/"))
                            && !path.split('/').any(|s| s.eq_ignore_ascii_case("target")),
                        "unexpected fs.changed path in watcher fixture: {path:?}"
                    );
                    found |= path == expected;
                }
            }
            found
        };

        // Prove the nested watcher is actually live before the negative
        // check. A fixed startup sleep can miss the whole ignored write.
        tokio::time::timeout(Duration::from_secs(8), async {
            for attempt in 0.. {
                std::fs::write(folder.join("src/ready"), attempt.to_string()).unwrap();
                tokio::time::sleep(Duration::from_millis(120)).await;
                if saw_source("src/ready") {
                    return;
                }
            }
        })
        .await
        .expect("watcher never reported the readiness write");

        std::fs::write(folder.join("target/debug/artifact.o"), "noise").unwrap();
        std::fs::create_dir_all(folder.join("src/target/debug")).unwrap();
        std::fs::write(folder.join("src/target/debug/artifact.o"), "nested noise").unwrap();
        tokio::time::sleep(WATCH_DEBOUNCE_WINDOW * 2).await;
        assert!(!saw_source("src/main.rs"));

        // Mix short and odd-length names in one burst before the sentinel.
        // A watcher that exits while decoding packed Windows file notices
        // cannot deliver the subsequent debounced main.rs change.
        for name in ["a", "b12", "中文文件名", "temp-file.tmp"] {
            let path = folder.join("src").join(name);
            std::fs::write(&path, "notification").unwrap();
            std::fs::remove_file(path).unwrap();
        }
        // Writes inside `src/` must trigger debounced `fs.changed`.
        std::fs::write(
            folder.join("src/main.rs"),
            "fn main() { println!(\"hi\"); }\n",
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(8), async {
            while !saw_source("src/main.rs") {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await
        .expect("expected debounced fs.changed for src/main.rs");

        mgr.stop_watcher(&wt.id);
        assert!(!mgr.has_watcher(&wt.id));
    }
}
