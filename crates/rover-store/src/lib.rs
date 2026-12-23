//! Pure-Rust SQLite (bundled `rusqlite`, WAL mode) persistence and monotonic
//! event-sourcing store for PrismRover (`proverd`).
//!
//! 100% forward-compatible in-place with Go `proverd` SQLite databases (v1-v8),
//! applying additive v9 migrations for Rust v2 Context Engine, Token/Budget
//! Telemetry, Verification Gates, Orchestrator Tasks, Session DAG, Racing,
//! Automations, and Repo Memory.

mod ecosystem;
mod fts;
mod migrations;
mod queries;
mod v2;
#[cfg(test)]
mod hardening_tests;

pub use ecosystem::{
    DurableWorkflowDef, DurableWorkflowRunRecord, DurableWorkflowStepRecord, EnvCooldownRecord,
    McpAppModelContextEntry, PressureDismissalRecord, MCP_APP_MODEL_CONTEXT_MAX_BYTES,
};
pub use fts::{build_safe_fts5_query, VaultDocInput, VaultDocStat, VaultFtsStats, VaultSearchHit};
pub use queries::ForkMessage;

use chrono::Utc;
use rusqlite::Connection;
use std::path::{Path, PathBuf};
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

pub struct Store {
    pub(crate) conn: Mutex<Connection>,
    db_path: PathBuf,
}

impl Store {
    /// Opens (or creates) a SQLite database at `path` and applies pending migrations.
    /// Accepts `":memory:"` for an ephemeral in-memory database.
    pub fn open(path: impl AsRef<Path>) -> StoreResult<Self> {
        let path_ref = path.as_ref();
        let path_str = path_ref.to_string_lossy();
        let is_memory = path_str == ":memory:" || path_str.starts_with("file::memory:");

        let conn = if is_memory {
            Connection::open_in_memory()?
        } else {
            if let Some(parent) = path_ref.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = std::fs::set_permissions(
                            parent,
                            std::fs::Permissions::from_mode(0o700),
                        );
                    }
                }
            }
            Connection::open(path_ref)?
        };

        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 10000;")?;
        if !is_memory {
            conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
        }

        let store = Self {
            conn: Mutex::new(conn),
            db_path: path_ref.to_path_buf(),
        };
        store.migrate()?;
        Ok(store)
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
