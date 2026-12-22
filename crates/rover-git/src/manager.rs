//! Core Git worktree lifecycle, review operations (status, unified/hunk/image diff,
//! file & hunk stage/unstage/discard, commit, draft, push, branches), `prover.yaml`
//! shared directory links (Symlink/Junction) + `setupCommands`, and atomic
//! idempotent `run_operation`.

use crate::config::{home_dir, load_project_config, rand_hex, DaemonConfig};
use crate::diff_parser::{build_hunk_patch, mime_for_image, parse_unified_diff, DIFF_STATUS_ADDED};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chrono::Utc;
use rover_platform::Product;
use rover_protocol::{
    GitDiffResult, GitFileDiff, GitFileStatus, GitStatusResult, ImageDiffPayload, Repository,
    SharedDirectoryLink, StoredEvent, Worktree,
};
use rover_store::{Store, StoreError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::sync::Mutex as AsyncMutex;

#[derive(Debug, Error)]
pub enum GitError {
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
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

pub struct GitManager {
    pub(crate) store: Arc<Store>,
    pub(crate) cfg: DaemonConfig,
    pub(crate) product: Product,
    pub(crate) bus: Option<Arc<dyn EventPublisher>>,
    pub(crate) git_bin: String,
    registration: AsyncMutex<()>,
    operations: AtomicI64,
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    pub(crate) watchers: Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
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
            watchers: Mutex::new(HashMap::new()),
        }
    }

    pub fn has_work(&self) -> bool {
        self.operations.load(Ordering::Acquire) > 0
    }

    pub(crate) fn worktree_lock(&self, id: &str) -> Arc<AsyncMutex<()>> {
        let mut guard = self.locks.lock().expect("worktree locks poisoned");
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
        let mut cmd = Command::new(&self.git_bin);
        if !cwd.as_os_str().is_empty() && cwd != Path::new(".") {
            cmd.current_dir(cwd);
        }
        cmd.args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("LC_ALL", "C")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if stdin_bytes.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| GitError::GitCommand(format!("spawn git {:?}: {e}", args.first())))?;
        if let Some(input) = stdin_bytes {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(input).await;
                drop(stdin);
            }
        }
        let output = tokio::time::timeout(timeout, child.wait_with_output())
            .await
            .map_err(|_| GitError::GitCommand(format!("git {:?} timed out", args.first())))?
            .map_err(|e| GitError::GitCommand(format!("git {:?}: {e}", args.first())))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            return Err(GitError::GitCommand(format!(
                "git {} failed: {detail}",
                args.first().copied().unwrap_or("")
            )));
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
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let output = tokio::time::timeout(timeout, cmd.output())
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
        let actual_sha = crate::config::prover_yaml_sha256(repo_path)
            .ok_or_else(|| GitError::NotFound("prover.yaml not found in repository".into()))?;
        if !expected_sha256.trim().is_empty()
            && !actual_sha.eq_ignore_ascii_case(expected_sha256.trim())
        {
            return Err(GitError::Conflict(
                "prover.yaml changed since preview; please review again".into(),
            ));
        }
        let key = Self::setup_trust_meta_key(repo_path);
        self.store.set_meta(&key, &actual_sha)?;

        let mut logs = Vec::new();
        if let Some(wid) = worktree_id.filter(|s| !s.trim().is_empty()) {
            let wt = self.get_worktree(wid)?;
            if wt.repo_id != repo.id {
                return Err(GitError::InvalidParams("worktree does not belong to repo".into()));
            }
            if let Ok(Some(pc)) = load_project_config(repo_path) {
                if let Some(wt_cfg) = pc.worktree {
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

        let project_cfg = load_project_config(Path::new(&repo.path)).ok().flatten();
        let wt_base = project_cfg
            .as_ref()
            .and_then(|c| c.worktree.as_ref())
            .filter(|w| !w.base_dir.trim().is_empty())
            .map(|w| {
                let p = PathBuf::from(&w.base_dir);
                if p.is_absolute() {
                    p
                } else {
                    Path::new(&repo.path).join(p)
                }
            })
            .unwrap_or_else(|| {
                PathBuf::from(&self.cfg.data_dir)
                    .join("worktrees")
                    .join(&repo.id)
            });
        std::fs::create_dir_all(&wt_base).map_err(|e| GitError::Fs(e.to_string()))?;

        let wt_dir = wt_base.join(format!("{slug}-{}", rand_hex(3)));
        let wt_dir_str = wt_dir.to_string_lossy().into_owned();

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
                &["worktree", "add", &wt_dir_str, &branch],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;
        } else {
            self.run_git(
                Path::new(&repo.path),
                &["worktree", "add", "-b", &branch, &wt_dir_str, &base_branch],
                None,
                &[],
                Duration::from_secs(60),
            )
            .await?;
        }

        let canonical_wt = std::fs::canonicalize(&wt_dir).unwrap_or(wt_dir);
        let mut shared_links = Vec::new();
        let (setup_logs, setup_trust_required) =
            if let Some(wt_cfg) = project_cfg.as_ref().and_then(|c| c.worktree.as_ref()) {
            for rel in &wt_cfg.shared_directories {
                let clean = rel.trim().trim_matches('/');
                if clean.is_empty() || clean.contains("..") {
                    continue;
                }
                let src = Path::new(&repo.path).join(clean);
                let dst = canonical_wt.join(clean);
                if !src.exists() || dst.exists() {
                    continue;
                }
                if let Some(parent) = dst.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Ok(kind) = create_shared_link(&src, &dst) {
                    shared_links.push(SharedDirectoryLink {
                        relative_path: clean.to_string(),
                        source_path: src.to_string_lossy().into_owned(),
                        link_path: dst.to_string_lossy().into_owned(),
                        kind: kind.to_string(),
                    });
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
                    let yaml_sha = crate::config::prover_yaml_sha256(repo_path).unwrap_or_default();
                    let trusted = if opts.trust_setup && !yaml_sha.is_empty() {
                        let key = Self::setup_trust_meta_key(repo_path);
                        let _ = self.store.set_meta(&key, &yaml_sha);
                        true
                    } else {
                        self.is_repo_setup_trusted(repo_path, &yaml_sha)
                    };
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
        let wt = self.get_worktree(worktree_id)?;
        if wt.is_main {
            return Err(GitError::InvalidParams(
                "cannot remove the main checkout worktree".into(),
            ));
        }
        let repo = self.store.get_repository(&wt.repo_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;

        // Remove shared links first so `git worktree remove` never deletes shared targets.
        for link in &wt.shared_links {
            let p = Path::new(&link.link_path);
            if p.symlink_metadata().is_ok() {
                let _ = remove_shared_link(p);
            }
        }

        if Path::new(&wt.path).exists() {
            let mut args = vec!["worktree", "remove"];
            if force {
                args.push("--force");
            }
            args.push(&wt.path);
            let _ = self
                .run_git(Path::new(&repo.path), &args, None, &[], Duration::from_secs(60))
                .await;
        }
        let _ = self
            .run_git(
                Path::new(&repo.path),
                &["worktree", "prune"],
                None,
                &[],
                Duration::from_secs(30),
            )
            .await;

        if delete_branch && !wt.branch.is_empty() && wt.branch != repo.default_branch {
            let flag = if force { "-D" } else { "-d" };
            let _ = self
                .run_git(
                    Path::new(&repo.path),
                    &["branch", flag, &wt.branch],
                    None,
                    &[],
                    Duration::from_secs(15),
                )
                .await;
        }

        Ok(self.store.delete_worktree(&wt.id)?)
    }

    pub(crate) fn shared_directories_for(&self, wt: &Worktree) -> Vec<String> {
        let mut dirs: Vec<String> = wt
            .shared_links
            .iter()
            .map(|l| l.relative_path.trim_matches('/').to_string())
            .filter(|s| !s.is_empty())
            .collect();
        if let Ok(repo) = self.store.get_repository(&wt.repo_id) {
            if let Ok(Some(pc)) = load_project_config(Path::new(&repo.path)) {
                if let Some(wt_cfg) = pc.worktree {
                    for d in wt_cfg.shared_directories {
                        let clean = d.trim().trim_matches('/').to_string();
                        if !clean.is_empty() && !dirs.contains(&clean) {
                            dirs.push(clean);
                        }
                    }
                }
            }
        }
        dirs
    }

    // ========================================================================
    // Git Status, Unified / Hunk / Image Diff, Stage / Unstage / Discard
    // ========================================================================

    pub async fn status(&self, worktree_id: &str) -> GitResult<GitStatusResult> {
        let wt = self.git_worktree(worktree_id)?;
        let dir = Path::new(&wt.path);
        let out = self
            .run_git(
                dir,
                &["status", "--porcelain=v2", "--branch", "-z", "-uall"],
                None,
                &[],
                Duration::from_secs(30),
            )
            .await?;

        let mut res = GitStatusResult {
            index_tree: self
                .run_git(dir, &["write-tree"], None, &[], Duration::from_secs(15))
                .await
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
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
            if let Some(rest) = entry.strip_prefix("# branch.oid ") {
                if rest != "(initial)" {
                    res.head_sha = rest.to_string();
                }
            } else if let Some(rest) = entry.strip_prefix("# branch.head ") {
                if rest != "(detached)" {
                    res.branch = rest.to_string();
                }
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
                        index_status: if x == '.' { String::new() } else { x.to_string() },
                        worktree_status: if y == '.' { String::new() } else { y.to_string() },
                        staged: x != '.',
                        additions: 0,
                        deletions: 0,
                        binary: false,
                    });
                }
            } else if let Some(path) = entry.strip_prefix("? ") {
                res.files.push(GitFileStatus {
                    path: path.to_string(),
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
        Ok(res)
    }

    pub async fn diff(&self, opts: DiffOptions) -> GitResult<GitDiffResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let dir = Path::new(&wt.path);
        let mut args: Vec<&str> = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--find-renames",
            "-U3",
        ];
        if opts.ignore_whitespace {
            args.push("-w");
        }
        if opts.staged {
            args.push("--cached");
        }
        if !opts.base_ref.trim().is_empty() {
            args.push(opts.base_ref.trim());
        }
        args.push("--");
        if !opts.path.trim().is_empty() {
            args.push(opts.path.trim());
        }

        let raw = self
            .run_git(dir, &args, None, &[], Duration::from_secs(90))
            .await?;
        let mut files = parse_unified_diff(&raw);

        // Include untracked files when viewing unstaged worktree diff.
        if !opts.staged && opts.base_ref.trim().is_empty() {
            let status = self.status(&wt.id).await?;
            for st in status.files {
                if st.worktree_status != "?" {
                    continue;
                }
                if !opts.path.is_empty() && st.path != opts.path {
                    continue;
                }
                if files.iter().any(|f| f.path == st.path) {
                    continue;
                }
                if let Ok(full_diff) = self.synthesize_untracked_diff(dir, &st.path) {
                    files.push(full_diff);
                }
            }
        }

        // Populate Image Diff base64 payloads for binary image files.
        if opts.include_images {
            for f in &mut files {
                if let Some(mime) = mime_for_image(&f.path) {
                    let old_bytes = self
                        .run_git_bytes(
                            dir,
                            &["show", &format!("HEAD:{}", f.path)],
                            Duration::from_secs(15),
                        )
                        .await
                        .ok();
                    let new_bytes = std::fs::read(dir.join(&f.path)).ok();
                    const MAX_IMG: usize = 4 * 1024 * 1024;
                    let old_ok = old_bytes.filter(|b| b.len() <= MAX_IMG);
                    let new_ok = new_bytes.filter(|b| b.len() <= MAX_IMG);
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

    fn synthesize_untracked_diff(&self, dir: &Path, rel: &str) -> GitResult<GitFileDiff> {
        let full = dir.join(rel);
        let bytes = std::fs::read(&full).map_err(|e| GitError::Fs(e.to_string()))?;
        if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
            return Ok(GitFileDiff {
                path: rel.to_string(),
                old_path: String::new(),
                status: "binary".to_string(),
                additions: 0,
                deletions: 0,
                language: crate::diff_parser::language_for_path(rel).to_string(),
                hunks: Vec::new(),
                raw_patch: String::new(),
                image_diff: None,
            });
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.lines().collect();
        let count = lines.len();
        let mut raw = format!(
            "diff --git a/{rel} b/{rel}\nnew file mode 100644\n--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{count} @@\n"
        );
        for l in &lines {
            raw.push('+');
            raw.push_str(l);
            raw.push('\n');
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
            image_diff: None,
        });
        f.status = DIFF_STATUS_ADDED.to_string();
        Ok(f)
    }

    pub async fn stage(&self, worktree_id: &str, paths: &[String], all: bool) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        if all || paths.is_empty() {
            self.run_git(Path::new(&wt.path), &["add", "-A"], None, &[], Duration::from_secs(60))
                .await?;
            return Ok(());
        }
        let mut args = vec!["add", "--"];
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[], Duration::from_secs(60))
            .await?;
        Ok(())
    }

    pub async fn unstage(&self, worktree_id: &str, paths: &[String], all: bool) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        if all || paths.is_empty() {
            self.run_git(Path::new(&wt.path), &["reset", "HEAD"], None, &[], Duration::from_secs(60))
                .await?;
            return Ok(());
        }
        let mut args = vec!["reset", "HEAD", "--"];
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[], Duration::from_secs(60))
            .await?;
        Ok(())
    }

    /// Hunk-level Stage: applies ONLY hunk `hunk_index` of `path` into the Git index.
    pub async fn stage_hunk(
        &self,
        worktree_id: &str,
        path: &str,
        hunk_index: usize,
    ) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let diff = self
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                path: path.to_string(),
                staged: false,
                ..Default::default()
            })
            .await?;
        let file = diff
            .files
            .first()
            .ok_or_else(|| GitError::NotFound(format!("no unstaged diff for {path}")))?;
        let patch = build_hunk_patch(file, hunk_index)
            .ok_or_else(|| GitError::InvalidParams(format!("invalid hunk index {hunk_index}")))?;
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

    /// Hunk-level Unstage: reverses ONLY hunk `hunk_index` of `path` out of the Git index.
    pub async fn unstage_hunk(
        &self,
        worktree_id: &str,
        path: &str,
        hunk_index: usize,
    ) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let diff = self
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                path: path.to_string(),
                staged: true,
                ..Default::default()
            })
            .await?;
        let file = diff
            .files
            .first()
            .ok_or_else(|| GitError::NotFound(format!("no staged diff for {path}")))?;
        let patch = build_hunk_patch(file, hunk_index)
            .ok_or_else(|| GitError::InvalidParams(format!("invalid hunk index {hunk_index}")))?;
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

    /// Hunk-level Discard: reverts ONLY hunk `hunk_index` of `path` in the working tree.
    pub async fn discard_hunk(
        &self,
        worktree_id: &str,
        path: &str,
        hunk_index: usize,
    ) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let diff = self
            .diff(DiffOptions {
                worktree_id: wt.id.clone(),
                path: path.to_string(),
                staged: false,
                ..Default::default()
            })
            .await?;
        let file = diff
            .files
            .first()
            .ok_or_else(|| GitError::NotFound(format!("no unstaged diff for {path}")))?;
        let patch = build_hunk_patch(file, hunk_index)
            .ok_or_else(|| GitError::InvalidParams(format!("invalid hunk index {hunk_index}")))?;
        self.run_git(
            Path::new(&wt.path),
            &["apply", "--reverse", "--unidiff-zero", "-"],
            Some(patch.as_bytes()),
            &[],
            Duration::from_secs(30),
        )
        .await?;
        Ok(())
    }

    /// Stage a raw unified diff patch directly into the Git index.
    pub async fn apply_patch_stage(&self, worktree_id: &str, patch: &str) -> GitResult<()> {
        let wt = self.git_worktree(worktree_id)?;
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
        let wt = self.git_worktree(worktree_id)?;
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
        if paths.is_empty() {
            return Err(GitError::InvalidParams(
                "either patch or paths is required for git.discard".into(),
            ));
        }
        let mut args = vec!["checkout", "--"];
        for p in paths {
            args.push(p.as_str());
        }
        self.run_git(Path::new(&wt.path), &args, None, &[], Duration::from_secs(30))
            .await?;
        Ok(())
    }

    pub async fn commit(&self, opts: CommitOptions) -> GitResult<CommitResult> {
        let msg = opts.message.trim();
        if msg.is_empty() {
            return Err(GitError::InvalidParams("commit message is required".into()));
        }
        let wt = self.git_worktree(&opts.worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);

        if !opts.expected_index_tree.is_empty() {
            let cur_tree = self
                .run_git(dir, &["write-tree"], None, &[], Duration::from_secs(15))
                .await?
                .trim()
                .to_string();
            if cur_tree != opts.expected_index_tree {
                return Err(GitError::Conflict(
                    "staged index changed since preview; refresh diff before committing".into(),
                ));
            }
        }

        let mut args = vec!["commit", "-F", "-"];
        if opts.amend {
            args.push("--amend");
        }
        self.run_git(dir, &args, Some(msg.as_bytes()), &[], Duration::from_secs(60))
            .await?;
        let sha = self
            .run_git(dir, &["rev-parse", "HEAD"], None, &[], Duration::from_secs(10))
            .await?
            .trim()
            .to_string();
        let branch = self.current_branch(dir).await.unwrap_or_else(|| wt.branch.clone());
        let summary = msg.lines().next().unwrap_or("").to_string();
        Ok(CommitResult {
            commit_sha: sha,
            branch,
            summary,
        })
    }

    pub async fn draft_commit_message(&self, worktree_id: &str) -> GitResult<String> {
        let diff = self
            .diff(DiffOptions {
                worktree_id: worktree_id.to_string(),
                staged: true,
                ..Default::default()
            })
            .await?;
        let files = if diff.files.is_empty() {
            self.diff(DiffOptions {
                worktree_id: worktree_id.to_string(),
                staged: false,
                ..Default::default()
            })
            .await?
            .files
        } else {
            diff.files
        };
        if files.is_empty() {
            return Ok("chore: update workspace".to_string());
        }
        let scope = files[0]
            .path
            .split('/')
            .next()
            .unwrap_or("repo")
            .trim_end_matches(".rs")
            .trim_end_matches(".ts");
        let summary = if files.len() == 1 {
            format!("update {}", files[0].path)
        } else {
            format!("update {} files (+{} -{})", files.len(), files.iter().map(|f| f.additions).sum::<i32>(), files.iter().map(|f| f.deletions).sum::<i32>())
        };
        Ok(format!("feat({scope}): {summary}"))
    }

    pub async fn push(&self, opts: PushOptions) -> GitResult<PushResult> {
        let wt = self.git_worktree(&opts.worktree_id)?;
        let lock = self.worktree_lock(&wt.id);
        let _guard = lock.lock().await;
        let dir = Path::new(&wt.path);
        let remote = if opts.remote.is_empty() {
            "origin".to_string()
        } else {
            opts.remote
        };
        let branch = if opts.branch.is_empty() {
            self.current_branch(dir).await.unwrap_or_else(|| wt.branch.clone())
        } else {
            opts.branch
        };
        let mut args: Vec<&str> = vec!["push"];
        if opts.set_upstream {
            args.push("-u");
        }
        if opts.force_with_lease {
            args.push("--force-with-lease");
        }
        args.push(&remote);
        args.push(&branch);
        let out = self
            .run_git(dir, &args, None, &[], Duration::from_secs(120))
            .await?;
        Ok(PushResult {
            remote,
            branch,
            output: out,
        })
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
        if id.is_empty() {
            return run().await;
        }
        if id.len() > 100 {
            return Err(GitError::InvalidParams("invalid operation id".into()));
        }
        let req_hash = hex::encode(Sha256::digest(serde_json::to_vec(request).unwrap_or_default()));
        let lock = self.worktree_lock(&format!("op:{id}"));
        let _guard = lock.lock().await;
        let meta_key = format!("git.operation.{id}");

        if let Ok(raw) = self.store.get_meta(&meta_key) {
            if let Ok(prev) = serde_json::from_str::<StoredOperation>(&raw) {
                if prev.request != req_hash || prev.state == "running" {
                    return Err(GitError::Conflict(
                        "operation already reserved. Check status".into(),
                    ));
                }
                if prev.state == "failed" {
                    return Err(GitError::GitCommand(prev.error));
                }
                return Ok(prev.result.unwrap_or(Value::Null));
            }
        }

        let mut op = StoredOperation {
            state: "running".to_string(),
            request: req_hash,
            result: None,
            error: String::new(),
        };
        self.store.set_meta(
            &meta_key,
            &serde_json::to_string(&op).unwrap_or_default(),
        )?;

        match run().await {
            Ok(val) => {
                op.state = "done".to_string();
                op.result = Some(val.clone());
                self.store.set_meta(
                    &meta_key,
                    &serde_json::to_string(&op).unwrap_or_default(),
                )?;
                Ok(val)
            }
            Err(err) => {
                op.state = "failed".to_string();
                op.error = err.to_string();
                let _ = self.store.set_meta(
                    &meta_key,
                    &serde_json::to_string(&op).unwrap_or_default(),
                );
                Err(err)
            }
        }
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

#[cfg(unix)]
fn create_shared_link(src: &Path, dst: &Path) -> std::io::Result<&'static str> {
    std::os::unix::fs::symlink(src, dst)?;
    Ok("symlink")
}

#[cfg(windows)]
fn create_shared_link(src: &Path, dst: &Path) -> std::io::Result<&'static str> {
    if src.is_dir() {
        // Fallback to Windows directory junction (`mklink /J`) when unprivileged symlinks fail.
        if std::os::windows::fs::symlink_dir(src, dst).is_ok() {
            return Ok("symlink");
        }
        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &dst.to_string_lossy(),
                &src.to_string_lossy(),
            ])
            .status()?;
        if status.success() {
            return Ok("junction");
        }
        Err(std::io::Error::other("mklink /J failed"))
    } else {
        std::os::windows::fs::symlink_file(src, dst)?;
        Ok("symlink")
    }
}

fn remove_shared_link(path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if std::fs::remove_dir(path).is_ok() {
            return Ok(());
        }
    }
    std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path))
}

async fn run_shell_command(cwd: &Path, command: &str, timeout: Duration) -> GitResult<String> {
    #[cfg(windows)]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.args(["/C", command]);
        c
    };
    #[cfg(not(windows))]
    let mut cmd = {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", command]);
        c
    };
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| GitError::GitCommand(format!("setup command timed out: {command}")))?
        .map_err(|e| GitError::GitCommand(e.to_string()))?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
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
                trust_setup: false,
            })
            .await
            .unwrap();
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
}
