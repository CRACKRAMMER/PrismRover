package agent

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
)

const agentsKey = "agent.custom.v1"

var agentID = regexp.MustCompile("^[a-z][a-z0-9_-]{0,47}$")
var modelOption = regexp.MustCompile("^--?[a-zA-Z][a-zA-Z0-9_-]*$")
var versionPattern = regexp.MustCompile("[0-9]+[.][0-9]+([.][0-9]+)?([-+][a-zA-Z0-9.-]+)?")

// CustomProvider is owner-managed and never sourced from an untrusted worktree.
// Arguments are a vector, not a shell command. Authentication stays in the host environment.
type CustomProvider struct {
	ID        string   `json:"id"`
	Label     string   `json:"label"`
	Protocol  string   `json:"protocol"`
	Command   string   `json:"command"`
	Args      []string `json:"args"`
	Models    []string `json:"models,omitempty"`
	ModelFlag string   `json:"modelFlag,omitempty"`
}

type AgentInfo struct {
	RoleAccess       string          `json:"roleAccess,omitempty"`
	BlockedReason    string          `json:"blockedReason,omitempty"`
	AllowedWorktrees []string        `json:"allowedWorktrees,omitempty"`
	ID               string          `json:"id"`
	Label            string          `json:"label"`
	Protocol         string          `json:"protocol"`
	Available        bool            `json:"available"`
	Version          string          `json:"version,omitempty"`
	Custom           bool            `json:"custom"`
	ReasoningEfforts []string        `json:"reasoningEfforts,omitempty"`
	ReadOnly         bool            `json:"readOnly,omitempty"`
	SupportsModel    bool            `json:"supportsModel"`
	SupportsPolicy   bool            `json:"supportsPolicy"`
	SupportsMCP      bool            `json:"supportsMcp"`
	Path             string          `json:"path,omitempty"`
	Config           *CustomProvider `json:"config,omitempty"`
}

func (p CustomProvider) config() (ProviderConfig, error) {
	// Keep the retired provider ID reserved. Old threads must never start
	// a different executable if a custom provider reuses the ID.
	if p.ID == "gemini" || !agentID.MatchString(p.ID) || len(p.Label) > 100 || strings.TrimSpace(p.Label) == "" || strings.ContainsAny(p.Label, "\x00\r\n") {
		return ProviderConfig{}, invalidf("invalid agent ID or name")
	}
	if p.Protocol != ProtocolACP && p.Protocol != ProtocolCLI && p.Protocol != ProtocolPi {
		return ProviderConfig{}, invalidf("expected acp, cli or pi-rpc")
	}
	if p.Command == "" || len(p.Command) > 4096 || strings.ContainsAny(p.Command, "\x00\r\n") || (!filepath.IsAbs(p.Command) && (strings.ContainsAny(p.Command, "/\\: \t") || p.Command == "." || p.Command == "..")) {
		return ProviderConfig{}, invalidf("use an executable name or absolute path without inline arguments")
	}
	if len(p.Args) > 64 || p.ModelFlag != "" && !modelOption.MatchString(p.ModelFlag) {
		return ProviderConfig{}, invalidf("invalid arguments or model flag")
	}
	if len(p.Models) > 256 || (len(p.Models) > 0 && p.ModelFlag == "" && p.Protocol != ProtocolACP) {
		return ProviderConfig{}, invalidf("provide a model flag for up to 256 models")
	}
	for _, id := range p.Models {
		if !validModel(id) {
			return ProviderConfig{}, invalidf("invalid model ID")
		}
	}
	for _, a := range p.Args {
		if len(a) > 4096 || strings.ContainsRune(a, 0) {
			return ProviderConfig{}, invalidf("invalid argument")
		}
	}
	return ProviderConfig{Name: p.ID, DisplayName: p.Label, Command: p.Command, Args: p.Args, Protocol: p.Protocol, ModelFlag: p.ModelFlag}, nil
}

func (m *Manager) restoreProviders(ctx context.Context) error {
	raw, err := m.opts.Store.GetMeta(ctx, agentsKey)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	if err = json.Unmarshal([]byte(raw), &m.custom); err != nil {
		return err
	}
	for id, p := range m.custom {
		cfg, err := p.config()
		if err != nil {
			return err
		}
		if _, exists := m.providers[id]; exists || id != p.ID {
			return invalidf("reserved agent ID: %s", id)
		}
		m.providers[id] = cfg
	}
	return nil
}

func (m *Manager) SaveProvider(ctx context.Context, p CustomProvider) error {
	p.Models = append([]string(nil), p.Models...)
	p.Args = append([]string{}, p.Args...)
	cfg, err := p.config()
	if err != nil {
		return err
	}
	return m.changeProvider(ctx, p, &cfg)
}

func (m *Manager) DeleteProvider(ctx context.Context, id string) error {
	return m.changeProvider(ctx, CustomProvider{ID: id}, nil)
}

func (m *Manager) changeProvider(ctx context.Context, p CustomProvider, cfg *ProviderConfig) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrClosed
	}
	_, custom := m.custom[p.ID]
	if _, exists := m.providers[p.ID]; !custom && (exists || cfg == nil) {
		return invalidf("not a custom agent: %s", p.ID)
	}
	next := maps.Clone(m.custom)
	if cfg == nil {
		delete(next, p.ID)
	} else {
		next[p.ID] = p
	}
	raw, err := json.Marshal(next)
	if err != nil {
		return err
	}
	if len(next) > 64 || len(raw) > 128*1024 {
		return invalidf("custom agent limit exceeded")
	}
	if err = m.opts.Store.SetMeta(ctx, agentsKey, string(raw)); err != nil {
		return err
	}
	m.custom = next
	if cfg == nil {
		delete(m.providers, p.ID)
	} else {
		m.providers[p.ID] = *cfg
	}
	m.opts.Bus.PublishEphemeral("agent.providersChanged", map[string]bool{"changed": true})
	return nil
}

// GUI processes may not inherit the user's interactive PATH. Never search the worktree.
func resolveCommand(command string) (string, error) {
	path, err := exec.LookPath(command)
	if err == nil && filepath.IsAbs(path) {
		return path, nil
	}
	if filepath.IsAbs(command) {
		return "", err
	}
	if home, e := os.UserHomeDir(); e == nil && filepath.IsAbs(home) {
		for _, dir := range []string{".local/bin", ".opencode/bin", ".bun/bin", ".npm-global/bin", ".volta/bin", ".cargo/bin", "AppData/Roaming/npm", "bin"} {
			if p, e := exec.LookPath(filepath.Join(home, dir, command)); e == nil {
				return p, nil
			}
		}
	}
	for _, dir := range []string{"/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"} {
		if filepath.IsAbs(dir) {
			if p, e := exec.LookPath(filepath.Join(dir, command)); e == nil {
				return p, nil
			}
		}
	}
	return "", exec.ErrNotFound
}

type versionEntry struct {
	mod   time.Time
	value string
	until time.Time
}
type versionOutput []byte

func (b *versionOutput) Write(p []byte) (int, error) {
	n := len(p)
	if left := 4096 - len(*b); left > 0 {
		*b = append(*b, p[:min(left, n)]...)
	}
	return n, nil
}
func (m *Manager) agentPath(p ProviderConfig) (string, error) {
	if p.Name == "agy" {
		return m.opts.Agy.Binary()
	}
	return resolveCommand(p.Command)
}
func (m *Manager) binaryVersion(ctx context.Context, path string, restricted bool) string {
	st, err := os.Stat(path)
	if err != nil {
		return ""
	}
	if v, ok := m.versions.Load(path); ok {
		cached := v.(versionEntry)
		if cached.mod.Equal(st.ModTime()) && time.Now().Before(cached.until) {
			return cached.value
		}
	}
	ctx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "--version")
	if restricted {
		cmd.Env = agy.Environment()
	}
	cmd.Dir = m.runtimeDir
	cmd.WaitDelay = 200 * time.Millisecond
	var out versionOutput
	cmd.Stdout = &out
	version := ""
	if cmd.Run() == nil {
		version = versionPattern.FindString(string(out))
	}
	m.versions.Store(path, versionEntry{st.ModTime(), version, time.Now().Add(5 * time.Minute)})
	return version
}

// Discover returns the executing host's capabilities. Never run user-defined
// executables just to render the picker or expose arguments to paired devices.
func (m *Manager) Discover(ctx context.Context, owner bool) []AgentInfo {
	return m.discover(ctx, owner, true)
}

func (m *Manager) discover(ctx context.Context, owner, versions bool) []AgentInfo {
	m.mu.Lock()
	providers, custom := maps.Clone(m.providers), maps.Clone(m.custom)
	m.mu.Unlock()
	builtin := BuiltinProviders()
	result := make([]AgentInfo, 0, len(providers))
	for id, c := range providers {
		if _, ok := platform.Current.Profile(id); !ok && !platform.Current.Features.CodingAgents {
			continue
		}
		p, isCustom := custom[id]
		info := AgentInfo{ID: id, Label: c.DisplayName, Protocol: c.Protocol, Custom: isCustom,
			ReasoningEfforts: providerEfforts(c),
			SupportsModel:    c.ModelFlag != "" || c.Protocol == ProtocolACP || c.Protocol == ProtocolAPI,
			SupportsPolicy:   c.Protocol == ProtocolACP || c.Protocol == ProtocolAPI || len(c.PolicyArgs) > 0 || c.PermissionHook != "",
			SupportsMCP:      c.Protocol == ProtocolACP || c.MCPInjection != ""}
		if c.Protocol == ProtocolAPI {
			_, info.Available = m.profiles.defaultProfileForAPI()
			if platform.Current.DefaultRole == "" && platform.Current.Features.CodingAgents {
				for _, k := range []string{"PRISM_ROVER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"} {
					if os.Getenv(k) != "" || c.Env[k] != "" {
						info.Available = true
					}
				}
			}
		} else {
			info.Path, _ = m.agentPath(c)
			info.Available = info.Path != ""
			if id == "agy" {
				info.SupportsMCP = false
				info.SupportsPolicy = false
				info.ReadOnly = true
				switch {
				case m.opts.Agy.Validate() != nil:
					info.BlockedReason = "configuration"
				case info.Path == "":
					if _, err := os.Stat(m.opts.Agy.BinPath); !os.IsNotExist(err) {
						info.BlockedReason = "configuration"
					}
				case len(m.opts.Agy.Safety.Roots) == 0:
					info.BlockedReason = "allowlist"
				default:
					// Export registered IDs only. Never disclose configured roots.
					trees, err := m.opts.Store.ListWorktrees(ctx, "")
					if err == nil {
						for _, tree := range trees {
							if _, err := m.agyWorkspace(tree.ID, tree); err == nil {
								info.AllowedWorktrees = append(info.AllowedWorktrees, tree.ID)
							}
						}
					}
					if len(info.AllowedWorktrees) == 0 {
						info.BlockedReason = "worktree"
					}
				}
				info.Available = info.Available && info.BlockedReason == ""
			}
		}
		if platform.Current.DefaultRole != "" {
			info.RoleAccess = "unsupported"
			if checkRole(c, platform.Current.DefaultRole, "", PolicyAuto, "chat") == nil {
				info.RoleAccess = "isolated"
				info.SupportsPolicy = true
			} else if checkRole(c, platform.Current.DefaultRole, "", PolicyTurbo, "chat") == nil {
				info.RoleAccess = "full"
			}
			info.SupportsMCP = info.RoleAccess != "unsupported"
		}
		if owner && isCustom {
			p.Args = append([]string{}, p.Args...)
			info.Config = &p
		}
		result = append(result, info)
	}
	var wg sync.WaitGroup
	for i := range result {
		a := &result[i]
		if b, ok := builtin[a.ID]; ok && versions && a.Path != "" && (a.ID == "agy" || b.Command == providers[a.ID].Command) {
			wg.Add(1)
			go func() { defer wg.Done(); a.Version = m.binaryVersion(ctx, a.Path, a.ID == "agy") }()
		}
	}
	wg.Wait()
	for i := range result {
		if !owner {
			result[i].Path = ""
		}
	}
	sort.Slice(result, func(i, j int) bool {
		a, b := result[i], result[j]
		if a.Available != b.Available {
			return a.Available
		}
		if a.Custom != b.Custom {
			return !a.Custom
		}
		return a.ID < b.ID
	})
	return result
}
