package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/daemon"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
	"github.com/spf13/cobra"
)

const defaultRPCTimeout = 15 * time.Second

type clientFlags struct {
	wsURL   string
	token   string
	dataDir string
	jsonOut bool
	timeout time.Duration
}

func bindClientFlags(cmd *cobra.Command, f *clientFlags, persistent bool) {
	fs := cmd.Flags()
	if persistent {
		fs = cmd.PersistentFlags()
	}
	fs.StringVar(&f.wsURL, "url", "", "Daemon WebSocket or HTTP URL (auto-discovered from daemon.json if omitted)")
	fs.StringVar(&f.token, "token", "", "Bearer auth token (auto-discovered from daemon.json or PRISM_ROVER_TOKEN if omitted)")
	fs.StringVar(&f.dataDir, "data-dir", "", "Daemon data directory for runtime discovery (daemon.json)")
	fs.BoolVar(&f.jsonOut, "json", false, "Output machine-readable JSON")
	fs.DurationVar(&f.timeout, "timeout", defaultRPCTimeout, "RPC request timeout")
}

func (f *clientFlags) context(cmd *cobra.Command) (context.Context, context.CancelFunc) {
	base := cmd.Context()
	if base == nil {
		base = context.Background()
	}
	return context.WithTimeout(base, f.effectiveTimeout())
}

func (f *clientFlags) effectiveTimeout() time.Duration {
	if f.timeout <= 0 {
		return defaultRPCTimeout
	}
	return f.timeout
}

type daemonConn struct {
	client   *transport.Client
	endpoint string
	runtime  *daemon.RuntimeInfo
}

func connectDaemon(ctx context.Context, f *clientFlags) (*daemonConn, error) {
	rawURL := strings.TrimSpace(f.wsURL)
	if rawURL == "" {
		rawURL = strings.TrimSpace(os.Getenv("PRISM_ROVER_URL"))
	}
	token := strings.TrimSpace(f.token)
	if token == "" {
		token = strings.TrimSpace(os.Getenv("PRISM_ROVER_TOKEN"))
	}

	var rtInfo *daemon.RuntimeInfo
	if rawURL == "" {
		info, err := daemon.ReadRuntimeInfo(f.dataDir)
		if err != nil {
			return nil, fmt.Errorf("discover running proverd (start one with 'prover up' or specify --url): %w", err)
		}
		rtInfo = info
		if info.LocalWSURL != "" {
			rawURL = info.LocalWSURL
		} else if info.TsnetWSURL != "" {
			rawURL = info.TsnetWSURL
		} else if info.LocalHTTPURL != "" {
			rawURL = info.LocalHTTPURL
		} else if info.TsnetURL != "" {
			rawURL = info.TsnetURL
		} else {
			return nil, fmt.Errorf("runtime discovery file contains no daemon endpoint URL")
		}
		if token == "" && !info.AuthDisabled {
			token = info.AuthToken
		}
	}

	wsURL, queryToken, err := normalizeWSURL(rawURL)
	if err != nil {
		return nil, fmt.Errorf("invalid daemon URL %q: %w", rawURL, err)
	}
	if token == "" && queryToken != "" {
		token = queryToken
	}

	client, err := transport.Dial(ctx, wsURL, transport.DialOptions{
		Token: token,
	})
	if err != nil {
		return nil, fmt.Errorf("connect to %s: %w", wsURL, err)
	}

	return &daemonConn{
		client:   client,
		endpoint: wsURL,
		runtime:  rtInfo,
	}, nil
}

// normalizeWSURL converts HTTP(S), bare host:port, or WS(S) URLs into a canonical
// WebSocket endpoint ending at /ws, extracting any embedded ?token= query parameter.
func normalizeWSURL(raw string) (string, string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "", fmt.Errorf("empty URL")
	}
	if !strings.Contains(raw, "://") {
		raw = "ws://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", "", err
	}
	if u.Host == "" {
		return "", "", fmt.Errorf("missing host in URL")
	}

	switch strings.ToLower(u.Scheme) {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
	default:
		return "", "", fmt.Errorf("unsupported URL scheme %q (expected ws, wss, http, or https)", u.Scheme)
	}

	if u.Path == "" || u.Path == "/" {
		u.Path = "/ws"
	}

	q := u.Query()
	queryToken := strings.TrimSpace(q.Get("token"))
	if queryToken != "" {
		q.Del("token")
		u.RawQuery = q.Encode()
	}
	u.Fragment = ""
	return u.String(), queryToken, nil
}

func printJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	enc.SetEscapeHTML(false)
	return enc.Encode(v)
}

func newTableWriter(w io.Writer) *tabwriter.Writer {
	return tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
}

func dashIfEmpty(s string) string {
	if strings.TrimSpace(s) == "" {
		return "-"
	}
	return s
}

func truncateStr(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	if maxLen <= 1 {
		return string(runes[:maxLen])
	}
	return string(runes[:maxLen-1]) + "…"
}

func formatBytes(b uint64) string {
	const (
		kb = 1024
		mb = 1024 * kb
		gb = 1024 * mb
	)
	switch {
	case b >= gb:
		return fmt.Sprintf("%.1f GiB", float64(b)/float64(gb))
	case b >= mb:
		return fmt.Sprintf("%.1f MiB", float64(b)/float64(mb))
	case b >= kb:
		return fmt.Sprintf("%.1f KiB", float64(b)/float64(kb))
	default:
		return fmt.Sprintf("%d B", b)
	}
}

func formatUptime(sec int64) string {
	if sec < 0 {
		sec = 0
	}
	d := time.Duration(sec) * time.Second
	days := d / (24 * time.Hour)
	d -= days * 24 * time.Hour
	hours := d / time.Hour
	d -= hours * time.Hour
	mins := d / time.Minute
	d -= mins * time.Minute
	secs := d / time.Second

	switch {
	case days > 0:
		return fmt.Sprintf("%dd%dh%dm", days, hours, mins)
	case hours > 0:
		return fmt.Sprintf("%dh%dm%ds", hours, mins, secs)
	case mins > 0:
		return fmt.Sprintf("%dm%ds", mins, secs)
	default:
		return fmt.Sprintf("%ds", secs)
	}
}

func parseEnvPairs(entries []string) (map[string]string, error) {
	if len(entries) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(entries))
	for _, entry := range entries {
		k, v, ok := strings.Cut(entry, "=")
		k = strings.TrimSpace(k)
		if !ok || k == "" {
			return nil, fmt.Errorf("invalid --env value %q (expected KEY=VALUE)", entry)
		}
		out[k] = v
	}
	return out, nil
}
