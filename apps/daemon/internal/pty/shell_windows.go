//go:build windows

package pty

import (
	"os"
	"os/exec"

	gopty "github.com/aymanbagabas/go-pty"
)

func defaultShell() string {
	for _, candidate := range []string{"pwsh.exe", "powershell.exe", "cmd.exe"} {
		if path, err := exec.LookPath(candidate); err == nil {
			return path
		}
	}
	if comspec := os.Getenv("COMSPEC"); comspec != "" {
		return comspec
	}
	return "cmd.exe"
}

func closeSlaveAfterStart(_ gopty.Pty) {
	// Windows ConPTY manages pipes internally via handle teardown on Close.
}

func sendSignal(proc *os.Process, _ string) error {
	if proc == nil {
		return nil
	}
	return proc.Kill()
}
