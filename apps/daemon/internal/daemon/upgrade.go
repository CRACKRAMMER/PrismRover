package daemon

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

func newerDesktopBuild(candidate, current string) bool {
	next, err := strconv.ParseUint(candidate, 10, 64)
	if err != nil || next == 0 {
		return false
	}
	if current == "" {
		return true
	} // desktop-managed releases before build stamping
	prev, err := strconv.ParseUint(current, 10, 64)
	return err == nil && next > prev
}

// WaitForUpgrade runs in the actual replacement binary. While it waits it
// owns neither the DB nor listeners. No PID signalling, forced quit or
// stale endpoint reuse is permitted, including after a timeout.
func WaitForUpgrade(ctx context.Context, opts Options, instance string) (bool, error) {
	if !opts.DesktopManaged || instance == "" || DesktopBuild == "" {
		return false, nil
	}
	cfg, err := config.Load(opts.ConfigDir)
	if err != nil {
		return false, err
	}
	dir := cfg.DataDir
	if opts.DataDir != "" {
		dir = opts.DataDir
	}
	old, err := ReadRuntimeInfo(dir)
	if err != nil {
		return false, err
	}
	if !old.DesktopManaged || old.InstanceID != instance || old.NodeID != cfg.NodeID ||
		!newerDesktopBuild(DesktopBuild, old.DesktopBuild) {
		return false, nil
	}
	host, _, err := net.SplitHostPort(old.ListenAddr)
	if err != nil || host != "127.0.0.1" || old.LocalWSURL != "ws://"+old.ListenAddr+"/ws" || old.AuthDisabled || old.AuthToken == "" || !old.DirectOnly {
		return false, errors.New("expected authenticated local desktop")
	}
	// One candidate per active installation, including overlapping app launches.
	lock, err := os.OpenFile(filepath.Join(dir, "upgrade.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	if lockDirectory(lock) != nil {
		return false, nil
	}

	quiet := 0
	for {
		current, err := ReadRuntimeInfo(dir)
		if err != nil {
			return false, err
		}
		if current.InstanceID != instance || current.PID != old.PID {
			return false, nil
		}
		idle, accepted, err := checkUpgrade(ctx, old, quiet >= 2)
		if err != nil {
			var rpc *protocol.RPCError
			if errors.As(err, &rpc) || errors.Is(err, errInstanceChanged) {
				return false, err
			}
			// Slow host, suspend/resume or a dropped reply: never infer idleness.
			quiet = 0
		} else if idle {
			quiet++
		} else {
			quiet = 0
		}
		if accepted {
			// Legacy engines acknowledge quit before their final busy check.
			// Wait for the runtime file to disappear AND the writer lock to be free.
			for i := 0; i < 100; i++ {
				if err := waitUpgrade(ctx, 100*time.Millisecond); err != nil {
					return false, err
				}
				rt, readErr := ReadRuntimeInfo(dir)
				if errors.Is(readErr, os.ErrNotExist) {
					return waitForRelease(ctx, dir)
				}
				if readErr != nil || rt.InstanceID != instance {
					return false, readErr
				}
			}
			quiet = 0
		}
		if err := waitUpgrade(ctx, 2*time.Second); err != nil {
			return false, err
		}
	}
}

var errInstanceChanged = errors.New("desktop instance changed")

func checkUpgrade(parent context.Context, old *RuntimeInfo, request bool) (bool, bool, error) {
	ctx, cancel := context.WithTimeout(parent, 5*time.Second)
	defer cancel()
	c, err := transport.Dial(ctx, old.LocalWSURL, transport.DialOptions{Token: old.AuthToken})
	if err != nil {
		return false, false, err
	}
	defer c.Close()
	var status engineStatus
	if err = c.Call(ctx, "engine.status", nil, &status); err != nil {
		return false, false, err
	}
	if !status.Managed || status.Instance != old.InstanceID || status.Build != old.DesktopBuild {
		return false, false, errInstanceChanged
	}
	if status.Busy || status.Remote {
		return false, false, nil
	}
	// Raw CLI sessions can run commands outside a structured turn.
	var list protocol.ThreadListResult
	if err = c.Call(ctx, "thread.list", nil, &list); err != nil {
		return false, false, err
	}
	var exited map[string]bool
	for _, th := range list.Threads {
		if th.Status == "working" || th.Status == "blocked" {
			return false, false, nil
		}
		if th.ViewMode != "raw_cli" || th.PTYSessionID == "" {
			continue
		}
		// Exited PTYs remain available for replay. Only an explicit exit is
		// safe to ignore. A missing terminal can also mean a stale snapshot.
		if exited == nil {
			var terminals protocol.PTYListResult
			if err = c.Call(ctx, protocol.MethodPTYList, nil, &terminals); err != nil {
				return false, false, err
			}
			exited = make(map[string]bool)
			for _, t := range terminals.Sessions {
				exited[t.ID] = t.Status == "exited"
			}
		}
		if !exited[th.PTYSessionID] {
			return false, false, nil
		}
	}
	if !request {
		return true, false, nil
	}
	var res struct{ Accepted bool }
	err = c.Call(ctx, "engine.quit", map[string]any{"instance": old.InstanceID, "force": false, "upgrade": true}, &res)
	var rpc *protocol.RPCError
	if errors.As(err, &rpc) && rpc.Code == protocol.ErrCodeConflict {
		return false, false, nil
	}
	return true, res.Accepted, err
}

func waitUpgrade(ctx context.Context, delay time.Duration) error {
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(delay):
		return nil
	}
}

func waitForRelease(ctx context.Context, dir string) (bool, error) {
	f, err := os.OpenFile(filepath.Join(dir, "engine.lock"), os.O_RDWR, 0600)
	if err != nil {
		return false, err
	}
	defer f.Close()
	for i := 0; i < 100; i++ {
		if lockDirectory(f) == nil {
			return true, nil
		}
		if err := waitUpgrade(ctx, 100*time.Millisecond); err != nil {
			return false, err
		}
	}
	return false, fmt.Errorf("desktop did not release data directory")
}
