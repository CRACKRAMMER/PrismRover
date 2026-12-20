package git

import (
	"context"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"path/filepath"
	"slices"
	"strings"
)

func (m *Manager) gitWorktree(ctx context.Context, id string) (protocol.Worktree, error) {
	wt, err := m.GetWorktree(ctx, id)
	if err == nil && !wt.GitEnabled() {
		err = errPermission("workspace has no Git capability")
	}
	return wt, err
}
func (m *Manager) openFolder(ctx context.Context, path, name, kind string) (protocol.Repository, error) {
	var zero protocol.Repository
	if kind != "folder" && !slices.Contains(platform.Current.WorkspaceKinds, kind) {
		return zero, errInvalidParams("unregistered workspace kind")
	}
	repos, err := m.store.ListRepositories(ctx)
	if err != nil {
		return zero, err
	}
	repo := protocol.Repository{ID: "repo_" + randHex(6), Kind: kind, Path: path, AddedAt: nowUTC(), Name: filepath.Base(path)}
	for _, r := range repos {
		if samePath(r.Path, path) {
			if r.Kind != kind {
				return zero, errConflict("directory already registered with another capability set")
			}
			repo = r
			break
		}
	}
	if strings.TrimSpace(name) != "" {
		repo.Name = strings.TrimSpace(name)
	}
	spaces, err := m.store.ListWorktrees(ctx, "")
	if err != nil {
		return zero, err
	}
	wt := protocol.Worktree{ID: "wt_" + randHex(6), RepoID: repo.ID, IsMain: true, Path: path, CreatedAt: repo.AddedAt}
	for _, space := range spaces {
		if samePath(space.Path, path) {
			if space.RepoID != repo.ID {
				return zero, errConflict("directory already open as a worktree")
			}
			wt = space
			break
		}
	}
	wt.Name = repo.Name
	if err = m.store.UpsertRepository(ctx, repo); err != nil {
		return zero, err
	}
	if err = m.store.UpsertWorktree(ctx, wt); err != nil {
		return zero, err
	}
	return repo, nil
}
