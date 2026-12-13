package main

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

type portForwardParams struct {
	TargetID   string `json:"targetId,omitempty"`
	WorktreeID string `json:"worktreeId,omitempty"`
	RemoteHost string `json:"remoteHost,omitempty"`
	RemotePort int    `json:"remotePort"`
	LocalPort  int    `json:"localPort,omitempty"`
	Label      string `json:"label,omitempty"`
}

type portForwardResult struct {
	Forward protocol.PortForward `json:"forward"`
}

func newForwardCmd() *cobra.Command {
	var (
		cf         clientFlags
		worktreeID string
		targetID   string
		localPort  int
		remoteHost string
		label      string
	)

	cmd := &cobra.Command{
		Use:   "forward <port>",
		Short: "Forward a remote or worktree TCP port through proverd",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			remotePort, err := strconv.Atoi(strings.TrimSpace(args[0]))
			if err != nil || remotePort < 1 || remotePort > 65535 {
				return &exitError{code: 2, err: fmt.Errorf("invalid port %q (must be an integer between 1 and 65535)", args[0])}
			}
			if localPort < 0 || localPort > 65535 {
				return &exitError{code: 2, err: fmt.Errorf("invalid --local-port %d (must be between 0 and 65535)", localPort)}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, &cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			params := portForwardParams{
				TargetID:   strings.TrimSpace(targetID),
				WorktreeID: strings.TrimSpace(worktreeID),
				RemoteHost: strings.TrimSpace(remoteHost),
				RemotePort: remotePort,
				LocalPort:  localPort,
				Label:      strings.TrimSpace(label),
			}

			var res portForwardResult
			if err := conn.client.Call(ctx, protocol.MethodPortForward, params, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodPortForward, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}

			fwd := res.Forward
			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintf(tw, "ID:\t%s\n", fwd.ID)
			fmt.Fprintf(tw, "Status:\t%s\n", fwd.Status)
			fmt.Fprintf(tw, "Remote:\t%s:%d\n", dashIfEmpty(fwd.RemoteHost), fwd.RemotePort)
			fmt.Fprintf(tw, "Local Port:\t%d\n", fwd.LocalPort)
			if fwd.ProxyURL != "" {
				fmt.Fprintf(tw, "Proxy URL:\t%s\n", fwd.ProxyURL)
			}
			if fwd.WorktreeID != "" {
				fmt.Fprintf(tw, "Worktree:\t%s\n", fwd.WorktreeID)
			}
			if fwd.TargetID != "" {
				fmt.Fprintf(tw, "Target:\t%s\n", fwd.TargetID)
			}
			_ = tw.Flush()
			return nil
		},
	}

	cmd.Flags().StringVar(&worktreeID, "worktree", "", "Associate port forward with a worktree ID")
	cmd.Flags().StringVar(&targetID, "target", "", "Target node ID (defaults to local)")
	cmd.Flags().IntVar(&localPort, "local-port", 0, "Preferred local port (0 auto-assigns)")
	cmd.Flags().StringVar(&remoteHost, "remote-host", "", "Remote bind host (defaults to 127.0.0.1)")
	cmd.Flags().StringVar(&label, "label", "", "Human-readable forward label")
	bindClientFlags(cmd, &cf, false)

	return cmd
}
