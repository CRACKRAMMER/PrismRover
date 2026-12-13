//go:build windows

package git

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// LinkSharedDirectory links dst -> src so a worktree can share a heavy directory
// (e.g. node_modules, .venv) with the main checkout. On Windows it creates an
// NTFS Directory Junction via `cmd /C mklink /J` (no admin / Developer Mode
// required) and returns kind "junction". If junction creation fails it falls
// back to a directory symlink (returns "symlink"). The call is idempotent.
func LinkSharedDirectory(src, dst string) (string, error) {
	done, err := prepareLinkDestination(src, dst)
	if err != nil {
		return "", err
	}
	if done {
		if fi, lerr := os.Lstat(dst); lerr == nil && fi.Mode()&os.ModeSymlink != 0 {
			return LinkKindSymlink, nil
		}
		return LinkKindJunction, nil
	}

	srcWin := filepath.Clean(src)
	dstWin := filepath.Clean(dst)
	// Arguments are passed as a strict argv array; mklink receives the paths as
	// discrete tokens. Paths containing cmd metacharacters are rejected upfront
	// because cmd.exe re-parses its command line.
	if strings.ContainsAny(srcWin+dstWin, "&|<>^%\"\r\n") {
		return linkSymlinkFallback(srcWin, dstWin, fmt.Errorf("path contains cmd metacharacters"))
	}
	cmd := exec.Command("cmd", "/C", "mklink", "/J", dstWin, srcWin)
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if err := cmd.Run(); err != nil {
		return linkSymlinkFallback(srcWin, dstWin, fmt.Errorf("mklink /J: %w: %s", err, strings.TrimSpace(out.String())))
	}
	if ok, _ := isDirLink(dstWin); !ok {
		return linkSymlinkFallback(srcWin, dstWin, fmt.Errorf("mklink /J did not create a junction at %s", dstWin))
	}
	return LinkKindJunction, nil
}

func linkSymlinkFallback(src, dst string, cause error) (string, error) {
	if err := os.Symlink(src, dst); err != nil {
		return "", fmt.Errorf("create junction failed (%v); symlink fallback failed: %w", cause, err)
	}
	return LinkKindSymlink, nil
}

// isDirLink reports whether path itself is a symlink or junction (mount point
// reparse point) rather than a real directory.
func isDirLink(path string) (bool, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return false, err
	}
	mode := fi.Mode()
	if mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0 {
		return true, nil
	}
	// os.Readlink resolves both symlinks and junctions on Windows.
	if _, err := os.Readlink(path); err == nil {
		return true, nil
	}
	return false, nil
}

// removeDirLink removes the junction/symlink at path without touching its target.
// os.Remove maps to RemoveDirectoryW for directory reparse points, which deletes
// only the reparse point itself.
func removeDirLink(path string) error {
	ok, err := isDirLink(path)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("refusing to remove %s: not a junction or symlink", path)
	}
	return os.Remove(path)
}
