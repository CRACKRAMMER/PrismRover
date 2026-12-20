package git

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

// CheckpointRefPrefix is the hidden ref namespace for per-turn checkpoints.
const CheckpointRefPrefix = "refs/prover/checkpoints/"

// backupRefPrefix holds pre-rollback safety snapshots so a rollback is undoable.
const backupRefPrefix = "refs/prover/backups/"

const checkpointMetaPrefix = "checkpoint:"

var refSafeRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// checkpointIdentity pins author/committer for hidden checkpoint commits so they
// never depend on (or fail because of) user identity configuration.
var checkpointIdentity = []string{
	"GIT_AUTHOR_NAME=PrismRover",
	"GIT_AUTHOR_EMAIL=checkpoints@prism-rover.local",
	"GIT_COMMITTER_NAME=PrismRover",
	"GIT_COMMITTER_EMAIL=checkpoints@prism-rover.local",
}

func validateThreadID(threadID string) error {
	if !refSafeRe.MatchString(threadID) || strings.Contains(threadID, "..") || strings.HasSuffix(threadID, ".lock") {
		return errInvalidParams("threadId %q is not safe for a git ref (allowed: A-Z a-z 0-9 . _ -)", threadID)
	}
	return nil
}

// CheckpointRef returns the hidden ref name for a thread turn.
func CheckpointRef(threadID string, turn int) string {
	return CheckpointRefPrefix + threadID + "/" + strconv.Itoa(turn)
}

// snapshotTree captures the full worktree state (tracked + untracked,
// non-ignored files; shared directory links excluded) into a git tree using an
// isolated temporary GIT_INDEX_FILE. The user's real index, staged changes and
// HEAD are never touched. Returns (treeSHA, headSHA).
func (m *Manager) snapshotTree(ctx context.Context, wt protocol.Worktree) (string, string, error) {
	tmpDir, err := os.MkdirTemp("", "prover-ckpt-*")
	if err != nil {
		return "", "", errFS("create temp index dir: %v", err)
	}
	defer os.RemoveAll(tmpDir)
	env := []string{"GIT_INDEX_FILE=" + filepath.Join(tmpDir, "index")}

	head := ""
	if out, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"); err == nil {
		head = strings.TrimSpace(out)
	}
	if head != "" {
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env}, "read-tree", head); err != nil {
			return "", "", gitRPCError("checkpoint read-tree", err)
		}
	} else {
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env}, "read-tree", "--empty"); err != nil {
			return "", "", gitRPCError("checkpoint read-tree --empty", err)
		}
	}
	sharedDirs := m.sharedDirectoriesFor(ctx, wt)
	// 1. Stage tracked modifications and deletions without crawling untracked dirs.
	if head != "" {
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env, timeout: 5 * time.Minute}, "add", "-u"); err != nil {
			return "", "", gitRPCError("checkpoint add -u", err)
		}
	}
	// 2. Discover untracked non-ignored files while pruning prover.yaml sharedDirectories
	// before Git descends into them (safe whether ignored, unignored, symlink, or Windows Junction).
	lsArgs := []string{"ls-files", "-z", "--others", "--exclude-standard"}
	for _, d := range sharedDirs {
		lsArgs = append(lsArgs, "-x", "/"+d, "-x", "/"+d+"/**")
	}
	untrackedOut, err := m.runGit(ctx, wt.Path, runOpts{env: env, timeout: 5 * time.Minute}, lsArgs...)
	if err != nil {
		return "", "", gitRPCError("checkpoint ls-files", err)
	}
	if len(untrackedOut) > 0 {
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env, stdin: []byte(untrackedOut), timeout: 5 * time.Minute}, "update-index", "--add", "-z", "--stdin"); err != nil {
			return "", "", gitRPCError("checkpoint update-index", err)
		}
	}
	// 3. Defensive: drop any shared directory entries that may already exist in HEAD/index
	// so neither symlinks nor Windows junctions/large dep trees enter checkpoint trees.
	for _, d := range sharedDirs {
		_, _ = m.runGit(ctx, wt.Path, runOpts{env: env}, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ":(literal)"+d)
	}
	tree, err := m.runGit(ctx, wt.Path, runOpts{env: env}, "write-tree")
	if err != nil {
		return "", "", gitRPCError("checkpoint write-tree", err)
	}
	return strings.TrimSpace(tree), head, nil
}

func (m *Manager) commitTree(ctx context.Context, dir, tree, parent, message string) (string, error) {
	args := []string{"commit-tree", "--no-gpg-sign", tree}
	if parent != "" {
		args = append(args, "-p", parent)
	}
	args = append(args, "-F", "-")
	out, err := m.runGit(ctx, dir, runOpts{env: checkpointIdentity, stdin: []byte(message + "\n")}, args...)
	if err != nil {
		return "", gitRPCError("checkpoint commit-tree", err)
	}
	return strings.TrimSpace(out), nil
}

// CreateCheckpoint snapshots the worktree after an agent turn into the hidden
// ref refs/prover/checkpoints/<threadID>/<turn> (via an isolated temporary
// index so the user's index/HEAD stay untouched) and persists its metadata.
// Turn statistics are computed against the thread's previous checkpoint (or HEAD).
func (m *Manager) CreateCheckpoint(ctx context.Context, threadID, worktreeID string, turn int, summary string) (protocol.Checkpoint, error) {
	var cp protocol.Checkpoint
	if err := validateThreadID(threadID); err != nil {
		return cp, err
	}
	if turn < 0 {
		return cp, errInvalidParams("turn must be >= 0")
	}
	wt, err := m.GetWorktree(ctx, worktreeID)
	if err == nil && !wt.GitEnabled() {
		return cp, nil
	}
	if err != nil {
		return cp, err
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()

	tree, head, err := m.snapshotTree(ctx, wt)
	if err != nil {
		return cp, err
	}
	summary = strings.TrimSpace(summary)
	msg := fmt.Sprintf("prover checkpoint: thread %s turn %d", threadID, turn)
	if summary != "" {
		msg += "\n\n" + summary
	}
	sha, err := m.commitTree(ctx, wt.Path, tree, head, msg)
	if err != nil {
		return cp, err
	}
	ref := CheckpointRef(threadID, turn)
	if _, err := m.runGit(ctx, wt.Path, runOpts{}, "update-ref", "-m", "prover checkpoint", ref, sha); err != nil {
		return cp, gitRPCError("checkpoint update-ref", err)
	}

	// Per-turn stats vs the previous checkpoint of this thread (else vs HEAD/empty).
	base := head
	if prev, ok := m.previousCheckpoint(ctx, threadID, wt.ID, turn); ok {
		base = prev.CommitSHA
	}
	if base == "" {
		base = emptyTreeSHA(ctx, m, wt.Path)
	}
	if out, err := m.runGit(ctx, wt.Path, runOpts{}, "diff", "--numstat", "-z", "--no-renames", base, sha, "--"); err == nil {
		for _, ns := range parseNumstatZ(out) {
			cp.FilesChanged++
			cp.Additions += ns.add
			cp.Deletions += ns.del
		}
	}

	cp.ID = "cp_" + randHex(8)
	cp.ThreadID = threadID
	cp.WorktreeID = wt.ID
	cp.Turn = turn
	cp.Ref = ref
	cp.CommitSHA = sha
	cp.Summary = summary
	cp.CreatedAt = nowUTC()

	// Replace an existing checkpoint row for the same thread turn (re-run turn).
	if existing, err := m.store.ListCheckpoints(ctx, threadID); err == nil {
		for _, e := range existing {
			if e.Turn == turn && e.WorktreeID == wt.ID {
				cp.ID = e.ID
				cp.CreatedAt = e.CreatedAt
			}
		}
	}
	if err := m.store.SaveCheckpoint(ctx, cp); err != nil {
		return cp, err
	}
	if err := m.store.SetMeta(ctx, checkpointMetaPrefix+cp.ID, threadID); err != nil {
		return cp, err
	}
	return cp, nil
}

func emptyTreeSHA(ctx context.Context, m *Manager, dir string) string {
	out, err := m.runGit(ctx, dir, runOpts{stdin: []byte{}}, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
	}
	return strings.TrimSpace(out)
}

func (m *Manager) previousCheckpoint(ctx context.Context, threadID, worktreeID string, turn int) (protocol.Checkpoint, bool) {
	cps, err := m.store.ListCheckpoints(ctx, threadID)
	if err != nil {
		return protocol.Checkpoint{}, false
	}
	var best protocol.Checkpoint
	found := false
	for _, c := range cps {
		if c.WorktreeID == worktreeID && c.Turn < turn && (!found || c.Turn > best.Turn) {
			best, found = c, true
		}
	}
	return best, found
}

// ListCheckpoints returns a thread's checkpoints ordered by turn.
func (m *Manager) ListCheckpoints(ctx context.Context, threadID string) ([]protocol.Checkpoint, error) {
	if threadID == "" {
		return nil, errInvalidParams("threadId is required")
	}
	cps, err := m.store.ListCheckpoints(ctx, threadID)
	if err != nil {
		return nil, err
	}
	sort.SliceStable(cps, func(a, b int) bool { return cps[a].Turn < cps[b].Turn })
	return cps, nil
}

// GetCheckpoint resolves a checkpoint by ID.
func (m *Manager) GetCheckpoint(ctx context.Context, checkpointID string) (protocol.Checkpoint, error) {
	if checkpointID == "" {
		return protocol.Checkpoint{}, errInvalidParams("checkpointId is required")
	}
	threadID, err := m.store.GetMeta(ctx, checkpointMetaPrefix+checkpointID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			return protocol.Checkpoint{}, errNotFound("checkpoint %s not found", checkpointID)
		}
		return protocol.Checkpoint{}, err
	}
	cps, err := m.store.ListCheckpoints(ctx, threadID)
	if err != nil {
		return protocol.Checkpoint{}, err
	}
	for _, c := range cps {
		if c.ID == checkpointID {
			return c, nil
		}
	}
	return protocol.Checkpoint{}, errNotFound("checkpoint %s not found", checkpointID)
}

// DiffCheckpoint returns the changes introduced during the checkpoint's turn:
// previous checkpoint of the thread (or the checkpoint's parent HEAD) -> checkpoint.
func (m *Manager) DiffCheckpoint(ctx context.Context, checkpointID string) (protocol.GitDiffResult, error) {
	var res protocol.GitDiffResult
	cp, err := m.GetCheckpoint(ctx, checkpointID)
	if err != nil {
		return res, err
	}
	wt, err := m.gitWorktree(ctx, cp.WorktreeID)
	if err != nil {
		return res, err
	}
	base := ""
	if prev, ok := m.previousCheckpoint(ctx, cp.ThreadID, cp.WorktreeID, cp.Turn); ok {
		base = prev.CommitSHA
	} else if out, err := m.runGit(ctx, wt.Path, runOpts{}, "rev-parse", "--verify", "--quiet", cp.CommitSHA+"^1"); err == nil {
		base = strings.TrimSpace(out)
	} else {
		base = emptyTreeSHA(ctx, m, wt.Path)
	}
	args := append(diffBaseArgs(), base, cp.CommitSHA, "--")
	out, err := m.runGit(ctx, wt.Path, runOpts{timeout: 3 * time.Minute}, args...)
	if err != nil {
		return res, gitRPCError("checkpoint diff", err)
	}
	res = protocol.GitDiffResult{WorktreeID: wt.ID, BaseRef: base, Staged: false, Files: []protocol.GitFileDiff{}}
	for _, f := range ParseUnifiedDiff(out) {
		res.Files = append(res.Files, f)
		res.TotalAdditions += f.Additions
		res.TotalDeletions += f.Deletions
	}
	return res, nil
}

type RollbackPreview struct {
	Revision string `json:"revision"`
	Changed  int    `json:"changed"`
	Staged   int    `json:"staged"`
}

func (m *Manager) rollbackRevision(ctx context.Context, wt protocol.Worktree, cp protocol.Checkpoint, tree, head string) (RollbackPreview, error) {
	var result RollbackPreview
	index, err := m.runGit(ctx, wt.Path, runOpts{}, "write-tree")
	if err != nil {
		return result, gitRPCError("cannot restore with unresolved index", err)
	}
	staged, err := m.runGit(ctx, wt.Path, runOpts{}, "diff", "--cached", "--name-only", "-z")
	if err != nil {
		return result, err
	}
	files, err := m.runGit(ctx, wt.Path, runOpts{}, "diff-tree", "-r", "--name-only", "-z", tree, cp.CommitSHA+"^{tree}")
	if err != nil {
		return result, err
	}
	result.Revision = fmt.Sprintf("%x", sha256.Sum256([]byte(strings.Join([]string{cp.CommitSHA, tree, head, index, m.currentBranch(ctx, wt.Path)}, "\x00"))))
	result.Changed = strings.Count(files, "\x00")
	result.Staged = strings.Count(staged, "\x00")
	return result, nil
}

func (m *Manager) PreviewRollback(ctx context.Context, id string) (RollbackPreview, error) {
	cp, err := m.GetCheckpoint(ctx, id)
	if err != nil {
		return RollbackPreview{}, err
	}
	wt, err := m.gitWorktree(ctx, cp.WorktreeID)
	if err != nil {
		return RollbackPreview{}, err
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()
	tree, head, err := m.snapshotTree(ctx, wt)
	if err != nil {
		return RollbackPreview{}, err
	}
	return m.rollbackRevision(ctx, wt, cp, tree, head)
}

// RollbackCheckpoint restores the worktree's files to exactly the checkpoint's
// tree: modified/deleted files are restored, files created after the checkpoint
// are removed (ignored files and shared directory links are preserved), and
// neither HEAD nor the user's index is modified. A safety snapshot of the
// pre-rollback state is stored under refs/prover/backups/<thread>/<unix-ms>.
func (m *Manager) RollbackCheckpoint(ctx context.Context, p protocol.CheckpointRollbackParams) (protocol.CheckpointRollbackResult, error) {
	var res protocol.CheckpointRollbackResult
	cp, err := m.GetCheckpoint(ctx, p.CheckpointID)
	if err != nil {
		return res, err
	}
	if p.ThreadID != "" && p.ThreadID != cp.ThreadID {
		return res, errInvalidParams("checkpoint %s does not belong to thread %s", cp.ID, p.ThreadID)
	}
	wt, err := m.gitWorktree(ctx, cp.WorktreeID)
	if err != nil {
		return res, err
	}
	unlock := m.lockWorktree(wt.ID)
	defer unlock()

	root, err := filepath.EvalSymlinks(wt.Path)
	if err != nil {
		return res, errFS("resolve worktree root: %v", err)
	}

	// 1. Safety snapshot of the current state (undo point).
	curTree, head, err := m.snapshotTree(ctx, wt)
	if err != nil {
		return res, err
	}
	if p.ExpectedRevision != "" {
		preview, err := m.rollbackRevision(ctx, wt, cp, curTree, head)
		if err != nil {
			return res, err
		}
		if p.ExpectedRevision != preview.Revision {
			return res, protocol.NewRPCError(protocol.ErrCodeConflict, "worktree or index changed, review restoration again")
		}
	}
	backupSHA, err := m.commitTree(ctx, wt.Path, curTree, head, fmt.Sprintf("prover pre-rollback backup: thread %s -> turn %d", cp.ThreadID, cp.Turn))
	if err != nil {
		return res, err
	}
	backupRef := backupRefPrefix + cp.ThreadID + "/" + strconv.FormatInt(time.Now().UnixMilli(), 10)
	if _, err := m.runGit(ctx, wt.Path, runOpts{}, "update-ref", "-m", "prover rollback backup", backupRef, backupSHA); err != nil {
		return res, gitRPCError("backup update-ref", err)
	}

	if err := m.store.SetMeta(ctx, "restore."+wt.ID, "restoring "+cp.ID+" "+backupRef); err != nil {
		return res, err
	}
	// 2. Compute differences: checkpoint tree -> current tree.
	cpTree := cp.CommitSHA + "^{tree}"
	out, err := m.runGit(ctx, wt.Path, runOpts{}, "diff-tree", "-r", "--no-renames", "--name-status", "-z", cpTree, curTree)
	if err != nil {
		return res, gitRPCError("checkpoint diff-tree", err)
	}
	sharedDirs := m.sharedDirectoriesFor(ctx, wt)
	var toDelete, toRestore []string
	fields := strings.Split(out, "\x00")
	for i := 0; i+1 < len(fields); i += 2 {
		status, rel := fields[i], fields[i+1]
		if status == "" || rel == "" {
			continue
		}
		if isPathInDirs(sharedDirs, rel) {
			continue
		}
		switch status[0] {
		case 'A':
			toDelete = append(toDelete, rel)
		case 'D', 'M', 'T':
			toRestore = append(toRestore, rel)
		}
	}

	// 3. Remove files created after the checkpoint (never following symlinks).
	changed := make([]string, 0, len(toDelete)+len(toRestore))
	for _, rel := range toDelete {
		full, err := safeExistingPath(root, rel)
		if err != nil {
			return res, err
		}
		if err := os.Remove(full); err != nil && !errors.Is(err, os.ErrNotExist) {
			return res, errFS("remove %s: %v", rel, err)
		}
		pruneEmptyParents(root, filepath.Dir(full))
		changed = append(changed, rel)
	}

	// 4. Restore modified/deleted files from the checkpoint via an isolated index.
	if len(toRestore) > 0 {
		tmpDir, err := os.MkdirTemp("", "prover-rollback-*")
		if err != nil {
			return res, errFS("create temp index dir: %v", err)
		}
		defer os.RemoveAll(tmpDir)
		env := []string{"GIT_INDEX_FILE=" + filepath.Join(tmpDir, "index")}
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env}, "read-tree", cpTree); err != nil {
			return res, gitRPCError("rollback read-tree", err)
		}
		for _, rel := range toRestore {
			if _, err := safeExistingPath(root, rel); err != nil {
				return res, err
			}
		}
		stdin := strings.Join(toRestore, "\x00") + "\x00"
		if _, err := m.runGit(ctx, wt.Path, runOpts{env: env, stdin: []byte(stdin), timeout: 5 * time.Minute}, "checkout-index", "-f", "-z", "--stdin"); err != nil {
			return res, gitRPCError("rollback checkout-index", err)
		}
		changed = append(changed, toRestore...)
	}

	if len(changed) > 0 {
		sort.Strings(changed)
		m.publishFSChanged(wt.ID, changed)
	}
	if err := m.store.SetMeta(ctx, "restore."+wt.ID, "files restored "+cp.ID+" "+backupRef); err != nil {
		return res, fmt.Errorf("restore completed but journal failed, backup %s: %w", backupRef, err)
	}
	res.BackupRef = backupRef
	res.RolledBack = true
	res.Checkpoint = cp
	res.RestoredTurn = cp.Turn
	return res, nil
}

// safeExistingPath joins rel under root and verifies that no existing ancestor
// directory resolves (via symlinks/junctions) outside root.
func safeExistingPath(root, rel string) (string, error) {
	clean, err := cleanRelPath(rel)
	if err != nil {
		return "", err
	}
	full := filepath.Join(root, clean)
	parent := filepath.Dir(full)
	for {
		if _, err := os.Lstat(parent); err == nil {
			break
		}
		next := filepath.Dir(parent)
		if next == parent {
			break
		}
		parent = next
	}
	realParent, err := filepath.EvalSymlinks(parent)
	if err != nil {
		return "", errFS("resolve %s: %v", parent, err)
	}
	if !isWithin(root, realParent) {
		return "", errPermission("path %q escapes worktree root via symlink", rel)
	}
	return full, nil
}

func pruneEmptyParents(root, dir string) {
	for isWithin(root, dir) && !samePath(root, dir) {
		if fi, err := os.Lstat(dir); err != nil || !fi.IsDir() {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil || len(entries) > 0 {
			return
		}
		if err := os.Remove(dir); err != nil {
			return
		}
		dir = filepath.Dir(dir)
	}
}
