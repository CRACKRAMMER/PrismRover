package store

import (
	"context"
	"errors"
	"os"
	"path/filepath"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Links point only to registered worktrees. A session never follows another
// project's links, and removing a link never removes the target or its files.
func (s *Store) ChangeFolder(ctx context.Context, l protocol.FolderLink, remove bool) error {
	if remove {
		_, err := s.db.ExecContext(ctx, "DELETE FROM folder_links WHERE repo_id=? AND ifnull(thread_id,'')=? AND target_id=?", l.RepoID, l.ThreadID, l.TargetID)
		return err
	}
	result, err := s.db.ExecContext(ctx, `INSERT OR IGNORE INTO folder_links(repo_id,thread_id,target_id)
 SELECT ?,nullif(?,''),id FROM worktrees WHERE id=? AND repo_id<>?
 AND (?='' OR EXISTS(SELECT 1 FROM threads WHERE id=? AND repo_id=?))
 AND NOT EXISTS(SELECT 1 FROM folder_links WHERE repo_id=? AND target_id=? AND thread_id IS NULL)`,
		l.RepoID, l.ThreadID, l.TargetID, l.RepoID, l.ThreadID, l.ThreadID, l.RepoID, l.RepoID, l.TargetID)
	if err != nil {
		return err
	}
	if n, _ := result.RowsAffected(); n == 0 {
		return errors.New("invalid or duplicate folder link")
	}
	return nil
}
func (s *Store) FolderLinks(ctx context.Context, repo string) ([]protocol.FolderLink, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT repo_id,ifnull(thread_id,''),target_id FROM folder_links WHERE ?='' OR repo_id=? ORDER BY rowid`, repo, repo)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []protocol.FolderLink
	for rows.Next() {
		var l protocol.FolderLink
		if err := rows.Scan(&l.RepoID, &l.ThreadID, &l.TargetID); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}
func (s *Store) ThreadFolders(ctx context.Context, id string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT w.path FROM threads t JOIN folder_links l ON l.repo_id=t.repo_id JOIN worktrees w ON w.id=l.target_id WHERE t.id=? AND (l.thread_id IS NULL OR l.thread_id=t.id) GROUP BY w.path ORDER BY min(l.rowid)`, id)
	if err != nil {
		return nil, err
	}
	var out []string
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, path)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	valid := out[:0]
	for _, p := range out {
		if real, err := filepath.EvalSymlinks(p); err == nil && filepath.IsAbs(p) && filepath.Clean(p) == real {
			if info, err := os.Stat(real); err == nil && info.IsDir() {
				valid = append(valid, real)
			}
		}
	}
	return valid, nil
}
