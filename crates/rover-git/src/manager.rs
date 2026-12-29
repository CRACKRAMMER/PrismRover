//! Core Git worktree lifecycle, review operations (status, unified/hunk/image diff,
//! file & hunk stage/unstage/discard, commit, draft, push, branches), `prover.yaml`
//! shared directory links (Symlink/Junction) + `setupCommands`, and atomic
//! idempotent `run_operation`.

mod conflicts;
mod index_snapshot;
mod checkout_binding;
mod removal;
mod reviewed_hunk;
mod reviewed_git;
mod diff_preview;
pub use reviewed_git::CommitReview;
pub use reviewed_hunk::{HunkAction, ReviewedHunk};

use crate::config::{home_dir, load_project_config, rand_hex, DaemonConfig};
use crate::diff_parser::{
    mime_for_image, parse_unified_diff, DIFF_LINE_CONTEXT, DIFF_STATUS_ADDED,
    DIFF_STATUS_BINARY,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::Utc;
use rover_platform::Product;
use rover_protocol::{
    GitDiffHunk, GitDiffLine, GitDiffResult, GitFileDiff, GitFileStatus, GitStatusResult,
    ImageDiffPayload, Repository, SharedDirectoryLink, StoredEvent, Worktree,
};
use rover_store::{Store, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const MAX_UNTRACKED_DIFF_BYTES: u64 = 512 * 1024; // 512 KiB
use thiserror::Error;
use rover_platform::process::ProcessTree;
const MAX_GIT_OUTPUT: usize = 32 * 1024 * 1024;
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;

#[derive(Debug, Error)]
pub enum GitError {
    #[error("Diff is too large for one preview. Review individual files.")]
    ReviewLimit,
    #[error("{0}")]
    InvalidParams(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    PermissionDenied(String),
    #[error("{0}")]
    GitCommand(String),
    #[error("{0}")]
    Fs(String),
    #[error(transparent)]
    Store(#[from] StoreError),
}

pub type GitResult<T> = Result<T, GitError>;

/// Event publisher interface decoupled from `rover-net` to avoid crate cycles.
pub trait EventPublisher: Send + Sync {
    fn publish_durable(&self, stream: &str, method: &str, payload: Value) -> Option<StoredEvent>;
    fn publish_ephemeral(&self, method: &str, payload: Value);
}

#[derive(Debug, Clone, Default)]
pub struct CreateWorktreeOptions {
    pub repo_id: String,
    pub name: String,
    pub branch: String,
    pub base_branch: String,
    pub target_id: String,
    pub run_setup: bool,
    pub trust_setup: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SetupTrustRequirement {
    pub repo_id: String,
    pub sha256: String,
    pub commands: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeResult {
    pub worktree: Worktree,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub setup_logs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_trust_required: Option<SetupTrustRequirement>,
}

#[derive(Debug, Clone, Default)]
pub struct DiffOptions {
    pub worktree_id: String,
    pub base_ref: String,
    pub staged: bool,
    pub path: String,
    pub ignore_whitespace: bool,
    pub include_images: bool,
}

#[derive(Debug, Clone, Default)]
pub struct CommitOptions {
    pub worktree_id: String,
    pub message: String,
    pub amend: bool,
    pub expected_index_tree: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitResult {
    pub commit_sha: String,
    pub branch: String,
    pub summary: String,
}

#[derive(Debug, Clone, Default)]
pub struct PushOptions {
    pub worktree_id: String,
    pub remote: String,
    pub branch: String,
    pub set_upstream: bool,
    pub force_with_lease: bool,
    pub expected_commit_sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub pushed: bool,
    pub remote: String,
    pub branch: String,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredOperation {
    state: String,
    request: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    error: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CheckoutUse {
    Exclusive,
    Review,
    Writer,
    Terminal,
}

impl CheckoutUse {
    // Existing terminals keep their original semantics. Opening a new one
    // cannot race a protected checkout read or an exclusive operation.
    fn blocks(self, incoming: Self) -> bool {
        match self {
            Self::Exclusive => true,
            Self::Review => incoming != Self::Review,
            Self::Writer => matches!(incoming, Self::Exclusive | Self::Review),
            Self::Terminal => false,
        }
    }
}

#[derive(Debug)]
struct CheckoutLeaseEntry {
    token: u64,
    kind: CheckoutUse,
    canonical_path: PathBuf,
    operation: String,
}

#[derive(Debug, Default)]
struct CheckoutLeaseTable {
    next_token: u64,
    active: Vec<CheckoutLeaseEntry>,
}

/// RAII exclusive lease keyed by canonical checkout path (covering exact match,
/// symlink aliases, and overlapping parent/child directories).
pub struct CheckoutExclusiveGuard {
    table: Arc<Mutex<CheckoutLeaseTable>>,
    token: u64,
    canonical_path: PathBuf,
}

/// An ordinary writer can coexist with other ordinary activity, never
/// with discard, restore, worktree cleanup, or another destructive change.
/// A distinct type prevents an activity being used as an exclusive ticket.
pub struct CheckoutActivityGuard {
    _lease: CheckoutExclusiveGuard,
}

/// Read-only candidate comparisons and scoring can run together. This guard
/// cannot be passed as evidence of exclusive ownership for a checkout change.
pub struct CheckoutReviewGuard(CheckoutExclusiveGuard);

impl CheckoutReviewGuard {
    pub fn canonical_path(&self) -> &Path {
        self.0.canonical_path()
    }
}

impl CheckoutExclusiveGuard {
    pub fn canonical_path(&self) -> &Path {
        &self.canonical_path
    }

    /// Existing local terminals may coexist with normal Git actions. Removing
    /// the directory hosting a live shell must also exclude nested PTYs. A new
    /// PTY cannot enter once this exclusive guard has been acquired.
    pub fn require_no_local_terminal(&self)->GitResult<()> {
        let table=self.table.lock().map_err(|_|GitError::Conflict("checkout lock unavailable".into()))?;
        if table.active.iter().any(|e| e.kind==CheckoutUse::Terminal
            && e.canonical_path.starts_with(&self.canonical_path))
        {
            return Err(GitError::Conflict("Close the active terminal in this checkout before removing files.".into()));
        }
        Ok(())
    }

    pub fn token(&self) -> u64 {
        self.token
    }
}

impl Drop for CheckoutExclusiveGuard {
    fn drop(&mut self) {
        let mut guard = self
            .table
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.active.retain(|e| e.token != self.token);
    }
}

fn normalize_checkout_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn checkout_paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// Fail-closed canonical path resolution for checkout concurrency locks.
/// When `must_exist` is true, non-network paths MUST resolve via `std::fs::canonicalize`.
/// When `must_exist` is false (e.g. pruning a removed worktree directory), a missing leaf
/// may still resolve if its parent directory canonicalizes cleanly (broken symlinks fail closed).
pub fn resolve_checkout_canonical_path(raw: &str, must_exist: bool) -> GitResult<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(GitError::InvalidParams("checkout path is empty".into()));
    }
    let p = Path::new(trimmed);
    if crate::checkout_guard::is_network_path(trimmed) {
        return Ok(normalize_checkout_lexical(p));
    }
    match std::fs::canonicalize(p) {
        Ok(canon) => Ok(canon),
        Err(err) => {
            if must_exist {
                return Err(GitError::Conflict(format!(
                    "unable to canonicalize checkout path '{trimmed}': {err}"
                )));
            }
            // Reject broken symlinks or non-NotFound errors fail-closed.
            match std::fs::symlink_metadata(p) {
                Ok(_) => Err(GitError::Conflict(format!(
                    "checkout path '{trimmed}' exists or is a broken symlink and cannot be canonicalized: {err}"
                ))),
                Err(meta_err) if meta_err.kind() == std::io::ErrorKind::NotFound => {
                    let parent = p.parent().filter(|par| !par.as_os_str().is_empty());
                    let file_name = p.file_name();
                    match (parent, file_name) {
                        (Some(par), Some(name)) => {
                            let canon_par = std::fs::canonicalize(par).map_err(|par_err| {
                                GitError::Conflict(format!(
                                    "unable to canonicalize parent of missing checkout path '{trimmed}': {par_err}"
                                ))
                            })?;
                            Ok(canon_par.join(name))
                        }
                        _ => Err(GitError::Conflict(format!(
                            "unable to resolve missing checkout path '{trimmed}': {err}"
                        ))),
                    }
                }
                Err(meta_err) => Err(GitError::Conflict(format!(
                    "unable to inspect checkout path '{trimmed}': {meta_err}"
                ))),
            }
        }
    }
}

/// Fail-closed check verifying no active (`running`, `working`, or `blocked`) thread
/// overlaps `target_canonical_path`. Returns `Err((reason_code, message))` if any active
/// thread cannot be mapped to a canonical checkout path or overlaps the target.
pub fn verify_checkout_idle_against_threads(
    target_canonical_path: &Path,
    all_wts: &[Worktree],
    all_threads: &[rover_protocol::Thread],
    running_ids: &HashSet<String>,
    operation: &str,
) -> Result<(), (String, String)> {
    let wt_paths: HashMap<&str, &str> = all_wts
        .iter()
        .map(|w| (w.id.as_str(), w.path.as_str()))
        .collect();

    let mut seen_running: HashSet<&str> = HashSet::new();
    let mut active_threads: Vec<crate::CheckoutBusyThread> = Vec::new();

    for th in all_threads {
        let is_running = running_ids.contains(&th.id);
        if is_running {
            seen_running.insert(th.id.as_str());
        }
        let is_active_status = matches!(th.status.as_str(), "working" | "blocked");
        if !is_running && !is_active_status {
            continue;
        }
        let raw_path = wt_paths.get(th.worktree_id.as_str()).ok_or_else(|| {
            (
                "active_thread_unmapped_worktree".to_string(),
                format!(
                    "Cannot {operation}: active thread '{}' (status={}) references unmapped worktree '{}'; refusing destructive write",
                    th.id, th.status, th.worktree_id
                ),
            )
        })?;
        let resolved = resolve_checkout_canonical_path(raw_path, true).map_err(|e| {
            (
                "active_thread_path_unresolved".to_string(),
                format!(
                    "Cannot {operation}: active thread '{}' (status={}) checkout path '{}' could not be canonicalized ({e}); refusing destructive write",
                    th.id, th.status, raw_path
                ),
            )
        })?;
        active_threads.push(crate::CheckoutBusyThread {
            id: th.id.clone(),
            title: th.title.clone(),
            worktree_path: resolved.to_string_lossy().into_owned(),
        });
    }

    for tid in running_ids {
        if !seen_running.contains(tid.as_str()) {
            return Err((
                "running_thread_unmapped".to_string(),
                format!(
                    "Cannot {operation}: actively running thread '{tid}' could not be mapped to a checkout path; refusing destructive write"
                ),
            ));
        }
    }

    let target_str = target_canonical_path.to_string_lossy();
    let busy = crate::find_busy_threads_in_checkout(&target_str, &active_threads);
    if !busy.is_empty() {
        return Err((
            "checkout_busy".to_string(),
            crate::describe_busy_checkout(operation, &busy),
        ));
    }
    Ok(())
}

pub struct GitManager {
    pub(crate) store: Arc<Store>,
    pub(crate) cfg: DaemonConfig,
    pub(crate) product: Product,
    pub(crate) bus: Option<Arc<dyn EventPublisher>>,
    pub(crate) git_bin: String,
    registration: AsyncMutex<()>,
    operations: AtomicI64,
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    checkout_leases: Arc<Mutex<CheckoutLeaseTable>>,
    pub(crate) watchers: Mutex<HashMap<String, crate::fs::WatchHandle>>,
    pub(crate) ls_files_cache: crate::fs::LsFilesCache,
}

impl GitManager {
    pub fn new(
        store: Arc<Store>,
        cfg: DaemonConfig,
        product: Product,
        bus: Option<Arc<dyn EventPublisher>>,
    ) -> Self {
        Self {
            store,
            cfg,
            product,
            bus,
            git_bin: "git".to_string(),
            registration: AsyncMutex::new(()),
            operations: AtomicI64::new(0),
            locks: Mutex::new(HashMap::new()),
            checkout_leases: Arc::new(Mutex::new(CheckoutLeaseTable::default())),
            watchers: Mutex::new(HashMap::new()),
            ls_files_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn with_git_bin(mut self, bin: impl Into<String>) -> Self {
        self.git_bin = bin.into();
        self
    }

    pub fn git_bin(&self) -> &str {
        &self.git_bin
    }

    pub fn has_work(&self) -> bool {
        self.operations.load(Ordering::Acquire) > 0
    }

    /// Acquires an exclusive, non-blocking destructive checkout lease keyed by canonical
    /// checkout path. Fails closed if the worktree does not exist, its path cannot be
    /// resolved, or another destructive operation currently holds an overlapping lease.
    pub fn try_acquire_checkout_lease(
        &self,
        worktree_id: &str,
        operation: &str,
    ) -> GitResult<CheckoutExclusiveGuard> {
        self.try_worktree_lease(worktree_id, operation, CheckoutUse::Exclusive)
    }

    pub fn try_review_checkout(
        &self,
        worktree_id: &str,
        operation: &str,
    ) -> GitResult<CheckoutReviewGuard> {
        self.try_worktree_lease(worktree_id, operation, CheckoutUse::Review)
            .map(CheckoutReviewGuard)
    }

    fn try_worktree_lease(
        &self,
        worktree_id: &str,
        operation: &str,
        kind: CheckoutUse,
    ) -> GitResult<CheckoutExclusiveGuard> {
        if worktree_id.trim().is_empty() {
            return Err(GitError::InvalidParams(format!(
                "Cannot {operation}: worktreeId is required"
            )));
        }
        let wt = self.get_worktree(worktree_id)?;
        self.acquire_path_lease(&wt.path, operation, kind)
    }

    pub fn try_checkout_activity(&self,path:&str,operation:&str)->GitResult<CheckoutActivityGuard>{
        self.acquire_path_lease(path,operation,CheckoutUse::Writer).map(|lease|CheckoutActivityGuard{_lease:lease})
    }

    pub fn try_terminal_activity(&self,path:&str)->GitResult<CheckoutActivityGuard>{
        self.acquire_path_lease(path,"terminal",CheckoutUse::Terminal).map(|lease|CheckoutActivityGuard{_lease:lease})
    }

    fn acquire_path_lease(&self,path:&str,operation:&str,kind:CheckoutUse)->GitResult<CheckoutExclusiveGuard>{
        let canonical_path = resolve_checkout_canonical_path(path, kind!=CheckoutUse::Exclusive)?;
        let mut table = self
            .checkout_leases
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = table
            .active
            .iter()
            .find(|e| {
                e.kind.blocks(kind)
                    && checkout_paths_overlap(&e.canonical_path, &canonical_path)
            })
        {
            return Err(GitError::Conflict(format!(
                "Cannot {operation}. Checkout locked by active operation '{}'. Please retry once it completes.",
                existing.operation
            )));
        }
        table.next_token = table.next_token.wrapping_add(1).max(1);
        let token = table.next_token;
        table.active.push(CheckoutLeaseEntry {
            token,
            kind,
            canonical_path: canonical_path.clone(),
            operation: operation.to_string(),
        });
        Ok(CheckoutExclusiveGuard {
            table: self.checkout_leases.clone(),
            token,
            canonical_path,
        })
    }

    pub(crate) fn verify_or_acquire_checkout_lease(
        &self,
        worktree_id: &str,
        operation: &str,
        held_guard: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<Option<CheckoutExclusiveGuard>> {
        if let Some(held) = held_guard {
            let wt = self.get_worktree(worktree_id)?;
            let canonical_path = resolve_checkout_canonical_path(&wt.path, false)?;
            let table = self
                .checkout_leases
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let covers = Arc::ptr_eq(&self.checkout_leases,&held.table)
                && table.active.iter().any(|e| {
                    e.kind==CheckoutUse::Exclusive && e.token == held.token && e.canonical_path==canonical_path
                });
            if !covers {
                return Err(GitError::Conflict("checkout or lock changed, retry the operation".into()));
            }
            return Ok(None);
        }
        self.try_acquire_checkout_lease(worktree_id, operation)
            .map(Some)
    }

    pub(crate) fn worktree_lock(&self, id: &str) -> Arc<AsyncMutex<()>> {
        let mut guard = self
            .locks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    }

    pub async fn git_available(&self) -> bool {
        self.run_git(Path::new("."), &["--version"], None, &[], Duration::from_secs(10))
            .await
            .is_ok()
    }

    pub(crate) async fn run_git(
        &self,
        cwd: &Path,
        args: &[&str],
        stdin_bytes: Option<&[u8]>,
        extra_env: &[(&str, &str)],
        timeout: Duration,
    ) -> GitResult<String> {
        self.run_git_limited(cwd,args,stdin_bytes,extra_env,timeout,MAX_GIT_OUTPUT).await
    }

    async fn run_git_limited(
        &self, cwd:&Path, args:&[&str], stdin_bytes:Option<&[u8]>,
        extra_env:&[(&str,&str)], timeout:Duration, max_output:usize,
    )->GitResult<String>{
        let mut cmd = Command::new(&self.git_bin);
        if !cwd.as_os_str().is_empty() && cwd != Path::new(".") {
            cmd.current_dir(cwd);
        }
        cmd.args(args)
            .kill_on_drop(true)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for &(k, v) in extra_env {
            let value = if k == "GIT_INDEX_FILE" {
                crate::git_path::argument(Path::new(v))?
            } else {
                v
            };
            cmd.env(k, value);
        }

        let output = tokio::time::timeout(
            timeout,
            ProcessTree::output_with_input(cmd, max_output, stdin_bytes),
        )
            .await
            .map_err(|_| GitError::GitCommand(format!("git {:?} timed out", args.first())))?
            .map_err(|e| if max_output!=MAX_GIT_OUTPUT && e.kind()==std::io::ErrorKind::FileTooLarge {
                GitError::ReviewLimit
            }else{
                GitError::GitCommand(format!("git {:?}: {e}", args.first()))
            })?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(GitError::GitCommand(format!(
                "git {} failed: {detail}",
                args.first().copied().unwrap_or("")
            )));
        }
        if args.contains(&"-z") {
            return String::from_utf8(output.stdout).map_err(|_|GitError::GitCommand("Git path is not valid UTF-8. Inspect it in the terminal.".into()));
        }
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    pub(crate) async fn run_git_bytes(
        &self,
        cwd: &Path,
        args: &[&str],
        timeout: Duration,
    ) -> GitResult<Vec<u8>> {
        let mut cmd = Command::new(&self.git_bin);
        cmd.current_dir(cwd)
            .kill_on_drop(true)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = tokio::time::timeout(timeout, ProcessTree::output(cmd, MAX_GIT_OUTPUT))
            .await
            .map_err(|_| GitError::GitCommand("git command timed out".into()))?
            .map_err(|e| GitError::GitCommand(e.to_string()))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(GitError::GitCommand(stderr));
        }
        Ok(output.stdout)
    }

    // ========================================================================
    // Repositories & Plain Folders (Platform 1.4 / BI Harness Safe)
    // ========================================================================

    pub async fn open_workspace(
        &self,
        raw_path: &str,
        name: &str,
        requested_kind: &str,
    ) -> GitResult<Repository> {
        let _reg = self.registration.lock().await;
        if raw_path.trim().is_empty() {
            return Err(GitError::InvalidParams("path is required".into()));
        }
        let expanded = expand_home(raw_path);
        let abs = std::fs::canonicalize(&expanded)
            .map_err(|_| GitError::NotFound(format!("directory does not exist: {}", expanded.display())))?;
        if !abs.is_dir() {
            return Err(GitError::NotFound(format!(
                "directory does not exist: {}",
                abs.display()
            )));
        }

        let mut kind = requested_kind.trim().to_string();
        if !self.product.features.git {
            kind = if self.product.default_workspace.is_empty() {
                "folder".to_string()
            } else {
                self.product.default_workspace.clone()
            };
        }
        let has_dot_git = abs.join(".git").exists();
        if kind.is_empty() {
            if !has_dot_git || !self.git_available().await {
                kind = "folder".to_string();
            } else {
                kind = "git".to_string();
            }
        }

        if kind != "git" {
            return self.open_folder(&abs, name, &kind);
        }
        if !has_dot_git {
            return Err(GitError::InvalidParams(
                "select the repository root".into(),
            ));
        }

        let top_out = self
            .run_git(&abs, &["rev-parse", "--show-toplevel"], None, &[], Duration::from_secs(15))
            .await?;
        let mut top = PathBuf::from(top_out.trim());
        if let Ok(real) = std::fs::canonicalize(&top) {
            top = real;
        }
        // If path is a linked worktree, resolve its main checkout.
        if let Ok(common) = self
            .run_git(
                &top,
                &["rev-parse", "--path-format=absolute", "--git-common-dir"],
                None,
                &[],
                Duration::from_secs(15),
            )
            .await
        {
            let common_path = PathBuf::from(common.trim());
            if common_path.file_name().and_then(|n| n.to_str()) == Some(".git") {
                if let Some(main_top) = common_path.parent() {
                    if let Ok(real_main) = std::fs::canonicalize(main_top) {
                        if real_main.is_dir() {
                            top = real_main;
                        }
                    }
                }
            }
        }

        let top_str = top.to_string_lossy().into_owned();
        let existing = self.store.list_repositories()?;
        let mut repo = existing
            .into_iter()
            .find(|r| r.path == top_str)
            .unwrap_or_else(|| Repository {
                id: format!("repo_{}", rand_hex(6)),
                added_at: now_utc(),
                ..Default::default()
            });
        if !repo.kind.is_empty() && repo.kind != "git" {
            return Err(GitError::Conflict(
                "directory already open as a folder".into(),
            ));
        }
        repo.kind = "git".to_string();
        repo.path = top_str.clone();
        if !name.trim().is_empty() {
            repo.name = name.trim().to_string();
        } else if repo.name.is_empty() {
            repo.name = top
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "repo".to_string());
        }
        repo.default_branch = self.detect_default_branch(&top).await;
        repo.remote_url = self.detect_remote_url(&top).await;
        repo.config = load_project_config(&top).map_err(GitError::InvalidParams)?;

        self.store.upsert_repository(repo.clone())?;

        // Ensure main worktree entry exists.
        let existing_wts = self
            .store
            .list_worktrees(&repo.id, self.product.features.terminal)?;
        if !existing_wts.iter().any(|w| w.path == top_str) {
            let branch = self
                .current_branch(&top)
                .await
                .unwrap_or_else(|| repo.default_branch.clone());
            self.store.upsert_worktree(Worktree {
                id: format!("wt_{}", rand_hex(6)),
                repo_id: repo.id.clone(),
                name: "main".to_string(),
                branch,
                base_branch: repo.default_branch.clone(),
                path: top_str,
                target_id: "local".to_string(),
                is_main: true,
                status: "ready".to_string(),
                created_at: now_utc(),
                ..Default::default()
            })?;
        }

        Ok(repo)
    }

    fn open_folder(&self, abs: &Path, name: &str, kind: &str) -> GitResult<Repository> {
        let abs_str = abs.to_string_lossy().into_owned();
        let existing = self.store.list_repositories()?;
        let mut repo = existing
            .into_iter()
            .find(|r| r.path == abs_str)
            .unwrap_or_else(|| Repository {
                id: format!("repo_{}", rand_hex(6)),
                added_at: now_utc(),
                ..Default::default()
            });
        repo.kind = kind.to_string();
        repo.path = abs_str.clone();
        if !name.trim().is_empty() {
            repo.name = name.trim().to_string();
        } else if repo.name.is_empty() {
            repo.name = abs
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| "workspace".to_string());
        }
        repo.default_branch.clear();
        self.store.upsert_repository(repo.clone())?;

        let existing_wts = self
            .store
            .list_worktrees(&repo.id, self.product.features.terminal)?;
        if !existing_wts.iter().any(|w| w.path == abs_str) {
            self.store.upsert_worktree(Worktree {
                id: format!("wt_{}", rand_hex(6)),
                repo_id: repo.id.clone(),
                name: repo.name.clone(),
                path: abs_str,
                target_id: "local".to_string(),
                is_main: true,
                kind: kind.to_string(),
                status: "ready".to_string(),
                created_at: now_utc(),
                ..Default::default()
            })?;
        }
        Ok(repo)
    }

    pub fn list_repositories(&self) -> GitResult<Vec<Repository>> {
        let mut repos = self.store.list_repositories()?;
        for r in &mut repos {
            if r.kind == "git" {
                r.config = load_project_config(Path::new(&r.path)).ok().flatten();
            }
        }
        Ok(repos)
    }

    pub fn remove_repository(&self, id: &str) -> GitResult<bool> {
        if let Ok(wts) = self.list_worktrees(id) {
            for wt in wts {
                self.stop_watcher(&wt.id);
            }
        }
        Ok(self.store.delete_repository(id)?)
    }

    pub fn get_worktree(&self, id: &str) -> GitResult<Worktree> {
        self.store
            .get_worktree(id, self.product.features.terminal)
            .map_err(|e| match e {
                StoreError::NotFound => GitError::NotFound(format!("worktree {id} not found")),
                other => GitError::Store(other),
            })
    }

    pub fn git_worktree(&self, id: &str) -> GitResult<Worktree> {
        let wt = self.get_worktree(id)?;
        if !wt.git_enabled() {
            return Err(GitError::InvalidParams(format!(
                "workspace {} is not a git repository",
                wt.name
            )));
        }
        Ok(wt)
    }

    pub fn list_worktrees(&self, repo_id: &str) -> GitResult<Vec<Worktree>> {
        Ok(self
            .store
            .list_worktrees(repo_id, self.product.features.terminal)?)
    }

    // ========================================================================
    // Parallel Worktree Lifecycle + prover.yaml Shared Directories & Setup
    // ========================================================================

    fn setup_trust_meta_key(repo_path: &Path) -> String {
        use sha2::{Digest, Sha256};
        let canon = std::fs::canonicalize(repo_path).unwrap_or_else(|_| repo_path.to_path_buf());
        let hash = hex::encode(Sha256::digest(canon.to_string_lossy().as_bytes()));
        format!("trusted_setup:{hash}")
    }

    pub fn is_repo_setup_trusted(&self, repo_path: &Path, yaml_sha256: &str) -> bool {
        if yaml_sha256.trim().is_empty() {
            return false;
        }
        let key = Self::setup_trust_meta_key(repo_path);
        self.store
            .get_meta(&key)
            .ok()
            .is_some_and(|saved| !saved.is_empty() && saved.eq_ignore_ascii_case(yaml_sha256.trim()))
    }

    /// Persists trust for `repo_id`'s current `prover.yaml` SHA-256 hash and optionally runs
    /// its `worktree.setupCommands` inside `worktree_id`.
    pub async fn trust_repo_setup(
        &self,
        repo_id: &str,
        expected_sha256: &str,
        worktree_id: Option<&str>,
    ) -> GitResult<(String, Vec<String>)> {
        let repo = self.store.get_repository(repo_id)?;
        let repo_path = Path::new(&repo.path);
        let (config, actual_sha) = crate::config::project_snapshot(repo_path)
            .map_err(GitError::InvalidParams)?
            .ok_or_else(|| GitError::NotFound("prover.yaml not found in repository".into()))?;
        if !actual_sha.eq_ignore_ascii_case(expected_sha256.trim()) {
            return Err(GitError::Conflict(
                "prover.yaml changed since preview; please review again".into(),
            ));
        }
        let target = worktree_id.filter(|s| !s.trim().is_empty())
            .map(|wid| self.get_worktree(wid)).transpose()?;
        if target.as_ref().is_some_and(|wt| wt.repo_id != repo.id) {
            return Err(GitError::InvalidParams("worktree does not belong to repo".into()));
        }
        let _lease = target.as_ref().map(|wt| self.try_checkout_activity(&wt.path, "run setup"))
            .transpose()?;
        let key = Self::setup_trust_meta_key(repo_path);
        self.store.set_meta(&key, &actual_sha)?;

        let mut logs = Vec::new();
        if let (Some(wt), Some(wt_cfg)) = (target, config.worktree) {
            let wt_path = Path::new(&wt.path);
            for setup_cmd in &wt_cfg.setup_commands {
                let trimmed = setup_cmd.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match run_shell_command(wt_path, trimmed, Duration::from_secs(300)).await {
                    Ok(out) => logs.push(format!("$ {trimmed}\n{out}")),
                    Err(err) => logs.push(format!("[setup failed] $ {trimmed}: {err}")),
                }
            }
        }
        Ok((actual_sha, logs))
    }

    pub async fn create_worktree(&self, opts: CreateWorktreeOptions) -> GitResult<Worktree> {
        Ok(self.create_worktree_detailed(opts).await?.worktree)
    }

    pub async fn create_worktree_detailed(
        &self,
        opts: CreateWorktreeOptions,
    ) -> GitResult<CreateWorktreeResult> {
        let repo = self.store.get_repository(&opts.repo_id).map_err(|e| match e {
            StoreError::NotFound => GitError::NotFound(format!("repo {} not found", opts.repo_id)),
            other => GitError::Store(other),
        })?;
        if repo.kind != "git" {
            return Err(GitError::InvalidParams(
                "worktrees require a git repository".into(),
            ));
        }

        let slug = sanitize_slug(if !opts.name.trim().is_empty() {
            &opts.name
        } else if !opts.branch.trim().is_empty() {
            &opts.branch
        } else {
            "task"
        });
        let branch = if opts.branch.trim().is_empty() {
            format!("wt/{slug}")
        } else {
            opts.branch.trim().to_string()
        };
        let base_branch = if opts.base_branch.trim().is_empty() {
            repo.default_branch.clone()
        } else {
            opts.base_branch.trim().to_string()
        };
        validate_git_ref_arg("branch", &branch, true)?;
        validate_git_ref_arg("baseBranch", &base_branch, false)?;

        let (project_cfg, yaml_sha) = crate::config::project_snapshot(Path::new(&repo.path))
            .map_err(GitError::InvalidParams)?
            .map(|(cfg, hash)| (Some(cfg), hash))
            .unwrap_or_default();
        let canonical_repo = Path::new(&repo.path).canonicalize()
            .map_err(|e| GitError::Fs(e.to_string()))?;
        let managed = PathBuf::from(&self.cfg.data_dir).join("worktrees").join(&repo.id);
        let configured = project_cfg.as_ref().and_then(|cfg| cfg.worktree.as_ref())
            .map(|w| w.base_dir.as_str()).unwrap_or_default();
        let wt_base = crate::shared::checkout_base(&canonical_repo, &managed, configured)
            .map_err(|_| GitError::InvalidParams(
                "Cannot use worktree.baseDir. Use a regular directory under this repository or omit baseDir for managed storage.".into()
            ))?;

        let wt_dir = wt_base.join(format!("{slug}-{}", rand_hex(3)));
        let wt_dir_str = crate::git_path::argument(&wt_dir)?;

        // Check if branch already exists; if so attach it, else create `-b branch base`.
        let branch_exists = self
            .run_git(
                Path::new(&repo.path),
                &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")],
                None,
                &[],
                Duration::from_secs(10),
            )
            .await
            .is_ok();

        if branch_exists {
            self.run_git(
                Path::new(&repo.path),
                &["worktree", "add", wt_dir_str, &branch],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;
        } else {
            self.run_git(
                Path::new(&repo.path),
                &["worktree", "add", "-b", &branch, wt_dir_str, &base_branch],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;
        }

        let canonical_wt = wt_dir.canonicalize().map_err(|e| GitError::Fs(e.to_string()))?;
        if canonical_wt != wt_dir {
            return Err(GitError::Conflict("worktree path changed while creating it".into()));
        }
        let mut shared_links = Vec::new();
        let (setup_logs, setup_trust_required) =
            if let Some(wt_cfg) = project_cfg.as_ref().and_then(|c| c.worktree.as_ref()) {
            for rel in &wt_cfg.shared_directories {
                // A missing source or existing destination is never replaced.
                if let Ok(link) = crate::shared::install(&canonical_repo, &canonical_wt, rel) {
                    shared_links.push(link);
                }
            }

            let mut setup_logs = Vec::new();
            let mut setup_trust_required: Option<SetupTrustRequirement> = None;
            if opts.run_setup {
                let cmds: Vec<String> = wt_cfg
                    .setup_commands
                    .iter()
                    .map(|c| c.trim().to_string())
                    .filter(|c| !c.is_empty())
                    .collect();
                if !cmds.is_empty() {
                    let repo_path = Path::new(&repo.path);
                    // A legacy boolean is not proof that this configuration was reviewed.
                    let trusted = self.is_repo_setup_trusted(repo_path, &yaml_sha);
                    if trusted {
                        for trimmed in &cmds {
                            match run_shell_command(&canonical_wt, trimmed, Duration::from_secs(300)).await {
                                Ok(out) => setup_logs.push(format!("$ {trimmed}\n{out}")),
                                Err(err) => setup_logs.push(format!("[setup failed] $ {trimmed}: {err}")),
                            }
                        }
                    } else {
                        setup_trust_required = Some(SetupTrustRequirement {
                            repo_id: repo.id.clone(),
                            sha256: yaml_sha,
                            commands: cmds,
                        });
                    }
                }
            }
            (setup_logs, setup_trust_required)
        } else {
            (Vec::new(), None)
        };

        let wt = Worktree {
            id: format!("wt_{}", rand_hex(6)),
            repo_id: repo.id,
            name: if opts.name.trim().is_empty() {
                slug
            } else {
                opts.name.trim().to_string()
            },
            branch,
            base_branch,
            path: canonical_wt.to_string_lossy().into_owned(),
            target_id: if opts.target_id.is_empty() {
                "local".to_string()
            } else {
                opts.target_id
            },
            is_main: false,
            shared_links,
            status: "ready".to_string(),
            created_at: now_utc(),
            ..Default::default()
        };
        self.store.upsert_worktree(wt.clone())?;
        let worktree = self.get_worktree(&wt.id)?;
        Ok(CreateWorktreeResult {
            worktree,
            setup_logs,
            setup_trust_required,
        })
    }

    pub async fn remove_worktree(
        &self,
        worktree_id: &str,
        force: bool,
        delete_branch: bool,
    ) -> GitResult<bool> {
        self.remove_worktree_with_guard(worktree_id, force, delete_branch, None)
            .await
    }

    pub async fn remove_worktree_with_guard(
        &self,
        worktree_id: &str,
        force: bool,
        delete_branch: bool,
        held_guard: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<bool> {
        let wt = self.get_worktree(worktree_id)?;
        if wt.is_main {
            return Err(GitError::InvalidParams(
                "cannot remove the main checkout worktree".into(),
            ));
        }
        let _checkout_lease = self.verify_or_acquire_checkout_lease(
            &wt.id,
            "remove worktree",
            held_guard,
        )?;
        held_guard.or(_checkout_lease.as_ref())
            .ok_or_else(||GitError::Conflict("checkout lock unavailable".into()))?
            .require_no_local_terminal()?;
        if self.store.queued_worktree_ids()?.contains(&wt.id) {
            return Err(GitError::Conflict("Send or withdraw all queued messages before removing this checkout.".into()));
        }
        if self.store.list_active_workflow_worktree_ids()?.contains(&wt.id) {
            return Err(GitError::Conflict("Resolve active workflows, schedules and unconfirmed writes before removing this checkout.".into()));
        }
        let repo = self.store.get_repository(&wt.repo_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;

        let original_branch=self.check_removal(&wt,Path::new(&repo.path),&repo.default_branch,delete_branch,force).await?;

        let remove_path = crate::git_path::argument(Path::new(&wt.path))?;
        // Stop any active file watcher before mutating/removing the worktree directory
        // (avoids leaked watcher tasks and prevents directory lock contention on Windows).
        let had_watcher = self.has_watcher(&wt.id);
        self.stop_watcher(&wt.id);

        let root = Path::new(&wt.path);
        let restore_after_failure = |removed_links: &[&SharedDirectoryLink]| {
            for link in removed_links {
                let _ = crate::shared::restore(Path::new(&repo.path), root, link);
            }
            if had_watcher {
                let _ = self.watch_worktree(&wt.id);
            }
        };

        // Even a forced removal must not unlink a replacement file or traverse
        // a symlinked parent introduced by a checkout after creation.
        let mut removed_links = Vec::new();
        for link in &wt.shared_links {
            match crate::shared::detach(root, link) {
                Ok(true) => removed_links.push(link),
                Ok(false) => (),
                Err(err) => {
                    restore_after_failure(&removed_links);
                    return Err(GitError::Fs(format!(
                        "failed to detach shared directory link '{}': {err}",
                        link.relative_path
                    )));
                }
            }
        }

        {
            let mut args = vec!["worktree", "remove"];
            if force {
                args.push("--force");
            }
            args.push("--");
            args.push(remove_path);
            if let Err(err) = self
                .run_git(Path::new(&repo.path), &args, None, &[], Duration::from_secs(60))
                .await
            {
                // Fail closed regardless of `force`: restore shared links & watcher and
                // preserve DB row and branch so caller gets an honest error.
                restore_after_failure(&removed_links);
                return Err(err);
            }
        }
        // A global worktree prune would also forget unrelated offline disks.
        let removed=self.store.delete_worktree(&wt.id)?;
        if let Some(tip)=original_branch {
            self.remove_original_branch(Path::new(&repo.path),&wt.branch,&tip,force)
                .await.map_err(|_|GitError::Conflict(
                    "worktree removed, but branch removal was not confirmed. Inspect Git branches before retrying.".into()))?;
        }
        Ok(removed)
    }

    pub(crate) fn shared_directories_for(&self, wt: &Worktree) -> GitResult<Vec<String>> {
        let mut dirs: Vec<String> = wt
            .shared_links
            .iter()
            .map(|l| l.relative_path.trim_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect();
        let repo = self.store.get_repository(&wt.repo_id)?;
        for root in [&repo.path, &wt.path] {
            let cfg = load_project_config(Path::new(root)).map_err(GitError::InvalidParams)?;
            if let Some(wt_cfg) = cfg.and_then(|pc|pc.worktree) {
                dirs.extend(wt_cfg.shared_directories);
            }
            if repo.path==wt.path {break;}
        }
        dirs.iter().map(|s|crate::config::protected_directory(s).map_err(GitError::InvalidParams)).collect()
    }

    // ========================================================================
    // Git Status, Unified / Hunk / Image Diff, Stage / Unstage / Discard
    // ========================================================================

    pub async fn status(&self, worktree_id: &str) -> GitResult<GitStatusResult> {
        self.status_with_index_tree(worktree_id, false).await
    }

    pub async fn status_with_index_tree(
        &self,
        worktree_id: &str,
        force_index_tree: bool,
    ) -> GitResult<GitStatusResult> {
        let wt = self.git_worktree(worktree_id)?;
        let dir = Path::new(&wt.path);
        let out = self
            .run_git_limited(
                dir,
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                None,
                &[("GIT_OPTIONAL_LOCKS","0"),("GIT_NO_LAZY_FETCH","1")],
                Duration::from_secs(30),
                diff_preview::MAX_INDEX_BYTES * 2,
            )
            .await?;

        let mut res = GitStatusResult {
            index_tree: String::new(),
            detached: false,
            worktree_id: wt.id.clone(),
            branch: wt.branch.clone(),
            head_sha: String::new(),
            upstream: String::new(),
            ahead: 0,
            behind: 0,
            clean: true,
            files: Vec::new(),
        };

        let mut tokens = out.split('\0').peekable();
        while let Some(entry) = tokens.next() {
            if entry.is_empty() {
                continue;
            }
            if res.files.len() >= diff_preview::MAX_INDEX {
                return Err(GitError::ReviewLimit);
            }
            if let Some(rest) = entry.strip_prefix("# branch.oid ") {
                if rest != "(initial)" {
                    res.head_sha = rest.to_string();
                }
            } else if let Some(rest) = entry.strip_prefix("# branch.head ") {
                res.detached = rest == "(detached)";
                res.branch = if res.detached { String::new() } else { rest.to_string() };
            } else if let Some(rest) = entry.strip_prefix("# branch.upstream ") {
                res.upstream = rest.to_string();
            } else if let Some(rest) = entry.strip_prefix("# branch.ab ") {
                for part in rest.split_whitespace() {
                    if let Some(a) = part.strip_prefix('+') {
                        res.ahead = a.parse().unwrap_or(0);
                    } else if let Some(b) = part.strip_prefix('-') {
                        res.behind = b.parse().unwrap_or(0);
                    }
                }
            } else if entry.starts_with("1 ") || entry.starts_with("2 ") {
                let parts: Vec<&str> = entry.splitn(9, ' ').collect();
                if parts.len() >= 9 {
                    let xy = parts[1];
                    let x = xy.chars().next().unwrap_or('.');
                    let y = xy.chars().nth(1).unwrap_or('.');
                    let mut path = parts[8].to_string();
                    let mut old_path = String::new();
                    if entry.starts_with("2 ") {
                        if let Some((_score, rest)) = parts[8].split_once(' ') {
                            path = rest.to_string();
                        }
                        if let Some(orig) = tokens.next() {
                            old_path = orig.to_string();
                        }
                    }
                    res.files.push(GitFileStatus {
                        path,
                        old_path,
                        conflict: String::new(),
                        index_status: if x == '.' { String::new() } else { x.to_string() },
                        worktree_status: if y == '.' { String::new() } else { y.to_string() },
                        staged: x != '.',
                        additions: 0,
                        deletions: 0,
                        binary: false,
                    });
                }
            } else if entry.starts_with("u ") {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path. With -z the path may
                // contain arbitrary whitespace. It has no stage-zero blob.
                let mut fields = entry.splitn(11, ' ');
                let code = fields.nth(1).filter(|s|s.len()==2)
                    .ok_or_else(||GitError::GitCommand("missing conflict flags".into()))?;
                let path = fields.nth(8).filter(|p|!p.is_empty())
                    .ok_or_else(||GitError::GitCommand("missing unmerged path".into()))?;
                res.files.push(GitFileStatus {
                    path: path.into(), conflict: code.into(), old_path: String::new(),
                    index_status: "U".into(), worktree_status: "U".into(),
                    staged: false, additions: 0, deletions: 0, binary: false,
                });
            } else if let Some(path) = entry.strip_prefix("? ") {
                res.files.push(GitFileStatus {
                    path: path.to_string(),
                    conflict: String::new(),
                    old_path: String::new(),
                    index_status: String::new(),
                    worktree_status: "?".to_string(),
                    staged: false,
                    additions: 0,
                    deletions: 0,
                    binary: false,
                });
            }
        }
        res.clean = res.files.is_empty();
        // Only spawn `git write-tree` when staged changes exist (or explicitly requested).
        if (force_index_tree || res.files.iter().any(|f| f.staged))
            && !res.files.iter().any(|f| !f.conflict.is_empty()) {
            res.index_tree = self.staged_tree(dir).await.unwrap_or_default();
        }
        Ok(res)
    }

    pub async fn diff(&self, opts: DiffOptions) -> GitResult<GitDiffResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let dir = Path::new(&wt.path);
        let base = opts.base_ref.trim();
        let mut files = self.load_review_files(dir, &opts, None).await?;

        // Populate Image Diff base64 payloads for binary image files.
        if opts.include_images {
            // Bound aggregate binary data even for legacy callers asking for
            // an entire checkout, before base64 expands it for transport.
            let mut remaining=if files.len()==1{8*1024*1024}else{4*1024*1024};
            let mut previews=0;
            for f in &mut files {
                if remaining==0 || previews>=8 {break;}
                if let Some(mime) = mime_for_image(&f.path) {
                    previews+=1;
                    let limit=usize::min(remaining,4*1024*1024);
                    let old_path=if f.old_path.is_empty(){ &f.path } else { &f.old_path };
                    let old_ref=if !base.is_empty(){base}else if opts.staged{"HEAD"}else{""};
                    let old_ok=self.preview_blob(dir, &format!("{old_ref}:{old_path}"),limit).await;
                    remaining-=old_ok.as_ref().map_or(0,Vec::len);
                    let limit=limit.min(remaining);
                    let new_ok=if opts.staged {
                        self.preview_blob(dir,&format!(":{}",f.path),limit).await
                    }else{
                        crate::confined::read(dir,&f.path,limit).ok()
                    };
                    remaining-=new_ok.as_ref().map_or(0,Vec::len);
                    if old_ok.is_some() || new_ok.is_some() {
                        f.image_diff = Some(ImageDiffPayload {
                            mime: mime.to_string(),
                            old_bytes: old_ok.as_ref().map(|b| b.len() as u64).unwrap_or(0),
                            new_bytes: new_ok.as_ref().map(|b| b.len() as u64).unwrap_or(0),
                            old_base64: old_ok.map(|b| STANDARD.encode(b)).unwrap_or_default(),
                            new_base64: new_ok.map(|b| STANDARD.encode(b)).unwrap_or_default(),
                        });
                    }
                }
            }
        }

        // Pin comments to the actual patch displayed, including its before/after
        // blobs, checkout and scope. Images are not part of a textual review.
        for f in &mut files {
            if !f.preview.is_empty(){continue;}
            let mut h=Sha256::new();
            for s in [wt.id.as_str(),base,&f.path,&f.old_path,&f.raw_patch] {
                h.update((s.len() as u64).to_be_bytes());
                h.update(s.as_bytes());
            }
            h.update([u8::from(opts.staged),u8::from(opts.ignore_whitespace)]);
            f.review_revision=hex::encode(h.finalize());
        }
        let total_additions = files.iter().map(|f| f.additions).sum();
        let total_deletions = files.iter().map(|f| f.deletions).sum();
        Ok(GitDiffResult {
            worktree_id: wt.id,
            base_ref: opts.base_ref,
            staged: opts.staged,
            files,
            total_additions,
            total_deletions,
        })
    }

    async fn preview_blob(&self, dir:&Path, spec:&str, limit:usize)->Option<Vec<u8>>{
        let timeout = Duration::from_secs(8);
        let id=self.run_git(dir,&["rev-parse","--verify","--end-of-options",spec],None,&[],timeout).await.ok()?;
        let id=id.trim();
        if !matches!(id.len(),40|64) || !id.bytes().all(|b|b.is_ascii_hexdigit()){return None;}
        let size=self.run_git(dir,&["cat-file","-s",id],None,&[],timeout).await.ok()?;
        if size.trim().parse::<u64>().ok()? > limit as u64{return None;}
        self.run_git_bytes(dir,&["cat-file","blob",id],timeout).await.ok().filter(|b|b.len()<=limit)
    }

    fn synthesize_untracked_diff(dir: &Path, rel: &str) -> GitResult<GitFileDiff> {
        let file = crate::confined::open(dir, rel).map_err(|e| GitError::Fs(e.to_string()))?;
        let meta = file.metadata().map_err(|e| GitError::Fs(e.to_string()))?;
        if meta.len() > MAX_UNTRACKED_DIFF_BYTES {
            return Ok(synthetic_large_untracked_diff(rel, meta.len()));
        }
        let mut bytes =
            Vec::with_capacity((meta.len() as usize).min(MAX_UNTRACKED_DIFF_BYTES as usize));
        file.take(MAX_UNTRACKED_DIFF_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| GitError::Fs(e.to_string()))?;
        if bytes.len() as u64 > MAX_UNTRACKED_DIFF_BYTES {
            return Ok(synthetic_large_untracked_diff(rel, bytes.len() as u64));
        }
        if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
            return Ok(GitFileDiff {
                path: rel.to_string(),
                old_path: String::new(),
                status: DIFF_STATUS_BINARY.to_string(),
                additions: 0,
                deletions: 0,
                language: crate::diff_parser::language_for_path(rel).to_string(),
                hunks: Vec::new(),
                raw_patch: String::new(),
                preview: String::new(),
                counts_unknown: false,
                review_revision: String::new(),
                image_diff: None,
            });
        }
        let text = String::from_utf8_lossy(&bytes);
        let count = text.split_terminator('\n').take(diff_preview::MAX_PATCH_LINES+1).count();
        if count>diff_preview::MAX_PATCH_LINES {return Err(GitError::ReviewLimit)}
        let lines=text.split_terminator('\n');
        let mut raw = format!(
            "diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{count} @@\n"
        );
        for l in lines {
            raw.push('+');
            raw.push_str(l);
            raw.push('\n');
        }
        if count>0 && !text.ends_with('\n') {
            raw.push_str("\\ No newline at end of file\n");
        }
        let mut parsed = parse_unified_diff(&raw);
        let mut f = parsed.pop().unwrap_or_else(|| GitFileDiff {
            path: rel.to_string(),
            old_path: String::new(),
            status: DIFF_STATUS_ADDED.to_string(),
            additions: count as i32,
            deletions: 0,
            language: crate::diff_parser::language_for_path(rel).to_string(),
            hunks: Vec::new(),
            raw_patch: raw,
            preview: String::new(),
            counts_unknown: false,
            review_revision: String::new(),
            image_diff: None,
        });
        // The path here comes from Git's raw NUL-delimited ls-files output,
        // not the human-readable patch header (which may include tabs).
        f.path = rel.to_owned();
        f.old_path.clear();
        f.status = DIFF_STATUS_ADDED.to_string();
        Ok(f)
    }

    pub async fn stage(&self, worktree_id: &str, paths: &[String], all: bool) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "stage")?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        if all != paths.is_empty() || !paths.iter().all(|p| crate::confined::literal(p)){
            return Err(GitError::InvalidParams("choose explicit paths or select all".into()));
        }
        if all {
            self.require_merged_index(Path::new(&wt.path)).await?;
            self.run_git(Path::new(&wt.path), &["add", "-A"], None, &[], Duration::from_secs(60))
                .await?;
            return Ok(());
        }
        self.check_resolution(Path::new(&wt.path), paths).await?;
        let mut args = vec!["add", "--"];
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[("GIT_LITERAL_PATHSPECS","1")], Duration::from_secs(60))
            .await?;
        Ok(())
    }

    pub async fn unstage(&self, worktree_id: &str, paths: &[String], all: bool) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "unstage")?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        if all != paths.is_empty() || !paths.iter().all(|p| crate::confined::literal(p)){
            return Err(GitError::InvalidParams("choose explicit paths or select all".into()));
        }
        // Always pass a pathspec. A whole-repo reset without "--" would
        // also destroy merge state. Omitting the revision supports unborn HEAD.
        self.require_merged_index(Path::new(&wt.path)).await?;
        let mut args = vec!["reset", "--"];
        if all {
            args.push(".");
        }
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[("GIT_LITERAL_PATHSPECS","1")], Duration::from_secs(60))
            .await?;
        Ok(())
    }

    /// Stage a raw unified diff patch directly into the Git index.
    pub async fn apply_patch_stage(&self, worktree_id: &str, patch: &str) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "apply_patch_stage")?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        self.run_git(
            Path::new(&wt.path),
            &["apply", "--cached", "--unidiff-zero", "-"],
            Some(patch.as_bytes()),
            &[],
            Duration::from_secs(30),
        )
        .await?;
        Ok(())
    }

    /// Unstage a raw unified diff patch out of the Git index.
    pub async fn apply_patch_unstage(&self, worktree_id: &str, patch: &str) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "apply_patch_unstage")?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        self.run_git(
            Path::new(&wt.path),
            &["apply", "--cached", "--reverse", "--unidiff-zero", "-"],
            Some(patch.as_bytes()),
            &[],
            Duration::from_secs(30),
        )
        .await?;
        Ok(())
    }

    /// Discard a raw unified diff patch or a list of working-tree paths.
    pub async fn discard_changes(
        &self,
        worktree_id: &str,
        paths: &[String],
        patch: &str,
    ) -> GitResult<()> {
        self.discard_changes_with_guard(worktree_id, paths, patch, None).await
    }

    pub async fn discard_changes_with_guard(
        &self,
        worktree_id: &str,
        paths: &[String],
        patch: &str,
        held_guard: Option<&CheckoutExclusiveGuard>,
    ) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let _checkout_lease =
            self.verify_or_acquire_checkout_lease(&wt.id, "discard working-tree changes", held_guard)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        if !patch.trim().is_empty() {
            self.run_git(
                Path::new(&wt.path),
                &["apply", "--reverse", "--unidiff-zero", "-"],
                Some(patch.as_bytes()),
                &[],
                Duration::from_secs(30),
            )
            .await?;
            return Ok(());
        }
        if paths.is_empty() || !paths.iter().all(|p|crate::confined::literal(p)) {
            return Err(GitError::InvalidParams(
                "either patch or paths is required for git.discard".into(),
            ));
        }
        let mut args = vec!["checkout", "--"];
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[("GIT_LITERAL_PATHSPECS","1")], Duration::from_secs(30))
            .await?;
        Ok(())
    }

    pub async fn commit(&self, opts: CommitOptions) -> GitResult<CommitResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let _activity = self.try_checkout_activity(&wt.path, "commit")?;
        self.commit_inner(&wt, opts, None).await
    }

    /// A workflow already holds an exclusive checkout lease across the review
    /// and the commit. Reuse only the exact lease for this manager and path.
    pub async fn commit_reviewed(
        &self, opts: CommitOptions, review: CommitReview, lease:&CheckoutExclusiveGuard,
    )->GitResult<CommitResult>{
        let wt=self.git_worktree(&opts.worktree_id)?;
        if opts.expected_index_tree.is_empty() || opts.amend {
            return Err(GitError::Conflict("approved index is unavailable".into()));
        }
        self.verify_or_acquire_checkout_lease(&wt.id, "workflow commit",Some(lease))?;
        self.commit_inner(&wt, opts, Some(&review)).await
    }

    pub async fn draft_commit_message(&self, worktree_id: &str) -> GitResult<String> {
        let status=self.status(worktree_id).await?;
        let staged=status.files.iter().any(|f|f.staged);
        let files=status.files.iter().filter(|f|f.staged==staged).collect::<Vec<_>>();
        match files.as_slice(){
            []=>Err(GitError::InvalidParams("no changed files".into())),
            [file]=>{
                let code=if staged {&file.index_status}else{&file.worktree_status};
                let verb=match code.as_str(){"A"|"?"=>"Add","D"=>"Delete","R"=>"Rename","C"=>"Copy",_=>"Update"};
                let path=file.path.split_whitespace().collect::<Vec<_>>().join(" ");
                Ok(format!("{verb} {path}"))
            }
            _=>Ok(format!("Update {} files",files.len())),
        }
    }

    pub async fn list_branches(&self, repo_id: &str) -> GitResult<Vec<String>> {
        let repo = self.store.get_repository(repo_id)?;
        let out = self
            .run_git(
                Path::new(&repo.path),
                &["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
                None,
                &[],
                Duration::from_secs(15),
            )
            .await?;
        Ok(out
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect())
    }

    /// Idempotent crash-safe operation wrapper matching Go `RunOperation`.
    pub async fn run_operation<F, Fut>(
        &self,
        id: &str,
        request: &Value,
        run: F,
    ) -> GitResult<Value>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = GitResult<Value>>,
    {
        self.operations.fetch_add(1, Ordering::AcqRel);
        let _dec = OpCounterGuard(&self.operations);
        if id.is_empty() || id.len()>100 || !id.bytes().all(|b|b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
            return Err(GitError::InvalidParams("valid operation id required".into()));
        }
        let req_hash = hex::encode(Sha256::digest(serde_json::to_vec(request)
            .map_err(|_|GitError::InvalidParams("invalid operation payload".into()))?));
        let key=format!("git.operation.{id}");
        let mut op=StoredOperation{
            state:"running".to_string(),request:req_hash,result:None,error:String::new(),
        };
        let encode = |op:&StoredOperation|serde_json::to_string(op)
            .map_err(|_|GitError::Fs("operation receipt unavailable".into()));
        let reservation=encode(&op)?;
        // One atomic insert across all connections. Corrupt, uncertain or
        // pre-existing reservations must never re-execute a side effect.
        if !self.store.compare_and_set_meta(&key,None,&reservation)? {
            let raw=self.store.get_meta(&key)?;
            let prev:StoredOperation=serde_json::from_str(&raw)
                .map_err(|_|GitError::Conflict("invalid operation receipt; inspect the branch".into()))?;
            if prev.request != op.request {
                return Err(GitError::Conflict("operation already reserved for another request".into()));
            }
            return match prev.state.as_str(){
                "failed"=>Err(GitError::GitCommand(prev.error)),
                "done"=>prev.result.ok_or_else(||GitError::Conflict("operation receipt incomplete".into())),
                _=>Err(GitError::Conflict("operation already reserved. Check status".into())),
            };
        }
        let result=run().await;
        match &result {
            Ok(val)=>{op.state="done".into();op.result=Some(val.clone());}
            Err(_)=>{
                op.state="failed".into();
                // Hook output, user paths and remote URLs do not belong in kv_meta.
                op.error="Git operation was not confirmed. Check the branch before retrying.".into();
            }
        }
        if !self.store.compare_and_set_meta(&key,Some(&reservation),&encode(&op)?)? {
            return Err(GitError::Conflict("Git receipt changed; check the branch before retrying".into()));
        }
        result
    }

    async fn detect_default_branch(&self, dir: &Path) -> String {
        if let Ok(out) = self
            .run_git(
                dir,
                &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
                None,
                &[],
                Duration::from_secs(10),
            )
            .await
        {
            if let Some(branch) = out.trim().strip_prefix("origin/") {
                if !branch.is_empty() {
                    return branch.to_string();
                }
            }
        }
        self.current_branch(dir)
            .await
            .unwrap_or_else(|| "main".to_string())
    }

    /// Probe a scheduler's local checkout without reading contents or
    /// assuming "main" on detached, missing or moved checkouts.
    pub async fn workflow_branch(&self, dir:&Path, watch:bool)->Option<(String,String)>{
        let branch=self.current_branch(dir).await?;
        let head=if watch {
            let out=self.run_git(dir,&["rev-parse","--verify","HEAD"],None,&[("GIT_NO_LAZY_FETCH","1")],Duration::from_secs(4)).await.ok()?;
            let oid=out.trim();
            if !matches!(oid.len(),40|64) || !oid.bytes().all(|b|b.is_ascii_hexdigit()){return None;}
            oid.to_owned()
        } else {String::new()};
        Some((branch,head))
    }

    async fn current_branch(&self, dir: &Path) -> Option<String> {
        let out = self
            .run_git(
                dir,
                &["symbolic-ref", "--short", "HEAD"],
                None,
                &[],
                Duration::from_secs(10),
            )
            .await
            .ok()?;
        let trimmed = out.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    }

    async fn detect_remote_url(&self, dir: &Path) -> String {
        self.run_git(
            dir,
            &["remote", "get-url", "origin"],
            None,
            &[],
            Duration::from_secs(10),
        )
        .await
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
    }
}

fn synthetic_large_untracked_diff(rel: &str, size_bytes: u64) -> GitFileDiff {
    let size_kib = size_bytes / 1024;
    let limit_kib = MAX_UNTRACKED_DIFF_BYTES / 1024;
    let header = format!(
        "@@ -0,0 +1,1 @@ untracked file omitted ({size_kib} KiB > {limit_kib} KiB limit)"
    );
    let placeholder = format!(
        "[Untracked file omitted from inline diff preview: {size_bytes} bytes ({size_kib} KiB > {limit_kib} KiB limit)]"
    );
    GitFileDiff {
        path: rel.to_string(),
        old_path: String::new(),
        status: DIFF_STATUS_BINARY.to_string(),
        additions: 0,
        deletions: 0,
        language: crate::diff_parser::language_for_path(rel).to_string(),
        hunks: vec![GitDiffHunk {
            header,
            old_start: 0,
            old_count: 0,
            new_start: 1,
            new_count: 1,
            lines: vec![GitDiffLine {
                kind: DIFF_LINE_CONTEXT.to_string(),
                old_line: 0,
                new_line: 1,
                content: placeholder,
            }],
        }],
        raw_patch: String::new(),
        preview: "large".into(),
        counts_unknown: true,
        review_revision: String::new(),
        image_diff: None,
    }
}

struct OpCounterGuard<'a>(&'a AtomicI64);
impl Drop for OpCounterGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

fn expand_home(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    } else if raw == "~" {
        if let Some(home) = home_dir() {
            return home;
        }
    }
    PathBuf::from(raw)
}

pub(crate) fn validate_git_ref_arg(label: &str, value: &str, strict_branch: bool) -> GitResult<()> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains("@{")
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(GitError::InvalidParams(format!(
            "invalid {label}: {value:?}"
        )));
    }
    if strict_branch
        && (trimmed.contains("..")
            || trimmed.starts_with('/')
            || trimmed.ends_with('/')
            || trimmed.ends_with(".lock")
            || trimmed
                .chars()
                .any(|c| matches!(c, '~' | '^' | ':' | '?' | '*' | '[')))
    {
        return Err(GitError::InvalidParams(format!(
            "invalid {label}: {value:?}"
        )));
    }
    Ok(())
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "task".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

pub(crate) fn now_utc() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

async fn run_shell_command(cwd: &Path, command: &str, timeout: Duration) -> GitResult<String> {
    let (stdout, stderr, status) = crate::shell::run(cwd, command, timeout, crate::shell::Capture::Tail)
        .await.map_err(|e| GitError::GitCommand(e.to_string()))?;
    if !status.success() {
        return Err(GitError::GitCommand(format!("{status}: {}", String::from_utf8_lossy(&stderr))));
    }
    Ok(String::from_utf8_lossy(&stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command as StdCommand;

    #[tokio::test]
    async fn prover_yaml_setup_commands_require_sha256_trust_and_retrigger_on_tamper() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        for args in [
            vec!["init", "-b", "main"],
            vec!["config", "user.email", "test@prismrover.local"],
            vec!["config", "user.name", "Test"],
        ] {
            let st = StdCommand::new("git")
                .args(&args)
                .current_dir(&repo_dir)
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?} failed");
        }
        std::fs::write(
            repo_dir.join("prover.yaml"),
            "worktree:\n  setupCommands:\n    - \"echo ran-v1 > setup_marker.txt\"\n",
        )
        .unwrap();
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
        cfg.data_dir = tmp.path().to_string_lossy().into_owned();
        let mgr = GitManager::new(
            store.clone(),
            cfg,
            Product::embedded_prism_rover(),
            None,
        );
        let repo = mgr
            .open_workspace(repo_dir.to_str().unwrap(), "demo", "git")
            .await
            .unwrap();

        // 1. Untrusted prover.yaml MUST NOT run setupCommands and must return setup_trust_required.
        let res1 = mgr
            .create_worktree_detailed(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                branch: "wt/untrusted".into(),
                base_branch: "main".into(),
                name: "wt-untrusted".into(),
                target_id: "local".into(),
                run_setup: true,
                trust_setup: true,
            })
            .await
            .unwrap();
        assert!(mgr.trust_repo_setup(&repo.id, "", Some(&res1.worktree.id)).await.is_err());
        assert!(mgr.trust_repo_setup(&repo.id, "stale", Some(&res1.worktree.id)).await.is_err());
        let req1 = res1
            .setup_trust_required
            .expect("untrusted setupCommands must prompt");
        assert_eq!(req1.repo_id, repo.id);
        assert_eq!(req1.commands, vec!["echo ran-v1 > setup_marker.txt"]);
        assert!(
            !Path::new(&res1.worktree.path)
                .join("setup_marker.txt")
                .exists(),
            "untrusted setup command must NEVER execute"
        );

        // 2. Trusting the exact SHA-256 allows running setupCommands on the worktree & future worktrees.
        let (_trusted_sha, logs) = mgr
            .trust_repo_setup(&repo.id, &req1.sha256, Some(&res1.worktree.id))
            .await
            .unwrap();
        assert!(!logs.is_empty());
        assert!(Path::new(&res1.worktree.path)
            .join("setup_marker.txt")
            .is_file());

        let res2 = mgr
            .create_worktree_detailed(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                branch: "wt/trusted".into(),
                base_branch: "main".into(),
                name: "wt-trusted".into(),
                target_id: "local".into(),
                run_setup: true,
                trust_setup: false,
            })
            .await
            .unwrap();
        assert!(res2.setup_trust_required.is_none());
        assert!(Path::new(&res2.worktree.path)
            .join("setup_marker.txt")
            .is_file());

        // 3. Mutating prover.yaml changes its SHA-256 and MUST re-trigger the trust gate!
        std::fs::write(
            repo_dir.join("prover.yaml"),
            "worktree:\n  setupCommands:\n    - \"echo tampered > pwned.txt\"\n",
        )
        .unwrap();
        let res3 = mgr
            .create_worktree_detailed(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                branch: "wt/tampered".into(),
                base_branch: "main".into(),
                name: "wt-tampered".into(),
                target_id: "local".into(),
                run_setup: true,
                trust_setup: false,
            })
            .await
            .unwrap();
        let req3 = res3
            .setup_trust_required
            .expect("mutated prover.yaml must re-trigger trust gate");
        assert_ne!(req3.sha256, req1.sha256);
        assert!(
            !Path::new(&res3.worktree.path).join("pwned.txt").exists(),
            "tampered setup command must NEVER execute"
        );
    }

    #[test]
    fn synthesize_untracked_diff_caps_large_files_at_512_kib_without_oom() {
        let tmp = tempfile::tempdir().unwrap();
        // 1. Small UTF-8 file produces a normal added diff with line hunks.
        let small = tmp.path().join("small.txt");
        std::fs::write(&small, "line1\nline2\n").unwrap();
        let small_diff = GitManager::synthesize_untracked_diff(tmp.path(), "small.txt").unwrap();
        assert_eq!(small_diff.status, DIFF_STATUS_ADDED);
        assert_eq!(small_diff.additions, 2);
        assert!(!small_diff.hunks.is_empty());

        // 2. Large file (> 512 KiB) returns a synthetic placeholder diff hunk without reading content.
        let large_bytes = vec![b'A'; (MAX_UNTRACKED_DIFF_BYTES as usize) + 64 * 1024];
        std::fs::write(tmp.path().join("huge.log"), &large_bytes).unwrap();
        let large_diff = GitManager::synthesize_untracked_diff(tmp.path(), "huge.log").unwrap();
        assert_eq!(large_diff.path, "huge.log");
        assert_eq!(large_diff.status, DIFF_STATUS_BINARY);
        assert_eq!(large_diff.additions, 0);
        assert_eq!(large_diff.deletions, 0);
        assert!(large_diff.raw_patch.is_empty());
        assert_eq!(large_diff.hunks.len(), 1);
        assert!(large_diff.hunks[0].header.contains("512 KiB"));
    }

    #[tokio::test]
    async fn status_only_computes_index_tree_when_staged_and_diff_lists_untracked_files() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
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
        std::fs::write(repo_dir.join("base.txt"), "hello\n").unwrap();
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

        // 1. Clean repo skips `git write-tree`.
        let st_clean = mgr.status(&wt.id).await.unwrap();
        assert!(st_clean.clean);
        assert!(st_clean.index_tree.is_empty());

        // Forced index_tree still computes it on demand.
        let st_forced = mgr.status_with_index_tree(&wt.id, true).await.unwrap();
        assert!(!st_forced.index_tree.is_empty());

        // 2. Unstaged modification + untracked file still skips `git write-tree`.
        std::fs::write(repo_dir.join("base.txt"), "hello world\n").unwrap();
        std::fs::write(repo_dir.join("new_note.txt"), "untracked line\n").unwrap();
        let st_unstaged = mgr.status(&wt.id).await.unwrap();
        assert!(!st_unstaged.clean);
        assert!(st_unstaged.index_tree.is_empty());

        // `diff()` includes untracked files via `git ls-files` without calling `status`.
        let diff = mgr
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(diff.files.iter().any(|f| f.path == "base.txt"));
        assert!(diff.files.iter().any(|f| f.path == "new_note.txt" && f.additions == 1));

        // 3. Staging a file populates `index_tree` for safe commit verification.
        mgr.stage(&wt.id, &["base.txt".into()], false).await.unwrap();
        let index = repo_dir.join(".git/index");
        let before = std::fs::read(&index).unwrap();
        let st_staged = mgr.status(&wt.id).await.unwrap();
        assert_eq!(std::fs::read(index).unwrap(), before, "status refreshed the user's index");
        assert!(st_staged.files.iter().any(|f| f.staged));
        assert!(!st_staged.index_tree.is_empty());
    }

    #[tokio::test]
    async fn remove_worktree_stops_active_watcher() {
        let tmp = tempfile::tempdir().unwrap();
        let repo_dir = tmp.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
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
        std::fs::write(repo_dir.join("README.md"), "# demo\n").unwrap();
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
        let wt = mgr
            .create_worktree(CreateWorktreeOptions {
                repo_id: repo.id.clone(),
                name: "watch-rm".into(),
                branch: "wt/watch-rm".into(),
                base_branch: "main".into(),
                ..Default::default()
            })
            .await
            .unwrap();

        mgr.watch_worktree(&wt.id).unwrap();
        assert!(mgr.has_watcher(&wt.id));

        assert!(mgr.remove_worktree(&wt.id, false, true).await.unwrap());
        assert!(!mgr.has_watcher(&wt.id));
    }
}
