package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	_ "modernc.org/sqlite"
)

// ErrNotFound is returned when a requested entity does not exist.
var ErrNotFound = errors.New("store: not found")

// Store wraps a pure-Go SQLite database (modernc.org/sqlite) providing
// event sourcing (monotonic eventId replay) and durable entity persistence.
type Store struct {
	db     *sql.DB
	dbPath string
}

// Open opens (or creates) the SQLite database at dbPath and runs migrations.
// Pass ":memory:" for an ephemeral in-memory database (useful in tests).
func Open(dbPath string) (*Store, error) {
	isMemory := dbPath == ":memory:" || strings.HasPrefix(dbPath, "file::memory:")
	if !isMemory {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return nil, fmt.Errorf("create db parent dir: %w", err)
		}
	}

	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open sqlite %s: %w", dbPath, err)
	}

	// SQLite works best with a single writer connection in a host daemon;
	// this also prevents :memory: pools from spawning empty databases.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("ping sqlite: %w", err)
	}

	pragmas := []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
	}
	if !isMemory {
		pragmas = append(pragmas,
			"PRAGMA journal_mode = WAL;",
			"PRAGMA synchronous = NORMAL;",
		)
	}
	for _, p := range pragmas {
		if _, err := db.ExecContext(ctx, p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("apply pragma %q: %w", p, err)
		}
	}

	s := &Store{db: db, dbPath: dbPath}
	if err := s.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("run migrations: %w", err)
	}
	return s, nil
}

// Close closes the underlying database connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

type migration struct {
	version int
	name    string
	sql     string
}

var migrations = []migration{
	{
		version: 1,
		name:    "initial_schema",
		sql: `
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
`,
	},
	{
		version: 2,
		name:    "add_thread_profile_id",
		sql:     `ALTER TABLE threads ADD COLUMN profile_id TEXT NOT NULL DEFAULT '';`,
	},
	{version: 3, name: "paired_devices", sql: `CREATE TABLE remote_listener(port INTEGER PRIMARY KEY CHECK(port BETWEEN 1 AND 65535));
    CREATE TABLE paired_devices(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, fingerprint TEXT NOT NULL,
      access TEXT NOT NULL CHECK(access IN ('view','control'))
    );`},
	{version: 4, name: "thread_reasoning_effort", sql: `ALTER TABLE threads ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';`},
	{version: 5, name: "codex_thread_binding", sql: `ALTER TABLE threads ADD COLUMN codex_thread_id TEXT NOT NULL DEFAULT '';`},
	{version: 6, name: "workspace_kind", sql: `ALTER TABLE repositories ADD COLUMN kind TEXT NOT NULL DEFAULT 'git';`},
	{version: 7, name: "thread_role", sql: `ALTER TABLE threads ADD COLUMN role_id TEXT NOT NULL DEFAULT '';`},
	{version: 8, name: "folder_links", sql: `
 CREATE TABLE folder_links (
 repo_id TEXT NOT NULL REFERENCES repositories(id) ON DELETE CASCADE,
 thread_id TEXT REFERENCES threads(id) ON DELETE CASCADE,
 target_id TEXT NOT NULL REFERENCES worktrees(id) ON DELETE CASCADE
 );
 CREATE UNIQUE INDEX folder_link_scope ON folder_links(repo_id,ifnull(thread_id,''),target_id);
 `},
}

func (s *Store) migrate(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `
		CREATE TABLE IF NOT EXISTS schema_migrations (
			version    INTEGER PRIMARY KEY,
			name       TEXT NOT NULL,
			applied_at TEXT NOT NULL
		);
	`); err != nil {
		return err
	}

	for _, m := range migrations {
		var exists int
		err := s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM schema_migrations WHERE version = ?`, m.version).Scan(&exists)
		if err != nil {
			return err
		}
		if exists > 0 {
			continue
		}

		tx, err := s.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, m.sql); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("migration %d (%s): %w", m.version, m.name, err)
		}
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
			m.version, m.name, nowUTC(),
		); err != nil {
			_ = tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

// ============================================================================
// Event Sourcing (lastEventId Catch-Up)
// ============================================================================

// AppendEvent records a durable event and returns its assigned monotonic eventId.
func (s *Store) AppendEvent(ctx context.Context, stream, method string, payload any) (protocol.StoredEvent, error) {
	raw, err := marshalPayload(payload)
	if err != nil {
		return protocol.StoredEvent{}, err
	}
	ts := nowUTC()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return protocol.StoredEvent{}, err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx,
		`INSERT INTO events (stream, method, payload, created_at) VALUES (?, ?, ?, ?)`,
		stream, method, string(raw), ts,
	)
	if err != nil {
		return protocol.StoredEvent{}, fmt.Errorf("insert event: %w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return protocol.StoredEvent{}, err
	}
	// The replay log and thread projection become visible together.
	if notification, ok := payload.(protocol.ThreadEventNotification); ok && method == protocol.EventThreadEvent {
		ev := notification.Event
		_, err = tx.ExecContext(ctx, `INSERT INTO thread_events (id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?)`, ev.ID, id, ev.ThreadID, ev.Turn, ev.Kind, string(ev.Payload), ev.Timestamp)
		if err != nil {
			return protocol.StoredEvent{}, err
		}
	}
	if err = tx.Commit(); err != nil {
		return protocol.StoredEvent{}, err
	}
	return protocol.StoredEvent{
		EventID:   id,
		Stream:    stream,
		Method:    method,
		Payload:   raw,
		CreatedAt: ts,
	}, nil
}

// ListEventsAfter returns events with event_id > lastEventID ordered ascending.
func (s *Store) ListEventsAfter(ctx context.Context, lastEventID int64, limit int) ([]protocol.StoredEvent, bool, error) {
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx,
		`SELECT event_id, stream, method, payload, created_at FROM events WHERE event_id > ? ORDER BY event_id ASC LIMIT ?`,
		lastEventID, limit+1,
	)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	events := make([]protocol.StoredEvent, 0)
	for rows.Next() {
		var ev protocol.StoredEvent
		var payloadStr string
		if err := rows.Scan(&ev.EventID, &ev.Stream, &ev.Method, &payloadStr, &ev.CreatedAt); err != nil {
			return nil, false, err
		}
		ev.Payload = json.RawMessage(payloadStr)
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := false
	if len(events) > limit {
		hasMore = true
		events = events[:limit]
	}
	return events, hasMore, nil
}

// LatestEventID returns the highest persisted event_id (0 if none).
func (s *Store) LatestEventID(ctx context.Context) (int64, error) {
	var id sql.NullInt64
	if err := s.db.QueryRowContext(ctx, `SELECT MAX(event_id) FROM events`).Scan(&id); err != nil {
		return 0, err
	}
	if !id.Valid {
		return 0, nil
	}
	return id.Int64, nil
}

// ============================================================================
// Key-Value Metadata
// ============================================================================

func (s *Store) SetMeta(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
	`, key, value, nowUTC())
	return err
}

func (s *Store) GetMeta(ctx context.Context, key string) (string, error) {
	var val string
	err := s.db.QueryRowContext(ctx, `SELECT value FROM kv_meta WHERE key = ?`, key).Scan(&val)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return val, err
}

// ============================================================================
// Repositories & Worktrees
// ============================================================================

func (s *Store) UpsertRepository(ctx context.Context, repo protocol.Repository) error {
	if repo.AddedAt == "" {
		repo.AddedAt = nowUTC()
	}
	if repo.Kind == "" {
		repo.Kind = "git"
	}
	if repo.Kind == "git" && repo.DefaultBranch == "" {
		repo.DefaultBranch = "main"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO repositories (id, name, path, default_branch, remote_url, added_at,kind)
		VALUES (?, ?, ?, ?, ?, ?,?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			path = excluded.path,
			default_branch = excluded.default_branch,
			remote_url = excluded.remote_url,kind=excluded.kind
	`, repo.ID, repo.Name, repo.Path, repo.DefaultBranch, repo.RemoteURL, repo.AddedAt, repo.Kind)
	return err
}

func (s *Store) ListRepositories(ctx context.Context) ([]protocol.Repository, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, name, path, default_branch, remote_url, added_at,kind FROM repositories ORDER BY added_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.Repository, 0)
	for rows.Next() {
		var r protocol.Repository
		if err := rows.Scan(&r.ID, &r.Name, &r.Path, &r.DefaultBranch, &r.RemoteURL, &r.AddedAt, &r.Kind); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (s *Store) GetRepository(ctx context.Context, id string) (protocol.Repository, error) {
	var r protocol.Repository
	err := s.db.QueryRowContext(ctx,
		`SELECT id, name, path, default_branch, remote_url, added_at,kind FROM repositories WHERE id = ?`, id,
	).Scan(&r.ID, &r.Name, &r.Path, &r.DefaultBranch, &r.RemoteURL, &r.AddedAt, &r.Kind)
	if errors.Is(err, sql.ErrNoRows) {
		return r, ErrNotFound
	}
	return r, err
}

func (s *Store) DeleteRepository(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM repositories WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *Store) UpsertWorktree(ctx context.Context, wt protocol.Worktree) error {
	if wt.CreatedAt == "" {
		wt.CreatedAt = nowUTC()
	}
	if wt.TargetID == "" {
		wt.TargetID = "local"
	}
	if wt.Status == "" {
		wt.Status = "ready"
	}
	linksRaw, err := json.Marshal(wt.SharedLinks)
	if err != nil {
		return err
	}
	if len(wt.SharedLinks) == 0 {
		linksRaw = []byte("[]")
	}
	_, err = s.db.ExecContext(ctx, `
		INSERT INTO worktrees (id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			branch = excluded.branch,
			base_branch = excluded.base_branch,
			path = excluded.path,
			target_id = excluded.target_id,
			is_main = excluded.is_main,
			shared_links_json = excluded.shared_links_json,
			status = excluded.status
	`, wt.ID, wt.RepoID, wt.Name, wt.Branch, wt.BaseBranch, wt.Path, wt.TargetID, boolToInt(wt.IsMain), string(linksRaw), wt.Status, wt.CreatedAt)
	return err
}

func (s *Store) ListWorktrees(ctx context.Context, repoID string) ([]protocol.Worktree, error) {
	query := `SELECT id, repo_id, name, branch, base_branch, path, target_id, is_main, shared_links_json, status, created_at,(SELECT kind FROM repositories WHERE id=worktrees.repo_id) FROM worktrees`
	var args []any
	if repoID != "" {
		query += ` WHERE repo_id = ?`
		args = append(args, repoID)
	}
	query += ` ORDER BY is_main DESC, created_at ASC`

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.Worktree, 0)
	for rows.Next() {
		var wt protocol.Worktree
		var isMain int
		var linksJSON string
		if err := rows.Scan(&wt.ID, &wt.RepoID, &wt.Name, &wt.Branch, &wt.BaseBranch, &wt.Path, &wt.TargetID, &isMain, &linksJSON, &wt.Status, &wt.CreatedAt, &wt.Kind); err != nil {
			return nil, err
		}
		wt.IsMain = isMain != 0
		if wt.Kind == "git" && !wt.IsMain {
			wt.Kind = "worktree"
		}
		wt.Capabilities = []string{"files", "chat", "context"}
		if platform.Current.Features.Terminal {
			wt.Capabilities = append(wt.Capabilities, "terminal")
		}
		if wt.GitEnabled() {
			wt.Capabilities = append(wt.Capabilities, "git", "checkpoint", "worktree")
		}
		_ = json.Unmarshal([]byte(linksJSON), &wt.SharedLinks)
		out = append(out, wt)
	}
	return out, rows.Err()
}

func (s *Store) CountWorktrees(ctx context.Context) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM worktrees`).Scan(&count)
	return count, err
}

func (s *Store) DeleteWorktree(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM worktrees WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// ============================================================================
// SSH Targets
// ============================================================================

func (s *Store) UpsertSSHTarget(ctx context.Context, t protocol.SSHTargetConfig) error {
	if t.Port <= 0 {
		t.Port = 22
	}
	if t.Source == "" {
		t.Source = "manual"
	}
	if t.RemoteBinPath == "" {
		t.RemoteBinPath = "~/.prover/bin/proverd"
	}
	if t.UpdatedAt == "" {
		t.UpdatedAt = nowUTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO ssh_targets (id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			host = excluded.host,
			hostname = excluded.hostname,
			user_name = excluded.user_name,
			port = excluded.port,
			identity_file = excluded.identity_file,
			proxy_jump = excluded.proxy_jump,
			control_master = excluded.control_master,
			auto_bootstrap = excluded.auto_bootstrap,
			remote_bin_path = excluded.remote_bin_path,
			source = excluded.source,
			updated_at = excluded.updated_at
	`, t.ID, t.Name, t.Host, t.Hostname, t.User, t.Port, t.IdentityFile, t.ProxyJump, boolToInt(t.ControlMaster), boolToInt(t.AutoBootstrap), t.RemoteBinPath, t.Source, t.UpdatedAt)
	return err
}

func (s *Store) ListSSHTargets(ctx context.Context) ([]protocol.SSHTargetConfig, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, name, host, hostname, user_name, port, identity_file, proxy_jump, control_master, auto_bootstrap, remote_bin_path, source, updated_at
		FROM ssh_targets ORDER BY name ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.SSHTargetConfig, 0)
	for rows.Next() {
		var t protocol.SSHTargetConfig
		var cm, ab int
		if err := rows.Scan(&t.ID, &t.Name, &t.Host, &t.Hostname, &t.User, &t.Port, &t.IdentityFile, &t.ProxyJump, &cm, &ab, &t.RemoteBinPath, &t.Source, &t.UpdatedAt); err != nil {
			return nil, err
		}
		t.ControlMaster = cm != 0
		t.AutoBootstrap = ab != 0
		t.Status = "offline"
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) DeleteSSHTarget(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM ssh_targets WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// ============================================================================
// PTY Sessions
// ============================================================================

func (s *Store) SavePTYSession(ctx context.Context, sess protocol.PTYSession) error {
	var exitCode sql.NullInt64
	if sess.ExitCode != nil {
		exitCode = sql.NullInt64{Int64: int64(*sess.ExitCode), Valid: true}
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO pty_sessions (id, worktree_id, target_id, title, shell, cwd, cols, rows, pid, status, exit_code, created_at, exited_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			cols = excluded.cols,
			rows = excluded.rows,
			pid = excluded.pid,
			status = excluded.status,
			exit_code = excluded.exit_code,
			exited_at = excluded.exited_at
	`, sess.ID, sess.WorktreeID, sess.TargetID, sess.Title, sess.Shell, sess.Cwd, sess.Cols, sess.Rows, sess.PID, sess.Status, exitCode, sess.CreatedAt, sess.ExitedAt)
	return err
}

func (s *Store) MarkOrphanPTYsExited(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx,
		`UPDATE pty_sessions SET status = 'exited', exited_at = ? WHERE status = 'running'`, nowUTC())
	return err
}

// ============================================================================
// Threads, Thread Events, Permissions & Checkpoints
// ============================================================================

func (s *Store) UpsertThread(ctx context.Context, th protocol.Thread) error {
	return upsertThread(ctx, s.db, th)
}

func upsertThread(ctx context.Context, db interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}, th protocol.Thread) error {
	now := nowUTC()
	if th.CreatedAt == "" {
		th.CreatedAt = now
	}
	if th.UpdatedAt == "" {
		th.UpdatedAt = now
	}
	_, err := db.ExecContext(ctx, `
		INSERT INTO threads (id, worktree_id, repo_id, target_id, title, provider, role_id, profile_id, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, turn_count, additions, deletions, input_tokens, output_tokens, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			title = excluded.title,
			provider = excluded.provider,
            role_id=excluded.role_id,
			profile_id = excluded.profile_id,
			model = excluded.model,
			reasoning_effort = excluded.reasoning_effort,
			status = excluded.status,
			view_mode = excluded.view_mode,
			policy = excluded.policy,
			pty_session_id = excluded.pty_session_id,
			codex_thread_id = excluded.codex_thread_id,
			turn_count = excluded.turn_count,
			additions = excluded.additions,
			deletions = excluded.deletions,
			input_tokens = excluded.input_tokens,
			output_tokens = excluded.output_tokens,
			updated_at = excluded.updated_at
	`, th.ID, th.WorktreeID, th.RepoID, th.TargetID, th.Title, th.Provider, th.RoleID, th.ProfileID, th.Model, th.ReasoningEffort, th.Status, th.ViewMode, th.Policy, th.PTYSessionID, th.CodexThreadID, th.TurnCount, th.Additions, th.Deletions, th.InputTokens, th.OutputTokens, th.CreatedAt, th.UpdatedAt)
	return err
}

func (s *Store) ListThreads(ctx context.Context, worktreeID, repoID string) ([]protocol.Thread, error) {
	query := `SELECT id, worktree_id, repo_id, target_id, title, provider, role_id, profile_id, model, reasoning_effort, status, view_mode, policy, pty_session_id, codex_thread_id, turn_count, additions, deletions, input_tokens, output_tokens, created_at, updated_at FROM threads`
	var clauses []string
	var args []any
	if worktreeID != "" {
		clauses = append(clauses, "worktree_id = ?")
		args = append(args, worktreeID)
	}
	if repoID != "" {
		clauses = append(clauses, "repo_id = ?")
		args = append(args, repoID)
	}
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY updated_at DESC"

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.Thread, 0)
	for rows.Next() {
		var th protocol.Thread
		if err := rows.Scan(&th.ID, &th.WorktreeID, &th.RepoID, &th.TargetID, &th.Title, &th.Provider, &th.RoleID, &th.ProfileID, &th.Model, &th.ReasoningEffort, &th.Status, &th.ViewMode, &th.Policy, &th.PTYSessionID, &th.CodexThreadID, &th.TurnCount, &th.Additions, &th.Deletions, &th.InputTokens, &th.OutputTokens, &th.CreatedAt, &th.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, th)
	}
	return out, rows.Err()
}

func (s *Store) CountThreadsByStatus(ctx context.Context) (active int, blocked int, err error) {
	rows, err := s.db.QueryContext(ctx, `SELECT status, COUNT(1) FROM threads GROUP BY status`)
	if err != nil {
		return 0, 0, err
	}
	defer rows.Close()
	for rows.Next() {
		var status string
		var cnt int
		if err := rows.Scan(&status, &cnt); err != nil {
			return 0, 0, err
		}
		switch status {
		case "working":
			active += cnt
		case "blocked":
			blocked += cnt
		}
	}
	return active, blocked, rows.Err()
}

func (s *Store) AppendThreadEvent(ctx context.Context, ev protocol.ThreadEvent) error {
	if ev.Timestamp == "" {
		ev.Timestamp = nowUTC()
	}
	if len(ev.Payload) == 0 {
		ev.Payload = json.RawMessage("{}")
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO thread_events (id, event_id, thread_id, turn, kind, payload_json, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)
	`, ev.ID, ev.EventID, ev.ThreadID, ev.Turn, ev.Kind, string(ev.Payload), ev.Timestamp)
	return err
}

func (s *Store) ListThreadEvents(ctx context.Context, threadID string, afterEventID int64, limit int) ([]protocol.ThreadEvent, error) {
	if limit <= 0 || limit > 1000 {
		limit = 200
	}
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, event_id, thread_id, turn, kind, payload_json, created_at
		FROM thread_events
		WHERE thread_id = ? AND event_id > ?
		ORDER BY event_id ASC, rowid ASC
		LIMIT ?
	`, threadID, afterEventID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.ThreadEvent, 0)
	for rows.Next() {
		var ev protocol.ThreadEvent
		var payloadStr string
		if err := rows.Scan(&ev.ID, &ev.EventID, &ev.ThreadID, &ev.Turn, &ev.Kind, &payloadStr, &ev.Timestamp); err != nil {
			return nil, err
		}
		ev.Payload = json.RawMessage(payloadStr)
		out = append(out, ev)
	}
	return out, rows.Err()
}

// RecentConversation returns only the final messages needed to resume a
// runtime, even when thousands of earlier tool events precede them.
func (s *Store) RecentConversation(ctx context.Context, id string) ([]protocol.ThreadEvent, error) {
	rows, err := s.db.QueryContext(ctx, `
 SELECT turn,kind,payload_json FROM (
 SELECT turn,kind,payload_json,event_id,rowid AS seq FROM thread_events
 WHERE thread_id=? AND kind IN ('user_message','assistant_message','handoff')
 ORDER BY event_id DESC,rowid DESC LIMIT 8
 ) ORDER BY event_id,seq`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []protocol.ThreadEvent
	for rows.Next() {
		var ev protocol.ThreadEvent
		var payload string
		if err := rows.Scan(&ev.Turn, &ev.Kind, &payload); err != nil {
			return nil, err
		}
		ev.Payload = json.RawMessage(payload)
		events = append(events, ev)
	}
	return events, rows.Err()
}

func (s *Store) UpsertPermission(ctx context.Context, p protocol.PermissionRequest) error {
	if p.CreatedAt == "" {
		p.CreatedAt = nowUTC()
	}
	if p.Status == "" {
		p.Status = "pending"
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO permissions (id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			status = excluded.status,
			decision = excluded.decision,
			reason = excluded.reason,
			resolved_at = excluded.resolved_at
	`, p.ID, p.ThreadID, p.WorktreeID, p.NodeID, p.ActionKind, p.Title, p.Description, p.Command, p.FilePath, p.DiffPreview, p.ToolName, p.Source, p.Status, p.Decision, p.Reason, p.CreatedAt, p.ResolvedAt)
	return err
}

func (s *Store) ListPermissions(ctx context.Context, threadID, status string) ([]protocol.PermissionRequest, error) {
	query := `SELECT id, thread_id, worktree_id, node_id, action_kind, title, description, command, file_path, diff_preview, tool_name, source, status, decision, reason, created_at, resolved_at FROM permissions`
	var clauses []string
	var args []any
	if threadID != "" {
		clauses = append(clauses, "thread_id = ?")
		args = append(args, threadID)
	}
	if status != "" && status != "all" {
		clauses = append(clauses, "status = ?")
		args = append(args, status)
	}
	if len(clauses) > 0 {
		query += " WHERE " + strings.Join(clauses, " AND ")
	}
	query += " ORDER BY created_at ASC"

	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.PermissionRequest, 0)
	for rows.Next() {
		var p protocol.PermissionRequest
		if err := rows.Scan(&p.ID, &p.ThreadID, &p.WorktreeID, &p.NodeID, &p.ActionKind, &p.Title, &p.Description, &p.Command, &p.FilePath, &p.DiffPreview, &p.ToolName, &p.Source, &p.Status, &p.Decision, &p.Reason, &p.CreatedAt, &p.ResolvedAt); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Store) CountPendingPermissions(ctx context.Context) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(1) FROM permissions WHERE status = 'pending'`).Scan(&count)
	return count, err
}

func (s *Store) SaveCheckpoint(ctx context.Context, cp protocol.Checkpoint) error {
	if cp.CreatedAt == "" {
		cp.CreatedAt = nowUTC()
	}
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO checkpoints (id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			commit_sha = excluded.commit_sha,
			summary = excluded.summary,
			files_changed = excluded.files_changed,
			additions = excluded.additions,
			deletions = excluded.deletions
	`, cp.ID, cp.ThreadID, cp.WorktreeID, cp.Turn, cp.Ref, cp.CommitSHA, cp.Summary, cp.FilesChanged, cp.Additions, cp.Deletions, cp.CreatedAt)
	return err
}

func (s *Store) ListCheckpoints(ctx context.Context, threadID string) ([]protocol.Checkpoint, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, thread_id, worktree_id, turn, ref, commit_sha, summary, files_changed, additions, deletions, created_at
		FROM checkpoints WHERE thread_id = ? ORDER BY turn ASC
	`, threadID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]protocol.Checkpoint, 0)
	for rows.Next() {
		var cp protocol.Checkpoint
		if err := rows.Scan(&cp.ID, &cp.ThreadID, &cp.WorktreeID, &cp.Turn, &cp.Ref, &cp.CommitSHA, &cp.Summary, &cp.FilesChanged, &cp.Additions, &cp.Deletions, &cp.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, cp)
	}
	return out, rows.Err()
}

func marshalPayload(payload any) (json.RawMessage, error) {
	if raw, ok := payload.(json.RawMessage); ok {
		return raw, nil
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("marshal event payload: %w", err)
	}
	return json.RawMessage(b), nil
}

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

type Device struct {
	Fingerprint string `json:"-"`
	ID          string `json:"id"`
	Name        string `json:"name"`
	Digest      string `json:"-"`
	Access      string `json:"access"`
}

func (s *Store) Devices() ([]Device, error) {
	rows, err := s.db.Query("SELECT id,name,digest,fingerprint,access FROM paired_devices ORDER BY id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := []Device{}
	for rows.Next() {
		var d Device
		if err := rows.Scan(&d.ID, &d.Name, &d.Digest, &d.Fingerprint, &d.Access); err != nil {
			return nil, err
		}
		devices = append(devices, d)
	}
	return devices, rows.Err()
}
func (s *Store) SaveDevice(d Device) error {
	if d.Access == "revoke" {
		_, err := s.db.Exec("DELETE FROM paired_devices WHERE id=?", d.ID)
		return err
	}
	_, err := s.db.Exec("INSERT INTO paired_devices VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET access=excluded.access", d.ID, d.Name, d.Digest, d.Fingerprint, d.Access)
	return err
}

func (s *Store) RemotePort() (int, error) {
	var port int
	err := s.db.QueryRow("SELECT port FROM remote_listener").Scan(&port)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	return port, err
}
func (s *Store) RememberRemotePort(port int) error {
	_, err := s.db.Exec("INSERT INTO remote_listener VALUES(?)", port)
	return err
}

// SaveDesk atomically removes a trashed conversation and its replay records.
// Repository files, worktrees and Git refs are deliberately outside this transaction.
func (s *Store) SaveDesk(ctx context.Context, key, value, purge string) error {
	if purge == "" {
		return s.SetMeta(ctx, key, value)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, q := range []string{"DELETE FROM events WHERE stream='thread:' || ?", "DELETE FROM permissions WHERE thread_id=?", "DELETE FROM checkpoints WHERE thread_id=?", "DELETE FROM thread_events WHERE thread_id=?", "DELETE FROM threads WHERE id=?", "DELETE FROM kv_meta WHERE key='restored.' || ?"} {
		if _, err = tx.ExecContext(ctx, q, purge); err != nil {
			return err
		}
	}
	if _, err = tx.ExecContext(ctx, "UPDATE kv_meta SET value=?,updated_at=? WHERE key=?", value, nowUTC(), key); err != nil {
		return err
	}
	return tx.Commit()
}

type ReferenceMessage struct {
	ID      string `json:"id"`
	EventID int64  `json:"eventId"`
	Kind    string `json:"kind"`
	Turn    int    `json:"turn"`
	Text    string `json:"text"`
}

func (s *Store) ReferenceMessages(ctx context.Context, id string, before int64, event string) ([]ReferenceMessage, error) {
	if event != "" {
		return s.SelectedReferenceMessages(ctx, id, []string{event})
	}
	return s.queryReferenceMessages(ctx, id, before, "")
}

// SelectedReferenceMessages returns only persisted conversation text from one
// thread. Read in one snapshot, even when the user selected across pages.
func (s *Store) SelectedReferenceMessages(ctx context.Context, id string, ids []string) ([]ReferenceMessage, error) {
	if len(ids) == 0 || len(ids) > 30 {
		return nil, errors.New("invalid conversation selection")
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, err
	}
	return s.queryReferenceMessages(ctx, id, 0, string(encoded))
}

func (s *Store) queryReferenceMessages(ctx context.Context, id string, before int64, ids string) ([]ReferenceMessage, error) {
	q := `SELECT id,event_id,turn,kind,json_extract(payload_json,'$.text') FROM thread_events
		WHERE thread_id=? AND kind IN ('user_message','assistant_message')
		AND json_type(payload_json,'$.text')='text' AND length(trim(json_extract(payload_json,'$.text')))>0`
	args := []any{id}
	if before != 0 {
		q += " AND event_id<?"
		args = append(args, before)
	}
	if ids != "" {
		q += " AND id IN (SELECT value FROM json_each(?))"
		args = append(args, ids)
	}
	rows, err := s.db.QueryContext(ctx, q+" ORDER BY event_id DESC LIMIT 30", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ReferenceMessage{}
	for rows.Next() {
		var msg ReferenceMessage
		if err := rows.Scan(&msg.ID, &msg.EventID, &msg.Turn, &msg.Kind, &msg.Text); err != nil {
			return nil, err
		}
		out = append(out, msg)
	}
	return out, rows.Err()
}
