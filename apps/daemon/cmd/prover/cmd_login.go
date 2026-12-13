package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/prism-rover/prover/apps/daemon/internal/auth"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/netroute"
	"github.com/prism-rover/prover/apps/daemon/internal/p2p"
)

func newLoginCmd() *cobra.Command {
	var (
		coordURL     string
		bearerToken  string
		pairingToken string
		alias        string
		role         string
		configDir    string
		dataDir      string
		callbackPort int
	)

	cmd := &cobra.Command{
		Use:   "login",
		Short: "Authenticate with Citadel/OIDC via prover-coord and bind this device's Ed25519 & DTLS identity",
		Long: "Authenticates this host or CLI device with a prover-coord control-plane node using\n" +
			"OAuth2 PKCE loopback login, a Citadel Personal Access Token (--token), or a single-use\n" +
			"5-minute pairing token (--pairing-token). Persists the device's Ed25519 keypair and\n" +
			"ECDSA P-256 DTLS SHA-256 fingerprint locally (0600) and saves coord.url to config.yaml.",
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			coordURL = strings.TrimRight(strings.TrimSpace(coordURL), "/")
			if coordURL == "" {
				return &exitError{code: 2, err: fmt.Errorf("--coord <url> is required (e.g. https://coord.example.com)")}
			}

			cfg, err := config.Load(configDir)
			if err != nil {
				return err
			}
			if dataDir != "" {
				cfg.DataDir = dataDir
			}
			if alias == "" {
				alias = cfg.NodeName
			}

			identity, err := p2p.LoadOrCreateIdentity(cfg.DataDir, alias)
			if err != nil {
				return fmt.Errorf("load device identity: %w", err)
			}

			ctx, cancel := context.WithTimeout(cmd.Context(), 3*time.Minute)
			defer cancel()

			// If neither --pairing-token nor --token was given, run OAuth2 PKCE loopback login.
			if pairingToken == "" && bearerToken == "" {
				tok, err := runPKCELoopbackLogin(ctx, cmd.OutOrStdout(), coordURL, callbackPort)
				if err != nil {
					return err
				}
				bearerToken = tok
			}

			disc := netroute.Discover(ctx)
			endpoints := netroute.BuildAdvertisedEndpoints(disc, config.DefaultListenPort, "wss")

			cc, err := p2p.NewCoordClient(p2p.CoordClientConfig{
				CoordURL:            coordURL,
				DataDir:             cfg.DataDir,
				Alias:               alias,
				Role:                role,
				PairingToken:        pairingToken,
				BearerToken:         bearerToken,
				AdvertisedEndpoints: endpoints,
				Identity:            identity,
			})
			if err != nil {
				return err
			}
			state, err := cc.Register(ctx)
			if err != nil {
				return err
			}

			cfg.Coord.URL = coordURL
			cfg.Coord.DirectOnly = false
			if err := config.Save(configDir, cfg); err != nil {
				return fmt.Errorf("save config: %w", err)
			}

			out := cmd.OutOrStdout()
			fmt.Fprintf(out, "Bound device to prover-coord successfully:\n")
			fmt.Fprintf(out, "  Coord URL:        %s\n", state.CoordURL)
			fmt.Fprintf(out, "  Device ID:        %s\n", state.DeviceID)
			fmt.Fprintf(out, "  Alias:            %s (%s)\n", state.Alias, role)
			fmt.Fprintf(out, "  Ed25519 Pubkey:   %s\n", identity.Ed25519PubkeyBase64())
			fmt.Fprintf(out, "  DTLS Fingerprint: %s\n", identity.Fingerprint())
			if len(state.STUNEndpoints) > 0 {
				fmt.Fprintf(out, "  STUN Endpoints:   %s (No-TURN enforced)\n", strings.Join(state.STUNEndpoints, ", "))
			}
			return nil
		},
	}

	cmd.Flags().StringVar(&coordURL, "coord", os.Getenv("PROVER_COORD_URL"), "prover-coord base URL (e.g. https://coord.example.com)")
	cmd.Flags().StringVar(&bearerToken, "token", os.Getenv("CITADEL_TOKEN"), "Citadel PAT or OIDC Bearer token for headless login")
	cmd.Flags().StringVar(&pairingToken, "pairing-token", "", "Single-use 5-minute pairing token from PrismRover or prover-coord")
	cmd.Flags().StringVar(&alias, "alias", "", "Friendly device alias (defaults to hostname)")
	cmd.Flags().StringVar(&role, "role", "host", "Device role (host | client)")
	cmd.Flags().StringVar(&configDir, "config-dir", "", "Override global config directory")
	cmd.Flags().StringVar(&dataDir, "data-dir", "", "Override persistent data directory")
	cmd.Flags().IntVar(&callbackPort, "callback-port", 14291, "Loopback port for OAuth2 PKCE redirect callback")
	return cmd
}

func runPKCELoopbackLogin(ctx context.Context, out io.Writer, coordURL string, callbackPort int) (string, error) {
	hc := &http.Client{Timeout: 15 * time.Second}
	cfgResp, err := hc.Get(coordURL + "/api/v1/auth/config")
	if err != nil {
		return "", fmt.Errorf("fetch coord auth config: %w", err)
	}
	defer cfgResp.Body.Close()
	if cfgResp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("coord auth config returned HTTP %d", cfgResp.StatusCode)
	}
	var authCfg struct {
		Provider        string `json:"provider"`
		AuthorizeSample string `json:"authorizeSample"`
	}
	if err := json.NewDecoder(cfgResp.Body).Decode(&authCfg); err != nil {
		return "", fmt.Errorf("decode coord auth config: %w", err)
	}
	if authCfg.AuthorizeSample == "" {
		return "", fmt.Errorf("coord node does not advertise OAuth2 authorize URL; pass --token or --pairing-token")
	}

	verifier, challenge, err := auth.GeneratePKCE()
	if err != nil {
		return "", err
	}
	stateBuf := make([]byte, 16)
	_, _ = rand.Read(stateBuf)
	state := hex.EncodeToString(stateBuf)

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", callbackPort))
	if err != nil {
		return "", fmt.Errorf("listen pkce callback on 127.0.0.1:%d: %w", callbackPort, err)
	}
	defer ln.Close()

	redirectURI := fmt.Sprintf("http://%s/auth/callback", ln.Addr().String())
	authorizeURL := strings.NewReplacer(
		"{state}", url.QueryEscape(state),
		"{code_challenge}", url.QueryEscape(challenge),
		"{redirect_uri}", url.QueryEscape(redirectURI),
	).Replace(authCfg.AuthorizeSample)

	codeCh := make(chan string, 1)
	errCh := make(chan error, 1)
	srv := &http.Server{
		ReadHeaderTimeout: 10 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/auth/callback" {
				http.NotFound(w, r)
				return
			}
			q := r.URL.Query()
			if q.Get("error") != "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprintf(w, "Authentication error: %s\n", q.Get("error"))
				errCh <- fmt.Errorf("oauth error: %s", q.Get("error"))
				return
			}
			if q.Get("state") != state {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprintln(w, "Invalid OAuth state.")
				errCh <- fmt.Errorf("oauth state mismatch")
				return
			}
			code := q.Get("code")
			if code == "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = fmt.Fprintln(w, "Missing authorization code.")
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = fmt.Fprintln(w, "PrismRover login complete! You can close this browser tab.")
			codeCh <- code
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer func() {
		shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	fmt.Fprintf(out, "\nOpen the following URL in your browser to sign in (%s):\n  %s\n\nWaiting for callback on %s...\n",
		authCfg.Provider, authorizeURL, redirectURI)

	var code string
	select {
	case code = <-codeCh:
	case err := <-errCh:
		return "", err
	case <-ctx.Done():
		return "", fmt.Errorf("login timed out or canceled")
	}

	raw, _ := json.Marshal(map[string]string{
		"code":         code,
		"codeVerifier": verifier,
		"redirectUri":  redirectURI,
	})
	exReq, err := http.NewRequestWithContext(ctx, http.MethodPost, coordURL+"/api/v1/auth/exchange", bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	exReq.Header.Set("Content-Type", "application/json")
	exResp, err := hc.Do(exReq)
	if err != nil {
		return "", fmt.Errorf("exchange authorization code: %w", err)
	}
	defer exResp.Body.Close()
	if exResp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(exResp.Body, 4096))
		return "", fmt.Errorf("exchange code status %d: %s", exResp.StatusCode, strings.TrimSpace(string(body)))
	}
	var exResult auth.TokenExchangeResult
	if err := json.NewDecoder(exResp.Body).Decode(&exResult); err != nil {
		return "", err
	}
	if exResult.AccessToken == "" {
		return "", fmt.Errorf("coord returned empty access token")
	}
	return exResult.AccessToken, nil
}
