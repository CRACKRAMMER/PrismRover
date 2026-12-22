use crate::{now_utc, Store, StoreError, StoreResult};
use rusqlite::params;

struct Migration {
    version: i64,
    name: &'static str,
    sql: &'static str,
}

/// Migrations 1..=8 are kept byte-for-byte compatible with Go `proverd`
/// (`apps/daemon/internal/store/store.go`), so an existing Go `prover.db`
/// upgrades seamlessly in place to Rust v2 (migration 9+).
const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "initial_schema",
        sql: r#"
CREATE TABLE IF NOT EXISTS kv_meta (
	key        TEXT PRIMARY KEY,
	value      TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
	event_id   INTEGER PRIMARY KEY AUTOINCREMENT,
	stream     TEXT NOT NULL,
	method     TEXT NOT NULL,
	payload    TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_stream_id ON events(stream, event_id);

CREATE TABLE IF NOT EXISTS repositories (
	id             TEXT PRIMARY KEY,
	name           TEXT NOT NULL,
	path           TEXT NOT NULL UNIQUE,
	default_branch TEXT NOT NULL DEFAULT 'main',
	remote_url     TEXT NOT NULL DEFAULT '',
	added_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS worktrees (
	id                TEXT PRIMARY KEY,
	repo_id           TEXT NOT NULL,
	name              TEXT NOT NULL,
	branch            TEXT NOT NULL,
	base_branch       TEXT NOT NULL DEFAULT '',
	path              TEXT NOT NULL UNIQUE,
	target_id         TEXT NOT NULL DEFAULT 'local',
	is_main           INTEGER NOT NULL DEFAULT 0,
	shared_links_json TEXT NOT NULL DEFAULT '[]',
	status            TEXT NOT NULL DEFAULT 'ready',
	created_at        TEXT NOT NULL,
	FOREIGN KEY (repo_id) REFERENCES repositories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_worktrees_repo ON worktrees(repo_id);

CREATE TABLE IF NOT EXISTS ssh_targets (
	id              TEXT PRIMARY KEY,
	name            TEXT NOT NULL,
	host            TEXT NOT NULL,
	hostname        TEXT NOT NULL,
	user_name       TEXT NOT NULL,
	port            INTEGER NOT NULL DEFAULT 22,
	identity_file   TEXT NOT NULL DEFAULT '',
	proxy_jump      TEXT NOT NULL DEFAULT '',
	control_master  INTEGER NOT NULL DEFAULT 1,
	auto_bootstrap  INTEGER NOT NULL DEFAULT 1,
	remote_bin_path TEXT NOT NULL DEFAULT '~/.prover/bin/proverd',
	source          TEXT NOT NULL DEFAULT 'manual',
	updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pty_sessions (
	id          TEXT PRIMARY KEY,
	worktree_id TEXT NOT NULL DEFAULT '',
	target_id   TEXT NOT NULL DEFAULT 'local',
	title       TEXT NOT NULL,
	shell       TEXT NOT NULL,
	cwd         TEXT NOT NULL,
	cols        INTEGER NOT NULL,
	rows        INTEGER NOT NULL,
	pid         INTEGER NOT NULL DEFAULT 0,
	status      TEXT NOT NULL DEFAULT 'running',
	exit_code   INTEGER,
	created_at  TEXT NOT NULL,
	exited_at   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pty_worktree ON pty_sessions(worktree_id);

CREATE TABLE IF NOT EXISTS threads (
	id             TEXT PRIMARY KEY,
	worktree_id    TEXT NOT NULL,
	repo_id        TEXT NOT NULL,
	target_id      TEXT NOT NULL DEFAULT 'local',
	title          TEXT NOT NULL,
	provider       TEXT NOT NULL,
	model          TEXT NOT NULL DEFAULT '',
	status         TEXT NOT NULL DEFAULT 'idle',
	view_mode      TEXT NOT NULL DEFAULT 'chat',
	policy         TEXT NOT NULL DEFAULT 'supervised',
	pty_session_id TEXT NOT NULL DEFAULT '',
	turn_count     INTEGER NOT NULL DEFAULT 0,
	additions      INTEGER NOT NULL DEFAULT 0,
	deletions      INTEGER NOT NULL DEFAULT 0,
	input_tokens   INTEGER NOT NULL DEFAULT 0,
	output_tokens  INTEGER NOT NULL DEFAULT 0,
	created_at     TEXT NOT NULL,
	updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_worktree ON threads(worktree_id);

CREATE TABLE IF NOT EXISTS thread_events (
	id           TEXT PRIMARY KEY,
	event_id     INTEGER NOT NULL DEFAULT 0,
	thread_id    TEXT NOT NULL,
	turn         INTEGER NOT NULL DEFAULT 0,
	kind         TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	created_at   TEXT NOT NULL,
	FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_thread_events_tid ON thread_events(thread_id, event_id);

CREATE TABLE IF NOT EXISTS permissions (
	id           TEXT PRIMARY KEY,
	thread_id    TEXT NOT NULL,
	worktree_id  TEXT NOT NULL,
	node_id      TEXT NOT NULL,
	action_kind  TEXT NOT NULL,
	title        TEXT NOT NULL,
	description  TEXT NOT NULL DEFAULT '',
	command      TEXT NOT NULL DEFAULT '',
	file_path    TEXT NOT NULL DEFAULT '',
	diff_preview TEXT NOT NULL DEFAULT '',
	tool_name    TEXT NOT NULL DEFAULT '',
	source       TEXT NOT NULL DEFAULT 'native',
	status       TEXT NOT NULL DEFAULT 'pending',
	decision     TEXT NOT NULL DEFAULT '',
	reason       TEXT NOT NULL DEFAULT '',
	created_at   TEXT NOT NULL,
	resolved_at  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_permissions_status ON permissions(status, thread_id);

CREATE TABLE IF NOT EXISTS checkpoints (
	id            TEXT PRIMARY KEY,
	thread_id     TEXT NOT NULL,
	worktree_id   TEXT NOT NULL,
	turn          INTEGER NOT NULL,
	ref           TEXT NOT NULL,
	commit_sha    TEXT NOT NULL,
	summary       TEXT NOT NULL DEFAULT '',
	files_changed INTEGER NOT NULL DEFAULT 0,
	additions     INTEGER NOT NULL DEFAULT 0,
	deletions     INTEGER NOT NULL DEFAULT 0,
	created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON checkpoints(thread_id, turn);
"#,
    },
    Migration {
        version: 2,
        name: "add_thread_profile_id",
        sql: "ALTER TABLE threads ADD COLUMN profile_id TEXT NOT NULL DEFAULT '';",
    },
    Migration {
        version: 3,
        name: "paired_devices",
        sql: r#"
CREATE TABLE remote_listener(port INTEGER PRIMARY KEY CHECK(port BETWEEN 1 AND 65535));
CREATE TABLE paired_devices(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
  access TEXT NOT NULL CHECK(access IN ('view','control'))
);
"#,
    },
    Migration {
        version: 4,
        name: "thread_reasoning_effort",
        sql: "ALTER TABLE threads ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';",
    },
    Migration {
        version: 5,
        name: "codex_thread_binding",
        sql: "ALTER TABLE threads ADD COLUMN codex_thread_id TEXT NOT NULL DEFAULT '';",
    },
    Migration {
        version: 6,
        name: "workspace_kind",
        sql: "ALTER TABLE repositories ADD COLUMN kind TEXT NOT NULL DEFAULT 'git';",
    },
    Migration {
        version: 7,
        name: "thread_role",
        sql: "ALTER TABLE threads ADD COLUMN role_id TEXT NOT NULL DEFAULT '';",
    },
    Migration {
        version: 8,
        name: "folder_links",
        sql: r#"
CREATE TABLE folder_links (
  repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
  thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX folder_link_scope ON folder_links(repo_id,ifnull(thread_id,''),target_id);
"#,
    },
    Migration {
        version: 9,
        name: "v2_context_telemetry_orchestration",
        sql: r#"
ALTER TABLE threads ADD COLUMN claude_session_id TEXT NOT NULL DEFAULT '';
ALTER TABLE threads ADD COLUMN parent_thread_id TEXT NOT NULL DEFAULT '';
ALTER TABLE threads ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN estimated_cost_usd REAL;

CREATE TABLE IF NOT EXISTS context_compactions (
  id               TEXT PRIMARY KEY,
  thread_id        TEXT NOT NULL,
  turn             INTEGER NOT NULL DEFAULT 0,
  strategy         TEXT NOT NULL,
  reason           TEXT NOT NULL DEFAULT '',
  before_tokens    INTEGER NOT NULL DEFAULT 0,
  after_tokens     INTEGER NOT NULL DEFAULT 0,
  summary_markdown TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_compactions_thread ON context_compactions(thread_id, created_at);

CREATE TABLE IF NOT EXISTS usage_ledger (
  id                  TEXT PRIMARY KEY,
  thread_id           TEXT NOT NULL,
  repo_id             TEXT NOT NULL DEFAULT '',
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL DEFAULT '',
  turn                INTEGER NOT NULL DEFAULT 0,
  input_tokens        INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens       INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd  REAL NOT NULL DEFAULT 0.0,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_ledger(created_at);
CREATE INDEX IF NOT EXISTS idx_usage_thread ON usage_ledger(thread_id);

CREATE TABLE IF NOT EXISTS orchestrator_tasks (
  id           TEXT PRIMARY KEY,
  owner_id     TEXT NOT NULL,
  number       INTEGER NOT NULL,
  title        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'planned',
  thread_id    TEXT NOT NULL DEFAULT '',
  worktree_id  TEXT NOT NULL DEFAULT '',
  external_ref TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner ON orchestrator_tasks(owner_id, status);

CREATE TABLE IF NOT EXISTS dag_edges (
  id               TEXT PRIMARY KEY,
  parent_thread_id TEXT NOT NULL,
  parent_turn      INTEGER NOT NULL DEFAULT 0,
  child_thread_id  TEXT NOT NULL,
  checkpoint_id    TEXT NOT NULL DEFAULT '',
  label            TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dag_parent ON dag_edges(parent_thread_id);
CREATE INDEX IF NOT EXISTS idx_dag_child ON dag_edges(child_thread_id);

CREATE TABLE IF NOT EXISTS automation_triggers (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  name                TEXT NOT NULL,
  trigger_kind        TEXT NOT NULL,
  schedule_or_pattern TEXT NOT NULL DEFAULT '',
  prompt              TEXT NOT NULL DEFAULT '',
  enabled             INTEGER NOT NULL DEFAULT 1,
  max_budget_usd      TEXT,
  last_run_at         TEXT NOT NULL DEFAULT '',
  last_status         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_automations_owner ON automation_triggers(owner_id);

CREATE TABLE IF NOT EXISTS repo_memories (
  id              TEXT PRIMARY KEY,
  repo_id         TEXT NOT NULL,
  category        TEXT NOT NULL,
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  path_globs_json TEXT NOT NULL DEFAULT '[]',
  pinned          INTEGER NOT NULL DEFAULT 0,
  enabled         INTEGER NOT NULL DEFAULT 1,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_repo ON repo_memories(repo_id);

CREATE TABLE IF NOT EXISTS racing_sessions (
  id               TEXT PRIMARY KEY,
  repo_id          TEXT NOT NULL,
  prompt           TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'running',
  winner_thread_id TEXT NOT NULL DEFAULT '',
  candidates_json  TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_racing_repo ON racing_sessions(repo_id, created_at);

CREATE TABLE IF NOT EXISTS verification_reports (
  id             TEXT PRIMARY KEY,
  worktree_id    TEXT NOT NULL,
  thread_id      TEXT NOT NULL,
  turn           INTEGER NOT NULL DEFAULT 0,
  passed         INTEGER NOT NULL DEFAULT 0,
  auto_fix_round INTEGER NOT NULL DEFAULT 0,
  checks_json    TEXT NOT NULL DEFAULT '[]',
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verification_thread ON verification_reports(thread_id, created_at);
"#,
    },
    Migration {
        version: 10,
        name: "bots_and_rover_global_memories",
        sql: r#"
CREATE TABLE IF NOT EXISTS bots (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  icon           TEXT NOT NULL DEFAULT 'bot',
  system_prompt  TEXT NOT NULL DEFAULT '',
  repo_id        TEXT NOT NULL DEFAULT '',
  base_branch    TEXT NOT NULL DEFAULT '',
  provider       TEXT NOT NULL DEFAULT 'codex',
  model          TEXT NOT NULL DEFAULT '',
  profile_id     TEXT NOT NULL DEFAULT '',
  policy         TEXT NOT NULL DEFAULT 'auto',
  schedule_every TEXT NOT NULL DEFAULT '',
  trigger_kind   TEXT NOT NULL DEFAULT '',
  enabled        INTEGER NOT NULL DEFAULT 1,
  thread_id      TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bots_updated ON bots(updated_at);

CREATE TABLE IF NOT EXISTS global_memories (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  category   TEXT NOT NULL DEFAULT 'preference',
  content    TEXT NOT NULL DEFAULT '',
  pinned     INTEGER NOT NULL DEFAULT 1,
  source     TEXT NOT NULL DEFAULT 'manual',
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_global_memories_updated ON global_memories(updated_at);
"#,
    },
    Migration {
        version: 11,
        name: "provider_instances_and_adoption",
        sql: r#"
CREATE TABLE IF NOT EXISTS provider_instances (
  id               TEXT PRIMARY KEY,
  driver           TEXT NOT NULL,
  name             TEXT NOT NULL,
  enabled          INTEGER NOT NULL DEFAULT 1,
  accent_color     TEXT NOT NULL DEFAULT '',
  binary_override  TEXT NOT NULL DEFAULT '',
  config_home      TEXT NOT NULL DEFAULT '',
  env_json         TEXT NOT NULL DEFAULT '{}',
  api_profile_id   TEXT NOT NULL DEFAULT '',
  default_model    TEXT NOT NULL DEFAULT '',
  custom_models    TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_provider_instances_driver ON provider_instances(driver);

ALTER TABLE threads ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';
ALTER TABLE threads ADD COLUMN side_chat_parent_id TEXT NOT NULL DEFAULT '';
ALTER TABLE threads ADD COLUMN adopted_source TEXT NOT NULL DEFAULT '';

UPDATE threads SET view_mode = 'chat', pty_session_id = ''
WHERE view_mode != 'chat' OR pty_session_id != '';
"#,
    },
    Migration {
        version: 12,
        name: "paired_devices_allow_pending",
        sql: r#"
CREATE TABLE paired_devices_new(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
  access TEXT NOT NULL CHECK(access IN ('pending','view','control'))
);
INSERT INTO paired_devices_new(id, name, digest, fingerprint, access)
SELECT id, name, digest, fingerprint, access FROM paired_devices;
DROP TABLE paired_devices;
ALTER TABLE paired_devices_new RENAME TO paired_devices;
"#,
    },
    Migration {
        version: 13,
        name: "ecosystem_capabilities_v2",
        sql: r#"
CREATE TABLE IF NOT EXISTS vault_fts_docs (
  doc_id      TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  ref_id      TEXT NOT NULL DEFAULT '',
  thread_id   TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  file_path   TEXT NOT NULL DEFAULT '',
  mtime_ms    INTEGER NOT NULL DEFAULT 0,
  size_bytes  INTEGER NOT NULL DEFAULT 0,
  indexed_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_fts_docs_source ON vault_fts_docs(source_kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_vault_fts_docs_path ON vault_fts_docs(file_path);

CREATE VIRTUAL TABLE IF NOT EXISTS vault_fts USING fts5(
  doc_id UNINDEXED,
  title,
  body,
  source_kind UNINDEXED,
  ref_id UNINDEXED,
  thread_id UNINDEXED,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS review_tour_progress (
  tour_key    TEXT NOT NULL,
  stop_id     TEXT NOT NULL,
  repo_id     TEXT NOT NULL DEFAULT '',
  worktree_id TEXT NOT NULL DEFAULT '',
  head_sha    TEXT NOT NULL DEFAULT '',
  read_at     TEXT NOT NULL,
  PRIMARY KEY (tour_key, stop_id)
);
CREATE INDEX IF NOT EXISTS idx_review_tour_wt ON review_tour_progress(worktree_id, head_sha);

CREATE TABLE IF NOT EXISTS env_cooldowns (
  target_key         TEXT PRIMARY KEY,
  target_kind        TEXT NOT NULL,
  provider           TEXT NOT NULL DEFAULT '',
  cooldown_until     TEXT NOT NULL DEFAULT '',
  remaining_requests INTEGER NOT NULL DEFAULT -1,
  remaining_tokens   INTEGER NOT NULL DEFAULT -1,
  reason             TEXT NOT NULL DEFAULT '',
  updated_at         TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS durable_workflows (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  repo_id      TEXT NOT NULL DEFAULT '',
  base_branch  TEXT NOT NULL DEFAULT '',
  steps_json   TEXT NOT NULL DEFAULT '[]',
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_durable_workflows_updated ON durable_workflows(updated_at DESC);

CREATE TABLE IF NOT EXISTS durable_workflow_runs (
  id              TEXT PRIMARY KEY,
  workflow_id     TEXT NOT NULL,
  workflow_name   TEXT NOT NULL DEFAULT '',
  repo_id         TEXT NOT NULL DEFAULT '',
  worktree_id     TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'running',
  current_step    INTEGER NOT NULL DEFAULT 0,
  context_json    TEXT NOT NULL DEFAULT '{}',
  waiting_signal  TEXT NOT NULL DEFAULT '',
  signal_prompt   TEXT NOT NULL DEFAULT '',
  signal_deadline TEXT NOT NULL DEFAULT '',
  last_error      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  completed_at    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_durable_workflow_runs_status ON durable_workflow_runs(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS durable_workflow_steps (
  run_id       TEXT NOT NULL,
  step_index   INTEGER NOT NULL,
  step_id      TEXT NOT NULL,
  step_kind    TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'pending',
  output_json  TEXT NOT NULL DEFAULT '{}',
  error_text   TEXT NOT NULL DEFAULT '',
  started_at   TEXT NOT NULL DEFAULT '',
  completed_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, step_index)
);

CREATE TABLE IF NOT EXISTS mcp_app_model_context (
  thread_id  TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  server     TEXT NOT NULL DEFAULT '',
  tool       TEXT NOT NULL DEFAULT '',
  text       TEXT NOT NULL DEFAULT '',
  turn_seq   INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_app_ctx_thread ON mcp_app_model_context(thread_id, turn_seq);

CREATE TABLE IF NOT EXISTS host_pressure_dismissals (
  alert_key    TEXT PRIMARY KEY,
  dismissed_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL DEFAULT ''
);
"#,
    },
];

impl Store {
    pub(crate) fn migrate(&self) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        conn.execute_batch(
            r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
	version    INTEGER PRIMARY KEY,
	name       TEXT NOT NULL,
	applied_at TEXT NOT NULL
);
"#,
        )?;

        for m in MIGRATIONS {
            let exists: i64 = conn.query_row(
                "SELECT COUNT(1) FROM schema_migrations WHERE version = ?1",
                params![m.version],
                |row| row.get(0),
            )?;
            if exists > 0 {
                continue;
            }
            let tx = conn.transaction()?;
            tx.execute_batch(m.sql).map_err(|e| {
                StoreError::Invalid(format!("migration {} ({}): {e}", m.version, m.name))
            })?;
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![m.version, m.name, now_utc()],
            )?;
            tx.commit()?;
        }
        Ok(())
    }
}
