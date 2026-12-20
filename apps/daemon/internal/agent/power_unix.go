//go:build !windows

package agent

import (
	"context"
	"fmt"
	"os/exec"
	"runtime"
	"time"
)

func inhibit(ctx context.Context) (func(), error) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "linux":
		cmd = exec.CommandContext(ctx, "/usr/bin/systemd-inhibit", "--what=idle", "--mode=block", "--who=PrismRover", "--why=PrismRover tasks", "/usr/bin/cat")
	case "darwin":
		cmd = exec.CommandContext(ctx, "/usr/bin/caffeinate", "-i")
	default:
		return nil, fmt.Errorf("unsupported platform")
	}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		in.Close()
		return nil, err
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	select {
	case <-done:
		in.Close()
		return nil, fmt.Errorf("sleep inhibition unavailable")
	case <-time.After(150 * time.Millisecond):
	}
	return func() {
		in.Close()
		if runtime.GOOS == "darwin" {
			_ = cmd.Process.Kill()
		}
	}, nil
}
