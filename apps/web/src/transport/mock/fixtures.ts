/**
 * Section 5 demo scenario fixtures: realistic `prover` repository contents.
 * The mock daemon diffs these file maps to produce every Diff / Checkpoint.
 */

export const GO_MOD = `module github.com/prism-rover/prover

go 1.23

require (
	github.com/creack/pty v1.1.24
	golang.org/x/crypto v0.31.0
	golang.org/x/sys v0.28.0
	modernc.org/sqlite v1.34.4
	tailscale.com v1.78.1
)
`;

export const README = `# prover

PrismRover daemon & CLI. Run \`prover up\` to start proverd and print a pairing QR.

- Persistent cross-platform PTY (Unix PTY + Windows ConPTY)
- Git worktrees + hidden checkpoints
- ACP / CLI coding agents with permission gate
`;

export const MAKEFILE = `.PHONY: test build

test:
	CGO_ENABLED=0 go test ./...

build:
	CGO_ENABLED=0 go build -o bin/proverd ./cmd/proverd
`;

export const PROVERD_MAIN = `package main

import (
	"context"
	"log"
	"os/signal"
	"syscall"

	"github.com/prism-rover/prover/internal/daemon"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := daemon.Run(ctx, daemon.FromFlags()); err != nil {
		log.Fatal(err)
	}
}
`;

export const PTY_GO = `package pty

import "io"

// Session is a persistent terminal process with a 2 MiB replay ring buffer.
type Session interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
	Pid() int
}
`;

export const CONPTY_BASE = `//go:build windows

package pty

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// ConPTY wraps a Windows pseudo console session.
type ConPTY struct {
	hpc     windows.Handle
	inPipe  windows.Handle
	outPipe windows.Handle
	cols    int16
	rows    int16
	closed  bool
}

// Resize changes the pseudo console dimensions.
func (c *ConPTY) Resize(cols, rows int) error {
	coord := windows.Coord{X: int16(cols), Y: int16(rows)}
	if err := resizePseudoConsole(c.hpc, coord); err != nil {
		return fmt.Errorf("conpty resize: %w", err)
	}
	c.cols, c.rows = coord.X, coord.Y
	return nil
}

// Close releases the pseudo console and its pipes.
func (c *ConPTY) Close() error {
	closePseudoConsole(c.hpc)
	windows.CloseHandle(c.inPipe)
	windows.CloseHandle(c.outPipe)
	c.closed = true
	return nil
}
`;

export const CONPTY_FIXED = `//go:build windows

package pty

import (
	"errors"
	"fmt"
	"sync"

	"golang.org/x/sys/windows"
)

// ErrClosed is returned when operating on a ConPTY after Close.
var ErrClosed = errors.New("conpty: session closed")

// ConPTY wraps a Windows pseudo console session.
type ConPTY struct {
	mu      sync.Mutex
	hpc     windows.Handle
	inPipe  windows.Handle
	outPipe windows.Handle
	cols    int16
	rows    int16
	closed  bool
}

// Resize changes the pseudo console dimensions.
// It is safe to call concurrently with Close (xterm.js fit events race with exit).
func (c *ConPTY) Resize(cols, rows int) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.hpc == 0 {
		return ErrClosed
	}
	coord := windows.Coord{X: clampDim(cols), Y: clampDim(rows)}
	if err := resizePseudoConsole(c.hpc, coord); err != nil {
		return fmt.Errorf("conpty resize: %w", err)
	}
	c.cols, c.rows = coord.X, coord.Y
	return nil
}

// Close releases the pseudo console first, then drains and closes its pipes.
func (c *ConPTY) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	closePseudoConsole(c.hpc)
	c.hpc = 0
	return errors.Join(windows.CloseHandle(c.inPipe), windows.CloseHandle(c.outPipe))
}

func clampDim(v int) int16 {
	return int16(max(1, min(v, 32767)))
}
`;

export const CONPTY_TEST = `//go:build windows

package pty

import (
	"errors"
	"sync"
	"testing"
)

func TestConPTYResizeAfterClose(t *testing.T) {
	c := newTestConPTY(t, 80, 24)
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			_ = c.Resize(80+n, 24)
		}(i)
	}
	if err := c.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	wg.Wait()
	if err := c.Resize(100, 30); !errors.Is(err, ErrClosed) {
		t.Fatalf("want ErrClosed, got %v", err)
	}
}
`;

export const SSH_SESSION = `package ssh

import "context"

// Session is a multiplexed SSH control connection (ControlMaster-style).
type Session interface {
	Run(ctx context.Context, cmd string) (string, error)
	Upload(ctx context.Context, localPath, remotePath string, mode uint32) error
	Close() error
}
`;

export const DETECT_BASE = `package ssh

import (
	"context"
	"strings"
)

// RemotePlatform describes the OS/arch reported by the remote host.
type RemotePlatform struct {
	OS   string
	Arch string
}

// DetectPlatform runs \`uname -sm\` on the remote host.
func DetectPlatform(ctx context.Context, s Session) (RemotePlatform, error) {
	out, err := s.Run(ctx, "uname -sm")
	if err != nil {
		return RemotePlatform{}, err
	}
	fields := strings.Fields(out)
	return RemotePlatform{OS: strings.ToLower(fields[0]), Arch: fields[1]}, nil
}
`;

export const DETECT_CP1 = `package ssh

import (
	"context"
	"fmt"
	"strings"
)

// RemotePlatform describes the OS/arch reported by the remote host.
type RemotePlatform struct {
	OS   string
	Arch string
}

var archAliases = map[string]string{
	"x86_64":  "amd64",
	"amd64":   "amd64",
	"aarch64": "arm64",
	"arm64":   "arm64",
}

// DetectPlatform runs \`uname -sm\` on the remote host and normalizes it to GOOS/GOARCH.
func DetectPlatform(ctx context.Context, s Session) (RemotePlatform, error) {
	out, err := s.Run(ctx, "uname -sm")
	if err != nil {
		// Windows OpenSSH has no uname; fall back to PowerShell.
		if ps, psErr := s.Run(ctx, "powershell -NoProfile -c $env:PROCESSOR_ARCHITECTURE"); psErr == nil {
			return RemotePlatform{OS: "windows", Arch: normalizeArch(strings.ToLower(strings.TrimSpace(ps)))}, nil
		}
		return RemotePlatform{}, err
	}
	fields := strings.Fields(out)
	if len(fields) < 2 {
		return RemotePlatform{}, fmt.Errorf("unexpected uname output %q", out)
	}
	return RemotePlatform{OS: strings.ToLower(fields[0]), Arch: normalizeArch(fields[1])}, nil
}

func normalizeArch(a string) string {
	if v, ok := archAliases[strings.ToLower(a)]; ok {
		return v
	}
	return a
}
`;

export const BOOTSTRAP_CP1 = `package ssh

import (
	"context"
	"fmt"
	"path"
)

// BootstrapOptions controls remote proverd installation.
type BootstrapOptions struct {
	Version   string
	LocalBins string // directory with proverd-<os>-<arch> builds
}

// BootstrapResult reports where proverd was installed on the remote host.
type BootstrapResult struct {
	Platform RemotePlatform
	BinPath  string
	Started  bool
}

// Bootstrap uploads a matching proverd build and starts it in the background.
func Bootstrap(ctx context.Context, s Session, opts BootstrapOptions) (*BootstrapResult, error) {
	plat, err := DetectPlatform(ctx, s)
	if err != nil {
		return nil, fmt.Errorf("detect platform: %w", err)
	}
	name := fmt.Sprintf("proverd-%s-%s", plat.OS, plat.Arch)
	remote := path.Join("~/.prover/bin", opts.Version, "proverd")
	if _, err := s.Run(ctx, "mkdir -p "+path.Dir(remote)); err != nil {
		return nil, err
	}
	if err := s.Upload(ctx, path.Join(opts.LocalBins, name), remote, 0o755); err != nil {
		return nil, fmt.Errorf("upload %s: %w", name, err)
	}
	if _, err := s.Run(ctx, "nohup "+remote+" --listen 127.0.0.1:7420 >/dev/null 2>&1 &"); err != nil {
		return nil, fmt.Errorf("start proverd: %w", err)
	}
	return &BootstrapResult{Platform: plat, BinPath: remote, Started: true}, nil
}
`;

export const BOOTSTRAP_CP2 = `package ssh

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path"
	"strings"
)

// BootstrapOptions controls remote proverd installation.
type BootstrapOptions struct {
	Version      string
	LocalBins    string // directory with proverd-<os>-<arch> builds
	ForceUpgrade bool
}

// BootstrapResult reports where proverd was installed on the remote host.
type BootstrapResult struct {
	Platform RemotePlatform
	BinPath  string
	SHA256   string
	Started  bool
}

// Bootstrap uploads a matching proverd build, verifies it and starts it in the background.
func Bootstrap(ctx context.Context, s Session, opts BootstrapOptions) (*BootstrapResult, error) {
	plat, err := DetectPlatform(ctx, s)
	if err != nil {
		return nil, fmt.Errorf("detect platform: %w", err)
	}
	name := fmt.Sprintf("proverd-%s-%s", plat.OS, plat.Arch)
	local := path.Join(opts.LocalBins, name)
	want, err := fileSHA256(local)
	if err != nil {
		return nil, err
	}
	remote := path.Join("~/.prover/bin", opts.Version, "proverd")
	have, _ := s.Run(ctx, "sha256sum "+remote+" 2>/dev/null | cut -d' ' -f1")
	if strings.TrimSpace(have) != want || opts.ForceUpgrade {
		if _, err := s.Run(ctx, "mkdir -p "+path.Dir(remote)); err != nil {
			return nil, err
		}
		if err := s.Upload(ctx, local, remote, 0o755); err != nil {
			return nil, fmt.Errorf("upload %s: %w", name, err)
		}
		got, err := s.Run(ctx, "sha256sum "+remote+" | cut -d' ' -f1")
		if err != nil || strings.TrimSpace(got) != want {
			return nil, fmt.Errorf("checksum mismatch for %s: want %s got %s", remote, want, got)
		}
	}
	if _, err := s.Run(ctx, "nohup "+remote+" --listen 127.0.0.1:7420 >/dev/null 2>&1 &"); err != nil {
		return nil, fmt.Errorf("start proverd: %w", err)
	}
	return &BootstrapResult{Platform: plat, BinPath: remote, SHA256: want, Started: true}, nil
}

func fileSHA256(p string) (string, error) {
	b, err := os.ReadFile(p)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", p, err)
	}
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:]), nil
}
`;

/** Replacement applied by the agent when a reviewer comments on the start/health logic. */
export const BOOTSTRAP_START_ORIGINAL = `	if _, err := s.Run(ctx, "nohup "+remote+" --listen 127.0.0.1:7420 >/dev/null 2>&1 &"); err != nil {
		return nil, fmt.Errorf("start proverd: %w", err)
	}`;

export const BOOTSTRAP_START_FIXED = `	if _, err := s.Run(ctx, "nohup "+remote+" --listen 127.0.0.1:7420 >/dev/null 2>&1 &"); err != nil {
		return nil, fmt.Errorf("start proverd: %w", err)
	}
	// Wait for the daemon to become healthy instead of assuming nohup succeeded.
	if err := waitHealthy(ctx, s, 5, 400*time.Millisecond); err != nil {
		return nil, fmt.Errorf("proverd did not become healthy: %w", err)
	}`;

export const BOOTSTRAP_WAIT_HELPER = `
// waitHealthy polls the remote proverd health endpoint with linear backoff.
func waitHealthy(ctx context.Context, s Session, attempts int, step time.Duration) error {
	var lastErr error
	for i := 1; i <= attempts; i++ {
		if _, lastErr = s.Run(ctx, "curl -fsS http://127.0.0.1:7420/healthz"); lastErr == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Duration(i) * step):
		}
	}
	return lastErr
}
`;

export const SSH_DOC_BASE = `# SSH Targets

prover reads \`~/.ssh/config\` and \`known_hosts\`, multiplexes connections, and
forwards ports from remote worktrees.
`;

export const SSH_DOC_CP2 = `# SSH Targets

prover reads \`~/.ssh/config\` and \`known_hosts\`, multiplexes connections, and
forwards ports from remote worktrees.

## Auto-Bootstrap

When \`autoBootstrap\` is enabled, prover detects the remote OS/arch, uploads the
matching \`proverd\` build to \`~/.prover/bin/<version>/\`, verifies its SHA-256
and starts it bound to \`127.0.0.1:7420\`. Use \`--force-upgrade\` to reinstall.
`;

export function mainFiles(): Record<string, string> {
  return {
    "go.mod": GO_MOD,
    "README.md": README,
    Makefile: MAKEFILE,
    "cmd/proverd/main.go": PROVERD_MAIN,
    "internal/pty/pty.go": PTY_GO,
    "internal/pty/conpty_windows.go": CONPTY_BASE,
    "internal/ssh/session.go": SSH_SESSION,
    "internal/ssh/detect.go": DETECT_BASE,
    "docs/ssh.md": SSH_DOC_BASE,
  };
}

export const CI_LOG = `=== RUN   TestConPTYResize
--- FAIL: TestConPTYResize (0.31s)
panic: runtime error: invalid memory address or nil pointer dereference [recovered]
	panic: Exception 0xc0000005 0x0 0x18 0x7ffb2c1e4a10
goroutine 37 [running]:
github.com/prism-rover/prover/internal/pty.(*ConPTY).Resize(0xc0000a6000, 0x78, 0x1e)
	D:/a/prover/internal/pty/conpty_windows.go:24 +0x5d
github.com/prism-rover/prover/internal/pty.TestConPTYResize.func1()
	D:/a/prover/internal/pty/conpty_windows_test.go:18 +0x45
FAIL	github.com/prism-rover/prover/internal/pty	0.912s
Error: Process completed with exit code 1.`;

export const GO_TEST_LINES = [
  "?   \tgithub.com/prism-rover/prover/cmd/prover\t[no test files]",
  "?   \tgithub.com/prism-rover/prover/cmd/proverd\t[no test files]",
  "ok  \tgithub.com/prism-rover/prover/internal/config\t0.214s",
  "ok  \tgithub.com/prism-rover/prover/internal/store\t0.873s",
  "ok  \tgithub.com/prism-rover/prover/internal/pty\t1.402s",
  "ok  \tgithub.com/prism-rover/prover/internal/transport\t0.655s",
  "ok  \tgithub.com/prism-rover/prover/internal/ssh\t0.512s",
  "ok  \tgithub.com/prism-rover/prover/internal/git\t1.118s",
  "ok  \tgithub.com/prism-rover/prover/internal/agent\t0.749s",
];

export function mockPreviewHtml(port: number, label: string, host: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${label}</title><style>
:root{color-scheme:dark}body{margin:0;font:14px/1.5 system-ui,sans-serif;background:#0b0b0f;color:#e4e4e7;display:grid;place-items:center;min-height:100vh}
.card{border:1px solid #27272a;background:#111114;border-radius:10px;padding:24px 28px;max-width:420px}
h1{font-size:18px;margin:0 0 6px}code{font-family:ui-monospace,monospace;color:#38bdf8}
.ok{display:inline-flex;gap:6px;align-items:center;color:#10b981;font-size:12px}.ok:before{content:"";width:7px;height:7px;border-radius:50%;background:#10b981}
button{margin-top:14px;background:#18181b;color:#fafafa;border:1px solid #27272a;border-radius:6px;padding:6px 12px;cursor:pointer}
</style></head><body><div class="card"><span class="ok">200 OK · forwarded</span><h1>${label}</h1>
<p>Served from <code>${host}:${port}</code> through <code>proverd</code> port forwarding.</p>
<p id="t">Hot reload connected.</p><button onclick="document.getElementById('t').textContent='Clicked at '+new Date().toLocaleTimeString()">Ping</button></div></body></html>`;
}
