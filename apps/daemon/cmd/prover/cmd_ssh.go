package main

import (
	"fmt"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/cobra"
)

type sshConnectParams struct {
	TargetID      string `json:"targetId"`
	Passphrase    string `json:"passphrase,omitempty"`
	AutoBootstrap bool   `json:"autoBootstrap,omitempty"`
}

type sshConnectResult struct {
	Target    protocol.SSHTargetConfig `json:"target"`
	Connected bool                     `json:"connected"`
	RemoteURL string                   `json:"remoteUrl,omitempty"`
	RTTMs     int64                    `json:"rttMs"`
}

type sshBootstrapParams struct {
	TargetID     string `json:"targetId"`
	ForceUpgrade bool   `json:"forceUpgrade,omitempty"`
}

type sshBootstrapResult struct {
	TargetID      string   `json:"targetId"`
	RemoteOS      string   `json:"remoteOs"`
	RemoteArch    string   `json:"remoteArch"`
	RemoteBinPath string   `json:"remoteBinPath"`
	Version       string   `json:"version"`
	Started       bool     `json:"started"`
	Logs          []string `json:"logs"`
}

func newSSHCmd() *cobra.Command {
	var cf clientFlags

	sshCmd := &cobra.Command{
		Use:   "ssh",
		Short: "List, connect, and bootstrap remote SSH host nodes",
	}
	bindClientFlags(sshCmd, &cf, true)

	sshCmd.AddCommand(
		newSSHListCmd(&cf),
		newSSHConnectCmd(&cf),
		newSSHBootstrapCmd(&cf),
	)
	return sshCmd
}

func newSSHListCmd(cf *clientFlags) *cobra.Command {
	var includeConfig bool

	cmd := &cobra.Command{
		Use:   "list",
		Short: "List configured SSH target nodes",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res protocol.SSHListTargetsResult
			if err := conn.client.Call(ctx, protocol.MethodSSHListTargets, protocol.SSHListTargetsParams{
				IncludeConfig: includeConfig,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodSSHListTargets, err)
			}
			if res.Targets == nil {
				res.Targets = []protocol.SSHTargetConfig{}
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Targets) == 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "No SSH targets configured.")
				return nil
			}

			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintln(tw, "ID\tNAME\tHOST\tADDRESS\tSTATUS\tSOURCE\tRTT")
			for _, t := range res.Targets {
				addr := t.Hostname
				if t.User != "" {
					addr = t.User + "@" + addr
				}
				if t.Port > 0 && t.Port != 22 {
					addr = fmt.Sprintf("%s:%d", addr, t.Port)
				}
				rtt := "-"
				if t.RTTMs > 0 {
					rtt = fmt.Sprintf("%dms", t.RTTMs)
				}
				fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\t%s\n",
					t.ID,
					truncateStr(dashIfEmpty(t.Name), 20),
					dashIfEmpty(t.Host),
					truncateStr(dashIfEmpty(addr), 32),
					t.Status,
					t.Source,
					rtt,
				)
			}
			_ = tw.Flush()
			return nil
		},
	}

	cmd.Flags().BoolVar(&includeConfig, "include-config", true, "Include hosts parsed from ~/.ssh/config")
	return cmd
}

func newSSHConnectCmd(cf *clientFlags) *cobra.Command {
	var (
		passphrase    string
		autoBootstrap bool
	)

	cmd := &cobra.Command{
		Use:   "connect <host>",
		Short: "Connect to a remote SSH host node",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			host := strings.TrimSpace(args[0])
			if host == "" {
				return &exitError{code: 2, err: fmt.Errorf("host is required")}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res sshConnectResult
			if err := conn.client.Call(ctx, protocol.MethodSSHConnect, sshConnectParams{
				TargetID:      host,
				Passphrase:    passphrase,
				AutoBootstrap: autoBootstrap,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodSSHConnect, err)
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}

			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintf(tw, "Target:\t%s (%s)\n", dashIfEmpty(res.Target.Name), dashIfEmpty(res.Target.ID))
			fmt.Fprintf(tw, "Connected:\t%t\n", res.Connected)
			if res.RemoteURL != "" {
				fmt.Fprintf(tw, "Remote URL:\t%s\n", res.RemoteURL)
			}
			fmt.Fprintf(tw, "RTT:\t%dms\n", res.RTTMs)
			_ = tw.Flush()
			return nil
		},
	}

	cmd.Flags().StringVar(&passphrase, "passphrase", "", "SSH key passphrase (optional)")
	cmd.Flags().BoolVar(&autoBootstrap, "auto-bootstrap", false, "Automatically upload and start proverd if absent")
	return cmd
}

func newSSHBootstrapCmd(cf *clientFlags) *cobra.Command {
	var forceUpgrade bool

	cmd := &cobra.Command{
		Use:   "bootstrap <host>",
		Short: "Deploy and start proverd on a remote SSH host",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			host := strings.TrimSpace(args[0])
			if host == "" {
				return &exitError{code: 2, err: fmt.Errorf("host is required")}
			}

			ctx, cancel := cf.context(cmd)
			defer cancel()

			conn, err := connectDaemon(ctx, cf)
			if err != nil {
				return err
			}
			defer conn.client.Close()

			var res sshBootstrapResult
			if err := conn.client.Call(ctx, protocol.MethodSSHBootstrap, sshBootstrapParams{
				TargetID:     host,
				ForceUpgrade: forceUpgrade,
			}, &res); err != nil {
				return fmt.Errorf("%s: %w", protocol.MethodSSHBootstrap, err)
			}
			if res.Logs == nil {
				res.Logs = []string{}
			}

			if cf.jsonOut {
				return printJSON(cmd.OutOrStdout(), res)
			}

			tw := newTableWriter(cmd.OutOrStdout())
			fmt.Fprintf(tw, "Target:\t%s\n", dashIfEmpty(res.TargetID))
			fmt.Fprintf(tw, "Platform:\t%s/%s\n", dashIfEmpty(res.RemoteOS), dashIfEmpty(res.RemoteArch))
			fmt.Fprintf(tw, "Binary:\t%s\n", dashIfEmpty(res.RemoteBinPath))
			fmt.Fprintf(tw, "Version:\t%s\n", dashIfEmpty(res.Version))
			fmt.Fprintf(tw, "Started:\t%t\n", res.Started)
			_ = tw.Flush()

			if len(res.Logs) > 0 {
				fmt.Fprintln(cmd.OutOrStdout(), "\nBootstrap logs:")
				for _, line := range res.Logs {
					fmt.Fprintf(cmd.OutOrStdout(), "  %s\n", line)
				}
			}
			return nil
		},
	}

	cmd.Flags().BoolVar(&forceUpgrade, "force-upgrade", false, "Re-upload proverd even if remote version matches")
	return cmd
}
