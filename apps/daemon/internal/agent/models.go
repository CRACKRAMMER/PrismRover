package agent

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// ModelOption deliberately excludes credentials, executable paths and endpoint URLs.
type ModelOption struct {
	ID               string    `json:"id"`
	ReasoningEfforts *[]string `json:"reasoningEfforts,omitempty"`
	ProfileID        string    `json:"profileId,omitempty"`
	ProfileName      string    `json:"profileName,omitempty"`
}

func validModel(id string) bool {
	return len(id) > 0 && len(id) <= 256 && !strings.HasPrefix(id, "-") && !strings.ContainsAny(id, " \t\r\n\x00")
}

type catalogOutput []byte

func (b *catalogOutput) Write(p []byte) (int, error) {
	if len(*b)+len(p) > 512*1024 {
		return 0, io.ErrShortBuffer
	}
	*b = append(*b, p...)
	return len(p), nil
}

func codexModels() ([]string, map[string][]string) {
	dir := os.Getenv("CODEX_HOME")
	if dir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, nil
		}
		dir = filepath.Join(home, ".codex")
	}
	if !filepath.IsAbs(dir) {
		return nil, nil
	}
	f, err := os.Open(filepath.Join(dir, "models_cache.json"))
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	var cache struct {
		Models []struct {
			Slug, Visibility string
			Levels           []struct{ Effort string } `json:"supported_reasoning_levels"`
		}
	}
	if json.NewDecoder(io.LimitReader(f, 8<<20)).Decode(&cache) != nil {
		return nil, nil
	}
	var ids []string
	byModel := map[string][]string{}
	known := []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"}
	for _, m := range cache.Models {
		if m.Visibility == "list" {
			ids = append(ids, m.Slug)
			if m.Levels != nil {
				levels := []string{}
				for _, l := range m.Levels {
					if slices.Contains(known, l.Effort) && !slices.Contains(levels, l.Effort) {
						levels = append(levels, l.Effort)
					}
				}
				byModel[m.Slug] = levels
			}
		}
	}
	return ids, byModel
}

var cliModelID = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_+./:@~-]*$`)

func parseCatalog(provider, output string) []string {
	var ids []string
	for _, line := range strings.Split(output, "\n") {
		fields := strings.Fields(line)
		switch provider {
		case "pi":
			if len(fields) == 6 && fields[0] != "provider" && (fields[4] == "yes" || fields[4] == "no") {
				ids = append(ids, fields[0]+"/"+fields[1])
			}
		case "opencode":
			if len(fields) == 1 && strings.Contains(fields[0], "/") {
				ids = append(ids, fields[0])
			}

		}
	}
	return ids
}

func (m *Manager) ListModels(ctx context.Context, provider, threadID string) ([]ModelOption, error) {
	m.mu.Lock()
	cfg, ok := m.providers[provider]
	custom, isCustom := m.custom[provider]
	m.mu.Unlock()
	if !ok {
		return nil, invalidf("unknown provider %q", provider)
	}
	options := []ModelOption{}
	var ids []string
	var byModel map[string][]string
	// An active ACP session can provide a more precise, workspace-specific catalog.
	if threadID != "" && cfg.Protocol == ProtocolACP {
		if ts, err := m.state(threadID); err == nil {
			ts.mu.Lock()
			rt, _ := ts.runtime.(*acpRuntime)
			match := ts.thread.Provider == provider
			ts.mu.Unlock()
			if match && rt != nil {
				rt.mu.Lock()
				for _, id := range rt.sessionModels {
					if validModel(id) {
						ids = append(ids, id)
					}
				}
				rt.mu.Unlock()
			}
		}
	}
	switch {
	case len(ids) > 0:
		ids = append(ids, custom.Models...)
	case isCustom:
		ids = custom.Models
	case cfg.Protocol == ProtocolAPI:
		for _, p := range m.ListProfiles() {
			option := ModelOption{ID: p.Model, ProfileID: p.ID, ProfileName: p.Name}
			if levels := apiEfforts(p.Protocol); levels != nil {
				option.ReasoningEfforts = &levels
			}
			options = append(options, option)
		}
	case provider == "codex":
		ids, byModel = codexModels()
	case provider == "claude_code":
		ids = []string{"sonnet", "opus", "haiku"}
	default:
		args := map[string][]string{"opencode": {"models", "--standalone"}, "pi": {"--list-models"}}[provider]
		// Only invoke known built-in list commands, never a custom launcher or a worktree script.
		if args == nil || cfg.Command != BuiltinProviders()[provider].Command {
			return options, nil
		}
		path, err := resolveCommand(cfg.Command)
		if err != nil {
			return nil, invalidf("agent not installed")
		}
		ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, path, args...)
		cmd.Dir = m.runtimeDir
		cmd.Env = append(os.Environ(), "NO_COLOR=1")
		cmd.WaitDelay = 250 * time.Millisecond
		var output catalogOutput
		cmd.Stdout = &output
		if cmd.Run() != nil {
			return nil, invalidf("model discovery failed")
		}
		ids = parseCatalog(provider, string(output))
		if provider == "pi" {
			byModel = map[string][]string{}
			for _, line := range strings.Split(string(output), "\n") {
				fields := strings.Fields(line)
				if len(fields) == 6 && fields[4] == "no" {
					byModel[fields[0]+"/"+fields[1]] = []string{}
				}
			}
		}
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if validModel(id) && (isCustom || cliModelID.MatchString(id)) && !seen[id] {
			option := ModelOption{ID: id}
			if levels, ok := byModel[id]; ok && providerEfforts(cfg) != nil {
				option.ReasoningEfforts = &levels
			}
			options = append(options, option)
			seen[id] = true
			if len(options) >= 2048 {
				break
			}
		}
	}
	return options, nil
}
