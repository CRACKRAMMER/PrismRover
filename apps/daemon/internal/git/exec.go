package git

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// GitError describes a failed invocation of the host git binary.
type GitError struct {
	Args     []string
	Dir      string
	ExitCode int
	Stderr   string
	Err      error
}

func (e *GitError) Error() string {
	msg := strings.TrimSpace(e.Stderr)
	if msg == "" && e.Err != nil {
		msg = e.Err.Error()
	}
	return fmt.Sprintf("git %s: %s", strings.Join(e.Args, " "), msg)
}

func (e *GitError) Unwrap() error { return e.Err }

// runOpts customizes a single git invocation.
type runOpts struct {
	env     []string
	stdin   []byte
	timeout time.Duration
	// okExit lists non-zero exit codes that should be treated as success
	// (e.g. 1 for `git diff --no-index` with differences).
	okExit []int
}

// runGit executes the host git binary with a strict argv array (never via a shell).
// It returns stdout. Stderr is captured into a *GitError on failure.
func (m *Manager) runGit(ctx context.Context, dir string, opts runOpts, args ...string) (string, error) {
	out, _, err := m.runGitFull(ctx, dir, opts, args...)
	return out, err
}

func (m *Manager) runGitFull(ctx context.Context, dir string, opts runOpts, args ...string) (string, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	timeout := opts.timeout
	if timeout <= 0 {
		timeout = 2 * time.Minute
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Global options first: deterministic, non-interactive, unquoted UTF-8 paths.
	fullArgs := append([]string{
		"-c", "core.quotepath=false",
		"-c", "color.ui=false",
		"-c", "core.pager=cat",
	}, args...)
	cmd := exec.CommandContext(runCtx, m.gitBin, fullArgs...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_TERMINAL_PROMPT=0",
		"GIT_PAGER=cat",
		"GIT_OPTIONAL_LOCKS=0",
		"LC_ALL=C",
		"LANG=C",
	)
	cmd.Env = append(cmd.Env, opts.env...)
	if opts.stdin != nil {
		cmd.Stdin = bytes.NewReader(opts.stdin)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	err := cmd.Run()
	if err != nil {
		exitCode := -1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			exitCode = exitErr.ExitCode()
			for _, ok := range opts.okExit {
				if ok == exitCode {
					return stdout.String(), stderr.String(), nil
				}
			}
		}
		if runCtx.Err() != nil && ctx.Err() == nil {
			err = fmt.Errorf("timed out after %s: %w", timeout, runCtx.Err())
		}
		return stdout.String(), stderr.String(), &GitError{
			Args:     args,
			Dir:      dir,
			ExitCode: exitCode,
			Stderr:   stderr.String(),
			Err:      err,
		}
	}
	return stdout.String(), stderr.String(), nil
}

// ============================================================================
// JSON-RPC error helpers (the transport router maps *protocol.RPCError codes)
// ============================================================================

func errInvalidParams(format string, args ...any) error {
	return protocol.NewRPCError(protocol.ErrCodeInvalidParams, fmt.Sprintf(format, args...))
}

func errNotFound(format string, args ...any) error {
	return protocol.NewRPCError(protocol.ErrCodeNotFound, fmt.Sprintf(format, args...))
}

func errConflict(format string, args ...any) error {
	return protocol.NewRPCError(protocol.ErrCodeConflict, fmt.Sprintf(format, args...))
}

func errPermission(format string, args ...any) error {
	return protocol.NewRPCError(protocol.ErrCodePermissionDenied, fmt.Sprintf(format, args...))
}

func errFS(format string, args ...any) error {
	return protocol.NewRPCError(protocol.ErrCodeFilesystemError, fmt.Sprintf(format, args...))
}

// gitRPCError wraps a git failure as a GitError RPC error, preserving details in data.
func gitRPCError(op string, err error) error {
	if err == nil {
		return nil
	}
	var rpcErr *protocol.RPCError
	if errors.As(err, &rpcErr) {
		return err
	}
	var gerr *GitError
	if errors.As(err, &gerr) {
		return protocol.NewRPCError(protocol.ErrCodeGitError, fmt.Sprintf("%s: %s", op, gerr.Error()), map[string]any{
			"exitCode": gerr.ExitCode,
			"stderr":   strings.TrimSpace(gerr.Stderr),
		})
	}
	return protocol.NewRPCError(protocol.ErrCodeGitError, fmt.Sprintf("%s: %v", op, err))
}

// validateRefArg rejects ref-like arguments that could be parsed as git options.
func validateRefArg(kind, v string) error {
	if v == "" {
		return errInvalidParams("%s is required", kind)
	}
	if strings.HasPrefix(v, "-") {
		return errInvalidParams("%s must not start with '-': %q", kind, v)
	}
	if strings.ContainsAny(v, "\x00\r\n") {
		return errInvalidParams("%s contains invalid characters", kind)
	}
	return nil
}
