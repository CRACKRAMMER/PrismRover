package main

import (
	"fmt"
	"io"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

type worktreeCreateParams struct {
	RepoID           string `json:"repoId"`
	Branch           string `json:"branch"`
	BaseBranch       string `json:"baseBranch,omitempty"`
	Name             string `json:"name,omitempty"`
	TargetID         string `json:"targetId,omitempty"`
	RunSetupCommands *bool  `json:"runSetupCommands,omitempty"`
}

type worktreeCreateResult struct {
	Worktree  protocol.Worktree `json:"worktree"`
	SetupLogs []string          `json:"setupLogs,omitempty"`
}

type worktreeRemoveParams struct {
	WorktreeID   string `json:"worktreeId"`
	Force        bool   `json:"force,omitempty"`
	DeleteBranch bool   `json:"deleteBranch,omitempty"`
}

type worktreeRemoveResult struct {
	Removed bool `json:"removed"`
}

func newWorktreeCmd() *cobra.Command {
	var cf clientFlags

	wtCmd := &cobra.Command{
		Use:     "worktree",
		Aliases: []string{"wt"},
		Short:   "Manage isolated Git worktrees via proverd",
	}
	bindClientFlags(wtCmd, &cf, true)

	wtCmd.AddCommand(
		newWorktreeCreateCmd(&cf),
		newWorktreeListCmd(&cf),
		newWorktreeRemoveCmd(&cf),
	)
	return wtCmd
}

func newWorktreeCreateCmd(cf *clientFlags) *cobra.Command {
	var (
		repoID     string
		branch     string
		baseBranch string
		name       string
		targetID   string
		noSetup    bool
	)

	cmd := &cobra.Command{
		Use:   "create [branch]",
		Short: "Create a new Git worktree",
		Args:  cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 1 && branch == "" {
				branch = args[0]
			}
			repoID = strings.TrimSpace(repoID)
			branch = strings.TrimSpace(branch)
			if repoID == "" {
				return &exitError{code: 2, err: fmt.Errorf("--repo is required")}
			}
			if branch == "" {
				return &exitError{code: 2, err: fmt.Errorf("branch name is required (pass as positional argument or --branch)")}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			runSetup := !noSetup
			params := worktreeCreateParams{
				RepoID:           repoID,
				Branch:           branch,
				BaseBranch:       strings.TrimSpace(baseBranch),
				Name:             strings.TrimSpace(name),
				TargetID:         strings.TrimSpace(targetID),
				RunSetupCommands: &runSetup,
			}

			var res worktreeCreateResult
			if err := conn.client.Call(ctx, protocol.MethodWorktreeCreate, params, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodWorktreeCreate, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}

			wt := res.Worktree
			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintf(tw, "ID:\t%s\n", wt.ID)
			fmt.Fprintf(tw, "Name:\t%s\n", wt.Name)
			fmt.Fprintf(tw, "Branch:\t%s (base %s)\n", wt.Branch, dashIfEmpty(wt.BaseBranch))
			fmt.Fprintf(tw, "Status:\t%s\n", wt.Status)
			fmt.Fprintf(tw, "Path:\t%s\n", wt.Path)
			_ = tw.Flush()

			if len(res.SetupLogs) > 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "\nSetup logs:")
				for _, line := range res.SetupLogs {
					fmt.Fprintf(cmd.OutOrStdout(), "  %s\n", line)
				}
			}
			return nil
		},
	}

	cmd.Flags().StringVar(&repoID, "repo", "", "Repository ID (required)")
	cmd.Flags().StringVar(&branch, "branch", "", "Branch name to create or checkout")
	cmd.Flags().StringVar(&baseBranch, "base", "", "Base branch or ref")
	cmd.Flags().StringVar(&name, "name", "", "Optional worktree display name")
	cmd.Flags().StringVar(&targetID, "target", "", "Target node ID (defaults to local)")
	cmd.Flags().BoolVar(&noSetup, "no-setup", false, "Skip prover.yaml setupCommands")

	return cmd
}

func newWorktreeListCmd(cf *clientFlags) *cobra.Command {
	var repoID string

	cmd := &cobra.Command{
		Use:   "list",
		Short: "List registered Git worktrees",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res protocol.WorktreeListResult
			if err := conn.client.Call(ctx, protocol.MethodWorktreeList, protocol.WorktreeListParams{
				RepoID: strings.TrimSpace(repoID),
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodWorktreeList, err)
			}
			if res.Worktrees == nil {
				res.Worktrees = []protocol.Worktree{}
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Worktrees) == 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "No worktrees registered.")
				return nil
			}
			renderWorktreeTable(cmd.OutOrStdout(), res.Worktrees)
			return nil
		},
	}

	cmd.Flags().StringVar(&repoID, "repo", "", "Filter worktrees by repository ID")
	return cmd
}

func newWorktreeRemoveCmd(cf *clientFlags) *cobra.Command {
	var (
		force        bool
		deleteBranch bool
	)

	cmd := &cobra.Command{
		Use:   "remove <worktree-id>",
		Short: "Remove a Git worktree",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			wtID := strings.TrimSpace(args[0])
			if wtID == "" {
				return &exitError{code: 2, err: fmt.Errorf("worktree-id is required")}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res worktreeRemoveResult
			if err := conn.client.Call(ctx, protocol.MethodWorktreeRemove, worktreeRemoveParams{
				WorktreeID:   wtID,
				Force:        force,
				DeleteBranch: deleteBranch,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodWorktreeRemove, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}
			if res.Removed {
				fmt.Fprintf(cmd.OutOrStdout(), "Removed worktree %s\n", wtID)
			} else {
				fmt.Fprintf(cmd.OutOrStdout(), "Worktree %s was not removed\n", wtID)
			}
			return nil
		},
	}

	cmd.Flags().BoolVar(&force, "force", false, "Force removal even with uncommitted changes")
	cmd.Flags().BoolVar(&deleteBranch, "delete-branch", false, "Also delete the associated Git branch")
	return cmd
}

func renderWorktreeTable(w io.Writer, wts []protocol.Worktree) {
	tw := newTableWriter(w)
	fmt.Fprintln(tw, "ID\tNAME\tBRANCH\tSTATUS\tDIFF\tPATH")
	for _, wt := range wts {
		name := wt.Name
		if wt.IsMain {
			name += " (main)"
		}
		diff := fmt.Sprintf("+%d/-%d", wt.Additions, wt.Deletions)
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n",
			wt.ID,
			truncateStr(dashIfEmpty(name), 24),
			truncateStr(dashIfEmpty(wt.Branch), 24),
			wt.Status,
			diff,
			truncateStr(dashIfEmpty(wt.Path), 44),
		)
	}
	_ = tw.Flush()
}
