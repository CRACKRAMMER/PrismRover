package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"

	"github.com/prism-rover/prover/apps/daemon/internal/auth"
	"github.com/prism-rover/prover/apps/daemon/internal/coord"
)

const version = "0.2.0"

// FileConfig is the YAML configuration for prover-coord (zero secrets in repo; override via env).
type FileConfig struct {
	ListenAddr     string                `yaml:"listenAddr"`
	STUNListenAddr string                `yaml:"stunListenAddr"`
	DisableSTUN    bool                  `yaml:"disableStun"`
	UnixSocketPath string                `yaml:"unixSocketPath"`
	DBPath         string                `yaml:"dbPath"`
	SignalingURL   string                `yaml:"signalingUrl"`
	PublicSTUNAddr string                `yaml:"publicStunAddr"`
	AllowedOrigins []string              `yaml:"allowedOrigins"`
	AuthMode       string                `yaml:"authMode"` // citadel (default) | oidc
	Citadel        CitadelFileConfig     `yaml:"citadel"`
	OIDC           OIDCFileConfig        `yaml:"oidc"`
	BlindPush      coord.BlindPushConfig `yaml:"blindPush"`
}

type CitadelFileConfig struct {
	AppID             string   `yaml:"appId"`
	AppName           string   `yaml:"appName"`
	PublicURL         string   `yaml:"publicUrl"`
	InternalURL       string   `yaml:"internalUrl"`
	InternalSecret    string   `yaml:"internalSecret"`
	HeaderHMACSecret  string   `yaml:"headerHmacSecret"`
	CoordPublicURL    string   `yaml:"coordPublicUrl"`
	CoordUpstreamURL  string   `yaml:"coordUpstreamUrl"`
	OAuthRedirectURIs []string `yaml:"oauthRedirectUris"`
	AutoRegister      bool     `yaml:"autoRegister"`
	AllowForwardAuth  bool     `yaml:"allowForwardAuth"`
}

type OIDCFileConfig struct {
	IssuerURL string `yaml:"issuerUrl"`
	ClientID  string `yaml:"clientId"`
	Audience  string `yaml:"audience"`
	AdminRole string `yaml:"adminRole"`
}

func defaultFileConfig() FileConfig {
	return FileConfig{
		ListenAddr:     "127.0.0.1:8092",
		STUNListenAddr: ":3478",
		UnixSocketPath: "/run/prism-rover/prover-coord.sock",
		DBPath:         "/var/lib/prism-rover-coord/coord.db",
		AuthMode:       "citadel",
		Citadel: CitadelFileConfig{
			AppID:            "prismrover",
			AppName:          "PrismRover",
			CoordUpstreamURL: "http://127.0.0.1:8092",
			AutoRegister:     true,
			AllowForwardAuth: true,
		},
	}
}

func loadConfig(path string) (FileConfig, error) {
	cfg := defaultFileConfig()
	if path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			if !os.IsNotExist(err) {
				return cfg, fmt.Errorf("read config %s: %w", path, err)
			}
		} else {
			if err := yaml.Unmarshal(raw, &cfg); err != nil {
				return cfg, fmt.Errorf("parse config %s: %w", path, err)
			}
		}
	}
	// Environment variable overrides (for systemd EnvironmentFile / containers; zero secrets in git).
	override(&cfg.ListenAddr, "PROVER_COORD_LISTEN")
	override(&cfg.STUNListenAddr, "PROVER_COORD_STUN_LISTEN")
	override(&cfg.UnixSocketPath, "PROVER_COORD_UNIX_SOCKET")
	override(&cfg.DBPath, "PROVER_COORD_DB_PATH")
	override(&cfg.SignalingURL, "PROVER_COORD_SIGNALING_URL")
	override(&cfg.PublicSTUNAddr, "PROVER_COORD_PUBLIC_STUN")
	override(&cfg.AuthMode, "PROVER_COORD_AUTH_MODE")
	override(&cfg.BlindPush.WebhookURL, "PROVER_COORD_BLIND_PUSH_URL")
	override(&cfg.BlindPush.AuthHeader, "PROVER_COORD_BLIND_PUSH_AUTH")

	override(&cfg.Citadel.PublicURL, "CITADEL_PUBLIC_URL")
	override(&cfg.Citadel.PublicURL, "CITADEL_BASE_URL")
	override(&cfg.Citadel.InternalURL, "CITADEL_INTERNAL_URL")
	override(&cfg.Citadel.InternalSecret, "CITADEL_INTERNAL_SECRET")
	override(&cfg.Citadel.AppID, "CITADEL_APP_ID")
	override(&cfg.Citadel.AppName, "CITADEL_APP_NAME")
	override(&cfg.Citadel.CoordPublicURL, "CITADEL_APP_URL")
	override(&cfg.Citadel.CoordPublicURL, "PROVER_COORD_PUBLIC_URL")
	override(&cfg.Citadel.HeaderHMACSecret, "CITADEL_HEADER_HMAC_SECRET")
	override(&cfg.Citadel.HeaderHMACSecret, "CITADEL_HMAC_SECRET")

	override(&cfg.OIDC.IssuerURL, "OIDC_ISSUER_URL")
	override(&cfg.OIDC.IssuerURL, "OIDC_ISSUER")
	override(&cfg.OIDC.ClientID, "OIDC_CLIENT_ID")
	override(&cfg.OIDC.Audience, "OIDC_AUDIENCE")
	override(&cfg.OIDC.AdminRole, "OIDC_ADMIN_ROLE")

	return cfg, nil
}

func override(dst *string, envKey string) {
	if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
		*dst = v
	}
}

func main() {
	var socketPath string
	var configPath string

	root := &cobra.Command{
		Use:   "prover-coord",
		Short: "PrismRover zero-log control-plane coordination node (STUN + WSS signaling + Citadel auth)",
	}
	root.PersistentFlags().StringVar(&socketPath, "socket", envOr("PROVER_COORD_UNIX_SOCKET", "/run/prism-rover/prover-coord.sock"), "local unix domain socket for VPS administration")
	root.PersistentFlags().StringVar(&configPath, "config", envOr("PROVER_COORD_CONFIG", "/etc/prism-rover/prover-coord.yaml"), "path to prover-coord.yaml")

	serveCmd := &cobra.Command{
		Use:   "serve",
		Short: "Run the zero-log prover-coord server (HTTP/WSS + direct UDP STUN + Unix Admin Socket)",
		RunE: func(cmd *cobra.Command, args []string) error {
			cfg, err := loadConfig(configPath)
			if err != nil {
				return err
			}
			if cmd.Flags().Changed("socket") {
				cfg.UnixSocketPath = socketPath
			}
			store, err := coord.OpenStore(cfg.DBPath)
			if err != nil {
				return err
			}
			defer store.Close()

			var authProvider auth.Provider
			switch strings.ToLower(strings.TrimSpace(cfg.AuthMode)) {
			case "oidc":
				authProvider, err = auth.NewOIDCProvider(auth.OIDCConfig{
					IssuerURL: cfg.OIDC.IssuerURL,
					ClientID:  cfg.OIDC.ClientID,
					Audience:  cfg.OIDC.Audience,
					AdminRole: cfg.OIDC.AdminRole,
				})
				if err != nil {
					return err
				}
			default:
				authProvider, err = auth.NewCitadelProvider(auth.CitadelConfig{
					AppID:             cfg.Citadel.AppID,
					AppName:           cfg.Citadel.AppName,
					PublicURL:         cfg.Citadel.PublicURL,
					InternalURL:       cfg.Citadel.InternalURL,
					InternalSecret:    cfg.Citadel.InternalSecret,
					HeaderHMACSecret:  cfg.Citadel.HeaderHMACSecret,
					CoordPublicURL:    cfg.Citadel.CoordPublicURL,
					CoordUpstreamURL:  cfg.Citadel.CoordUpstreamURL,
					OAuthRedirectURIs: cfg.Citadel.OAuthRedirectURIs,
					AutoRegister:      cfg.Citadel.AutoRegister,
					AllowForwardAuth:  cfg.Citadel.AllowForwardAuth,
				})
				if err != nil {
					return err
				}
			}

			srv := coord.NewServer(coord.Config{
				ListenAddr:     cfg.ListenAddr,
				STUNListenAddr: cfg.STUNListenAddr,
				DisableSTUN:    cfg.DisableSTUN,
				UnixSocketPath: cfg.UnixSocketPath,
				SignalingURL:   cfg.SignalingURL,
				PublicSTUNAddr: cfg.PublicSTUNAddr,
				AllowedOrigins: cfg.AllowedOrigins,
				BlindPush:      cfg.BlindPush,
				Version:        version,
			}, store, authProvider)

			ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
			defer stop()

			if err := srv.Start(ctx); err != nil {
				return err
			}
			// Minimal startup line only (zero business logs, zero PII, zero access logs).
			fmt.Fprintf(os.Stderr, "prover-coord %s ready (http=%s stun=%s unix=%s turn=disabled)\n",
				version, srv.HTTPAddr(), srv.STUNAddr(), filepath.Clean(cfg.UnixSocketPath))

			<-ctx.Done()
			shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			return srv.Close(shutCtx)
		},
	}

	statusCmd := &cobra.Command{
		Use:   "status",
		Short: "Query running prover-coord status via local Unix socket",
		RunE: func(cmd *cobra.Command, args []string) error {
			return runUnixCmd(socketPath, coord.AdminCommand{Action: "status"})
		},
	}

	deviceCmd := &cobra.Command{
		Use:   "device",
		Short: "Manage bound devices via local Unix socket",
	}
	var ownerFilter string
	deviceListCmd := &cobra.Command{
		Use:   "list",
		Short: "List bound devices",
		RunE: func(cmd *cobra.Command, args []string) error {
			return runUnixCmd(socketPath, coord.AdminCommand{Action: "device.list", OwnerSub: ownerFilter})
		},
	}
	deviceListCmd.Flags().StringVar(&ownerFilter, "owner", "", "filter by owner_sub")

	deviceRevokeCmd := &cobra.Command{
		Use:   "revoke <device-id>",
		Short: "Revoke a device and immediately sever its signaling session",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			return runUnixCmd(socketPath, coord.AdminCommand{Action: "device.revoke", DeviceID: args[0]})
		},
	}
	deviceCmd.AddCommand(deviceListCmd, deviceRevokeCmd)

	tokenCmd := &cobra.Command{
		Use:   "token",
		Short: "Manage single-use pairing tokens via local Unix socket",
	}
	var tokOwner, tokRole string
	var tokTTL int
	tokenCreateCmd := &cobra.Command{
		Use:   "create",
		Short: "Create a short-lived single-use pairing token",
		RunE: func(cmd *cobra.Command, args []string) error {
			return runUnixCmd(socketPath, coord.AdminCommand{
				Action:     "token.create",
				OwnerSub:   tokOwner,
				Role:       tokRole,
				TTLSeconds: tokTTL,
			})
		},
	}
	tokenCreateCmd.Flags().StringVar(&tokOwner, "owner", "", "Citadel/OIDC user ID (owner_sub)")
	tokenCreateCmd.Flags().StringVar(&tokRole, "role", "host", "device role (host|client)")
	tokenCreateCmd.Flags().IntVar(&tokTTL, "ttl", 300, "token TTL in seconds (default 300)")
	_ = tokenCreateCmd.MarkFlagRequired("owner")
	tokenCmd.AddCommand(tokenCreateCmd)

	reloadCmd := &cobra.Command{
		Use:   "reload",
		Short: "Signal running prover-coord to reload configuration",
		RunE: func(cmd *cobra.Command, args []string) error {
			return runUnixCmd(socketPath, coord.AdminCommand{Action: "reload"})
		},
	}

	versionCmd := &cobra.Command{
		Use:   "version",
		Short: "Print prover-coord version",
		Run: func(cmd *cobra.Command, args []string) {
			fmt.Println(version)
		},
	}

	root.AddCommand(serveCmd, statusCmd, deviceCmd, tokenCmd, reloadCmd, versionCmd)
	if err := root.Execute(); err != nil {
		os.Exit(1)
	}
}

func runUnixCmd(socketPath string, cmd coord.AdminCommand) error {
	resp, err := coord.SendUnixAdminCommand(socketPath, cmd)
	if err != nil {
		return err
	}
	if !resp.OK {
		return fmt.Errorf("prover-coord error: %s", resp.Error)
	}
	var pretty any
	if err := json.Unmarshal(resp.Data, &pretty); err != nil {
		fmt.Println(string(resp.Data))
		return nil
	}
	out, _ := json.MarshalIndent(pretty, "", "  ")
	fmt.Println(string(out))
	return nil
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}
