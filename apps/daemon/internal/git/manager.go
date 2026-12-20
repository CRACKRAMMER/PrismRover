// Package git implements PrismRover's Git worktree engine: repository
// registration, parallel worktree lifecycle with shared directory links,
// the review loop (status/diff/stage/commit/push), hidden per-turn
// checkpoints, and worktree-scoped filesystem access with change watching.
//
// All git operations shell out to the host `git` binary with strict argv
// arrays (never through a shell), keeping the daemon CGO-free.
package git

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// EventPublisher is the subset of *transport.EventBus used by the git engine.
// Declaring it as an interface keeps internal/git free of an import on
// internal/transport (so transport may import git without a cycle).
type EventPublisher interface {
	PublishDurable(ctx context.Context, stream, method string, payload any) (protocol.StoredEvent, error)
	PublishEphemeral(method string, payload any)
}

// Manager orchestrates repositories, worktrees, review operations, hidden
// checkpoints and worktree filesystem access.
type Manager struct {
	registration sync.Mutex
	operations   atomic.Int64
	store        *store.Store
	cfg          *config.Config
	bus          EventPublisher
	gitBin       string
	logf         func(format string, args ...any)

	setupTimeout time.Duration

	locksMu sync.Mutex
	locks   map[string]*worktreeLock

	watchMu       sync.Mutex
	watchers      map[string]*worktreeWatcher
	watchInterval time.Duration
	stopped       bool
}

type worktreeLock struct {
	mu    sync.Mutex
	users int // holder and waiters, protected by Manager.locksMu
}

// NewManager constructs a git engine backed by the SQLite store, global config
// (cfg.DataDir determines the default worktree root) and the EventBus
// (*transport.EventBus satisfies EventPublisher). bus may be nil.
func NewManager(st *store.Store, cfg *config.Config, bus EventPublisher) *Manager {
	if bus != nil {
		v := reflect.ValueOf(bus)
		if v.Kind() == reflect.Pointer && v.IsNil() {
			bus = nil
		}
	}
	gitBin := "git"
	if p, err := exec.LookPath("git"); err == nil {
		gitBin = p
	}
	return &Manager{
		store:         st,
		cfg:           cfg,
		bus:           bus,
		gitBin:        gitBin,
		setupTimeout:  10 * time.Minute,
		locks:         make(map[string]*worktreeLock),
		watchers:      make(map[string]*worktreeWatcher),
		watchInterval: 1500 * time.Millisecond,
	}
}

// SetLogger installs an optional diagnostic logger.
func (m *Manager) SetLogger(fn func(format string, args ...any)) { m.logf = fn }

// SetWatchInterval overrides the filesystem watcher polling interval (default 1.5s).
func (m *Manager) SetWatchInterval(d time.Duration) {
	if d > 0 {
		m.watchMu.Lock()
		m.watchInterval = d
		m.watchMu.Unlock()
	}
}

// GitAvailable reports whether the host git binary can be executed.
func (m *Manager) GitAvailable(ctx context.Context) bool {
	_, err := m.runGit(ctx, "", runOpts{timeout: 10 * time.Second}, "--version")
	return err == nil
}

func (m *Manager) log(format string, args ...any) {
	if m.logf != nil {
		m.logf(format, args...)
	}
}

func (m *Manager) lockWorktree(id string) func() {
	m.locksMu.Lock()
	lock, ok := m.locks[id]
	if !ok {
		lock = &worktreeLock{}
		m.locks[id] = lock
	}
	lock.users++
	m.locksMu.Unlock()
	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		m.locksMu.Lock()
		lock.users--
		if lock.users == 0 {
			delete(m.locks, id)
		}
		m.locksMu.Unlock()
	}
}

func randHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(buf)
}

func nowUTC() string { return time.Now().UTC().Format(time.RFC3339Nano) }

// ============================================================================
// Repositories
// ============================================================================

// AddRepository registers (or refreshes) a local git repository: it resolves the
// top-level directory, auto-detects defaultBranch and remoteUrl, loads
// prover.yaml, persists the repository, creates the main worktree entry, and
// imports any pre-existing linked worktrees.
func (m *Manager) AddRepository(ctx context.Context, path, name string) (protocol.Repository, error) {
	return m.OpenWorkspace(ctx, path, name, "")
}

// OpenWorkspace preserves the selected directory boundary. Never discover a
// parent repository or execute its hooks when the user selects a data folder.
func (m *Manager) OpenWorkspace(ctx context.Context, path, name, kind string) (protocol.Repository, error) {
	m.registration.Lock()
	defer m.registration.Unlock()
	if strings.TrimSpace(path) == "" {
		return protocol.Repository{}, errInvalidParams("path is required")
	}
	abs, err := filepath.Abs(expandHome(path))
	if err != nil {
		return protocol.Repository{}, errInvalidParams("resolve path: %v", err)
	}
	if fi, err := os.Stat(abs); err != nil || !fi.IsDir() {
		return protocol.Repository{}, errNotFound("directory does not exist: %s", abs)
	}
	abs, err = filepath.EvalSymlinks(abs)
	if err != nil {
		return protocol.Repository{}, err
	}
	if !platform.Current.Features.Git {
		kind = platform.Current.DefaultWorkspace
		if kind == "" {
			kind = "folder"
		}
	}
	_, dotErr := os.Lstat(filepath.Join(abs, ".git"))
	if kind == "" {
		if os.IsNotExist(dotErr) || !m.GitAvailable(ctx) {
			kind = "folder"
		} else {
			kind = "git"
		}
	}
	if kind != "git" {
		return m.openFolder(ctx, abs, name, kind)
	}
	if dotErr != nil {
		return protocol.Repository{}, errInvalidParams("select the repository root")
	}
	topOut, err := m.runGit(ctx, abs, runOpts{}, "rev-parse", "--show-toplevel")
	if err != nil {
		return protocol.Repository{}, gitRPCError("not a git repository", err)
	}
	top := filepath.Clean(strings.TrimSpace(topOut))
	if real, err := filepath.EvalSymlinks(top); err == nil {
		top = real
	}
	// If the path is a linked worktree, register its main checkout instead.
	if common, err := m.runGit(ctx, top, runOpts{}, "rev-parse", "--path-format=absolute", "--git-common-dir"); err == nil {
		commonDir := filepath.Clean(strings.TrimSpace(common))
		if filepath.Base(commonDir) == ".git" {
			mainTop := filepath.Dir(commonDir)
			if real, err := filepath.EvalSymlinks(mainTop); err == nil {
				mainTop = real
			}
			if mainTop != top {
				if fi, err := os.Stat(mainTop); err == nil && fi.IsDir() {
					top = mainTop
				}
			}
		}
	}

	repos, err := m.store.ListRepositories(ctx)
	if err != nil {
		return protocol.Repository{}, err
	}
	repo := protocol.Repository{ID: "repo_" + randHex(6), AddedAt: nowUTC()}
	for _, r := range repos {
		if samePath(r.Path, top) {
			repo = r
			break
		}
	}
	if repo.Kind != "" && repo.Kind != "git" {
		return protocol.Repository{}, errConflict("directory already open as a folder")
	}
	repo.Kind = "git"
	repo.Path = top
	if name = strings.TrimSpace(name); name != "" {
		repo.Name = name
	} else if repo.Name == "" {
		repo.Name = filepath.Base(top)
	}
	repo.DefaultBranch = m.detectDefaultBranch(ctx, top)
	repo.RemoteURL = m.detectRemoteURL(ctx, top)

	pc, err := config.LoadProjectConfig(top)
	if err != nil {
		return protocol.Repository{}, errInvalidParams("invalid prover.yaml: %v", err)
	}
	repo.Config = pc

	if err := m.store.UpsertRepository(ctx, repo); err != nil {
		return protocol.Repository{}, err
	}
	if err := m.syncRepoWorktrees(ctx, repo); err != nil {
		m.log("git: sync worktrees for %s: %v", repo.Path, err)
	}
	return repo, nil
}

// GetRepository returns a registered repository with its prover.yaml config.
func (m *Manager) GetRepository(ctx context.Context, repoID string) (protocol.Repository, error) {
	repo, err := m.store.GetRepository(ctx, repoID)
	if errors.Is(err, store.ErrNotFound) {
		return repo, errNotFound("repository %s not found", repoID)
	}
	if err != nil {
		return repo, err
	}
	if repo.Kind != "git" {
		return repo, nil
	}
	if pc, err := config.LoadProjectConfig(repo.Path); err == nil {
		repo.Config = pc
	}
	return repo, nil
}

// ListRepositories returns all registered repositories with prover.yaml configs.
func (m *Manager) ListRepositories(ctx context.Context) ([]protocol.Repository, error) {
	repos, err := m.store.ListRepositories(ctx)
	if err != nil {
		return nil, err
	}
	for i := range repos {
		if repos[i].Kind != "git" {
			continue
		}
		if pc, err := config.LoadProjectConfig(repos[i].Path); err == nil {
			repos[i].Config = pc
		}
	}
	return repos, nil
}

func (m *Manager) detectDefaultBranch(ctx context.Context, dir string) string {
	if out, err := m.runGit(ctx, dir, runOpts{}, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"); err == nil {
		if b := strings.TrimPrefix(strings.TrimSpace(out), "origin/"); b != "" {
			return b
		}
	}
	for _, cand := range []string{"main", "master", "trunk", "develop"} {
		if _, err := m.runGit(ctx, dir, runOpts{}, "show-ref", "--verify", "--quiet", "refs/heads/"+cand); err == nil {
			return cand
		}
	}
	if out, err := m.runGit(ctx, dir, runOpts{}, "symbolic-ref", "--quiet", "--short", "HEAD"); err == nil {
		if b := strings.TrimSpace(out); b != "" {
			return b
		}
	}
	return "main"
}

func (m *Manager) detectRemoteURL(ctx context.Context, dir string) string {
	if out, err := m.runGit(ctx, dir, runOpts{}, "remote", "get-url", "origin"); err == nil {
		return strings.TrimSpace(out)
	}
	if out, err := m.runGit(ctx, dir, runOpts{}, "remote"); err == nil {
		for _, r := range strings.Fields(out) {
			if u, err := m.runGit(ctx, dir, runOpts{}, "remote", "get-url", r); err == nil {
				return strings.TrimSpace(u)
			}
		}
	}
	return ""
}

func (m *Manager) currentBranch(ctx context.Context, dir string) string {
	if out, err := m.runGit(ctx, dir, runOpts{}, "symbolic-ref", "--quiet", "--short", "HEAD"); err == nil {
		return strings.TrimSpace(out)
	}
	return "HEAD"
}

type porcelainWorktree struct {
	path     string
	head     string
	branch   string
	bare     bool
	detached bool
}

func (m *Manager) listGitWorktrees(ctx context.Context, dir string) ([]porcelainWorktree, error) {
	out, err := m.runGit(ctx, dir, runOpts{}, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	var res []porcelainWorktree
	var cur *porcelainWorktree
	for _, field := range strings.Split(out, "\x00") {
		if field == "" {
			if cur != nil {
				res = append(res, *cur)
				cur = nil
			}
			continue
		}
		key, val, _ := strings.Cut(field, " ")
		switch key {
		case "worktree":
			if cur != nil {
				res = append(res, *cur)
			}
			cur = &porcelainWorktree{path: filepath.Clean(val)}
		case "HEAD":
			if cur != nil {
				cur.head = val
			}
		case "branch":
			if cur != nil {
				cur.branch = strings.TrimPrefix(val, "refs/heads/")
			}
		case "bare":
			if cur != nil {
				cur.bare = true
			}
		case "detached":
			if cur != nil {
				cur.detached = true
			}
		}
	}
	if cur != nil {
		res = append(res, *cur)
	}
	return res, nil
}

// syncRepoWorktrees ensures the main worktree and any linked worktrees known to
// git have SQLite entries, and drops entries whose directories git no longer tracks.
func (m *Manager) syncRepoWorktrees(ctx context.Context, repo protocol.Repository) error {
	existing, err := m.store.ListWorktrees(ctx, repo.ID)
	if err != nil {
		return err
	}
	byPath := make(map[string]protocol.Worktree, len(existing))
	for _, wt := range existing {
		byPath[normPath(wt.Path)] = wt
	}

	mainBranch := m.currentBranch(ctx, repo.Path)
	mainWT, ok := byPath[normPath(repo.Path)]
	if !ok {
		mainWT = protocol.Worktree{
			ID:        "wt_" + randHex(6),
			RepoID:    repo.ID,
			Path:      repo.Path,
			CreatedAt: nowUTC(),
		}
	}
	mainWT.Name = filepath.Base(repo.Path)
	mainWT.Branch = mainBranch
	mainWT.BaseBranch = repo.DefaultBranch
	mainWT.IsMain = true
	mainWT.TargetID = "local"
	mainWT.Status = "ready"
	if err := m.store.UpsertWorktree(ctx, mainWT); err != nil {
		return err
	}

	gitWTs, err := m.listGitWorktrees(ctx, repo.Path)
	if err != nil {
		return err
	}
	for _, gw := range gitWTs {
		if gw.bare {
			continue
		}
		p := gw.path
		if real, err := filepath.EvalSymlinks(p); err == nil {
			p = real
		}
		if samePath(p, repo.Path) {
			continue
		}
		if _, known := byPath[normPath(p)]; known {
			continue
		}
		branch := gw.branch
		if branch == "" {
			branch = "HEAD"
		}
		imported := protocol.Worktree{
			ID:         "wt_" + randHex(6),
			RepoID:     repo.ID,
			Name:       filepath.Base(p),
			Branch:     branch,
			BaseBranch: repo.DefaultBranch,
			Path:       p,
			TargetID:   "local",
			Status:     "ready",
			CreatedAt:  nowUTC(),
		}
		if err := m.store.UpsertWorktree(ctx, imported); err != nil {
			m.log("git: import worktree %s: %v", p, err)
		}
	}
	return nil
}

// ============================================================================
// Worktree lifecycle
// ============================================================================

// GetWorktree returns the stored worktree with the given ID.
func (m *Manager) GetWorktree(ctx context.Context, worktreeID string) (protocol.Worktree, error) {
	if worktreeID == "" {
		return protocol.Worktree{}, errInvalidParams("worktreeId is required")
	}
	wts, err := m.store.ListWorktrees(ctx, "")
	if err != nil {
		return protocol.Worktree{}, err
	}
	for _, wt := range wts {
		if wt.ID == worktreeID {
			return wt, nil
		}
	}
	return protocol.Worktree{}, errNotFound("worktree %s not found", worktreeID)
}

// WorktreePath returns the absolute filesystem path of a worktree.
func (m *Manager) WorktreePath(ctx context.Context, worktreeID string) (string, error) {
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return "", err
	}
	return wt.Path, nil
}

// CreateWorktree creates a new branch + linked worktree via `git worktree add`,
// links prover.yaml sharedDirectories into it, optionally runs setupCommands
// (capturing logs), and persists it to SQLite.
func (m *Manager) CreateWorktree(ctx context.Context, p protocol.WorktreeCreateParams) (protocol.WorktreeCreateResult, error) {
	var res protocol.WorktreeCreateResult
	if p.RepoID == "" {
		return res, errInvalidParams("repoId is required")
	}
	branch := strings.TrimSpace(p.Branch)
	if err := validateRefArg("branch", branch); err != nil {
		return res, err
	}
	repo, err := m.GetRepository(ctx, p.RepoID)
	if err != nil {
		return res, err
	}
	if repo.Kind != "git" {
		return res, errPermission("workspace has no Git capability")
	}
	if _, err := m.runGit(ctx, repo.Path, runOpts{}, "check-ref-format", "--branch", branch); err != nil {
		return res, errInvalidParams("invalid branch name %q", branch)
	}

	name := strings.TrimSpace(p.Name)
	if name == "" {
		name = slugify(branch)
	}
	if name == "" || name == "." || name == ".." || strings.ContainsAny(name, `/\:*?"<>|`) || strings.ContainsAny(name, "\x00\r\n") {
		return res, errInvalidParams("invalid worktree name %q", name)
	}

	pc := repo.Config
	var wcfg protocol.WorktreeProjectConfig
	if pc != nil && pc.Worktree != nil {
		wcfg = *pc.Worktree
	}

	if p.Isolated {
		wcfg.SharedDirectories = nil
	}
	root, err := m.worktreeRoot(repo, wcfg)
	if err != nil {
		return res, err
	}
	wtPath := filepath.Join(root, name)
	if _, err := os.Lstat(wtPath); err == nil {
		entries, _ := os.ReadDir(wtPath)
		if len(entries) > 0 {
			return res, errConflict("worktree path already exists: %s", wtPath)
		}
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return res, errFS("create worktree root %s: %v", root, err)
	}

	baseBranch := strings.TrimSpace(p.BaseBranch)
	if baseBranch == "" {
		baseBranch = repo.DefaultBranch
	}

	branchExists := false
	if _, err := m.runGit(ctx, repo.Path, runOpts{}, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); err == nil {
		branchExists = true
	}

	var addArgs []string
	if p.Isolated && branchExists {
		return res, errInvalidParams("branch already exists")
	}
	if branchExists {
		addArgs = []string{"worktree", "add", wtPath, branch}
	} else {
		if err := validateRefArg("baseBranch", baseBranch); err != nil {
			return res, err
		}
		baseRef, err := m.resolveCommitish(ctx, repo.Path, baseBranch)
		if err != nil {
			return res, err
		}
		addArgs = []string{"worktree", "add", "-b", branch, wtPath, baseRef}
	}
	if _, err := m.runGit(ctx, repo.Path, runOpts{timeout: 5 * time.Minute}, addArgs...); err != nil {
		return res, gitRPCError("git worktree add", err)
	}
	if real, err := filepath.EvalSymlinks(wtPath); err == nil {
		wtPath = real
	}

	cleanup := func() {
		_ = m.unlinkSharedDirs(wtPath, nil, wcfg.SharedDirectories)
		_, _ = m.runGit(context.Background(), repo.Path, runOpts{}, "worktree", "remove", "--force", wtPath)
		if !branchExists {
			_, _ = m.runGit(context.Background(), repo.Path, runOpts{}, "branch", "-D", branch)
		}
	}

	wt := protocol.Worktree{
		ID:         "wt_" + randHex(6),
		RepoID:     repo.ID,
		Name:       name,
		Branch:     branch,
		BaseBranch: baseBranch,
		Path:       wtPath,
		TargetID:   firstNonEmpty(p.TargetID, "local"),
		IsMain:     false,
		Status:     "ready",
		CreatedAt:  nowUTC(),
	}

	var logs []string
	links, linkLogs := m.linkSharedDirs(ctx, repo.Path, wtPath, wcfg.SharedDirectories)
	logs = append(logs, linkLogs...)
	wt.SharedLinks = links

	runSetup := p.RunSetupCommands == nil || *p.RunSetupCommands
	if runSetup && len(wcfg.SetupCommands) > 0 {
		setupLogs, setupErr := m.runSetupCommands(ctx, repo, wt, wcfg.SetupCommands)
		logs = append(logs, setupLogs...)
		if setupErr != nil {
			logs = append(logs, "[setup failed] "+setupErr.Error())
		}
	}

	if err := m.store.UpsertWorktree(ctx, wt); err != nil {
		cleanup()
		return res, err
	}
	m.refreshStats(ctx, &wt, repo)
	res.Worktree = wt
	if len(logs) > 0 {
		res.SetupLogs = logs
	}
	return res, nil
}

func (m *Manager) resolveCommitish(ctx context.Context, dir, ref string) (string, error) {
	candidates := []string{ref}
	if !strings.HasPrefix(ref, "origin/") && !strings.HasPrefix(ref, "refs/") {
		candidates = append(candidates, "origin/"+ref)
	}
	for _, c := range candidates {
		if _, err := m.runGit(ctx, dir, runOpts{}, "rev-parse", "--verify", "--quiet", c+"^{commit}"); err == nil {
			return c, nil
		}
	}
	return "", errNotFound("base ref %q does not resolve to a commit", ref)
}

func (m *Manager) worktreeRoot(repo protocol.Repository, wcfg protocol.WorktreeProjectConfig) (string, error) {
	if base := strings.TrimSpace(wcfg.BaseDir); base != "" {
		base = expandHome(base)
		if !filepath.IsAbs(base) {
			base = filepath.Join(repo.Path, base)
		}
		return filepath.Clean(base), nil
	}
	dataDir := ""
	if m.cfg != nil {
		dataDir = m.cfg.DataDir
	}
	if dataDir == "" {
		d, err := config.DefaultDataDir()
		if err != nil {
			return "", err
		}
		dataDir = d
	}
	slug := slugify(repo.Name)
	if slug == "" {
		slug = repo.ID
	}
	return filepath.Join(dataDir, "worktrees", slug), nil
}

// linkSharedDirs links each prover.yaml sharedDirectory from the main checkout
// into the new worktree and registers the links in the shared info/exclude so
// git never reports or commits them.
func (m *Manager) linkSharedDirs(ctx context.Context, repoPath, wtPath string, rels []string) ([]protocol.SharedDirectoryLink, []string) {
	var links []protocol.SharedDirectoryLink
	var logs []string
	var excludes []string
	for _, rel := range rels {
		clean, err := cleanRelPath(rel)
		if err != nil || clean == "." {
			logs = append(logs, fmt.Sprintf("[shared] skip %q: invalid relative path", rel))
			continue
		}
		src := filepath.Join(repoPath, clean)
		dst := filepath.Join(wtPath, clean)
		if fi, err := os.Stat(src); err != nil || !fi.IsDir() {
			logs = append(logs, fmt.Sprintf("[shared] skip %s: source directory %s does not exist", filepath.ToSlash(clean), src))
			continue
		}
		kind, err := LinkSharedDirectory(src, dst)
		if err != nil {
			logs = append(logs, fmt.Sprintf("[shared] skip %s: %v", filepath.ToSlash(clean), err))
			continue
		}
		links = append(links, protocol.SharedDirectoryLink{
			RelativePath: filepath.ToSlash(clean),
			SourcePath:   src,
			LinkPath:     dst,
			Kind:         kind,
		})
		excludes = append(excludes, "/"+filepath.ToSlash(clean))
		logs = append(logs, fmt.Sprintf("[shared] linked %s -> %s (%s)", filepath.ToSlash(clean), src, kind))
	}
	if len(excludes) > 0 {
		if err := m.ensureInfoExclude(ctx, wtPath, excludes); err != nil {
			logs = append(logs, fmt.Sprintf("[shared] warning: update info/exclude: %v", err))
		}
	}
	return links, logs
}

const excludeMarker = "# prism-rover shared directories (managed)"

func (m *Manager) ensureInfoExclude(ctx context.Context, wtPath string, patterns []string) error {
	out, err := m.runGit(ctx, wtPath, runOpts{}, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		return err
	}
	infoDir := filepath.Join(strings.TrimSpace(out), "info")
	if err := os.MkdirAll(infoDir, 0o755); err != nil {
		return err
	}
	excludePath := filepath.Join(infoDir, "exclude")
	existing, _ := os.ReadFile(excludePath)
	have := make(map[string]bool)
	for _, l := range strings.Split(string(existing), "\n") {
		have[strings.TrimSpace(l)] = true
	}
	var add []string
	for _, p := range patterns {
		if !have[p] {
			add = append(add, p)
		}
	}
	if len(add) == 0 {
		return nil
	}
	var b strings.Builder
	b.Write(existing)
	if len(existing) > 0 && !strings.HasSuffix(string(existing), "\n") {
		b.WriteByte('\n')
	}
	if !have[excludeMarker] {
		b.WriteString(excludeMarker + "\n")
	}
	for _, p := range add {
		b.WriteString(p + "\n")
	}
	return os.WriteFile(excludePath, []byte(b.String()), 0o644)
}

// unlinkSharedDirs removes shared directory links (symlinks/junctions) from a
// worktree. Real directories are never removed here.
func (m *Manager) unlinkSharedDirs(wtPath string, links []protocol.SharedDirectoryLink, rels []string) error {
	seen := make(map[string]bool)
	var errs []error
	try := func(p string) {
		p = filepath.Clean(p)
		if seen[p] || !isWithin(wtPath, p) || samePath(p, wtPath) {
			return
		}
		seen[p] = true
		if _, err := os.Lstat(p); err != nil {
			return
		}
		if !IsSharedLink(p) {
			return
		}
		if err := UnlinkSharedDirectory(p); err != nil {
			errs = append(errs, err)
		}
	}
	for _, l := range links {
		if l.LinkPath != "" {
			try(l.LinkPath)
		} else if l.RelativePath != "" {
			try(filepath.Join(wtPath, filepath.FromSlash(l.RelativePath)))
		}
	}
	for _, rel := range rels {
		if clean, err := cleanRelPath(rel); err == nil && clean != "." {
			try(filepath.Join(wtPath, clean))
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) runSetupCommands(ctx context.Context, repo protocol.Repository, wt protocol.Worktree, cmds []string) ([]string, error) {
	var logs []string
	for _, c := range cmds {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		logs = append(logs, "$ "+c)
		runCtx, cancel := context.WithTimeout(ctx, m.setupTimeout)
		var cmd *exec.Cmd
		if runtime.GOOS == "windows" {
			cmd = exec.CommandContext(runCtx, "cmd", "/C", c)
		} else {
			cmd = exec.CommandContext(runCtx, "/bin/sh", "-c", c)
		}
		cmd.Dir = wt.Path
		cmd.Env = append(os.Environ(),
			"PRISM_ROVER_WORKTREE="+wt.Path,
			"PRISM_ROVER_WORKTREE_ID="+wt.ID,
			"PRISM_ROVER_BRANCH="+wt.Branch,
			"PRISM_ROVER_REPO="+repo.Path,
		)
		out, err := cmd.CombinedOutput()
		cancel()
		for _, l := range strings.Split(strings.TrimRight(string(out), "\r\n"), "\n") {
			if l = strings.TrimRight(l, "\r"); l != "" {
				logs = append(logs, l)
			}
		}
		if err != nil {
			logs = append(logs, fmt.Sprintf("[exit] %v", err))
			return logs, fmt.Errorf("setup command %q failed: %w", c, err)
		}
		logs = append(logs, "[exit] 0")
	}
	return logs, nil
}

// ListWorktrees returns stored worktrees (optionally for one repo) enriched with
// live ahead/behind and additions/deletions statistics.
func (m *Manager) ListWorktrees(ctx context.Context, repoID string) ([]protocol.Worktree, error) {
	wts, err := m.store.ListWorktrees(ctx, repoID)
	if err != nil {
		return nil, err
	}
	repoCache := make(map[string]protocol.Repository)
	for i := range wts {
		repo, ok := repoCache[wts[i].RepoID]
		if !ok {
			r, err := m.store.GetRepository(ctx, wts[i].RepoID)
			if err == nil {
				repo = r
				repoCache[r.ID] = r
			}
		}
		m.refreshStats(ctx, &wts[i], repo)
	}
	return wts, nil
}

func (m *Manager) refreshStats(ctx context.Context, wt *protocol.Worktree, repo protocol.Repository) {
	if fi, err := os.Stat(wt.Path); err != nil || !fi.IsDir() {
		wt.Status = "error"
		return
	}
	if !wt.GitEnabled() {
		return
	}
	if b := m.currentBranch(ctx, wt.Path); b != "" {
		wt.Branch = b
	}
	base := wt.BaseBranch
	if base == "" {
		base = repo.DefaultBranch
	}
	if wt.IsMain {
		// For the main checkout, compare against its upstream when configured.
		if up, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"); err == nil {
			base = strings.TrimSpace(up)
		} else {
			base = ""
		}
	}
	wt.Ahead, wt.Behind = 0, 0
	compareBase := ""
	if base != "" && !strings.HasPrefix(base, "-") {
		if ref, err := m.resolveCommitish(ctx, wt.Path, base); err == nil {
			compareBase = ref
			if out, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-list", "--left-right", "--count", ref+"...HEAD"); err == nil {
				f := strings.Fields(out)
				if len(f) == 2 {
					wt.Behind, _ = strconv.Atoi(f[0])
					wt.Ahead, _ = strconv.Atoi(f[1])
				}
			}
		}
	}
	diffBase := "HEAD"
	if compareBase != "" && !wt.IsMain {
		if mb, err := m.runGit(ctx, wt.Path, runOpts{}, "merge-base", compareBase, "HEAD"); err == nil {
			diffBase = strings.TrimSpace(mb)
		}
	}
	wt.Additions, wt.Deletions = 0, 0
	if out, err := m.runGit(ctx, wt.Path, runOpts{}, "diff", "--numstat", "-z", "--no-renames", diffBase, "--"); err == nil {
		for _, ns := range parseNumstatZ(out) {
			wt.Additions += ns.add
			wt.Deletions += ns.del
		}
	}
}

// RemoveWorktree safely removes a linked worktree: shared directory links are
// unlinked FIRST (so `git worktree remove` can never descend into and delete the
// shared source directories), then the worktree is removed, the branch is
// optionally deleted, and the SQLite entry is dropped.
func (m *Manager) RemoveWorktree(ctx context.Context, p protocol.WorktreeRemoveParams) (bool, error) {
	wt, err := m.GetWorktree(ctx, p.WorktreeID)
	if err != nil {
		return false, err
	}
	if wt.IsMain {
		return false, errPermission("refusing to remove the main worktree of a repository")
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()

	repo, err := m.store.GetRepository(ctx, wt.RepoID)
	if err != nil {
		return false, errNotFound("repository %s not found", wt.RepoID)
	}
	var rels []string
	if pc, err := config.LoadProjectConfig(repo.Path); err == nil && pc != nil && pc.Worktree != nil {
		rels = pc.Worktree.SharedDirectories
	}

	if _, statErr := os.Stat(wt.Path); statErr == nil {
		if err := m.unlinkSharedDirs(wt.Path, wt.SharedLinks, rels); err != nil {
			return false, errFS("unlink shared directories: %v", err)
		}
		// Verify no link survived before letting git delete the tree.
		for _, l := range wt.SharedLinks {
			if _, err := os.Lstat(l.LinkPath); err == nil && IsSharedLink(l.LinkPath) {
				return false, errFS("shared link %s still present; aborting removal", l.LinkPath)
			}
		}
		args := []string{"worktree", "remove"}
		if p.Force {
			args = append(args, "--force")
		}
		args = append(args, wt.Path)
		if _, err := m.runGit(ctx, repo.Path, runOpts{timeout: 5 * time.Minute}, args...); err != nil {
			// Restore links so the worktree stays usable after a refused removal.
			m.linkSharedDirs(ctx, repo.Path, wt.Path, sharedRelPaths(wt.SharedLinks))
			return false, gitRPCError("git worktree remove", err)
		}
	} else if errors.Is(statErr, os.ErrNotExist) {
		_, _ = m.runGit(ctx, repo.Path, runOpts{}, "worktree", "prune")
	} else {
		return false, errFS("stat worktree: %v", statErr)
	}

	m.UnwatchWorktree(wt.ID)
	if _, err := m.store.DeleteWorktree(ctx, wt.ID); err != nil {
		return false, err
	}

	if p.DeleteBranch && wt.Branch != "" && wt.Branch != "HEAD" && wt.Branch != repo.DefaultBranch {
		flag := "-d"
		if p.Force {
			flag = "-D"
		}
		if _, err := m.runGit(ctx, repo.Path, runOpts{}, "branch", flag, wt.Branch); err != nil {
			return true, gitRPCError("worktree removed but deleting branch "+wt.Branch+" failed", err)
		}
	}
	return true, nil
}

func sharedRelPaths(links []protocol.SharedDirectoryLink) []string {
	out := make([]string, 0, len(links))
	for _, l := range links {
		out = append(out, l.RelativePath)
	}
	return out
}

// sharedExcludePathspecs returns git pathspecs excluding a worktree's shared links.
func (m *Manager) sharedDirectoriesFor(ctx context.Context, wt protocol.Worktree) []string {
	seen := make(map[string]struct{})
	addDir := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		clean, err := cleanRelPath(raw)
		if err != nil || clean == "." {
			return
		}
		seen[filepath.ToSlash(clean)] = struct{}{}
	}
	for _, l := range wt.SharedLinks {
		addDir(l.RelativePath)
	}
	if wt.Path != "" {
		if pc, err := config.LoadProjectConfig(wt.Path); err == nil && pc != nil && pc.Worktree != nil {
			for _, d := range pc.Worktree.SharedDirectories {
				addDir(d)
			}
		}
	}
	if wt.RepoID != "" {
		if repo, err := m.store.GetRepository(ctx, wt.RepoID); err == nil && repo.Path != "" && repo.Path != wt.Path {
			if pc, err := config.LoadProjectConfig(repo.Path); err == nil && pc != nil && pc.Worktree != nil {
				for _, d := range pc.Worktree.SharedDirectories {
					addDir(d)
				}
			}
		}
	}
	out := make([]string, 0, len(seen))
	for d := range seen {
		out = append(out, d)
	}
	sort.Strings(out)
	return out
}

func isPathInDirs(dirs []string, rel string) bool {
	rel = filepath.ToSlash(rel)
	for _, d := range dirs {
		if rel == d || strings.HasPrefix(rel, d+"/") {
			return true
		}
	}
	return false
}

func sharedExcludePathspecs(wt protocol.Worktree) []string {
	var specs []string
	for _, l := range wt.SharedLinks {
		if l.RelativePath != "" {
			specs = append(specs, ":(exclude,literal)"+l.RelativePath)
		}
	}
	sort.Strings(specs)
	return specs
}

func isSharedLinkPath(wt protocol.Worktree, rel string) bool {
	rel = filepath.ToSlash(rel)
	for _, l := range wt.SharedLinks {
		if rel == l.RelativePath || strings.HasPrefix(rel, l.RelativePath+"/") {
			return true
		}
	}
	return false
}

// ============================================================================
// Path helpers
// ============================================================================

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[1:])
		}
	}
	return p
}

func slugify(s string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(s) {
		switch {
		case (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_':
			b.WriteRune(r)
			lastDash = false
		default:
			if !lastDash && b.Len() > 0 {
				b.WriteByte('-')
				lastDash = true
			}
		}
	}
	out := strings.Trim(b.String(), "-.")
	if len(out) > 80 {
		out = strings.Trim(out[:80], "-.")
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func normPath(p string) string {
	p = filepath.Clean(p)
	if real, err := filepath.EvalSymlinks(p); err == nil {
		p = real
	}
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		return strings.ToLower(p)
	}
	return p
}

func samePath(a, b string) bool { return normPath(a) == normPath(b) }

// isWithin reports whether target is root or lexically inside root.
func isWithin(root, target string) bool {
	rel, err := filepath.Rel(root, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// cleanRelPath validates a client-supplied worktree-relative path and returns
// its cleaned OS-specific form. Absolute paths, volume names, NUL bytes and any
// path escaping the root via ".." are rejected.
func cleanRelPath(rel string) (string, error) {
	if strings.ContainsRune(rel, 0) {
		return "", errPermission("path contains NUL byte")
	}
	// Tree and NUL-delimited Git paths are exact names. Trimming here can
	// redirect a save (or a restore) to a different existing file.
	if rel == "" {
		return ".", nil
	}
	norm := strings.ReplaceAll(rel, "\\", "/")
	if strings.HasPrefix(norm, "/") || filepath.IsAbs(rel) || filepath.VolumeName(rel) != "" || (len(norm) >= 2 && norm[1] == ':') {
		return "", errPermission("absolute paths are not allowed: %q", rel)
	}
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return "", errPermission("path escapes worktree root: %q", rel)
		}
	}
	clean := filepath.Clean(filepath.FromSlash(norm))
	if clean == ".." || strings.HasPrefix(clean, ".."+string(filepath.Separator)) {
		return "", errPermission("path escapes worktree root: %q", rel)
	}
	return clean, nil
}

type numstat struct {
	add, del int
	binary   bool
	path     string
	oldPath  string
}

// parseNumstatZ parses `git diff --numstat -z` output.
func parseNumstatZ(out string) []numstat {
	var res []numstat
	fields := strings.Split(out, "\x00")
	for i := 0; i < len(fields); i++ {
		f := fields[i]
		if f == "" {
			continue
		}
		parts := strings.SplitN(f, "\t", 3)
		if len(parts) < 3 {
			continue
		}
		ns := numstat{}
		if parts[0] == "-" || parts[1] == "-" {
			ns.binary = true
		} else {
			ns.add, _ = strconv.Atoi(parts[0])
			ns.del, _ = strconv.Atoi(parts[1])
		}
		if parts[2] == "" {
			// Rename/copy: old and new paths follow as separate NUL fields.
			if i+2 < len(fields) {
				ns.oldPath = fields[i+1]
				ns.path = fields[i+2]
				i += 2
			}
		} else {
			ns.path = parts[2]
		}
		res = append(res, ns)
	}
	return res
}
