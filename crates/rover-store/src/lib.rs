//! Pure-Rust SQLite (bundled `rusqlite`, WAL mode) persistence and monotonic
//! event-sourcing store for PrismRover (`proverd`).
//!
//! 100% forward-compatible in-place with Go `proverd` SQLite databases (v1-v8),
//! applying additive v9 migrations for Rust v2 Context Engine, Token/Budget
//! Telemetry, Verification Gates, Orchestrator Tasks, Session DAG, Racing,
//! Automations, and Repo Memory.

pub mod chart_shares;
pub mod continuity;
pub mod cqrs;
pub mod decider;
mod ecosystem;
mod fts;
pub mod groups;
#[cfg(test)]
mod hardening_tests;
pub mod lifecycle;
mod migrations;
mod queries;
mod session_graph;
pub use session_graph::{DagNode,SessionDag};
pub mod queue;
pub mod schedules;
pub mod swarm;
mod triggers;
mod v2;
mod webhooks;
pub use webhooks::{WebhookAdmission,WebhookKey};

pub use cqrs::{
    canonical_json_digest, thread_stream_id, CommandReceipt, DomainEventRecord, OutboxJob,
    ScopedCommandReceipt, ScopedReceiptAdmission, ThreadCommandOutcome, ThreadProjectionSummary,
};
pub use decider::{
    decide, derive_clean_title_from_prompt, evolve, is_default_placeholder_title, replay,
    DeciderError, Decision, OutboxIntent, QueuedPromptItem, ThreadAggregate, ThreadCommand,
    ThreadDomainEvent, ThreadLifecycle,
};

pub use ecosystem::{
    AtomicSignalResolveOutcome, AtomicSignalResolveRequest, DurableWorkflowDef,
    DurableWorkflowRunRecord, DurableWorkflowStepRecord, EnvCooldownRecord,
    McpAppModelContextEntry, PressureDismissalRecord, WorkflowSignalDecisionRecord, WorkflowStartReceipt,
    MCP_APP_MODEL_CONTEXT_MAX_BYTES,
};
pub use fts::{build_safe_fts5_query, validate_vault_query, VaultDocInput, VaultDocStat, VaultFtsStats, VaultSearchHit, VaultVisibility};
pub use queries::{WorkbenchCounts, approval_result, question_result, DecisionCaller, DecisionChange, DecisionIntent, REQUEST_LIFETIME, QuestionReply, ChatWindow, CompactionGuard, ForkMessage, PromptReceipt, TurnArtifact, UtilityDialogue};
pub use swarm::{SwarmBoardPostRecord, SwarmMemberRecord, SwarmSessionRecord, SwarmTaskRecord};
pub use v2::{resolve_analytics_range, UsageFilter};

use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("store: not found")]
    NotFound,
    #[error("store: invalid input: {0}")]
    Invalid(String),
    #[error("store: sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("store: json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("store: io error: {0}")]
    Io(#[from] std::io::Error),
}

pub type StoreResult<T> = Result<T, StoreError>;

const READ_POOL_SIZE: usize = 3;

pub struct Store {
    // Drop read-only connections before the read-write connection so SQLite
    // can cleanly checkpoint and remove WAL sidecar files on shutdown.
    read_conns: Vec<Mutex<Connection>>,
    read_rr: AtomicUsize,
    pub(crate) conn: Mutex<Connection>,
    // Serialize the very short acceptance step with pause/edit. Never held
    // across provider, network or checkout creation awaits.
    pub(crate) trigger_admission: Mutex<()>,
    db_path: PathBuf,
}

impl Store {
    /// Opens (or creates) a SQLite database at `path` and applies pending migrations.
    /// Accepts `":memory:"` for an ephemeral in-memory database.
    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path_ref = path.as_ref();
        let path_str = path_ref.to_string_lossy();
        let is_memory = path_str == ":memory:" || path_str.starts_with("file::memory:");

        let database = if is_memory {
            path_ref.to_owned()
        } else {
            let parent = path_ref
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new("."));
            // Never chmod an existing parent (it may be a shared location).
            let mut dirs = std::fs::DirBuilder::new();
            dirs.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                dirs.mode(0o700);
            }
            dirs.create(parent)?;
            let name = path_ref
                .file_name()
                .ok_or_else(|| StoreError::Invalid("database filename required".into()))?;
            let database = parent.canonicalize()?.join(name);
            let mut create = std::fs::OpenOptions::new();
            create.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                create.mode(0o600);
            }
            if let Err(e) = create.open(&database) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(e.into());
                }
                let meta = database.symlink_metadata()?;
                if !meta.is_file() {
                    return Err(StoreError::Invalid(
                        "database must be a regular file".into(),
                    ));
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if meta.nlink() != 1 {
                        return Err(StoreError::Invalid(
                            "database has additional hard links".into(),
                        ));
                    }
                }
            }
            database
        };
        let conn = if is_memory {
            Connection::open_in_memory()?
        } else {
            Connection::open_with_flags(
                &database,
                OpenFlags::SQLITE_OPEN_READ_WRITE
                    | OpenFlags::SQLITE_OPEN_NO_MUTEX
                    | OpenFlags::SQLITE_OPEN_NOFOLLOW,
            )?
        };

        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000; PRAGMA cache_size = -16000; PRAGMA temp_store = MEMORY;",
        )?;
        // Fail closed before flipping journal mode or touching schema if DB is newer than supported.
        migrations::check_schema_version_compatible(&conn, migrations::MIGRATIONS)?;
        #[cfg(unix)]
        if !is_memory {
            use std::os::unix::fs::PermissionsExt;
            let file = std::fs::File::open(&database)?;
            if file.metadata()?.permissions().mode() & 0o077 != 0 {
                file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
        }
        if !is_memory {
            conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
        }

        let mut store = Self {
            read_conns: Vec::new(),
            read_rr: AtomicUsize::new(0),
            trigger_admission: Mutex::new(()),
            conn: Mutex::new(conn),
            db_path: database.clone(),
        };
        store.migrate()?;
        chart_shares::initialize(&store.lock_conn())?;

        if !is_memory {
            let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            let mut readers = Vec::with_capacity(READ_POOL_SIZE);
            for _ in 0..READ_POOL_SIZE {
                let rconn = Connection::open_with_flags(
                    &database,
                    flags | OpenFlags::SQLITE_OPEN_NOFOLLOW,
                )?;
                rconn.execute_batch(
                    "PRAGMA busy_timeout = 5000; PRAGMA cache_size = -8000; PRAGMA temp_store = MEMORY;",
                )?;
                readers.push(Mutex::new(rconn));
            }
            store.read_conns = readers;
        }

        Ok(store)
    }

    /// Opens an existing SQLite database strictly read-only without running migrations.
    /// Used for read-only recovery mode when inspecting backups or newer-schema databases.
    pub fn open_read_only(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path_ref = path.as_ref();
        if !path_ref.is_file() {
            return Err(StoreError::Invalid(format!(
                "read-only database does not exist: {}",
                path_ref.display()
            )));
        }
        let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(path_ref, flags)?;
        conn.execute_batch(
            "PRAGMA busy_timeout = 5000; PRAGMA cache_size = -8000; PRAGMA temp_store = MEMORY; PRAGMA query_only = ON;",
        )?;
        let rconn = Connection::open_with_flags(path_ref, flags)?;
        rconn.execute_batch(
            "PRAGMA busy_timeout = 5000; PRAGMA cache_size = -8000; PRAGMA temp_store = MEMORY; PRAGMA query_only = ON;",
        )?;
        Ok(Self {
            read_conns: vec![Mutex::new(rconn)],
            read_rr: AtomicUsize::new(0),
            trigger_admission: Mutex::new(()),
            conn: Mutex::new(conn),
            db_path: path_ref.to_path_buf(),
        })
    }

    pub fn open_in_memory() -> StoreResult<Self> {
        Self::open(":memory:")
    }

    pub fn path(&self) -> &Path {
        &self.db_path
    }

    pub(crate) fn lock_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().expect("store sqlite mutex poisoned")
    }

    pub(crate) fn lock_read_conn(&self) -> std::sync::MutexGuard<'_, Connection> {
        if self.read_conns.is_empty() {
            return self.lock_conn();
        }
        let idx = self.read_rr.fetch_add(1, Ordering::Relaxed) % self.read_conns.len();
        self.read_conns[idx]
            .lock()
            .expect("store sqlite read mutex poisoned")
    }
}

pub(crate) fn now_utc() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

pub(crate) fn bool_to_i64(b: bool) -> i64 {
    if b {
        1
    } else {
        0
    }
}
