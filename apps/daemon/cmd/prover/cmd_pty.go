package main

import (
	"fmt"
	"io"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

func newPTYCmd() *cobra.Command {
	var cf clientFlags

	ptyCmd := &cobra.Command{
		Use:   "pty",
		Short: "Create, list, and terminate persistent PTY sessions on proverd",
	}
	bindClientFlags(ptyCmd, &cf, true)

	ptyCmd.AddCommand(
		newPTYCreateCmd(&cf),
		newPTYListCmd(&cf),
		newPTYKillCmd(&cf),
	)
	return ptyCmd
}

func newPTYCreateCmd(cf *clientFlags) *cobra.Command {
	var (
		title      string
		shell      string
		shellArgs  []string
		cwd        string
		worktreeID string
		targetID   string
		cols       int
		rows       int
		envPairs   []string
	)

	cmd := &cobra.Command{
		Use:   "create",
		Short: "Create a new persistent PTY session",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if cols < 0 || rows < 0 {
				return &exitError{code: 2, err: fmt.Errorf("--cols and --rows must be non-negative")}
			}
			envMap, err := parseEnvPairs(envPairs)
			if err != nil {
				return &exitError{code: 2, err: err}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			params := protocol.PTYCreateParams{
				WorktreeID: worktreeID,
				TargetID:   targetID,
				Title:      title,
				Shell:      shell,
				Args:       shellArgs,
				Cwd:        cwd,
				Env:        envMap,
				Cols:       cols,
				Rows:       rows,
			}

			var res protocol.PTYCreateResult
			if err := conn.client.Call(ctx, protocol.MethodPTYCreate, params, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodPTYCreate, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}

			s := res.Session
			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintf(tw, "ID:\t%s\n", s.ID)
			fmt.Fprintf(tw, "Title:\t%s\n", dashIfEmpty(s.Title))
			fmt.Fprintf(tw, "Status:\t%s\n", s.Status)
			fmt.Fprintf(tw, "PID:\t%d\n", s.PID)
			fmt.Fprintf(tw, "Shell:\t%s\n", s.Shell)
			fmt.Fprintf(tw, "Cwd:\t%s\n", s.Cwd)
			fmt.Fprintf(tw, "Size:\t%dx%d\n", s.Cols, s.Rows)
			if s.WorktreeID != "" {
				fmt.Fprintf(tw, "Worktree:\t%s\n", s.WorktreeID)
			}
			_ = tw.Flush()
			return nil
		},
	}

	cmd.Flags().StringVar(&title, "title", "", "Session display title")
	cmd.Flags().StringVar(&shell, "shell", "", "Shell binary to launch (defaults to daemon platform shell)")
	cmd.Flags().StringArrayVar(&shellArgs, "arg", nil, "Additional shell argument (repeatable)")
	cmd.Flags().StringVar(&cwd, "cwd", "", "Initial working directory")
	cmd.Flags().StringVar(&worktreeID, "worktree", "", "Associate session with a worktree ID")
	cmd.Flags().StringVar(&targetID, "target", "", "Target node ID (defaults to local)")
	cmd.Flags().IntVar(&cols, "cols", 120, "Initial terminal columns")
	cmd.Flags().IntVar(&rows, "rows", 36, "Initial terminal rows")
	cmd.Flags().StringArrayVar(&envPairs, "env", nil, "Environment variable in KEY=VALUE form (repeatable)")

	return cmd
}

func newPTYListCmd(cf *clientFlags) *cobra.Command {
	var worktreeID string

	cmd := &cobra.Command{
		Use:   "list",
		Short: "List persistent PTY sessions",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res protocol.PTYListResult
			if err := conn.client.Call(ctx, protocol.MethodPTYList, protocol.PTYListParams{
				WorktreeID: worktreeID,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodPTYList, err)
			}
			if res.Sessions == nil {
				res.Sessions = []protocol.PTYSession{}
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Sessions) == 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "No PTY sessions.")
				return nil
			}
			renderPTYTable(cmd.OutOrStdout(), res.Sessions)
			return nil
		},
	}

	cmd.Flags().StringVar(&worktreeID, "worktree", "", "Filter sessions by worktree ID")
	return cmd
}

func newPTYKillCmd(cf *clientFlags) *cobra.Command {
	var sig string

	cmd := &cobra.Command{
		Use:   "kill <session-id>",
		Short: "Terminate a running PTY session",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID := strings.TrimSpace(args[0])
			if sessionID == "" {
				return &exitError{code: 2, err: fmt.Errorf("session-id is required")}
			}

			normSig := strings.ToUpper(strings.TrimSpace(sig))
			if normSig != "" && normSig != "SIGTERM" && normSig != "SIGKILL" && normSig != "SIGINT" {
				return &exitError{code: 2, err: fmt.Errorf("unsupported signal %q (expected SIGTERM, SIGKILL, or SIGINT)", sig)}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res protocol.PTYKillResult
			if err := conn.client.Call(ctx, protocol.MethodPTYKill, protocol.PTYKillParams{
				SessionID: sessionID,
				Signal:    normSig,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodPTYKill, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}
			if normSig == "" {
				normSig = "SIGTERM"
			}
			fmt.Fprintf(cmd.OutOrStdout(), "Killed PTY session %s (%s)\n", sessionID, normSig)
			return nil
		},
	}

	cmd.Flags().StringVar(&sig, "signal", "SIGTERM", "Signal to send (SIGTERM, SIGKILL, SIGINT)")
	return cmd
}

func renderPTYTable(w io.Writer, sessions []protocol.PTYSession) {
	tw := newTableWriter(w)
	fmt.Fprintln(tw, "ID\tTITLE\tSTATUS\tPID\tSIZE\tCLIENTS\tSHELL\tCWD")
	for _, s := range sessions {
		status := s.Status
		if s.ExitCode != nil {
			status = fmt.Sprintf("%s(%d)", s.Status, *s.ExitCode)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%dx%d\t%d\t%s\t%s\n",
			s.ID,
			truncateStr(dashIfEmpty(s.Title), 24),
			status,
			s.PID,
			s.Cols,
			s.Rows,
			s.AttachedClients,
			truncateStr(dashIfEmpty(s.Shell), 20),
			truncateStr(dashIfEmpty(s.Cwd), 40),
		)
	}
	_ = tw.Flush()
}
