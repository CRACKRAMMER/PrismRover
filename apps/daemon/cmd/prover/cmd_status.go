package main

import (
	"fmt"
	"io"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

type statusReport struct {
	Endpoint  string                 `json:"endpoint"`
	Node      protocol.NodeInfo      `json:"node"`
	Telemetry protocol.NodeTelemetry `json:"telemetry"`
	PTYs      []protocol.PTYSession  `json:"ptys"`
	Worktrees []protocol.Worktree    `json:"worktrees"`
	Threads   []protocol.Thread      `json:"threads"`
}

func newStatusCmd() *cobra.Command {
	var cf clientFlags

	cmd := &cobra.Command{
		Use:   "status",
		Short: "Inspect running PrismRover node status, telemetry, PTYs, worktrees, and threads",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, &cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var (
				nodeInfo   protocol.NodeInfo
				telemetry  protocol.NodeTelemetry
				ptyList    protocol.PTYListResult
				wtList     protocol.WorktreeListResult
				threadList protocol.ThreadListResult
			)

			if err := conn.client.Call(ctx, protocol.MethodNodeInfo, nil, &nodeInfo); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodNodeInfo, err)
			}
			if err := conn.client.Call(ctx, protocol.MethodNodeTelemetry, nil, &telemetry); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodNodeTelemetry, err)
			}
			if err := conn.client.Call(ctx, protocol.MethodPTYList, protocol.PTYListParams{}, &ptyList); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodPTYList, err)
			}
			if err := conn.client.Call(ctx, protocol.MethodWorktreeList, protocol.WorktreeListParams{}, &wtList); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodWorktreeList, err)
			}
			if err := conn.client.Call(ctx, protocol.MethodThreadList, protocol.ThreadListParams{}, &threadList); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodThreadList, err)
			}

			if ptyList.Sessions == nil {
				ptyList.Sessions = []protocol.PTYSession{}
			}
			if wtList.Worktrees == nil {
				wtList.Worktrees = []protocol.Worktree{}
			}
			if threadList.Threads == nil {
				threadList.Threads = []protocol.Thread{}
			}

			report := statusReport{
				Endpoint:  conn.endpoint,
				Node:      nodeInfo,
				Telemetry: telemetry,
				PTYs:      ptyList.Sessions,
				Worktrees: wtList.Worktrees,
				Threads:   threadList.Threads,
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), report)
			}
			renderStatusReport(cmd.OutOrStdout(), report)
			return nil
		},
	}

	bindClientFlags(cmd, &cf, false)
	return cmd
}

func renderStatusReport(w io.Writer, r statusReport) {
	tw := newTableWriter(w)
	fmt.Fprintln(tw, "NODE")
	fmt.Fprintf(tw, "  Name:\t%s (%s)\n", r.Node.Name, r.Node.ID)
	fmt.Fprintf(tw, "  Version:\t%s (commit %s, protocol %s)\n", r.Node.Version, r.Node.Commit, r.Node.ProtocolVersion)
	fmt.Fprintf(tw, "  Platform:\t%s/%s (%s)\n", r.Node.OS, r.Node.Arch, r.Node.Hostname)
	fmt.Fprintf(tw, "  Mode:\t%s\n", r.Node.Mode)
	fmt.Fprintf(tw, "  Endpoint:\t%s\n", r.Endpoint)
	fmt.Fprintf(tw, "  Listen:\t%s\n", r.Node.ListenAddr)
	if r.Node.TsnetURL != "" {
		fmt.Fprintf(tw, "  Tailscale:\t%s\n", r.Node.TsnetURL)
	}
	fmt.Fprintf(tw, "  Uptime:\t%s (started %s)\n", formatUptime(r.Node.UptimeSec), r.Node.StartedAt)
	_ = tw.Flush()

	fmt.Fprintln(w)
	tw = newTableWriter(w)
	fmt.Fprintln(tw, "TELEMETRY")
	fmt.Fprintf(tw, "  Memory:\t%s alloc / %s sys\n", formatBytes(r.Telemetry.MemoryUsedBytes), formatBytes(r.Telemetry.MemoryTotalBytes))
	fmt.Fprintf(tw, "  Goroutines:\t%d\n", r.Telemetry.Goroutines)
	fmt.Fprintf(tw, "  Workloads:\t%d active PTYs · %d worktrees · %d active threads (%d blocked) · %d pending permissions\n",
		r.Telemetry.ActivePTYs, r.Telemetry.WorktreeCount, r.Telemetry.ActiveThreads, r.Telemetry.BlockedThreads, r.Telemetry.PendingPermissions)
	_ = tw.Flush()

	if len(r.PTYs) > 0 {
		fmt.Fprintln(w)
		fmt.Fprintf(w, "PTY SESSIONS (%d)\n", len(r.PTYs))
		renderPTYTable(w, r.PTYs)
	}

	if len(r.Worktrees) > 0 {
		fmt.Fprintln(w)
		fmt.Fprintf(w, "WORKTREES (%d)\n", len(r.Worktrees))
		renderWorktreeTable(w, r.Worktrees)
	}

	if len(r.Threads) > 0 {
		fmt.Fprintln(w)
		fmt.Fprintf(w, "THREADS (%d)\n", len(r.Threads))
		tw = newTableWriter(w)
		fmt.Fprintln(tw, "  ID\tTITLE\tPROVIDER\tSTATUS\tPOLICY\tTURNS")
		for _, t := range r.Threads {
			fmt.Fprintf(tw, "  %s\t%s\t%s\t%s\t%s\t%d\n",
				t.ID, truncateStr(dashIfEmpty(t.Title), 32), dashIfEmpty(t.Provider), t.Status, t.Policy, t.TurnCount)
		}
		_ = tw.Flush()
	}
}
