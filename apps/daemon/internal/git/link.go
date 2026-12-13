package git

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Shared directory link kinds (mirrors SharedDirectoryLink.kind in schema.ts).
const (
	LinkKindSymlink  = "symlink"
	LinkKindJunction = "junction"
)

// prepareLinkDestination validates src and prepares dst for link creation.
// It returns done=true when dst is already a link resolving to src.
func prepareLinkDestination(src, dst string) (bool, error) {
	if !filepath.IsAbs(src) || !filepath.IsAbs(dst) {
		return false, fmt.Errorf("shared directory link paths must be absolute (src=%q dst=%q)", src, dst)
	}
	srcInfo, err := os.Stat(src)
	if err != nil {
		return false, fmt.Errorf("shared directory source %s: %w", src, err)
	}
	if !srcInfo.IsDir() {
		return false, fmt.Errorf("shared directory source %s is not a directory", src)
	}

	if _, err := os.Lstat(dst); err == nil {
		if isLink, _ := isDirLink(dst); isLink {
			if sameDir(src, dst) {
				return true, nil
			}
			return false, fmt.Errorf("link destination %s already exists and points elsewhere", dst)
		}
		fi, statErr := os.Stat(dst)
		if statErr != nil {
			return false, statErr
		}
		if !fi.IsDir() {
			return false, fmt.Errorf("link destination %s already exists as a file", dst)
		}
		entries, readErr := os.ReadDir(dst)
		if readErr != nil {
			return false, readErr
		}
		if len(entries) > 0 {
			return false, fmt.Errorf("link destination %s already exists and is not empty", dst)
		}
		if err := os.Remove(dst); err != nil {
			return false, fmt.Errorf("remove empty destination dir %s: %w", dst, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}

	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return false, fmt.Errorf("create link parent %s: %w", filepath.Dir(dst), err)
	}
	return false, nil
}

func sameDir(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	if errA != nil || errB != nil {
		return false
	}
	ia, errA := os.Stat(ra)
	ib, errB := os.Stat(rb)
	if errA != nil || errB != nil {
		return false
	}
	return os.SameFile(ia, ib)
}

// IsSharedLink reports whether path is a symlink/junction created for a shared directory.
func IsSharedLink(path string) bool {
	ok, err := isDirLink(path)
	return err == nil && ok
}

// UnlinkSharedDirectory removes a shared directory link (symlink or junction)
// without ever deleting the source directory's contents. A missing link is not an error.
func UnlinkSharedDirectory(path string) error {
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return removeDirLink(path)
}
