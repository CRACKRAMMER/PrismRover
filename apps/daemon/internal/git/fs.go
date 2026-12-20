package git

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// MaxReadFileBytes caps fs.readFile payloads.
const MaxReadFileBytes = 10 << 20 // 10 MiB

// MaxWriteFileBytes caps fs.writeFile payloads.
const MaxWriteFileBytes = 16 << 20 // 16 MiB

// fsRoots returns the canonical worktree root plus the canonical source paths of
// its registered shared directory links (reads through shared links such as
// node_modules are allowed; any other symlink escape is rejected).
func fsRoots(wt protocol.Worktree) (string, []string, error) {
	root, err := filepath.EvalSymlinks(wt.Path)
	if err != nil {
		return "", nil, errFS("worktree path unavailable: %v", err)
	}
	var extra []string
	for _, l := range wt.SharedLinks {
		if l.SourcePath == "" {
			continue
		}
		if real, err := filepath.EvalSymlinks(l.SourcePath); err == nil {
			extra = append(extra, real)
		}
	}
	return root, extra, nil
}

func withinAny(p, root string, extra []string) bool {
	if isWithin(root, p) {
		return true
	}
	for _, e := range extra {
		if isWithin(e, p) {
			return true
		}
	}
	return false
}

func hasGitDirComponent(clean string) bool {
	for _, seg := range strings.Split(filepath.ToSlash(clean), "/") {
		if strings.EqualFold(seg, ".git") {
			return true
		}
	}
	return false
}

// resolveRead resolves a worktree-relative path for reading/listing with strict
// containment: no absolute paths, no "..", no .git internals, and the fully
// resolved target (after following symlinks/junctions) must stay inside the
// worktree (or a registered shared directory source).
func resolveRead(wt protocol.Worktree, rel string) (full string, clean string, err error) {
	clean, err = cleanRelPath(rel)
	if err != nil {
		return "", "", err
	}
	if hasGitDirComponent(clean) {
		return "", "", errPermission("access to .git internals is not allowed")
	}
	root, extra, err := fsRoots(wt)
	if err != nil {
		return "", "", err
	}
	joined := filepath.Join(root, clean)
	real, err := filepath.EvalSymlinks(joined)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", "", errNotFound("path not found: %s", filepath.ToSlash(clean))
		}
		return "", "", errFS("resolve %s: %v", filepath.ToSlash(clean), err)
	}
	if !withinAny(real, root, extra) {
		return "", "", errPermission("path %q resolves outside the worktree", rel)
	}
	return real, clean, nil
}

// resolveWrite resolves a worktree-relative path for writing. The deepest
// existing ancestor must resolve inside the worktree root, an existing target
// symlink must also resolve inside, and .git internals are off-limits.
func resolveWrite(wt protocol.Worktree, rel string) (full string, clean string, err error) {
	clean, err = cleanRelPath(rel)
	if err != nil {
		return "", "", err
	}
	if clean == "." {
		return "", "", errInvalidParams("path must name a file")
	}
	if hasGitDirComponent(clean) {
		return "", "", errPermission("writing to .git internals is not allowed")
	}
	root, extra, err := fsRoots(wt)
	if err != nil {
		return "", "", err
	}
	full = filepath.Join(root, clean)

	if fi, lerr := os.Lstat(full); lerr == nil {
		if fi.IsDir() {
			return "", "", errInvalidParams("path is a directory: %s", filepath.ToSlash(clean))
		}
		real, err := filepath.EvalSymlinks(full)
		if err != nil {
			return "", "", errPermission("refusing to write through dangling symlink %q", rel)
		}
		if !withinAny(real, root, extra) {
			return "", "", errPermission("path %q resolves outside the worktree", rel)
		}
		return real, clean, nil
	}

	ancestor := filepath.Dir(full)
	for {
		if _, err := os.Lstat(ancestor); err == nil {
			break
		}
		next := filepath.Dir(ancestor)
		if next == ancestor {
			break
		}
		ancestor = next
	}
	realAncestor, err := filepath.EvalSymlinks(ancestor)
	if err != nil {
		return "", "", errFS("resolve %s: %v", ancestor, err)
	}
	if !withinAny(realAncestor, root, extra) {
		return "", "", errPermission("path %q resolves outside the worktree", rel)
	}
	return full, clean, nil
}

// ListTree lists a worktree directory (dirs first, then files, by name). The .git
// entry is hidden. Entry paths are worktree-relative with forward slashes.
func (m *Manager) ListTree(ctx context.Context, worktreeID, relPath string) ([]protocol.FileEntry, error) {
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return nil, err
	}
	full, clean, err := resolveRead(wt, relPath)
	if err != nil {
		return nil, err
	}
	fi, err := os.Stat(full)
	if err != nil {
		return nil, errFS("stat %s: %v", filepath.ToSlash(clean), err)
	}
	if !fi.IsDir() {
		return nil, errInvalidParams("not a directory: %s", filepath.ToSlash(clean))
	}
	dirents, err := os.ReadDir(full)
	if err != nil {
		return nil, errFS("read dir %s: %v", filepath.ToSlash(clean), err)
	}
	entries := make([]protocol.FileEntry, 0, len(dirents))
	for _, d := range dirents {
		name := d.Name()
		if strings.EqualFold(name, ".git") {
			continue
		}
		relEntry := name
		if clean != "." {
			relEntry = filepath.ToSlash(filepath.Join(clean, name))
		}
		info, err := os.Stat(filepath.Join(full, name)) // follows shared links
		if err != nil {
			info, err = d.Info()
			if err != nil {
				continue
			}
		}
		e := protocol.FileEntry{
			Path:    relEntry,
			Name:    name,
			IsDir:   info.IsDir(),
			ModTime: info.ModTime().UTC().Format(time.RFC3339),
		}
		if !e.IsDir {
			e.Size = info.Size()
		}
		entries = append(entries, e)
	}
	sort.SliceStable(entries, func(a, b int) bool {
		if entries[a].IsDir != entries[b].IsDir {
			return entries[a].IsDir
		}
		return strings.ToLower(entries[a].Name) < strings.ToLower(entries[b].Name)
	})
	return entries, nil
}

// ReadFile reads a worktree file, returning UTF-8 text or base64 for binary content.
func (m *Manager) ReadFile(ctx context.Context, worktreeID, relPath string) (protocol.FSReadFileResult, error) {
	var res protocol.FSReadFileResult
	if relPath == "" {
		return res, errInvalidParams("path is required")
	}
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return res, err
	}
	full, clean, err := resolveRead(wt, relPath)
	if err != nil {
		return res, err
	}
	fi, err := os.Stat(full)
	if err != nil {
		return res, errFS("stat %s: %v", filepath.ToSlash(clean), err)
	}
	if !fi.Mode().IsRegular() {
		return res, errInvalidParams("not a regular file: %s", filepath.ToSlash(clean))
	}
	if fi.Size() > MaxReadFileBytes {
		return res, errFS("file too large (%d bytes > %d)", fi.Size(), MaxReadFileBytes)
	}
	// A log can grow between Stat and Read, even while opened by the editor.
	f, err := os.Open(full)
	if err != nil {
		return res, errFS("open %s: %v", filepath.ToSlash(clean), err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxReadFileBytes+1))
	if err != nil {
		return res, errFS("read %s: %v", filepath.ToSlash(clean), err)
	}
	if len(data) > MaxReadFileBytes {
		return res, errFS("file too large (> %d bytes)", MaxReadFileBytes)
	}
	res.Path = filepath.ToSlash(clean)
	res.Revision = fmt.Sprintf("%x", sha256.Sum256(data))
	res.Size = int64(len(data))
	if utf8.Valid(data) && bytes.IndexByte(data, 0) < 0 {
		res.Encoding = "utf-8"
		res.Content = string(data)
	} else {
		res.Encoding = "base64"
		res.Content = base64.StdEncoding.EncodeToString(data)
	}
	return res, nil
}

// WriteFile atomically writes a worktree file (creating parent directories),
// decoding base64 content when encoding == "base64". Existing file modes are preserved.
func (m *Manager) WriteFile(ctx context.Context, worktreeID, relPath, content, encoding string) (protocol.FSWriteFileResult, error) {
	return m.WriteRevision(ctx, worktreeID, relPath, content, encoding, "")
}

func (m *Manager) WriteRevision(ctx context.Context, worktreeID, relPath, content, encoding, expected string) (protocol.FSWriteFileResult, error) {
	return m.write(ctx, worktreeID, relPath, content, encoding, expected, false, nil)
}

// CreateFile publishes a completed, same-directory temporary file without
// replacing any directory entry. A separate RPC also fails closed on old hosts.
func (m *Manager) CreateFile(ctx context.Context, p protocol.FSWriteFileParams) (protocol.FSWriteFileResult, error) {
	return m.write(ctx, p.WorktreeID, p.Path, p.Content, p.Encoding, "", true, nil)
}

// SaveDocument handles both editor RPCs. Older clients may create a file
// without a revision, but replacing an existing document requires one.
func (m *Manager) SaveDocument(ctx context.Context, p protocol.FSWriteFileParams, createOnly bool, canControl func() bool) (protocol.FSWriteFileResult, error) {
	if canControl == nil || !canControl() {
		return protocol.FSWriteFileResult{}, errPermission("read only")
	}
	if createOnly {
		p.ExpectedRevision = ""
	}
	return m.write(ctx, p.WorktreeID, p.Path, p.Content, p.Encoding, p.ExpectedRevision, p.ExpectedRevision == "", canControl)
}

func (m *Manager) write(ctx context.Context, worktreeID, relPath, content, encoding, expected string, createOnly bool, canControl func() bool) (protocol.FSWriteFileResult, error) {
	var res protocol.FSWriteFileResult
	if relPath == "" {
		return res, errInvalidParams("path is required")
	}
	var data []byte
	switch strings.ToLower(encoding) {
	case "", "utf-8", "utf8":
		data = []byte(content)
	case "base64":
		decoded, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return res, errInvalidParams("invalid base64 content: %v", err)
		}
		data = decoded
	default:
		return res, errInvalidParams("unsupported encoding %q (use utf-8 or base64)", encoding)
	}
	if len(data) > MaxWriteFileBytes {
		return res, errFS("content too large (%d bytes > %d)", len(data), MaxWriteFileBytes)
	}
	if (createOnly || expected != "") && len(data) > MaxReadFileBytes {
		return res, errFS("save would exceed the reopen limit")
	}
	// Re-read the registration under the same lock as worktree removal. A
	// queued save must not recreate a directory that was just removed.
	if worktreeID == "" {
		return res, errInvalidParams("worktreeId is required")
	}
	unlock := m.lockWorktree(worktreeID)
	defer unlock()
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return res, err
	}
	full, clean, err := resolveWrite(wt, relPath)
	if err != nil {
		return res, err
	}
	if createOnly {
		// resolveWrite follows symlinks for edits. A copy must never follow the
		// final component, including a symlink pointing inside the worktree.
		full = filepath.Join(wt.Path, clean)
	}
	parent := filepath.Dir(full)
	if expected != "" {
		if _, err := os.Stat(full); errors.Is(err, os.ErrNotExist) {
			return res, protocol.NewRPCError(protocol.ErrCodeConflict, "File removed on disk. Draft retained.")
		}
	} else if err := os.MkdirAll(parent, 0o755); err != nil {
		return res, errFS("create parent directories: %v", err)
	}
	// Re-verify after MkdirAll to close any race with a concurrently planted symlink.
	root, extra, err := fsRoots(wt)
	if err != nil {
		return res, err
	}
	realParent, err := filepath.EvalSymlinks(parent)
	if err != nil || !withinAny(realParent, root, extra) {
		return res, errPermission("path %q resolves outside the worktree", relPath)
	}

	mode := os.FileMode(0o644)
	if fi, err := os.Stat(full); err == nil {
		if !fi.Mode().IsRegular() {
			return res, errInvalidParams("not a regular file: %s", filepath.ToSlash(clean))
		}
		mode = fi.Mode().Perm()
	} else if !errors.Is(err, os.ErrNotExist) {
		return res, errFS("stat %s: %v", filepath.ToSlash(clean), err)
	}
	tmp, err := os.CreateTemp(realParent, ".prover-write-*")
	if err != nil {
		return res, errFS("create temp file: %v", err)
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return res, errFS("write temp file: %v", err)
	}
	if err := tmp.Chmod(mode); err != nil {
		_ = tmp.Close()
		return res, errFS("chmod temp file: %v", err)
	}
	if err := tmp.Close(); err != nil {
		return res, errFS("close temp file: %v", err)
	}
	dest := filepath.Join(realParent, filepath.Base(full))
	if expected != "" {
		current, err := m.ReadFile(ctx, worktreeID, relPath)
		if err != nil || current.Revision != expected {
			return res, protocol.NewRPCError(protocol.ErrCodeConflict, "File changed on disk. Draft retained.")
		}
	}
	res.Revision = fmt.Sprintf("%x", sha256.Sum256(data))
	if err := ctx.Err(); err != nil {
		return res, err
	}
	// Permission can change while waiting for a lock or writing a large file.
	if canControl != nil && !canControl() {
		return res, errPermission("read only")
	}
	if createOnly {
		if err := os.Link(tmpPath, dest); err != nil {
			if errors.Is(err, os.ErrExist) {
				return res, protocol.NewRPCError(protocol.ErrCodeConflict, "File already exists")
			}
			return res, errFS("create copy: %v", err)
		}
		_ = os.Remove(tmpPath)
	} else if err := os.Rename(tmpPath, dest); err != nil {
		return res, errFS("rename into place: %v", err)
	}
	ok = true
	res.Path = filepath.ToSlash(clean)
	res.BytesWritten = len(data)
	m.publishFSChanged(wt.ID, []string{res.Path})
	return res, nil
}

func (m *Manager) publishFSChanged(worktreeID string, paths []string) {
	if m.bus == nil || len(paths) == 0 {
		return
	}
	const maxPaths = 500
	if len(paths) > maxPaths {
		paths = paths[:maxPaths]
	}
	m.bus.PublishEphemeral(protocol.EventFSChanged, protocol.FSChangedNotification{
		WorktreeID: worktreeID,
		Paths:      paths,
		Timestamp:  nowUTC(),
	})
}

// ============================================================================
// Lightweight polling change watcher (pure Go, no OS-specific notify APIs)
// ============================================================================

// Directories skipped by the watcher (heavy, generated, or VCS internals).
var watchSkipDirs = map[string]bool{
	".git": true, "node_modules": true, ".venv": true, "venv": true, "__pycache__": true,
	"target": true, "dist": true, "build": true, ".next": true, ".nuxt": true, ".turbo": true,
	".cache": true, ".gradle": true, ".idea": true, ".pytest_cache": true, ".mypy_cache": true,
}

const maxWatchedFiles = 50000

type fileSig struct {
	size    int64
	modTime int64
	mode    fs.FileMode
}

type worktreeWatcher struct {
	id     string
	root   string
	cancel context.CancelFunc
	done   chan struct{}
}

// WatchWorktree starts (idempotently) a background watcher that publishes
// `fs.changed` notifications on the EventBus whenever files in the worktree
// are created, modified, or deleted.
func (m *Manager) WatchWorktree(ctx context.Context, worktreeID string) error {
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return err
	}
	root, err := filepath.EvalSymlinks(wt.Path)
	if err != nil {
		return errFS("worktree path unavailable: %v", err)
	}
	m.watchMu.Lock()
	defer m.watchMu.Unlock()
	if m.stopped {
		return errConflict("git manager is stopped")
	}
	if _, ok := m.watchers[wt.ID]; ok {
		return nil
	}
	wctx, cancel := context.WithCancel(context.Background())
	w := &worktreeWatcher{id: wt.ID, root: root, cancel: cancel, done: make(chan struct{})}
	m.watchers[wt.ID] = w
	interval := m.watchInterval
	go m.runWatcher(wctx, w, interval)
	return nil
}

// UnwatchWorktree stops the watcher for one worktree (no-op if not watching).
func (m *Manager) UnwatchWorktree(worktreeID string) {
	m.watchMu.Lock()
	w, ok := m.watchers[worktreeID]
	if ok {
		delete(m.watchers, worktreeID)
	}
	m.watchMu.Unlock()
	if ok {
		w.cancel()
		<-w.done
	}
}

// WatchedWorktrees returns the IDs of worktrees currently being watched.
func (m *Manager) WatchedWorktrees() []string {
	m.watchMu.Lock()
	defer m.watchMu.Unlock()
	ids := make([]string, 0, len(m.watchers))
	for id := range m.watchers {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// Stop stops all watchers. The manager remains usable for git operations.
func (m *Manager) Stop() {
	m.watchMu.Lock()
	m.stopped = true
	ws := make([]*worktreeWatcher, 0, len(m.watchers))
	for id, w := range m.watchers {
		ws = append(ws, w)
		delete(m.watchers, id)
	}
	m.watchMu.Unlock()
	var wg sync.WaitGroup
	for _, w := range ws {
		wg.Add(1)
		go func(w *worktreeWatcher) {
			defer wg.Done()
			w.cancel()
			<-w.done
		}(w)
	}
	wg.Wait()
}

func (m *Manager) runWatcher(ctx context.Context, w *worktreeWatcher, interval time.Duration) {
	defer close(w.done)
	prev := scanTree(ctx, w.root)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		cur := scanTree(ctx, w.root)
		if ctx.Err() != nil {
			return
		}
		var changed []string
		for p, sig := range cur {
			if old, ok := prev[p]; !ok || old != sig {
				changed = append(changed, p)
			}
		}
		for p := range prev {
			if _, ok := cur[p]; !ok {
				changed = append(changed, p)
			}
		}
		prev = cur
		if len(changed) > 0 {
			sort.Strings(changed)
			m.publishFSChanged(w.id, changed)
		}
	}
}

func scanTree(ctx context.Context, root string) map[string]fileSig {
	sigs := make(map[string]fileSig, 1024)
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if ctx.Err() != nil {
			return filepath.SkipAll
		}
		if err != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if p == root {
			return nil
		}
		if d.IsDir() {
			if watchSkipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		if len(sigs) >= maxWatchedFiles {
			return filepath.SkipAll
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		rel, err := filepath.Rel(root, p)
		if err != nil {
			return nil
		}
		// Symlinks (incl. shared directory links) are recorded but never followed.
		sigs[filepath.ToSlash(rel)] = fileSig{size: info.Size(), modTime: info.ModTime().UnixNano(), mode: info.Mode()}
		return nil
	})
	return sigs
}

// SearchFiles recursively indexes files in a worktree (honoring .gitignore via
// `git ls-files`, with a bounded WalkDir fallback) and ranks them against query
// for fast `@` file mention autocomplete.
func (m *Manager) SearchFiles(ctx context.Context, worktreeID, query string, limit int) ([]protocol.FSSearchFileItem, error) {
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	root, _, err := fsRoots(wt)
	if err != nil {
		return nil, err
	}

	var paths []string
	var tracked string
	if wt.GitEnabled() {
		tracked, err = m.runGit(ctx, root, runOpts{timeout: 10 * time.Second}, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	}
	if wt.GitEnabled() && err == nil {
		for _, entry := range strings.Split(tracked, "\x00") {
			if entry == "" || hasGitDirComponent(entry) {
				continue
			}
			paths = append(paths, filepath.ToSlash(entry))
			if len(paths) >= 12000 {
				break
			}
		}
	} else {
		_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, werr error) error {
			if ctx.Err() != nil {
				return filepath.SkipAll
			}
			if werr != nil || p == root {
				return nil
			}
			if d.IsDir() {
				if watchSkipDirs[d.Name()] {
					return filepath.SkipDir
				}
				return nil
			}
			rel, rerr := filepath.Rel(root, p)
			if rerr != nil {
				return nil
			}
			slash := filepath.ToSlash(rel)
			if hasGitDirComponent(slash) {
				return nil
			}
			paths = append(paths, slash)
			if len(paths) >= 12000 {
				return filepath.SkipAll
			}
			return nil
		})
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	q := strings.ToLower(strings.TrimSpace(query))
	type scored struct {
		path  string
		score int
	}
	matches := make([]scored, 0, min(len(paths), limit*2))
	for _, p := range paths {
		if q == "" {
			matches = append(matches, scored{path: p, score: 100})
			continue
		}
		sc := scoreFileQuery(p, q)
		if sc >= 0 {
			matches = append(matches, scored{path: p, score: sc})
		}
	}
	sort.SliceStable(matches, func(i, j int) bool {
		if matches[i].score != matches[j].score {
			return matches[i].score < matches[j].score
		}
		if len(matches[i].path) != len(matches[j].path) {
			return len(matches[i].path) < len(matches[j].path)
		}
		return strings.ToLower(matches[i].path) < strings.ToLower(matches[j].path)
	})
	if len(matches) > limit {
		matches = matches[:limit]
	}

	out := make([]protocol.FSSearchFileItem, 0, len(matches))
	for _, mItem := range matches {
		item := protocol.FSSearchFileItem{Path: mItem.path}
		if fi, serr := os.Stat(filepath.Join(root, filepath.FromSlash(mItem.path))); serr == nil && !fi.IsDir() {
			item.Size = fi.Size()
		}
		out = append(out, item)
	}
	return out, nil
}

// scoreFileQuery returns a lower-is-better match rank, or -1 if unmatched.
func scoreFileQuery(path, q string) int {
	lower := strings.ToLower(path)
	base := lower
	if idx := strings.LastIndex(lower, "/"); idx >= 0 {
		base = lower[idx+1:]
	}
	switch {
	case base == q:
		return 0
	case strings.HasPrefix(base, q):
		return 10
	case strings.Contains(base, q):
		return 20 + strings.Index(base, q)
	case strings.HasPrefix(lower, q):
		return 40
	case strings.Contains(lower, q):
		return 60 + strings.Index(lower, q)
	}
	// Fuzzy subsequence match across full path.
	qi := 0
	gap := 0
	last := -1
	for i := 0; i < len(lower) && qi < len(q); i++ {
		if lower[i] == q[qi] {
			if last >= 0 {
				gap += i - last - 1
			}
			last = i
			qi++
		}
	}
	if qi == len(q) {
		return 100 + gap
	}
	return -1
}
