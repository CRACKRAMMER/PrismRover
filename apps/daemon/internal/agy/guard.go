// Package agy applies host-side limits to the built-in Antigravity ACP adapter.
// It does not access accounts or emulate the upstream API.
package agy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

type Config struct {
	BinPath string `yaml:"bin_path" json:"-"`
	Task    struct {
		Timeout int `yaml:"timeout_sec" json:"timeout_sec"`
		Turns   int `yaml:"max_turns_per_run" json:"max_turns_per_run"`
	} `yaml:"task" json:"task"`
	Retry struct {
		Attempts int `yaml:"max_attempts" json:"max_attempts"`
	} `yaml:"retry" json:"retry"`
	Rate struct {
		Concurrency int `yaml:"max_concurrency" json:"max_concurrency"`
		Interval    int `yaml:"min_interval_ms" json:"min_interval_ms"`
		Window      int `yaml:"window_sec" json:"window_sec"`
		Limit       int `yaml:"max_requests" json:"max_requests"`
		Cooldown    int `yaml:"cooldown_sec" json:"cooldown_sec"`
	} `yaml:"rate_limit" json:"rate_limit"`
	Safety struct {
		ReadOnly bool     `yaml:"read_only_default" json:"read_only_default"`
		Roots    []string `yaml:"workdir_allowlist" json:"-"`
	} `yaml:"safety" json:"safety"`
}

func Defaults() Config {
	var c Config
	switch runtime.GOOS {
	case "linux":
		c.BinPath = "/usr/bin/agy"
	case "darwin":
		c.BinPath = "/usr/local/bin/agy"
	case "windows":
		c.BinPath = filepath.Join(os.Getenv("ProgramFiles"), "Antigravity", "agy.exe")
	}
	c.Task.Timeout = 300
	c.Task.Turns = 1
	c.Retry.Attempts = 1
	c.Rate.Concurrency = 1
	c.Rate.Interval = 3000
	c.Rate.Window = 600
	c.Rate.Limit = 20
	c.Rate.Cooldown = 300
	c.Safety.ReadOnly = true
	return c
}

func (c Config) Validate() error {
	r := c.Rate
	if c.Task.Timeout < 1 || c.Task.Timeout > 3600 || c.Task.Turns != 1 || c.Retry.Attempts != 1 || r.Concurrency != 1 ||
		r.Interval < 1 || r.Interval > 3600000 || r.Window < 1 || r.Window > 86400 || r.Limit < 1 || r.Limit > 1000 || r.Cooldown < 1 || r.Cooldown > 86400 || !c.Safety.ReadOnly {
		return errors.New("agy blocked: invalid safety, task or rate settings")
	}
	for _, dir := range c.Safety.Roots {
		if !filepath.IsAbs(dir) || filepath.Dir(filepath.Clean(dir)) == filepath.Clean(dir) {
			return errors.New("agy blocked: invalid workspace allowlist")
		}
	}
	return nil
}

// All probes and launches use the same absolute executable. No fallback to
// PATH, no wrapper command and no repository-supplied overrides.
func (c Config) Binary() (string, error) {
	if err := c.Validate(); err != nil {
		return "", err
	}
	name := "agy"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	path := filepath.Clean(c.BinPath)
	if filepath.IsAbs(path) && filepath.Base(path) == name {
		real, err := filepath.EvalSymlinks(path)
		st, statErr := os.Stat(path)
		if err == nil && real == path && statErr == nil && st.Mode().IsRegular() && (runtime.GOOS == "windows" || st.Mode().Perm()&0022 == 0) {
			if p, e := exec.LookPath(path); e == nil && nativeBinary(path) {
				return p, nil
			}
		}
	}
	return "", errors.New("agy blocked: verify agy.bin_path in host configuration")
}

func nativeBinary(path string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	var b [4]byte
	if n, _ := f.Read(b[:]); n != 4 {
		return false
	}
	switch runtime.GOOS {
	case "linux":
		return string(b[:]) == "\x7fELF"
	case "windows":
		return string(b[:2]) == "MZ"
	case "darwin":
		return string(b[:]) == "\xcf\xfa\xed\xfe" || string(b[:]) == "\xca\xfe\xba\xbe" || string(b[:]) == "\xca\xfe\xba\xbf"
	}
	return false
}

// The caller has already resolved the worktree through the host registry.
// Require explicit host approval in addition to registration.
func (c Config) Workspace(cwd string) (string, error) {
	root, err := filepath.EvalSymlinks(cwd)
	if err == nil && filepath.IsAbs(root) && filepath.Dir(root) != root {
		if info, e := os.Stat(root); e != nil || !info.IsDir() {
			return "", errors.New("agy blocked: workspace is not a directory")
		}
		if len(c.Safety.Roots) == 0 {
			return "", errors.New("agy blocked: configure safety.workdir_allowlist on this host")
		}
		for _, base := range c.Safety.Roots {
			dir, e := filepath.EvalSymlinks(base)
			if e != nil || filepath.Dir(dir) == dir {
				continue
			}
			if rel, e := filepath.Rel(dir, root); e == nil && filepath.IsLocal(rel) {
				return root, nil
			}
		}
	}
	return "", errors.New("agy blocked: worktree is outside the host allowlist")
}

// Keep the user's native session intact. Do not pass proxy, auth, model,
// language runtime or project environment overrides to agy.
func Environment() []string {
	var env []string
	for _, k := range []string{"HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TZ", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "SystemRoot", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP", "TMP"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	if runtime.GOOS == "windows" {
		env = append(env, "PATH="+filepath.Join(os.Getenv("SystemRoot"), "System32"))
	} else {
		env = append(env, "PATH=/usr/bin:/bin:/usr/local/bin")
	}
	return env
}

const StateKey = "agy.guard.v1"

type Snapshot struct {
	LastSuccess   int64   `json:"last_success_ms,omitempty"`
	Limits        Config  `json:"limits"`
	AllowlistSize int     `json:"allowlist_size"`
	Starts        []int64 `json:"starts_ms"`
	Quotas        []int64 `json:"quota_ms"`
	Exits         []int   `json:"exit_codes"`
	Streak        int     `json:"consecutive_429"`
	Next          int64   `json:"not_before_ms"`
	Peak          int     `json:"peak_concurrency"`
	Active        int     `json:"in_flight"`
}

// Validate persisted values before they participate in budget arithmetic.
// Older snapshots lack LastSuccess. They still enforce the original budget.
func (s Snapshot) Valid() bool {
	return s.Limits.Validate() == nil && len(s.Starts) <= 1000 && slices.IsSorted(s.Starts) &&
		(len(s.Starts) == 0 || (s.Starts[0] >= 0 && s.Next >= s.Starts[len(s.Starts)-1])) &&
		len(s.Quotas) <= 100 && len(s.Exits) <= 100 && s.LastSuccess >= 0 &&
		s.Streak >= 0 && s.Streak < 1<<31 && s.Next >= 0 && s.AllowlistSize >= 0 &&
		s.Active >= 0 && s.Active <= s.Peak && s.Peak <= 1
}

type Guard struct {
	mu    sync.Mutex
	st    *store.Store
	cfg   Config
	state Snapshot
	fault bool
}

func New(c Config, st *store.Store) *Guard {
	g := &Guard{cfg: c, st: st}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	raw, err := st.GetMeta(ctx, StateKey)
	if err == nil {
		g.fault = json.Unmarshal([]byte(raw), &g.state) != nil || !g.state.Valid()
	} else if !errors.Is(err, store.ErrNotFound) {
		g.fault = true
	}
	g.state.Active = 0
	g.state.Limits = c
	g.state.AllowlistSize = len(c.Safety.Roots)
	return g
}

func (g *Guard) save() {
	if g.st == nil || g.fault {
		return
	}
	raw, err := json.Marshal(g.state)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err != nil || g.st.SetMeta(ctx, StateKey, string(raw)) != nil {
		g.fault = true
	}
}

// One lane per proverd, shared by all agy threads and paired devices. No
// automatic replay. A denied request consumes neither a turn nor a retry.
func (g *Guard) Begin(now time.Time) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := g.cfg.Validate(); err != nil {
		return err
	}
	if g.fault {
		return errors.New("agy blocked: quota snapshot unavailable")
	}
	s := &g.state
	if s.Active >= g.cfg.Rate.Concurrency {
		return errors.New("agy is already processing a task")
	}
	t := now.UnixMilli()
	window := int64(g.cfg.Rate.Window) * 1000
	s.Starts = slices.DeleteFunc(s.Starts, func(v int64) bool { return v <= t-window })
	until := s.Next
	if len(s.Starts) >= g.cfg.Rate.Limit {
		until = max(until, s.Starts[0]+window)
	}
	if t < until {
		return fmt.Errorf("agy cooling down, wait %d seconds", (until-t+999)/1000)
	}
	s.Starts = append(s.Starts, t)
	s.Next = t + int64(g.cfg.Rate.Interval)
	s.Active++
	s.Peak = max(s.Peak, s.Active)
	g.save()
	if g.fault {
		return errors.New("agy blocked: cannot persist quota snapshot")
	}
	return nil
}

func (g *Guard) End(now time.Time, quota, success bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	s := &g.state
	s.Active = 0
	if quota {
		t := now.UnixMilli()
		s.Quotas = append(s.Quotas, t)
		if len(s.Quotas) > 100 {
			s.Quotas = s.Quotas[len(s.Quotas)-100:]
		}
		s.Streak++
		delay := int64(g.cfg.Rate.Interval) << min(5, s.Streak)
		if s.Streak >= 2 {
			delay = max(delay, int64(g.cfg.Rate.Cooldown)*1000)
		}
		s.Next = max(s.Next, t+delay+rand.Int64N(1000))
	} else if success {
		s.LastSuccess = now.UnixMilli()
		s.Streak = 0
	}
	g.save()
}

func (g *Guard) Exit(code int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.state.Exits = append(g.state.Exits, code)
	if len(g.state.Exits) > 100 {
		g.state.Exits = g.state.Exits[len(g.state.Exits)-100:]
	}
	g.save()
}
