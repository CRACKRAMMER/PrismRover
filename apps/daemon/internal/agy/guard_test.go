package agy

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

func TestBudgetPersistenceAndCooldown(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	cfg := Defaults()
	cfg.Rate.Limit = 3
	cfg.Safety.Roots = []string{t.TempDir()}
	g := New(cfg, st)
	now := time.Unix(2000, 0)
	begin := func(after int, ok bool) {
		t.Helper()
		err := g.Begin(now.Add(time.Duration(after) * time.Second))
		if (err == nil) != ok {
			t.Fatal(after, err)
		}
	}
	begin(0, true)
	begin(5, false)
	g.End(now, false, true)
	begin(1, false)
	begin(3, true)
	g.End(now.Add(3*time.Second), true, false)
	begin(8, false)
	begin(11, true)
	g.End(now.Add(11*time.Second), true, false)
	if g.state.Next < now.Add(311*time.Second).UnixMilli() {
		t.Fatal("missing cooldown")
	}
	g.Exit(7)
	g = New(cfg, st)
	if g.state.Streak != 2 || len(g.state.Exits) != 1 || g.state.Exits[0] != 7 {
		t.Fatal("lost snapshot")
	}
	begin(312, false)
	begin(601, true)
	g.End(now.Add(601*time.Second), false, true)
	raw, err := st.GetMeta(t.Context(), StateKey)
	if err != nil || !json.Valid([]byte(raw)) || strings.Contains(raw, cfg.Safety.Roots[0]) || strings.Contains(raw, "bin_path") {
		t.Fatal("unsafe snapshot")
	}
	if g.state.Streak != 0 || g.state.LastSuccess != now.Add(601*time.Second).UnixMilli() {
		t.Fatal("breaker did not reset")
	}
}

func TestLaunchBoundary(t *testing.T) {
	cfg := Defaults()
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	cfg.Rate.Concurrency = 2
	if cfg.Validate() == nil {
		t.Fatal("parallel account use")
	}
	cfg = Defaults()
	cfg.BinPath = "agy"
	if _, err := cfg.Binary(); err == nil {
		t.Fatal("relative executable accepted")
	}
	for _, key := range []string{"AGY_TOKEN", "HTTP_PROXY", "ALL_PROXY", "GOOGLE_APPLICATION_CREDENTIALS", "OPENAI_API_KEY", "LD_PRELOAD", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY"} {
		t.Setenv(key, "sensitive-example")
	}
	if strings.Contains(strings.Join(Environment(), "\n"), "sensitive-example") {
		t.Fatal("inherited credentials or proxy")
	}
	root, outside := t.TempDir(), t.TempDir()
	cfg.Safety.Roots = []string{root}
	if _, err := cfg.Workspace(root); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.Workspace(file); err == nil {
		t.Fatal("regular file accepted as a worktree")
	}
	if _, err := cfg.Workspace(outside); err == nil {
		t.Fatal("accepted outside directory")
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(root, "linked")
		if err := os.Symlink(outside, link); err != nil {
			t.Fatal(err)
		}
		if _, err := cfg.Workspace(link); err == nil {
			t.Fatal("accepted outside link")
		}
	}
}

func TestNoImplicitWorkspaceGrant(t *testing.T) {
	var cfg Config
	if _, err := cfg.Workspace(t.TempDir()); err == nil {
		t.Fatal("unconfigured root was accepted")
	}
}

func TestCorruptBudgetFailsClosed(t *testing.T) {
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	for _, snap := range []Snapshot{{Limits: Defaults(), Streak: -3}, {Limits: Defaults(), Starts: []int64{40, 30}, Next: 50}, {Limits: Defaults(), Active: 3}, {}} {
		raw, _ := json.Marshal(snap)
		if err = st.SetMeta(t.Context(), StateKey, string(raw)); err != nil {
			t.Fatal(err)
		}
		if err = New(Defaults(), st).Begin(time.Now()); err == nil {
			t.Fatal("accepted corrupt budget")
		}
	}
}
