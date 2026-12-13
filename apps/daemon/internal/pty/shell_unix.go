//go:build !windows

package pty

import (
	"os"
	"os/exec"
	"syscall"

	gopty "github.com/aymanbagabas/go-pty"
)

func defaultShell() string {
	if sh := os.Getenv("SHELL"); sh != "" {
		if _, err := exec.LookPath(sh); err == nil {
			return sh
		}
	}
	for _, candidate := range []string{"/bin/zsh", "/bin/bash", "/bin/sh"} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "/bin/sh"
}

// closeSlaveAfterStart closes the parent process's copy of the slave PTY fd
// immediately after the child spawns so master.Read returns EOF/EIO cleanly on exit.
func closeSlaveAfterStart(p gopty.Pty) {
	if up, ok := p.(gopty.UnixPty); ok && up.Slave() != nil {
		_ = up.Slave().Close()
	}
}

func sendSignal(proc *os.Process, sigName string) error {
	if proc == nil {
		return nil
	}
	var sig syscall.Signal
	switch sigName {
	case "SIGKILL":
		sig = syscall.SIGKILL
	case "SIGINT":
		sig = syscall.SIGINT
	case "SIGHUP":
		sig = syscall.SIGHUP
	default:
		sig = syscall.SIGTERM
	}
	// When the PTY child is its own process-group leader (the standard Unix PTY case),
	// signal the whole process group so both the shell and foreground jobs receive it.
	if proc.Pid > 0 {
		if pgid, err := syscall.Getpgid(proc.Pid); err == nil && pgid == proc.Pid {
			if err := syscall.Kill(-pgid, sig); err == nil {
				return nil
			}
		}
	}
	return proc.Signal(sig)
}
