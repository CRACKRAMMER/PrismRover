package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

// Read only typed, bounded state. Never open the credential store or export
// configuration, raw stderr, conversation text, prompts, paths or environment values.
func readAgyState(ctx context.Context, dbPath string) (agy.Snapshot, bool) {
	var state agy.Snapshot
	path, err := filepath.Abs(dbPath)
	if err != nil {
		return state, false
	}
	u := url.URL{Scheme: "file", Path: filepath.ToSlash(path), RawQuery: "mode=ro"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return state, false
	}
	defer db.Close()
	var raw string
	if db.QueryRowContext(ctx, "SELECT value FROM kv_meta WHERE key = ? AND length(value) <= 65536", agy.StateKey).Scan(&raw) != nil || json.Unmarshal([]byte(raw), &state) != nil {
		return state, false
	}
	return state, state.Valid()
}

func newAgyAuditCmd() *cobra.Command {
	return &cobra.Command{
		Use: "audit-agy", Short: "Check the local Antigravity adapter and redacted budget snapshot", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx, cancel := context.WithTimeout(cmd.Context(), 5*time.Second)
			defer cancel()
			cfgDir, err := config.ConfigDir()
			if err != nil {
				return errors.New("host configuration directory unavailable")
			}
			data, err := config.DefaultDataDir()
			if err != nil {
				return errors.New("host data directory unavailable")
			}
			cfg := config.Config{Agy: agy.Defaults(), DataDir: data}
			raw, err := os.ReadFile(filepath.Join(cfgDir, config.GlobalConfigFile))
			if (err != nil && !os.IsNotExist(err)) || yaml.Unmarshal(raw, &cfg) != nil {
				return errors.New("BLOCK: invalid host configuration")
			}
			c := cfg.Agy
			problems := []string{}
			path, err := c.Binary()
			version := ""
			if err != nil {
				problems = append(problems, err.Error())
			} else {
				probe := exec.CommandContext(ctx, path, "--version")
				probe.Env = agy.Environment()
				probe.Dir = filepath.Dir(path)
				probe.WaitDelay = 200 * time.Millisecond
				if out, e := probe.Output(); e == nil {
					version = regexp.MustCompile(`[0-9]+\.[0-9]+\.[0-9]+`).FindString(string(out))
				}
				if version == "" {
					problems = append(problems, "agy --version unavailable")
				}
			}
			fromPath, _ := exec.LookPath("agy")
			found, _ := filepath.EvalSymlinks(fromPath)
			matches := found != "" && found == path
			if fromPath != "" && !matches {
				problems = append(problems, "PATH differs from pinned binary")
			}
			identity, err := user.Current()
			home, homeErr := os.UserHomeDir()
			homeOK := err == nil && homeErr == nil && filepath.IsAbs(home) && filepath.Clean(home) == filepath.Clean(identity.HomeDir)
			if !homeOK {
				problems = append(problems, "HOME does not match current user")
			}
			bus := "not-checked"
			if runtime.GOOS == "linux" && identity != nil {
				expected := "/run/user/" + identity.Uid
				address := os.Getenv("DBUS_SESSION_BUS_ADDRESS")
				if address == "" {
					bus = "missing"
				} else if strings.Split(address, ",")[0] == "unix:path="+expected+"/bus" && os.Getenv("XDG_RUNTIME_DIR") == expected {
					bus = "local"
				} else {
					bus = "unexpected"
				}
				if bus != "local" {
					problems = append(problems, "verify desktop DBus and keyring session")
				}
			}
			if len(c.Safety.Roots) == 0 {
				problems = append(problems, "no explicit local workspace allowlist")
			}
			for _, dir := range c.Safety.Roots {
				if _, e := c.Workspace(dir); e != nil {
					problems = append(problems, "unavailable workspace root")
					break
				}
			}
			report := map[string]any{"defaults": agy.Defaults(), "configured": c, "allowlist_size": len(c.Safety.Roots), "version": version, "path_matches": matches, "home_matches": homeOK, "desktop_bus": bus, "transport": "ACP stdio", "environment": "session allowlist", "status": "REVIEW"}
			snap, ok := readAgyState(ctx, cfg.DBPath())
			if !ok || len(snap.Starts) == 0 {
				report["evidence"] = "缺少运行时证据"
				problems = append(problems, "no recorded agy operations")
			} else {
				report["last_snapshot"] = snap
				want, _ := json.Marshal(c)
				actual, _ := json.Marshal(snap.Limits)
				if string(want) != string(actual) || snap.AllowlistSize != len(c.Safety.Roots) {
					problems = append(problems, "last recorded limits differ from current configuration")
				}
				if snap.Peak > 1 {
					problems = append(problems, "observed concurrency exceeded one")
				}
				if snap.Streak >= 2 && snap.Next > time.Now().UnixMilli() {
					problems = append(problems, "cooldown active")
				}
				gaps := []int64{}
				for i := 1; i < len(snap.Starts); i++ {
					gaps = append(gaps, snap.Starts[i]-snap.Starts[i-1])
				}
				report["start_intervals_ms"] = gaps
				for _, gap := range gaps {
					if gap < int64(c.Rate.Interval) {
						problems = append(problems, "minimum interval violated")
						break
					}
				}
				if snap.LastSuccess == 0 {
					report["completed_prompt"] = "缺少运行时证据"
					problems = append(problems, "no successful agy prompt recorded")
				}
				if len(snap.Exits) == 0 {
					problems = append(problems, "no agy process exit recorded")
					report["exits"] = "缺少运行时证据"
				}
			}
			if len(problems) > 0 {
				report["status"] = "CRITICAL / BLOCK"
				report["findings"] = problems
			}
			if err := printJSON(cmd.OutOrStdout(), report); err != nil {
				return err
			}
			if len(problems) > 0 {
				return &exitError{code: 2}
			}
			return nil
		},
	}
}
