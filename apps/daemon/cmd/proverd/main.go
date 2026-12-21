package main

import (
	"context"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/agent"
	"net/http"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/daemon"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/spf13/pflag"
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "role-mcp" {
		if agent.ServeRoleMCP(os.Stdin, os.Stdout) != nil {
			os.Exit(1)
		}
		return
	}
	os.Exit(run(os.Args[1:]))
}

func run(args []string) int {
	fs := pflag.NewFlagSet("proverd", pflag.ContinueOnError)
	fs.SetOutput(os.Stderr)

	var (
		listenAddr   string
		bindMode     string
		enableTLS    bool
		coordURL     string
		directOnly   bool
		pairingToken string
		enableTsnet  bool
		tsHostname   string
		tsAuthKey    string
		tsEphemeral  bool
		configDir    string
		dataDir      string
		authToken    string
		noAuth       bool
		showVersion  bool
		upgradeFrom  string
	)

	fs.StringVar(&listenAddr, "listen", "", "Local TCP listen address host:port (default from config or 127.0.0.1:7420)")
	fs.StringVar(&bindMode, "bind", "", "Multi-network bind mode: local | auto | lan | tailscale | zerotier")
	fs.BoolVar(&enableTLS, "tls", false, "Enable pinned ECDSA P-256 TLS directly on the listener")
	fs.StringVar(&coordURL, "coord", "", "Optional prover-coord URL for pure-P2P signaling & blind wakeup push")
	fs.BoolVar(&directOnly, "direct-only", false, "Disable prover-coord signaling (direct LAN/Tailscale/ZeroTier only)")
	fs.StringVar(&pairingToken, "pairing-token", "", "Single-use 5-minute pairing token for prover-coord registration")
	fs.BoolVar(&enableTsnet, "tsnet", false, "Enable embedded Tailscale tsnet HTTPS/WSS listener")
	fs.StringVar(&tsHostname, "hostname", "", "Tailscale node hostname (used with --tsnet)")
	fs.StringVar(&tsAuthKey, "ts-authkey", "", "Tailscale auth key for headless login (or set TS_AUTHKEY)")
	fs.BoolVar(&tsEphemeral, "ts-ephemeral", false, "Register as an ephemeral Tailscale node")
	fs.StringVar(&configDir, "config-dir", "", "Override global config directory")
	fs.StringVar(&dataDir, "data-dir", "", "Override persistent data directory (SQLite DB and daemon.json)")
	fs.StringVar(&authToken, "token", "", "Override bearer authentication token")
	fs.BoolVar(&noAuth, "no-auth", false, "Disable bearer token authentication (not recommended outside trusted loopback)")
	fs.StringVar(&upgradeFrom, "desktop-upgrade-from", "", "Wait for a managed desktop instance to become idle before starting")
	fs.BoolVar(&showVersion, "version", false, "Print version information and exit")

	fs.Usage = func() {
		fmt.Fprintf(os.Stderr, "Usage: proverd [flags]\n\nPrismRover headless host daemon.\n\nFlags:\n")
		fs.PrintDefaults()
	}

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, pflag.ErrHelp) {
			return 0
		}
		return 2
	}

	if fs.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "proverd: unexpected positional arguments: %s\n", strings.Join(fs.Args(), " "))
		return 2
	}

	if showVersion {
		fmt.Printf("proverd %s (commit %s, protocol %s, %s, %s/%s)\n",
			daemon.Version, daemon.Commit, protocol.ProtocolVersion, runtime.Version(), runtime.GOOS, runtime.GOARCH)
		return 0
	}

	if tsAuthKey == "" {
		tsAuthKey = os.Getenv("TS_AUTHKEY")
	}

	logf := func(format string, a ...any) {
		ts := time.Now().Format("15:04:05")
		msg := strings.TrimRight(fmt.Sprintf(format, a...), "\n")
		fmt.Fprintf(os.Stderr, "%s [proverd] %s\n", ts, msg)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	opts := daemon.Options{
		DesktopManaged: os.Getenv("PRISM_ROVER_DESKTOP_LAUNCH") == "1",
		ConfigDir:      configDir,
		DataDir:        dataDir,
		ListenAddr:     listenAddr,
		BindMode:       bindMode,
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
			logf("Tailscale authentication required — open in browser: %s", authURL)
		},
		OnLog: logf,
	}

	os.Unsetenv("PRISM_ROVER_DESKTOP_LAUNCH")
	if upgradeFrom != "" {
		ready, err := daemon.WaitForUpgrade(ctx, opts, upgradeFrom)
		if err != nil {
			logf("upgrade deferred: %v", err)
			return 1
		}
		if !ready {
			return 0
		}
	}
	app, err := daemon.Start(ctx, opts)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			logf("startup canceled")
			return 130
		}
		fmt.Fprintf(os.Stderr, "proverd: startup failed: %v\n", err)
		return 1
	}

	info := app.Info()
	logf("started %s (%s) version=%s commit=%s pid=%d", info.NodeName, info.NodeID, daemon.Version, daemon.Commit, info.PID)
	logf("local http: %s", info.LocalHTTPURL)
	logf("local ws:   %s", info.LocalWSURL)
	if info.TsnetURL != "" {
		logf("tsnet http: %s", info.TsnetURL)
	}
	if info.TsnetWSURL != "" {
		logf("tsnet ws:   %s", info.TsnetWSURL)
	}
	if info.AuthDisabled {
		logf("auth: disabled (--no-auth)")
	} else {
		logf("auth: bearer token enabled")
	}

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- app.Wait()
	}()

	select {
	case err := <-waitCh:
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if stopErr := app.Shutdown(cleanup); stopErr != nil && err == nil {
			err = stopErr
		}
		if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, context.Canceled) {
			fmt.Fprintf(os.Stderr, "proverd: server exited with error: %v\n", err)
			return 1
		}
		return 0
	case <-ctx.Done():
		stop()
		logf("signal received, shutting down gracefully (timeout 10s)...")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := app.Shutdown(shutdownCtx); err != nil {
			fmt.Fprintf(os.Stderr, "proverd: shutdown error: %v\n", err)
			return 1
		}
		select {
		case err := <-waitCh:
			if err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, context.Canceled) {
				fmt.Fprintf(os.Stderr, "proverd: exit error: %v\n", err)
				return 1
			}
		case <-time.After(2 * time.Second):
		}
		logf("stopped cleanly")
		return 0
	}
}
