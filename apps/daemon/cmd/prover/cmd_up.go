package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/daemon"
	"github.com/prism-rover/prover/apps/daemon/internal/qr"
	"github.com/spf13/cobra"
)

func newUpCmd() *cobra.Command {
	var (
		enableTsnet  bool
		tsHostname   string
		port         int
		host         string
		bindMode     string
		enableTLS    bool
		coordURL     string
		directOnly   bool
		pairingToken string
		tsAuthKey    string
		tsEphemeral  bool
		configDir    string
		dataDir      string
		authToken    string
		noAuth       bool
		noQR         bool
	)

	cmd := &cobra.Command{
		Use:   "up",
		Short: "Start the PrismRover daemon in the foreground and display pairing details",
		Long: "Starts the PrismRover host daemon (`proverd`) in the foreground, exposes the\n" +
			"JSON-RPC 2.0 WebSocket & pure-P2P WebRTC DataChannel API across LAN/Tailscale/ZeroTier/IPv6,\n" +
			"optionally joins prover-coord or Tailscale tsnet, and renders a terminal QR code for instant pairing.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if port < 0 || port > 65535 {
				return &exitError{code: 2, err: fmt.Errorf("invalid --port %d (must be between 0 and 65535)", port)}
			}

			var listenAddr string
			if cmd.Flags().Changed("host") || (cmd.Flags().Changed("port") && bindMode == "") {
				listenAddr = net.JoinHostPort(host, strconv.Itoa(port))
			}

			if tsAuthKey == "" {
				tsAuthKey = os.Getenv("TS_AUTHKEY")
			}

			errOut := cmd.ErrOrStderr()
			stdOut := cmd.OutOrStdout()

			logf := func(format string, args ...any) {
				ts := time.Now().Format("15:04:05")
				msg := strings.TrimRight(fmt.Sprintf(format, args...), "\n")
				fmt.Fprintf(errOut, "%s [prover] %s\n", ts, msg)
			}

			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
			defer stop()

			opts := daemon.Options{
				ConfigDir:      configDir,
				DataDir:        dataDir,
				ListenAddr:     listenAddr,
				BindMode:       bindMode,
				Port:           port,
				EnableTLS:      enableTLS,
				CoordURL:       coordURL,
				DirectOnly:     directOnly,
				PairingToken:   pairingToken,
				AuthToken:      authToken,
				AuthDisabled:   noAuth,
				EnableTsnet:    enableTsnet,
				TsnetHostname:  tsHostname,
				TsnetAuthKey:   tsAuthKey,
				TsnetEphemeral: tsEphemeral,
				OnTsnetAuthURL: func(authURL string) {
					fmt.Fprintf(errOut, "\nTailscale authentication required:\n  %s\n\n", authURL)
				},
				OnLog: logf,
			}

			app, err := daemon.Start(ctx, opts)
			if err != nil {
				if errors.Is(err, context.Canceled) {
					return &exitError{code: 130, err: fmt.Errorf("startup canceled")}
				}
				return fmt.Errorf("start daemon: %w", err)
			}

			renderUpBanner(stdOut, errOut, app, noQR)

			waitCh := make(chan error, 1)
			go func() {
				waitCh <- app.Wait()
			}()

			select {
			case err := <-waitCh:
				if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, context.Canceled) {
					return fmt.Errorf("daemon exited with error: %w", err)
				}
				return nil
			case <-ctx.Done():
				stop()
				fmt.Fprintf(errOut, "\nShutting down PrismRover daemon...\n")
				shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				if err := app.Shutdown(shutdownCtx); err != nil {
					return fmt.Errorf("graceful shutdown failed: %w", err)
				}
				select {
				case err := <-waitCh:
					if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, context.Canceled) {
						return fmt.Errorf("daemon exit error: %w", err)
					}
				case <-time.After(2 * time.Second):
				}
				fmt.Fprintf(errOut, "PrismRover daemon stopped cleanly.\n")
				return nil
			}
		},
	}

	cmd.Flags().BoolVar(&enableTsnet, "tsnet", false, "Enable Tailscale tsnet embedded HTTPS/WSS endpoint")
	cmd.Flags().StringVar(&tsHostname, "hostname", "", "Tailscale node hostname (used with --tsnet)")
	cmd.Flags().IntVar(&port, "port", config.DefaultListenPort, "Local TCP listen port (0 picks an ephemeral port)")
	cmd.Flags().StringVar(&host, "host", config.DefaultListenHost, "Local TCP listen host")
	cmd.Flags().StringVar(&bindMode, "bind", "", "Multi-network bind mode: local | auto | lan | tailscale | zerotier")
	cmd.Flags().BoolVar(&enableTLS, "tls", false, "Enable pinned ECDSA P-256 TLS directly on the listener for native LAN/Tailscale/ZeroTier clients")
	cmd.Flags().StringVar(&coordURL, "coord", "", "Optional prover-coord URL for pure-P2P signaling & blind wakeup push")
	cmd.Flags().BoolVar(&directOnly, "direct-only", false, "Disable prover-coord signaling (direct LAN/Tailscale/ZeroTier only)")
	cmd.Flags().StringVar(&pairingToken, "pairing-token", "", "Single-use 5-minute pairing token for prover-coord registration")
	cmd.Flags().StringVar(&tsAuthKey, "ts-authkey", "", "Tailscale auth key (or set TS_AUTHKEY)")
	cmd.Flags().BoolVar(&tsEphemeral, "ts-ephemeral", false, "Register as an ephemeral Tailscale node")
	cmd.Flags().StringVar(&configDir, "config-dir", "", "Override global config directory")
	cmd.Flags().StringVar(&dataDir, "data-dir", "", "Override persistent data directory (SQLite DB and daemon.json)")
	cmd.Flags().StringVar(&authToken, "token", "", "Override bearer authentication token")
	cmd.Flags().BoolVar(&noAuth, "no-auth", false, "Disable bearer token authentication")
	cmd.Flags().BoolVar(&noQR, "no-qr", false, "Disable terminal QR code rendering")

	return cmd
}

func renderUpBanner(out, errOut io.Writer, app *daemon.App, noQR bool) {
	info := app.Info()
	pairingURL := app.PairingURL()

	const rule = "────────────────────────────────────────────────────────────────"
	fmt.Fprintln(out)
	fmt.Fprintln(out, rule)
	fmt.Fprintf(out, "  PrismRover %s  (%s · %s · pid %d)\n", daemon.Version, info.NodeName, info.NodeID, info.PID)
	fmt.Fprintln(out, rule)
	fmt.Fprintf(out, "  Local URL:      %s\n", info.LocalHTTPURL)
	fmt.Fprintf(out, "  Local WS:       %s\n", info.LocalWSURL)
	if info.TsnetURL != "" {
		fmt.Fprintf(out, "  Tailscale URL:  %s\n", info.TsnetURL)
	}
	if info.TsnetWSURL != "" {
		fmt.Fprintf(out, "  Tailscale WS:   %s\n", info.TsnetWSURL)
	}
	if info.DTLSFingerprint != "" {
		fmt.Fprintf(out, "  Cert Pin:       %s\n", info.DTLSFingerprint)
	}
	if info.CoordURL != "" && !info.DirectOnly {
		fmt.Fprintf(out, "  Coord Node:     %s (device=%s, No-TURN P2P)\n", info.CoordURL, info.CoordDeviceID)
	}
	if len(info.AdvertisedEndpoints) > 0 {
		fmt.Fprintf(out, "  Direct Routes:  %s\n", strings.Join(info.AdvertisedEndpoints, ", "))
	}
	if info.AuthDisabled {
		fmt.Fprintf(out, "  Auth:           disabled (--no-auth)\n")
	} else {
		fmt.Fprintf(out, "  Auth:           bearer token enabled (auto-saved to daemon.json)\n")
	}
	fmt.Fprintf(out, "  Pairing URL:    %s\n", pairingURL)
	fmt.Fprintln(out, rule)

	if !noQR && pairingURL != "" {
		rendered, err := qr.RenderTerminal(pairingURL)
		if err != nil {
			fmt.Fprintf(errOut, "Warning: failed to render pairing QR code: %v\n", err)
		} else {
			fmt.Fprintln(out)
			for _, line := range strings.Split(strings.TrimRight(rendered, "\n"), "\n") {
				fmt.Fprintf(out, "  %s\n", line)
			}
			fmt.Fprintln(out)
			fmt.Fprintln(out, "  Scan the QR code above to pair a mobile or tablet client.")
		}
	}

	fmt.Fprintln(out, "  Press Ctrl+C to stop.")
	fmt.Fprintln(out)
}
