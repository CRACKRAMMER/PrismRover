//go:build !windows

package git

import (
	"fmt"
	"os"
)

// LinkSharedDirectory links dst -> src so a worktree can share a heavy directory
// (e.g. node_modules, .venv) with the main checkout. On Unix it creates a symlink
// and returns kind "symlink". The call is idempotent: an existing link already
// pointing at src is accepted as-is.
func LinkSharedDirectory(src, dst string) (string, error) {
	done, err := prepareLinkDestination(src, dst)
	if err != nil {
		return "", err
	}
	if done {
		return LinkKindSymlink, nil
	}
	if err := os.Symlink(src, dst); err != nil {
		return "", fmt.Errorf("symlink %s -> %s: %w", dst, src, err)
	}
	return LinkKindSymlink, nil
}

// isDirLink reports whether path itself (not its target) is a symlink.
func isDirLink(path string) (bool, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return false, err
	}
	return fi.Mode()&os.ModeSymlink != 0, nil
}

// removeDirLink removes the link at path without ever touching the link target.
func removeDirLink(path string) error {
	ok, err := isDirLink(path)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("refusing to remove %s: not a symlink", path)
	}
	return os.Remove(path)
}
