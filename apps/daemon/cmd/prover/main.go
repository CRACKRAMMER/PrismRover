package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"

	"github.com/prism-rover/prover/apps/daemon/internal/daemon"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

type exitError struct {
	code int
	err  error
}

func (e *exitError) Error() string {
	if e.err == nil {
		return ""
	}
	return e.err.Error()
}

func (e *exitError) Unwrap() error {
	return e.err
}

func newRootCmd() *cobra.Command {
	root := &cobra.Command{
		Use:   "prover",
		Short: "PrismRover CLI — control plane for coding agents, PTYs, worktrees, and remote nodes",
		Long: "PrismRover (`prover`) starts and manages the local/Tailscale `proverd` host daemon\n" +
			"and drives persistent PTYs, Git worktrees, SSH hosts, and port forwards over JSON-RPC 2.0.",
		SilenceUsage:  true,
		SilenceErrors: true,
	}

	root.AddCommand(
		newLoginCmd(),
		newAgyAuditCmd(),
		newUpCmd(),
		newStatusCmd(),
		newPTYCmd(),
		newWorktreeCmd(),
		newSSHCmd(),
		newForwardCmd(),
		newVersionCmd(),
	)

	return root
}

func newVersionCmd() *cobra.Command {
	var jsonOut bool
	cmd := &cobra.Command{
		Use:   "version",
		Short: "Print prover version, commit, Go runtime, and platform info",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			info := struct {
				Version         string `json:"version"`
				Commit          string `json:"commit"`
				ProtocolVersion string `json:"protocolVersion"`
				GoVersion       string `json:"goVersion"`
				OS              string `json:"os"`
				Arch            string `json:"arch"`
			}{
				Version:         daemon.Version,
				Commit:          daemon.Commit,
				ProtocolVersion: protocol.ProtocolVersion,
				GoVersion:       runtime.Version(),
				OS:              runtime.GOOS,
				Arch:            runtime.GOARCH,
			}

			if jsonOut {
				return printJSON(cmd.OutOrStdout(), info)
			}

			w := cmd.OutOrStdout()
			fmt.Fprintf(w, "prover %s\n", info.Version)
			fmt.Fprintf(w, "commit:   %s\n", info.Commit)
			fmt.Fprintf(w, "protocol: %s\n", info.ProtocolVersion)
			fmt.Fprintf(w, "go:       %s\n", info.GoVersion)
			fmt.Fprintf(w, "os/arch:  %s/%s\n", info.OS, info.Arch)
			return nil
		},
	}
	cmd.Flags().BoolVar(&jsonOut, "json", false, "Output version information as JSON")
	return cmd
}

func main() {
	cmd := newRootCmd()
	if err := cmd.ExecuteContext(context.Background()); err != nil {
		code := 1
		var ee *exitError
		if errors.As(err, &ee) {
			code = ee.code
		}
		if msg := err.Error(); msg != "" {
			fmt.Fprintf(os.Stderr, "Error: %s\n", msg)
		}
		os.Exit(code)
	}
}
