use crate::{now_utc, Store, StoreError, StoreResult};
use rusqlite::{params, Connection, OpenFlags};
use std::path::Path;

pub(crate) struct Migration {
    pub(crate) version: i64,
    pub(crate) name: &'static str,
    pub(crate) sql: &'static str,
}

/// Migrations 1..=8 are kept byte-for-byte compatible with Go `proverd`
/// (`apps/daemon/internal/store/store.go`), so an existing Go `prover.db`
/// upgrades seamlessly in place to Rust v2 (migration 9+).
pub(crate) const MIGRATIONS: &[Migration] = &[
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
    Migration {
        version: 14,
        name: "cqrs_event_sourcing_v1",
        sql: r#"
ALTER TABLE threads ADD COLUMN lifecycle TEXT NOT NULL DEFAULT 'active';
ALTER TABLE threads ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN queue_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE threads ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN removed_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN forked_turn INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS domain_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  stream_id      TEXT NOT NULL,
  stream_version INTEGER NOT NULL,
  event_type     TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  command_id     TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  UNIQUE(stream_id, stream_version)
);
CREATE INDEX IF NOT EXISTS idx_domain_events_stream ON domain_events(stream_id, stream_version);
CREATE INDEX IF NOT EXISTS idx_domain_events_cmd ON domain_events(command_id);

CREATE TABLE IF NOT EXISTS domain_snapshots (
  stream_id  TEXT PRIMARY KEY,
  version    INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS command_receipts (
  command_id   TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  status       TEXT NOT NULL,
  result_json  TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id               TEXT PRIMARY KEY,
  topic            TEXT NOT NULL,
  payload_json     TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'pending',
  attempts         INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER NOT NULL DEFAULT 5,
  lease_owner      TEXT NOT NULL DEFAULT '',
  lease_expires_at INTEGER NOT NULL DEFAULT 0,
  next_run_at      INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT NOT NULL DEFAULT '',
  dead_lettered_at TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_jobs_due ON outbox_jobs(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_outbox_jobs_lease ON outbox_jobs(status, lease_expires_at);
"#,
    },
    Migration {
        version: 15,
        name: "cross_framework_swarm_v1",
        sql: r#"
CREATE TABLE IF NOT EXISTS swarms (
  id                    TEXT PRIMARY KEY,
  repo_id               TEXT NOT NULL DEFAULT '',
  base_worktree_id      TEXT NOT NULL DEFAULT '',
  target_branch         TEXT NOT NULL DEFAULT '',
  title                 TEXT NOT NULL,
  goal                  TEXT NOT NULL DEFAULT '',
  coordinator_member_id TEXT NOT NULL DEFAULT '',
  status                TEXT NOT NULL DEFAULT 'active',
  max_turns             INTEGER NOT NULL DEFAULT 32,
  max_tokens            INTEGER NOT NULL DEFAULT 400000,
  used_turns            INTEGER NOT NULL DEFAULT 0,
  used_tokens           INTEGER NOT NULL DEFAULT 0,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS swarm_members (
  id             TEXT PRIMARY KEY,
  swarm_id       TEXT NOT NULL,
  name           TEXT NOT NULL,
  role           TEXT NOT NULL DEFAULT '',
  provider       TEXT NOT NULL,
  model          TEXT NOT NULL DEFAULT '',
  profile_id     TEXT NOT NULL DEFAULT '',
  instance_id    TEXT NOT NULL DEFAULT '',
  thread_id      TEXT NOT NULL DEFAULT '',
  worktree_id    TEXT NOT NULL DEFAULT '',
  workspace_mode TEXT NOT NULL DEFAULT 'inherit',
  policy         TEXT NOT NULL DEFAULT 'auto',
  state          TEXT NOT NULL DEFAULT 'waiting',
  last_seen_seq  INTEGER NOT NULL DEFAULT 0,
  turn_count     INTEGER NOT NULL DEFAULT 0,
  token_count    INTEGER NOT NULL DEFAULT 0,
  merge_status   TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE(swarm_id, name)
);
CREATE INDEX IF NOT EXISTS idx_swarm_members_swarm ON swarm_members(swarm_id);

CREATE TABLE IF NOT EXISTS swarm_board (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  swarm_id         TEXT NOT NULL,
  from_member      TEXT NOT NULL,
  mentions_json    TEXT NOT NULL DEFAULT '[]',
  kind             TEXT NOT NULL DEFAULT 'post',
  text             TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_swarm_board_swarm_seq ON swarm_board(swarm_id, seq);

CREATE TABLE IF NOT EXISTS swarm_tasks (
  id              TEXT PRIMARY KEY,
  swarm_id        TEXT NOT NULL,
  title           TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'pending',
  owner_member    TEXT NOT NULL DEFAULT '',
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  result_summary  TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_swarm_tasks_swarm ON swarm_tasks(swarm_id);
"#,
    },
    Migration {
        version: 16,
        name: "usage_analytics_and_perf_indexes",
        sql: r#"
ALTER TABLE usage_ledger ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_ledger ADD COLUMN cache_creation_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage_ledger ADD COLUMN worktree_id TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_ledger ADD COLUMN profile_id TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_ledger ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';
ALTER TABLE usage_ledger ADD COLUMN source TEXT NOT NULL DEFAULT 'turn';
ALTER TABLE usage_ledger ADD COLUMN reported_cost_usd REAL;
ALTER TABLE usage_ledger ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vault_fts_docs ADD COLUMN fts_rowid INTEGER;

CREATE INDEX IF NOT EXISTS idx_usage_repo_created ON usage_ledger(repo_id, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_provider_model_created ON usage_ledger(provider, model, created_at);
CREATE INDEX IF NOT EXISTS idx_usage_source_created ON usage_ledger(source, created_at);
CREATE INDEX IF NOT EXISTS idx_threads_repo ON threads(repo_id);
CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);
CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_permissions_thread_status ON permissions(thread_id, status);
CREATE INDEX IF NOT EXISTS idx_thread_events_thread_kind ON thread_events(thread_id, kind, event_id);
CREATE INDEX IF NOT EXISTS idx_verification_thread_created ON verification_reports(thread_id, created_at DESC);
"#,
    },
    Migration {
        version: 17,
        name: "command_receipts_and_outbox_leases",
        sql: r#"
ALTER TABLE outbox_jobs ADD COLUMN lease_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox_jobs ADD COLUMN effect_id TEXT NOT NULL DEFAULT '';
ALTER TABLE outbox_jobs ADD COLUMN command_id TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS command_receipt_ledger (
  subject      TEXT NOT NULL,
  command_id   TEXT NOT NULL,
  command_type TEXT NOT NULL,
  status       TEXT NOT NULL,
  target_json  TEXT NOT NULL DEFAULT '{}',
  input_digest TEXT NOT NULL DEFAULT '',
  auth_epoch   INTEGER NOT NULL DEFAULT 0,
  effect_id    TEXT NOT NULL DEFAULT '',
  turn         INTEGER,
  result_json  TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (subject, command_id)
);
CREATE INDEX IF NOT EXISTS idx_command_receipt_ledger_cmd ON command_receipt_ledger(command_id);
CREATE INDEX IF NOT EXISTS idx_command_receipt_ledger_status ON command_receipt_ledger(status, updated_at);
"#,
    },
    Migration {
        version: 18,
        name: "workflow_snapshots_and_automation_targets",
        sql: r#"
ALTER TABLE durable_workflows ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE durable_workflow_runs ADD COLUMN definition_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE durable_workflow_runs ADD COLUMN frozen_steps_json TEXT NOT NULL DEFAULT '';
ALTER TABLE durable_workflow_runs ADD COLUMN run_revision INTEGER NOT NULL DEFAULT 1;
ALTER TABLE durable_workflow_runs ADD COLUMN active_request_id TEXT NOT NULL DEFAULT '';
ALTER TABLE durable_workflow_runs ADD COLUMN active_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE durable_workflow_runs ADD COLUMN last_decision_id TEXT NOT NULL DEFAULT '';
ALTER TABLE durable_workflow_runs ADD COLUMN cancel_generation INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS workflow_signal_decisions (
  run_id        TEXT NOT NULL,
  request_id    TEXT NOT NULL,
  step_id       TEXT NOT NULL,
  attempt       INTEGER NOT NULL,
  decision_id   TEXT NOT NULL,
  approved      INTEGER NOT NULL,
  response_text TEXT NOT NULL DEFAULT '',
  actor         TEXT NOT NULL DEFAULT '',
  decided_at    TEXT NOT NULL,
  PRIMARY KEY (run_id, request_id)
);

ALTER TABLE automation_triggers ADD COLUMN repo_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN worktree_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN provider TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN mode TEXT NOT NULL DEFAULT 'reuse';
ALTER TABLE automation_triggers ADD COLUMN missed_policy TEXT NOT NULL DEFAULT 'skip';
ALTER TABLE automation_triggers ADD COLUMN target_status TEXT NOT NULL DEFAULT 'bound';
"#,
    },
    Migration {
        version: 19,
        name: "repository_memory_identity",
        sql: r#"
CREATE TABLE repo_memories_scoped (
  id              TEXT NOT NULL,
  repo_id         TEXT NOT NULL,
  category        TEXT NOT NULL,
  title           TEXT NOT NULL,
  content         TEXT NOT NULL,
  path_globs_json TEXT NOT NULL DEFAULT '[]',
  pinned          INTEGER NOT NULL DEFAULT 0,
  enabled         INTEGER NOT NULL DEFAULT 1,
  updated_at      TEXT NOT NULL,
  file_name       TEXT NOT NULL DEFAULT '',
  revision        TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (repo_id, id)
);
INSERT INTO repo_memories_scoped
    (id,repo_id,category,title,content,path_globs_json,pinned,enabled,updated_at)
 SELECT id,repo_id,category,title,content,path_globs_json,pinned,enabled,updated_at FROM repo_memories;
DROP TABLE repo_memories;
ALTER TABLE repo_memories_scoped RENAME TO repo_memories;
"#,
    },
    Migration {
        version: 20,
        name: "automation_session_binding",
        sql: r#"
ALTER TABLE automation_triggers ADD COLUMN thread_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN profile_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN model TEXT NOT NULL DEFAULT '';
-- An old project id identifies no particular conversation. Keep the definition
-- for re-binding and never deliver it to an arbitrary session.
UPDATE automation_triggers SET target_status = 'requiresBinding', enabled = 0
WHERE mode = 'reuse' AND NOT EXISTS (
  SELECT 1 FROM bots WHERE bots.id = automation_triggers.owner_id
     OR 'bot:' || bots.id = automation_triggers.owner_id
);
"#,
    },
    Migration {
        version: 21,
        name: "approval_scope_and_risk",
        sql: r#"
ALTER TABLE permissions ADD COLUMN single_use INTEGER NOT NULL DEFAULT 1;
ALTER TABLE permissions ADD COLUMN risk_level TEXT NOT NULL DEFAULT '';
"#,
    },
    Migration {
        version: 22,
        name: "thread_groups",
        sql: r#"
CREATE TABLE group_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  scope_id TEXT NOT NULL,
  revision INTEGER NOT NULL
);
INSERT INTO group_state VALUES(1,lower(hex(randomblob(16))),0);
CREATE TABLE thread_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL
);
CREATE TABLE group_members (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES thread_groups(id),
  revision INTEGER NOT NULL
);
CREATE INDEX group_members_by_group ON group_members(group_id);
CREATE TABLE group_changes (
  actor TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY(actor,operation_id)
);
CREATE TRIGGER group_forget_purged AFTER DELETE ON group_members BEGIN
  DELETE FROM thread_groups WHERE id=OLD.group_id AND NOT EXISTS(
    SELECT 1 FROM group_members WHERE group_id=OLD.group_id);
  UPDATE group_state SET revision=revision+1;
END;
"#,
    },
    Migration {
        version: 23,
        name: "task_scope_and_revision",
        sql: r#"
ALTER TABLE orchestrator_tasks ADD COLUMN repo_id TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestrator_tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orchestrator_tasks ADD COLUMN summary TEXT NOT NULL DEFAULT '';
ALTER TABLE orchestrator_tasks ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
-- A dangling or contradictory task stays unscoped. Never infer project
-- ownership from a title, owner name, or the currently open checkout.
UPDATE orchestrator_tasks AS t
SET repo_id=COALESCE((
  SELECT r.id FROM repositories r
    JOIN worktrees w ON w.repo_id=r.id
    LEFT JOIN threads th ON th.id=t.thread_id AND th.worktree_id=w.id AND th.repo_id=r.id
  WHERE (t.thread_id='' OR th.id IS NOT NULL)
    AND (t.worktree_id='' OR w.id=t.worktree_id)
    AND (t.worktree_id<>'' OR t.thread_id<>'')
),'');
CREATE INDEX idx_tasks_repo_status ON orchestrator_tasks(repo_id,status,updated_at);
"#,
    },
    Migration {
        version: 24,
        name: "private_continuations",
        sql: r#"
CREATE TABLE continuity (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  epoch INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE continuity_access (
  thread_id TEXT NOT NULL REFERENCES continuity(thread_id) ON DELETE CASCADE,
  device TEXT NOT NULL REFERENCES paired_devices(id) ON DELETE CASCADE,
  after_revision INTEGER NOT NULL,
  PRIMARY KEY(thread_id,device)
);
CREATE INDEX continuity_access_device ON continuity_access(device);
CREATE TRIGGER continuity_granted AFTER INSERT ON continuity_access BEGIN
  UPDATE continuity SET epoch=epoch+1 WHERE thread_id=NEW.thread_id;
END;
CREATE TRIGGER continuity_revoked AFTER DELETE ON continuity_access BEGIN
  UPDATE continuity SET epoch=epoch+1 WHERE thread_id=OLD.thread_id;
END;
CREATE TRIGGER continuity_demoted AFTER UPDATE OF access ON paired_devices
WHEN NEW.access!='control' BEGIN
  DELETE FROM continuity_access WHERE device=NEW.id;
END;
CREATE TRIGGER continuity_hidden AFTER UPDATE OF lifecycle ON threads
WHEN NEW.lifecycle NOT IN ('','active') BEGIN
  DELETE FROM continuity_access WHERE thread_id=NEW.id;
END;
CREATE TABLE continuity_versions (
  thread_id TEXT NOT NULL REFERENCES continuity(thread_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  object TEXT NOT NULL,
  parent INTEGER NOT NULL,
  author TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  content TEXT,
  PRIMARY KEY(thread_id,revision),
  UNIQUE(thread_id,author,operation_id)
);
CREATE INDEX continuity_heads ON continuity_versions(thread_id,object) WHERE content IS NOT NULL;
"#,
    },
    Migration {
        version: 25,
        name: "workflow_clocks_and_admission",
        sql: r#"
CREATE TABLE workflow_clocks (
 workflow_id TEXT PRIMARY KEY REFERENCES durable_workflows(id) ON DELETE CASCADE,
 version INTEGER NOT NULL, worktree_id TEXT NOT NULL,
 revision INTEGER NOT NULL, seq INTEGER NOT NULL, state TEXT NOT NULL,
 scope TEXT NOT NULL, settings TEXT NOT NULL,
 due INTEGER NOT NULL, cursor TEXT NOT NULL, note TEXT NOT NULL,
 touched INTEGER NOT NULL, last_run TEXT NOT NULL DEFAULT ''
);
CREATE INDEX workflow_due ON workflow_clocks(state,due);
CREATE TRIGGER workflow_clocks_revoke AFTER UPDATE OF version, enabled ON durable_workflows
WHEN OLD.version<>NEW.version OR NEW.enabled=0 BEGIN
 UPDATE workflow_clocks SET state='needsReview', note='changed', revision=revision+1
 WHERE workflow_id=NEW.id AND state='active';
END;
CREATE TABLE workflow_fires (
 run_id TEXT PRIMARY KEY REFERENCES durable_workflow_runs(id) ON DELETE CASCADE,
 workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, seq INTEGER NOT NULL,
 source_key TEXT NOT NULL, started INTEGER NOT NULL, scope TEXT NOT NULL,
 UNIQUE(workflow_id,revision,scope,seq),
 UNIQUE(workflow_id,revision,scope,source_key)
);
CREATE INDEX workflow_fires_time ON workflow_fires(workflow_id,started);
CREATE TABLE workflow_calls (
 run_id TEXT NOT NULL, step_id TEXT NOT NULL, account TEXT NOT NULL,
 started INTEGER NOT NULL, lease INTEGER NOT NULL,
 PRIMARY KEY(run_id,step_id)
);
CREATE INDEX workflow_account_time ON workflow_calls(account,started);
CREATE TABLE workflow_writes (
 run_id TEXT NOT NULL, step_id TEXT NOT NULL, worktree_id TEXT NOT NULL,
 output TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL,
 PRIMARY KEY(run_id, step_id)
);
CREATE UNIQUE INDEX workflow_one_write ON workflow_writes(worktree_id,output)
 WHERE status='unknown';
"#,
    },
    Migration {
        version: 26,
        name: "queue_sender_authority",
        sql: r#"
CREATE TABLE queue_device_epochs (
  device TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
);
INSERT INTO queue_device_epochs SELECT id,1 FROM paired_devices;
CREATE TRIGGER queue_new_device AFTER INSERT ON paired_devices BEGIN
  INSERT INTO queue_device_epochs(device,revision) VALUES(NEW.id,1)
   ON CONFLICT(device) DO UPDATE SET revision=revision+1;
END;
CREATE TRIGGER queue_device_change AFTER UPDATE OF access,digest,fingerprint ON paired_devices
WHEN OLD.access!=NEW.access OR OLD.digest!=NEW.digest OR OLD.fingerprint!=NEW.fingerprint BEGIN
  UPDATE queue_device_epochs SET revision=revision+1 WHERE device=NEW.id;
END;
CREATE TRIGGER queue_device_removed AFTER DELETE ON paired_devices BEGIN
  UPDATE queue_device_epochs SET revision=revision+1 WHERE device=OLD.id;
END;
CREATE INDEX IF NOT EXISTS expired_threads ON threads(removed_at,id) WHERE lifecycle='trashed';
"#,
    },
    Migration {
        version: 27,
        name: "trigger_definition_revision",
        sql: r#"
ALTER TABLE automation_triggers ADD COLUMN revision TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN instance_id TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN receiver_digest TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN source_cursor TEXT NOT NULL DEFAULT '';
ALTER TABLE automation_triggers ADD COLUMN next_due INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_triggers ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
-- No older host captured a verifiable receiver/profile. Retain definitions
-- and delivery history but require a single explicit rebind before running.
UPDATE automation_triggers SET revision=lower(hex(randomblob(16))),enabled=0,target_status='requiresBinding';
"#,
    },
    Migration {
        version: 28,
        name: "webhook_lifetime_and_receipts",
        sql: r#"
-- The legacy JSON map did not identify which instance of a rule it
-- belonged to. Never reactivate those credentials on a newly bound rule.
CREATE TABLE automation_webhook_keys (
  trigger_id TEXT PRIMARY KEY REFERENCES automation_triggers(id) ON DELETE CASCADE,
  secret TEXT NOT NULL,
  generation TEXT NOT NULL
);
CREATE TRIGGER invalidate_webhook_target AFTER UPDATE ON automation_triggers
WHEN NEW.trigger_kind<>'webhook' OR OLD.receiver_digest<>NEW.receiver_digest
   OR NEW.target_status<>'bound' OR OLD.prompt<>NEW.prompt
BEGIN
  DELETE FROM automation_webhook_keys WHERE trigger_id=OLD.id;
END;
CREATE TABLE automation_webhook_receipts (
  trigger_id TEXT NOT NULL REFERENCES automation_triggers(id) ON DELETE CASCADE,
  proof TEXT NOT NULL,
  delivery_id TEXT,
  received INTEGER NOT NULL,
  PRIMARY KEY(trigger_id, proof),
  UNIQUE(trigger_id, delivery_id)
);
CREATE INDEX webhook_receipt_expiry ON automation_webhook_receipts(received);
"#,
    },
    Migration {
        version: 29,
        name: "bot_trigger_binding",
        sql: r#"
-- Suspend linked rules in the same transaction as the bot change. An
-- innocent home-thread allocation only changes thread_id and updated_at.
CREATE TRIGGER pause_modified_bot_rules AFTER UPDATE ON bots
WHEN OLD.name<>NEW.name OR OLD.provider<>NEW.provider OR OLD.model<>NEW.model
  OR OLD.profile_id<>NEW.profile_id OR OLD.policy<>NEW.policy
  OR OLD.repo_id<>NEW.repo_id OR OLD.base_branch<>NEW.base_branch
  OR OLD.system_prompt<>NEW.system_prompt OR NEW.enabled=0
  OR (OLD.thread_id<>'' AND OLD.thread_id<>NEW.thread_id)
BEGIN
  UPDATE automation_triggers SET target_status='requiresBinding',enabled=0,
    revision=lower(hex(randomblob(16)))
  WHERE owner_id IN (OLD.id, 'bot:'||OLD.id);
END;
CREATE TRIGGER pause_deleted_bot_rules AFTER DELETE ON bots
BEGIN
  UPDATE automation_triggers SET target_status='requiresBinding',enabled=0,
    revision=lower(hex(randomblob(16)))
  WHERE owner_id IN (OLD.id, 'bot:'||OLD.id);
END;
"#,
    },
    Migration {
        version: 30,
        name: "verified_candidate_revision",
        sql: "ALTER TABLE verification_reports ADD COLUMN candidate_revision TEXT NOT NULL DEFAULT '';",
    },
    Migration {
        version: 31,
        name: "explicit_issue_checkout_origin",
        sql: r#"
CREATE TABLE issue_checkouts (
  worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL,
  branch TEXT NOT NULL,
  created_at TEXT NOT NULL,
  provider TEXT NOT NULL,
  issue_key TEXT NOT NULL
);
"#,
    },
    Migration {
        version: 32,
        name: "session_done_marker",
        sql: r#"
ALTER TABLE threads ADD COLUMN marked_done INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN done_revision INTEGER NOT NULL DEFAULT 0;
"#,
    },
];

pub(crate) fn check_schema_version_compatible(
    conn: &Connection,
    migrations: &[Migration],
) -> StoreResult<()> {
    let has_migrations_table: i64 = conn.query_row(
        "SELECT COUNT(1) FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
        [],
        |row| row.get(0),
    )?;
    if has_migrations_table == 0 {
        return Ok(());
    }
    let max_supported = migrations.iter().map(|m| m.version).max().unwrap_or(0);
    let db_max_version: Option<i64> =
        conn.query_row("SELECT MAX(version) FROM schema_migrations", [], |row| {
            row.get(0)
        })?;
    if let Some(current_version) = db_max_version {
        if current_version > max_supported {
            return Err(StoreError::Invalid(format!(
                "database schema version {current_version} is newer than supported version {max_supported}; open in read-only recovery mode"
            )));
        }
    }
    Ok(())
}

fn sanitize_backup_tag(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "migration".to_string()
    } else {
        cleaned
    }
}

pub(crate) fn verify_sqlite_backup(
    backup_path: &Path,
    expected_min_migrations: i64,
    expected_max_version: i64,
) -> StoreResult<()> {
    let meta = std::fs::metadata(backup_path).map_err(|e| {
        StoreError::Invalid(format!(
            "pre-migration backup unreadable at {}: {e}",
            backup_path.display()
        ))
    })?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(StoreError::Invalid(format!(
            "pre-migration backup is empty or not a regular file: {}",
            backup_path.display()
        )));
    }

    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let backup_conn = Connection::open_with_flags(backup_path, flags).map_err(|e| {
        StoreError::Invalid(format!(
            "pre-migration backup failed to open read-only at {}: {e}",
            backup_path.display()
        ))
    })?;

    let mut stmt = backup_conn.prepare("PRAGMA integrity_check").map_err(|e| {
        StoreError::Invalid(format!(
            "pre-migration backup integrity check prepare failed: {e}"
        ))
    })?;
    let integrity_rows: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| {
            StoreError::Invalid(format!(
                "pre-migration backup integrity check query failed: {e}"
            ))
        })?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| {
            StoreError::Invalid(format!(
                "pre-migration backup integrity check read failed: {e}"
            ))
        })?;
    if integrity_rows.is_empty() || integrity_rows.iter().any(|r| r != "ok") {
        return Err(StoreError::Invalid(format!(
            "pre-migration backup failed integrity_check: {}",
            integrity_rows.join("; ")
        )));
    }

    let (count, max_ver): (i64, Option<i64>) = backup_conn
        .query_row(
            "SELECT COUNT(1), MAX(version) FROM schema_migrations",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|e| {
            StoreError::Invalid(format!(
                "pre-migration backup missing valid schema_migrations table: {e}"
            ))
        })?;
    if count <= 0 || count < expected_min_migrations || max_ver != Some(expected_max_version) {
        return Err(StoreError::Invalid(format!(
            "pre-migration backup schema_migrations verification failed: count={count} (expected >={expected_min_migrations}), max_version={max_ver:?} (expected Some({expected_max_version}))"
        )));
    }

    Ok(())
}

impl Store {
    fn backup_database_before_migration(
        &self,
        conn: &Connection,
        tag: &str,
        expected_migrations: i64,
        expected_max_version: i64,
        backup_dir_override: Option<&Path>,
    ) -> StoreResult<Option<String>> {
        let path_str = self.db_path.to_string_lossy();
        let is_memory = path_str == ":memory:" || path_str.starts_with("file::memory:");
        if is_memory {
            return Ok(None);
        }
        if !self.db_path.is_file() {
            return Err(StoreError::Invalid(format!(
                "pre-migration backup aborted: database file missing at {}",
                self.db_path.display()
            )));
        }

        let target_dir = match backup_dir_override {
            Some(dir) => dir.to_path_buf(),
            None => match self.db_path.parent() {
                Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
                _ => Path::new(".").to_path_buf(),
            },
        };
        if !target_dir.is_dir() {
            return Err(StoreError::Invalid(format!(
                "pre-migration backup aborted: backup directory is unavailable: {}",
                target_dir.display()
            )));
        }

        let ts = chrono::Utc::now().format("%Y%m%d%H%M%S%3f");
        let file_name = self
            .db_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("prover.db");
        let safe_tag = sanitize_backup_tag(tag);
        let mut backup_path = target_dir.join(format!("{file_name}.{safe_tag}.{ts}.bak"));
        let mut suffix = 0u32;
        while backup_path.exists() {
            suffix += 1;
            backup_path = target_dir.join(format!("{file_name}.{safe_tag}.{ts}.{suffix}.bak"));
        }

        // Reserve an exclusive, private file before SQLite writes the first
        // page. A predictable ".tmp" filename might belong to another run.
        let tmp = tempfile::Builder::new()
            .prefix(".migration-")
            .tempfile_in(&target_dir)?;
        let tmp_path = tmp.into_temp_path();
        let destination = tmp_path
            .to_str()
            .ok_or_else(|| StoreError::Invalid("backup path is not valid UTF-8".into()))?;
        conn.execute("VACUUM INTO ?1", params![destination])
            .map_err(|e| {
                StoreError::Invalid(format!("pre-migration backup failed for {safe_tag}: {e}"))
            })?;
        verify_sqlite_backup(tmp_path.as_ref(), expected_migrations, expected_max_version)?;
        tmp_path
            .persist_noclobber(&backup_path)
            .map_err(|e| StoreError::Io(e.error))?;

        Ok(Some(backup_path.to_string_lossy().into_owned()))
    }

    pub(crate) fn migrate(&self) -> StoreResult<()> {
        self.apply_migrations(MIGRATIONS, None)
    }

    pub(crate) fn apply_migrations(
        &self,
        migrations: &[Migration],
        backup_dir_override: Option<&Path>,
    ) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        check_schema_version_compatible(&conn, migrations)?;

        const LEDGER: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
	version    INTEGER PRIMARY KEY,
	name       TEXT NOT NULL,
	applied_at TEXT NOT NULL
);
"#;
        // A pristine DB has no state to recover. Create the complete schema
        // atomically, instead of copying the intermediate empty database at
        // every step. Any existing schema still takes the full upgrade path.
        const EMPTY: &str = "SELECT NOT EXISTS(SELECT 1 FROM sqlite_master)";
        if conn.query_row(EMPTY, [], |row| row.get::<_, bool>(0))? {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if tx.query_row(EMPTY, [], |row| row.get::<_, bool>(0))? {
                tx.execute_batch(LEDGER)?;
                for migration in migrations {
                    Self::apply_one(&tx, migration, None)?;
                }
                tx.commit()?;
                return Ok(());
            }
            tx.rollback()?;
            check_schema_version_compatible(&conn, migrations)?;
        }
        conn.execute_batch(LEDGER)?;

        for m in migrations {
            let exists: i64 = conn.query_row(
                "SELECT COUNT(1) FROM schema_migrations WHERE version = ?1",
                params![m.version],
                |row| row.get(0),
            )?;
            if exists > 0 {
                continue;
            }
            let backup_created = if m.version >= 14 {
                let (had_prior, prior_max): (i64, Option<i64>) = conn.query_row(
                    "SELECT COUNT(1), MAX(version) FROM schema_migrations WHERE version < ?1",
                    params![m.version],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )?;
                if had_prior > 0 {
                    // Preserve legacy tag prefixes for v14..=16 compatibility, and automatically
                    // assign descriptive `pre-v{version}-{name}` tags for all future migrations >= 17.
                    let tag = match m.version {
                        14 => "pre-cqrs-es".to_string(),
                        15 => "pre-swarm-v1".to_string(),
                        16 => "pre-usage-perf-v16".to_string(),
                        _ => format!("pre-v{}-{}", m.version, sanitize_backup_tag(m.name)),
                    };
                    let expected_max = prior_max.unwrap_or(0);
                    self.backup_database_before_migration(
                        &conn,
                        &tag,
                        had_prior,
                        expected_max,
                        backup_dir_override,
                    )?
                } else {
                    None
                }
            } else {
                None
            };

            let tx = conn.transaction()?;
            Self::apply_one(&tx, m, backup_created.as_deref())?;
            tx.commit()?;
        }
        Ok(())
    }

    fn apply_one(
        tx: &rusqlite::Transaction<'_>,
        m: &Migration,
        backup_created: Option<&str>,
    ) -> StoreResult<()> {
        tx.execute_batch(m.sql).map_err(|e| {
            StoreError::Invalid(format!("migration {} ({}): {e}", m.version, m.name))
        })?;
        if m.version == 14 {
            crate::cqrs::backfill_legacy_threads_into_es(tx)?;
        }
        if let Some(backup_path) = backup_created {
            let now = now_utc();
            let version_key = format!("migration.v{}.backup", m.version);
            tx.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![version_key, backup_path, now],
            )?;
            tx.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES ('cqrs.last_migration_backup', ?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![backup_path, now],
            )?;
            tx.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES ('last_migration_backup', ?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![backup_path, now],
            )?;
        }
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            params![m.version, m.name, now_utc()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VaultDocInput;
    use rover_protocol::{Repository, Thread, ThreadEvent, Worktree};
    use serde_json::json;
    use tempfile::tempdir;

    fn build_db_up_to(db_path: &Path, max_version: i64) {
        let conn = Connection::open(db_path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
            .unwrap();
        conn.execute_batch(
            "CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);",
        )
        .unwrap();
        for m in MIGRATIONS.iter().filter(|m| m.version <= max_version) {
            conn.execute_batch(m.sql).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, '2026-12-01T00:00:00Z')",
                params![m.version, m.name],
            )
            .unwrap();
        }
    }

    #[test]
    fn legacy_memory_identity_and_ambiguous_automation_survive_upgrade() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("before.db");
        build_db_up_to(&path, 18);
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("INSERT INTO repo_memories VALUES
            ('shared', 'repo_a', 'convention', 'Title', 'original', '[\"src/**\"]', 1, 0, 'then');
            INSERT INTO automation_triggers
            (id, owner_id, name, trigger_kind, schedule_or_pattern, prompt, enabled, last_run_at, last_status)
            VALUES ('auto', 'repo_a', 'Nightly', 'cron', '0 0 * * *', 'preserve', 1, '', '');").unwrap();
        drop(conn);
        let store = Store::open(&path).unwrap();
        let mut old = store.list_repo_memories("repo_a").unwrap().pop().unwrap();
        assert_eq!(old.content, "original");
        assert!(old.pinned && !old.enabled && old.revision.is_empty());
        assert_eq!(old.path_globs, vec!["src/**"]);
        old.repo_id = "repo_b".into();
        old.content = "independent".into();
        store.upsert_repo_memory(old).unwrap();
        assert_eq!(store.list_repo_memories("").unwrap().len(), 2);
        assert!(store.delete_repo_memory("repo_b", "shared").unwrap());
        assert_eq!(
            store.list_repo_memories("repo_a").unwrap()[0].content,
            "original"
        );
        let t = &store.list_automation_triggers("").unwrap()[0];
        assert_eq!(t.prompt, "preserve");
        assert!(!t.enabled && t.target_status == "requiresBinding");
        drop(store);
        assert_eq!(
            Store::open(&path)
                .unwrap()
                .list_repo_memories("")
                .unwrap()
                .len(),
            1
        );
    }

    fn list_bak_files(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".bak"))
            .collect();
        out.sort();
        out
    }

    #[test]
    fn pristine_bootstrap_is_atomic_and_creates_no_intermediate_snapshot() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("fresh.sqlite");
        let store = Store {
            trigger_admission:std::sync::Mutex::new(()),
            read_conns: Vec::new(),
            conn: std::sync::Mutex::new(Connection::open(&path).unwrap()),
            read_rr: std::sync::atomic::AtomicUsize::new(0),
            db_path: path.clone(),
        };
        let broken = [
            Migration {
                version: 1,
                name: "start",
                sql: "CREATE TABLE sample(id INTEGER);",
            },
            Migration {
                version: 2,
                name: "fail",
                sql: "INSERT INTO not_found VALUES (1);",
            },
        ];
        assert!(store.apply_migrations(&broken, None).is_err());
        let tables: i64 = store
            .lock_conn()
            .query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tables, 0);
        drop(store);
        let clean = Store::open(&path).unwrap();
        let version: i64 = clean
            .lock_conn()
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(version, MIGRATIONS.last().unwrap().version);
        drop(clean);
        drop(Store::open(&path).unwrap());
        assert!(list_bak_files(dir.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn database_is_private_without_changing_parent_permissions_or_following_links() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempdir().unwrap();
        let root = dir.path();
        let path = root.join("store.db");
        std::fs::set_permissions(root, std::fs::Permissions::from_mode(0o750)).unwrap();
        let store = Store::open(&path).unwrap();
        let mode = |file: &Path| file.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(root), 0o750);
        assert_eq!(mode(&path), 0o600);
        assert_eq!(mode(&root.join("store.db-wal")), 0o600);
        drop(store);
        symlink(&path, root.join("via-link")).unwrap();
        assert!(Store::open(root.join("via-link")).is_err());
        std::fs::hard_link(&path, root.join("secondary")).unwrap();
        assert!(Store::open(root.join("secondary")).is_err());
    }

    #[test]
    fn p1_58_migration_is_idempotent_when_run_twice() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("idempotent_upgrade.sqlite");
        build_db_up_to(&db_path, 13);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO threads (id, worktree_id, repo_id, title, provider, status, turn_count, created_at, updated_at)
                 VALUES ('th_idem', 'wt_1', 'repo_1', 'Idempotent Thread', 'codex', 'idle', 3, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (stream, method, payload, created_at)
                 VALUES ('thread:th_idem', 'thread.event', '{\"step\":1}', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES ('custom.cursor', '42', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        let first = Store::open(&db_path).unwrap();
        let backups_after_first = list_bak_files(dir.path());
        let expected_backups = MIGRATIONS.iter().filter(|m| m.version >= 14).count();
        let latest_ver = MIGRATIONS.last().expect("non-empty migrations").version;
        assert_eq!(
            backups_after_first.len(),
            expected_backups,
            "every migration >= v14 creates one verified backup"
        );
        let last_backup_first = first.get_meta("cqrs.last_migration_backup").unwrap();
        let latest_backup = first
            .get_meta(&format!("migration.v{latest_ver}.backup"))
            .unwrap();
        assert_eq!(last_backup_first, latest_backup);
        assert_eq!(
            first.get_meta("last_migration_backup").unwrap(),
            latest_backup
        );
        let latest_cursor_first = first.latest_event_id().unwrap();
        drop(first);

        // Migrate a second time by reopening AND explicitly invoking migrate().
        let second = Store::open(&db_path).unwrap();
        second.migrate().unwrap();
        let backups_after_second = list_bak_files(dir.path());
        assert_eq!(
            backups_after_second, backups_after_first,
            "second migration pass must be a no-op and create zero extra backups"
        );
        assert_eq!(
            second.get_meta("cqrs.last_migration_backup").unwrap(),
            last_backup_first
        );
        assert_eq!(second.get_meta("custom.cursor").unwrap(), "42");
        assert_eq!(second.latest_event_id().unwrap(), latest_cursor_first);
        assert_eq!(
            second.get_thread("th_idem").unwrap().title,
            "Idempotent Thread"
        );
    }

    #[test]
    fn p1_58_backup_failure_aborts_migration_and_leaves_db_untouched() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("backup_fail.sqlite");
        build_db_up_to(&db_path, 15);
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO threads (id, worktree_id, repo_id, title, provider, status, turn_count, created_at, updated_at)
                 VALUES ('th_safe', 'wt_1', 'repo_1', 'Untouched Thread', 'codex', 'idle', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO events (stream, method, payload, created_at)
                 VALUES ('thread:th_safe', 'thread.event', '{\"seq\":1}', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO kv_meta (key, value, updated_at) VALUES ('cursor.keep', 'v15', '2026-12-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        // Create a regular file to act as an invalid/unwritable backup directory (works even as root).
        let blocked_backup_dir = dir.path().join("not_a_directory");
        std::fs::write(&blocked_backup_dir, b"blocking file").unwrap();

        let conn = Connection::open(&db_path).unwrap();
        let store = Store {
            trigger_admission:std::sync::Mutex::new(()),
            read_conns: Vec::new(),
            read_rr: std::sync::atomic::AtomicUsize::new(0),
            conn: std::sync::Mutex::new(conn),
            db_path: db_path.clone(),
        };

        let err = store
            .apply_migrations(MIGRATIONS, Some(&blocked_backup_dir))
            .unwrap_err();
        assert!(
            err.to_string().contains("backup"),
            "expected backup failure error, got: {err}"
        );

        // Verify DB remained completely untouched at v15 (v16 did NOT run).
        {
            let c = store.lock_conn();
            let max_ver: i64 = c
                .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(max_ver, 15, "migration must abort before applying v16");
            let v16_col_count: i64 = c
                .query_row(
                    "SELECT COUNT(1) FROM pragma_table_info('usage_ledger') WHERE name = 'reasoning_tokens'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(v16_col_count, 0, "v16 DDL must not have executed");
            let title: String = c
                .query_row("SELECT title FROM threads WHERE id = 'th_safe'", [], |r| {
                    r.get(0)
                })
                .unwrap();
            assert_eq!(title, "Untouched Thread");
            let cursor: String = c
                .query_row(
                    "SELECT value FROM kv_meta WHERE key = 'cursor.keep'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(cursor, "v15");
            let max_ev: i64 = c
                .query_row("SELECT MAX(event_id) FROM events", [], |r| r.get(0))
                .unwrap();
            assert_eq!(max_ev, 1);
        }

        // Also verify corrupted/invalid backup files are rejected by verify_sqlite_backup.
        let corrupt_bak = dir.path().join("corrupt.bak");
        std::fs::write(&corrupt_bak, b"not a valid sqlite database").unwrap();
        assert!(
            verify_sqlite_backup(&corrupt_bak, 1, 15).is_err(),
            "corrupted backup file must fail verification"
        );
        let empty_bak = dir.path().join("empty.bak");
        std::fs::write(&empty_bak, b"").unwrap();
        assert!(
            verify_sqlite_backup(&empty_bak, 1, 15).is_err(),
            "empty backup file must fail verification"
        );
    }

    #[test]
    fn p1_58_future_migration_v17_triggers_backup_and_records_metadata() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("future_next.sqlite");
        let latest_ver = MIGRATIONS.last().expect("non-empty migrations").version;
        let next_ver = latest_ver + 1;
        let expected_migrations = MIGRATIONS.len() as i64;
        {
            let store = Store::open(&db_path).unwrap();
            store.set_meta("namespace.plugin", "bi.engine").unwrap();
            store
                .append_event("thread:th_17", "thread.event", &json!({ "seq": 1 }))
                .unwrap();
            store
                .upsert_thread(Thread {
                    id: "th_17".into(),
                    worktree_id: "wt_17".into(),
                    repo_id: "repo_17".into(),
                    target_id: "local".into(),
                    title: "Pre-next Thread".into(),
                    provider: "codex".into(),
                    status: "idle".into(),
                    policy: "auto".into(),
                    ..Default::default()
                })
                .unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        let mut extended: Vec<Migration> = MIGRATIONS
            .iter()
            .map(|m| Migration {
                version: m.version,
                name: m.name,
                sql: m.sql,
            })
            .collect();
        extended.push(Migration {
            version: next_ver,
            name: "future_outbox_audit_next",
            sql: "CREATE TABLE IF NOT EXISTS future_audit_next (id TEXT PRIMARY KEY, note TEXT NOT NULL);",
        });

        store.apply_migrations(&extended, None).unwrap();

        let next_backup = store
            .get_meta(&format!("migration.v{next_ver}.backup"))
            .unwrap();
        assert!(
            next_backup.contains(&format!(".pre-v{next_ver}-future_outbox_audit_next."))
                && next_backup.ends_with(".bak"),
            "expected descriptive pre-v{next_ver} tag in backup path, got: {next_backup}"
        );
        assert!(Path::new(&next_backup).is_file());
        assert_eq!(
            store.get_meta("cqrs.last_migration_backup").unwrap(),
            next_backup
        );
        assert_eq!(
            store.get_meta("last_migration_backup").unwrap(),
            next_backup
        );

        // Backup must be valid SQLite at latest_ver (before next_ver table existed) and preserve data.
        verify_sqlite_backup(Path::new(&next_backup), expected_migrations, latest_ver).unwrap();
        let backup_store = Store::open_read_only(&next_backup).unwrap();
        assert_eq!(
            backup_store.get_meta("namespace.plugin").unwrap(),
            "bi.engine"
        );
        assert_eq!(backup_store.latest_event_id().unwrap(), 1);
        assert_eq!(
            backup_store.get_thread("th_17").unwrap().title,
            "Pre-next Thread"
        );
        let backup_has_next_table: i64 = backup_store
            .lock_read_conn()
            .query_row(
                "SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name='future_audit_next'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(backup_has_next_table, 0);

        // Live DB has next_ver applied.
        let live_has_next_table: i64 = store
            .lock_read_conn()
            .query_row(
                "SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name='future_audit_next'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(live_has_next_table, 1);
    }

    #[test]
    fn p1_58_opening_newer_schema_version_fails_closed_and_supports_read_only_recovery() {
        let dir = tempdir().unwrap();
        let future_db = dir.path().join("future_v99.sqlite");
        let latest_ver = MIGRATIONS.last().expect("non-empty migrations").version;
        {
            let store = Store::open(&future_db).unwrap();
            store.set_meta("future.marker", "keep-intact").unwrap();
            store
                .append_event("thread:th_future", "thread.event", &json!({ "v": 99 }))
                .unwrap();
            let conn = store.lock_conn();
            conn.execute(
                "CREATE TABLE future_v99_data (id TEXT PRIMARY KEY, payload TEXT NOT NULL)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO future_v99_data (id, payload) VALUES ('row1', 'precious-v99-data')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (99, 'future_schema_v99', '2027-01-01T00:00:00Z')",
                [],
            )
            .unwrap();
        }

        let err = Store::open(&future_db)
            .err()
            .expect("opening newer schema version must fail closed");
        let msg = err.to_string();
        assert!(
            msg.contains(&format!(
                "database schema version 99 is newer than supported version {latest_ver}; open in read-only recovery mode"
            )),
            "unexpected error message: {msg}"
        );

        // Read-only recovery mode opens cleanly, sees all data untouched, and rejects writes.
        let ro = Store::open_read_only(&future_db).unwrap();
        assert_eq!(ro.get_meta("future.marker").unwrap(), "keep-intact");
        assert_eq!(ro.latest_event_id().unwrap(), 1);
        let v99_payload: String = ro
            .lock_read_conn()
            .query_row(
                "SELECT payload FROM future_v99_data WHERE id = 'row1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v99_payload, "precious-v99-data");
        assert!(
            ro.set_meta("future.marker", "mutated").is_err(),
            "read-only recovery mode must reject writes"
        );
    }

    #[test]
    fn p1_58_backup_restores_tables_rows_events_cursors_and_failed_migration_rolls_back() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("restore_verify.sqlite");
        {
            let store = Store::open(&db_path).unwrap();
            store
                .upsert_repository(Repository {
                    id: "repo_r".into(),
                    name: "rover".into(),
                    path: "/tmp/rover".into(),
                    default_branch: "main".into(),
                    ..Default::default()
                })
                .unwrap();
            store
                .upsert_worktree(Worktree {
                    id: "wt_r".into(),
                    repo_id: "repo_r".into(),
                    name: "main".into(),
                    branch: "main".into(),
                    path: "/tmp/rover".into(),
                    target_id: "local".into(),
                    is_main: true,
                    status: "ready".into(),
                    ..Default::default()
                })
                .unwrap();
            store
                .upsert_thread(Thread {
                    id: "th_r".into(),
                    worktree_id: "wt_r".into(),
                    repo_id: "repo_r".into(),
                    target_id: "local".into(),
                    title: "Restore Me".into(),
                    provider: "codex".into(),
                    status: "idle".into(),
                    policy: "auto".into(),
                    turn_count: 2,
                    ..Default::default()
                })
                .unwrap();
            let ev1 = store
                .append_event("thread:th_r", "thread.event", &json!({ "seq": 1 }))
                .unwrap();
            let ev2 = store
                .append_event("thread:th_r", "thread.event", &json!({ "seq": 2 }))
                .unwrap();
            store
                .append_thread_event(ThreadEvent {
                    id: "tev_1".into(),
                    event_id: ev1.event_id,
                    thread_id: "th_r".into(),
                    turn: 1,
                    kind: "user_message".into(),
                    timestamp: String::new(),
                    payload: json!({ "text": "hello" }),
                })
                .unwrap();
            store
                .append_thread_event(ThreadEvent {
                    id: "tev_2".into(),
                    event_id: ev2.event_id,
                    thread_id: "th_r".into(),
                    turn: 1,
                    kind: "assistant_message".into(),
                    timestamp: String::new(),
                    payload: json!({ "text": "world" }),
                })
                .unwrap();
            store.set_meta("plugin.ns.bi", "proj_alpha").unwrap();
            store
                .upsert_vault_doc(&VaultDocInput {
                    doc_id: "doc_r".into(),
                    source_kind: "thread".into(),
                    ref_id: "th_r".into(),
                    thread_id: "th_r".into(),
                    title: "Restore Doc".into(),
                    body: "verify fts5 vacuum backup".into(),
                    file_path: String::new(),
                    mtime_ms: 100,
                    size_bytes: 25,
                    updated_at: String::new(),
                })
                .unwrap();
        }

        // Simulate an interrupted/failing next migration (valid statement followed by invalid SQL).
        let latest_ver = MIGRATIONS.last().expect("non-empty migrations").version;
        let next_ver = latest_ver + 1;
        let store = Store::open(&db_path).unwrap();
        let mut failing: Vec<Migration> = MIGRATIONS
            .iter()
            .map(|m| Migration {
                version: m.version,
                name: m.name,
                sql: m.sql,
            })
            .collect();
        failing.push(Migration {
            version: next_ver,
            name: "interrupted_next",
            sql: "CREATE TABLE partial_next (id TEXT PRIMARY KEY); INVALID SQL SYNTAX HERE;",
        });

        let err = store.apply_migrations(&failing, None).unwrap_err();
        assert!(err
            .to_string()
            .contains(&format!("migration {next_ver} (interrupted_next)")));

        // Live DB must have rolled back partial_next completely while keeping latest_ver intact.
        let partial_exists: i64 = store
            .lock_read_conn()
            .query_row(
                "SELECT COUNT(1) FROM sqlite_master WHERE type='table' AND name='partial_next'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(partial_exists, 0, "failed migration DDL must roll back");
        let max_ver: i64 = store
            .lock_read_conn()
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(max_ver, latest_ver);

        // Pre-next verified backup must exist on disk and restore every table, row, event, and cursor!
        let pre_next_baks: Vec<String> = list_bak_files(dir.path())
            .into_iter()
            .filter(|name| name.contains(&format!(".pre-v{next_ver}-interrupted_next.")))
            .collect();
        assert_eq!(pre_next_baks.len(), 1);
        let restored_path = dir.path().join("restored_copy.sqlite");
        std::fs::copy(dir.path().join(&pre_next_baks[0]), &restored_path).unwrap();

        let restored = Store::open(&restored_path).unwrap();
        assert_eq!(restored.latest_event_id().unwrap(), 2);
        let (evs, has_more) = restored.list_events_after(0, 10).unwrap();
        assert!(!has_more);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[0].event_id, 1);
        assert_eq!(evs[1].event_id, 2);

        let thread_evs = restored.list_thread_events("th_r", 0, 10).unwrap();
        assert_eq!(thread_evs.len(), 2);
        assert_eq!(thread_evs[0].payload["text"], "hello");
        assert_eq!(thread_evs[1].payload["text"], "world");

        let th = restored.get_thread("th_r").unwrap();
        assert_eq!(th.title, "Restore Me");
        assert_eq!(th.turn_count, 2);
        assert_eq!(restored.get_meta("plugin.ns.bi").unwrap(), "proj_alpha");
        assert_eq!(
            restored.get_worktree("wt_r", true).unwrap().repo_id,
            "repo_r"
        );
        assert_eq!(
            restored
                .search_vault_fts("vacuum backup", Some("thread"), 5)
                .unwrap()
                .len(),
            1
        );
    }
}
