package agent

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Runtime protocols.
const (
	ProtocolCLI = "cli"
	ProtocolACP = "acp"
	ProtocolAPI = "api"
)

// MCP injection strategies for CLI agents.
const (
	MCPInjectNone     = ""
	MCPInjectClaude   = "claude"   // --mcp-config <file>
	MCPInjectCodex    = "codex"    // -c mcp_servers.<name>.* TOML overrides
	MCPInjectOpenCode = "opencode" // OPENCODE_CONFIG=<file>
	MCPInjectGemini   = "gemini"   // GEMINI_CLI_SYSTEM_SETTINGS_PATH=<file>
	MCPInjectCursor   = "cursor"   // <worktree>/.cursor/mcp.json (only when absent)
)

// Permission hook flavours.
const (
	HookNone   = ""
	HookClaude = "claude" // Claude Code PreToolUse command hook via --settings
)

// ProviderConfig describes how to launch and drive one coding agent.
type ProviderConfig struct {
	Name        string
	DisplayName string
	// Protocol selects the runtime: ProtocolCLI (PTY + hooks + state machine) or ProtocolACP.
	Protocol string
	Command  string
	Args     []string
	Env      map[string]string
	// ModelFlag is prepended to the thread model (e.g. "--model").
	ModelFlag string
	// MCPInjection selects how prover.yaml mcpServers reach the agent.
	MCPInjection string
	// PermissionHook enables a native pre-tool hook calling back into proverd.
	PermissionHook string
	// PolicyArgs are CLI-native permission flags per policy, used when no live
	// permission hook is available for the provider.
	PolicyArgs map[string][]string

	// PTY driving.
	BracketedPaste bool
	SubmitDelay    time.Duration
	SubmitInput    string
	InterruptInput string
	ApproveInput   string
	DenyInput      string

	// Output state machine.
	IdleQuiet        time.Duration
	IdlePatterns     []string
	BusyPatterns     []string
	ApprovalPatterns []string
	ErrorPatterns    []string
}

// DefaultApprovalPatterns detect interactive approval prompts on the last output line(s).
var DefaultApprovalPatterns = []string{
	`(?i)\[y/n\]\s*:?\s*$`,
	`(?i)\(y/n\)\s*:?\s*$`,
	`(?i)\[yes/no\]\s*:?\s*$`,
	`(?i)\(yes/no\)\s*:?\s*$`,
	`(?i)\b(allow|approve)\b[^\n]*\?\s*$`,
	`(?i)\bdo you want to (proceed|allow|run|make this edit|create|apply|execute)\b`,
}

// DefaultErrorPatterns detect fatal agent / environment / quota errors.
var DefaultErrorPatterns = append([]string{
	`(?i)^\s*(fatal|panic):`,
	`(?i)command not found`,
	`(?i)\bAPI Error\b`,
	`(?i)authentication (failed|error)`,
	`(?i)invalid api key`,
}, DefaultQuotaPatterns...)

// DefaultIdlePatterns match a shell-like prompt at the end of the output.
var DefaultIdlePatterns = []string{`[$#%>❯›»]\s*$`}

var tuiBusyPatterns = []string{
	`(?i)esc to (interrupt|cancel)`,
	`(?i)ctrl\+c to (interrupt|cancel)`,
	`(?i)\bthinking…`,
	`(?i)\bworking\s*\(`,
}

// BuiltinProviders returns the built-in provider table for claude, codex,
// opencode, cursor, gemini and a generic ACP agent.
func BuiltinProviders() map[string]ProviderConfig {
	acpCmd, acpArgs := "claude-code-acp", []string(nil)
	if raw := strings.TrimSpace(os.Getenv("PRISM_ROVER_ACP_COMMAND")); raw != "" {
		f := strings.Fields(raw)
		acpCmd, acpArgs = f[0], f[1:]
	}
	tui := func(p ProviderConfig) ProviderConfig {
		p.Protocol = ProtocolCLI
		p.ModelFlag = "--model"
		p.BracketedPaste = true
		p.SubmitDelay = 150 * time.Millisecond
		p.SubmitInput = "\r"
		p.InterruptInput = "\x1b"
		p.ApproveInput = "y\r"
		p.DenyInput = "n\r"
		p.IdleQuiet = 2500 * time.Millisecond
		p.BusyPatterns = tuiBusyPatterns
		p.ApprovalPatterns = DefaultApprovalPatterns
		p.ErrorPatterns = DefaultErrorPatterns
		return p
	}
	claude := tui(ProviderConfig{
		Name: "claude", DisplayName: "Claude Code", Command: "claude",
		MCPInjection: MCPInjectClaude, PermissionHook: HookClaude,
		PolicyArgs: map[string][]string{
			PolicyAutoEdit:   {"--permission-mode", "acceptEdits"},
			PolicyFullAccess: {"--dangerously-skip-permissions"},
		},
	})
	// Claude Code's approval dialog is a selectable menu: Enter accepts the
	// highlighted "Yes", Esc rejects.
	claude.ApproveInput = "\r"
	claude.DenyInput = "\x1b"
	codex := tui(ProviderConfig{
		Name: "codex", DisplayName: "OpenAI Codex", Command: "codex",
		MCPInjection: MCPInjectCodex,
		PolicyArgs: map[string][]string{
			PolicySupervised: {"--ask-for-approval", "untrusted", "--sandbox", "workspace-write"},
			PolicyAutoEdit:   {"--ask-for-approval", "on-request", "--sandbox", "workspace-write"},
			PolicyFullAccess: {"--dangerously-bypass-approvals-and-sandbox"},
		},
	})
	codex.ApproveInput = "y"
	codex.DenyInput = "n"
	opencode := tui(ProviderConfig{
		Name: "opencode", DisplayName: "OpenCode", Command: "opencode",
		MCPInjection: MCPInjectOpenCode,
	})
	cursor := tui(ProviderConfig{
		Name: "cursor", DisplayName: "Cursor Agent", Command: "cursor-agent",
		MCPInjection: MCPInjectCursor,
		PolicyArgs: map[string][]string{
			PolicyFullAccess: {"--force"},
		},
	})
	gemini := tui(ProviderConfig{
		Name: "gemini", DisplayName: "Gemini CLI", Command: "gemini",
		MCPInjection: MCPInjectGemini,
		PolicyArgs: map[string][]string{
			PolicyAutoEdit:   {"--approval-mode", "auto_edit"},
			PolicyFullAccess: {"--yolo"},
		},
	})
	acp := ProviderConfig{
		Name: "acp", DisplayName: "ACP Agent", Protocol: ProtocolACP,
		Command: acpCmd, Args: acpArgs,
	}
	api := ProviderConfig{
		Name: "api", DisplayName: "Direct LLM API", Protocol: ProtocolAPI,
	}
	return map[string]ProviderConfig{
		claude.Name: claude, codex.Name: codex, api.Name: api, acp.Name: acp,
		opencode.Name: opencode, cursor.Name: cursor, gemini.Name: gemini,
	}
}

// mergeProvider overlays non-zero fields of override onto base.
// If override replaces the executable with a different Command, override is used
// directly so incompatible flags (e.g. ModelFlag, MCPInjection, BracketedPaste)
// from the built-in binary are not leaked to the replacement executable.
func mergeProvider(base, o ProviderConfig) ProviderConfig {
	if o.Command != "" && o.Command != base.Command {
		if o.Name == "" {
			o.Name = base.Name
		}
		if o.DisplayName == "" {
			o.DisplayName = base.DisplayName
		}
		return o
	}
	if o.DisplayName != "" {
		base.DisplayName = o.DisplayName
	}
	if o.Protocol != "" {
		base.Protocol = o.Protocol
	}
	if o.Command != "" {
		base.Command = o.Command
		base.Args = o.Args
	} else if o.Args != nil {
		base.Args = o.Args
	}
	if o.Env != nil {
		base.Env = o.Env
	}
	if o.ModelFlag != "" {
		base.ModelFlag = o.ModelFlag
	}
	if o.MCPInjection != "" {
		base.MCPInjection = o.MCPInjection
	}
	if o.PermissionHook != "" {
		base.PermissionHook = o.PermissionHook
	}
	if o.PolicyArgs != nil {
		base.PolicyArgs = o.PolicyArgs
	}
	if o.BracketedPaste {
		base.BracketedPaste = true
	}
	if o.SubmitDelay != 0 {
		base.SubmitDelay = o.SubmitDelay
	}
	if o.SubmitInput != "" {
		base.SubmitInput = o.SubmitInput
	}
	if o.InterruptInput != "" {
		base.InterruptInput = o.InterruptInput
	}
	if o.ApproveInput != "" {
		base.ApproveInput = o.ApproveInput
	}
	if o.DenyInput != "" {
		base.DenyInput = o.DenyInput
	}
	if o.IdleQuiet != 0 {
		base.IdleQuiet = o.IdleQuiet
	}
	if o.IdlePatterns != nil {
		base.IdlePatterns = o.IdlePatterns
	}
	if o.BusyPatterns != nil {
		base.BusyPatterns = o.BusyPatterns
	}
	if o.ApprovalPatterns != nil {
		base.ApprovalPatterns = o.ApprovalPatterns
	}
	if o.ErrorPatterns != nil {
		base.ErrorPatterns = o.ErrorPatterns
	}
	return base
}

func (p ProviderConfig) withDefaults() ProviderConfig {
	if p.Protocol == "" {
		p.Protocol = ProtocolCLI
	}
	if p.SubmitInput == "" {
		p.SubmitInput = "\r"
	}
	if p.InterruptInput == "" {
		p.InterruptInput = "\x03"
	}
	if p.ApproveInput == "" {
		p.ApproveInput = "y\r"
	}
	if p.DenyInput == "" {
		p.DenyInput = "n\r"
	}
	if p.IdleQuiet <= 0 {
		p.IdleQuiet = 1500 * time.Millisecond
	}
	if p.ApprovalPatterns == nil {
		p.ApprovalPatterns = DefaultApprovalPatterns
	}
	if p.ErrorPatterns == nil {
		p.ErrorPatterns = DefaultErrorPatterns
	}
	if p.IdlePatterns == nil && p.BusyPatterns == nil {
		p.IdlePatterns = DefaultIdlePatterns
	}
	return p
}

func compilePatterns(pats []string) []*regexp.Regexp {
	out := make([]*regexp.Regexp, 0, len(pats))
	for _, p := range pats {
		if re, err := regexp.Compile(p); err == nil {
			out = append(out, re)
		}
	}
	return out
}

// ----------------------------------------------------------------------------
// MCP server injection
// ----------------------------------------------------------------------------

func enabledMCPServers(in map[string]protocol.MCPServerConfig) map[string]protocol.MCPServerConfig {
	out := make(map[string]protocol.MCPServerConfig, len(in))
	for name, s := range in {
		if s.Enabled != nil && !*s.Enabled {
			continue
		}
		if s.Command == "" && s.URL == "" {
			continue
		}
		out[name] = s
	}
	return out
}

func sortedNames(m map[string]protocol.MCPServerConfig) []string {
	names := make([]string, 0, len(m))
	for n := range m {
		names = append(names, n)
	}
	sort.Strings(names)
	return names
}

// mcpLaunch holds the args/env/files produced by MCP injection.
type mcpLaunch struct {
	Args         []string
	Env          map[string]string
	CreatedFiles []string
	CreatedDirs  []string
}

func writePrivateJSON(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o600)
}

func standardMCPEntry(s protocol.MCPServerConfig, urlKey string) map[string]any {
	if s.URL != "" && s.Command == "" {
		entry := map[string]any{urlKey: s.URL}
		if urlKey == "url" {
			entry["type"] = "http"
		}
		return entry
	}
	entry := map[string]any{"command": s.Command}
	if len(s.Args) > 0 {
		entry["args"] = s.Args
	}
	if len(s.Env) > 0 {
		entry["env"] = s.Env
	}
	return entry
}

// injectMCP materialises prover.yaml mcpServers for a CLI provider.
func injectMCP(mode string, servers map[string]protocol.MCPServerConfig, runtimeDir, cwd string) (mcpLaunch, error) {
	var out mcpLaunch
	servers = enabledMCPServers(servers)
	if len(servers) == 0 || mode == MCPInjectNone {
		return out, nil
	}
	names := sortedNames(servers)
	switch mode {
	case MCPInjectClaude:
		cfg := map[string]any{}
		for _, n := range names {
			cfg[n] = standardMCPEntry(servers[n], "url")
		}
		path := filepath.Join(runtimeDir, "claude-mcp.json")
		if err := writePrivateJSON(path, map[string]any{"mcpServers": cfg}); err != nil {
			return out, fmt.Errorf("write claude mcp config: %w", err)
		}
		out.Args = []string{"--mcp-config", path}
		out.CreatedFiles = append(out.CreatedFiles, path)
	case MCPInjectCodex:
		for _, n := range names {
			s := servers[n]
			key := "mcp_servers." + tomlKey(n)
			if s.URL != "" && s.Command == "" {
				out.Args = append(out.Args, "-c", key+".url="+tomlString(s.URL))
				continue
			}
			out.Args = append(out.Args, "-c", key+".command="+tomlString(s.Command))
			if len(s.Args) > 0 {
				parts := make([]string, len(s.Args))
				for i, a := range s.Args {
					parts[i] = tomlString(a)
				}
				out.Args = append(out.Args, "-c", key+".args=["+strings.Join(parts, ", ")+"]")
			}
			if len(s.Env) > 0 {
				keys := make([]string, 0, len(s.Env))
				for k := range s.Env {
					keys = append(keys, k)
				}
				sort.Strings(keys)
				parts := make([]string, len(keys))
				for i, k := range keys {
					parts[i] = tomlKey(k) + " = " + tomlString(s.Env[k])
				}
				out.Args = append(out.Args, "-c", key+".env={ "+strings.Join(parts, ", ")+" }")
			}
		}
	case MCPInjectOpenCode:
		mcp := map[string]any{}
		for _, n := range names {
			s := servers[n]
			if s.URL != "" && s.Command == "" {
				mcp[n] = map[string]any{"type": "remote", "url": s.URL, "enabled": true}
				continue
			}
			entry := map[string]any{
				"type":    "local",
				"command": append([]string{s.Command}, s.Args...),
				"enabled": true,
			}
			if len(s.Env) > 0 {
				entry["environment"] = s.Env
			}
			mcp[n] = entry
		}
		path := filepath.Join(runtimeDir, "opencode.json")
		if err := writePrivateJSON(path, map[string]any{"$schema": "https://opencode.ai/config.json", "mcp": mcp}); err != nil {
			return out, fmt.Errorf("write opencode config: %w", err)
		}
		out.Env = map[string]string{"OPENCODE_CONFIG": path}
		out.CreatedFiles = append(out.CreatedFiles, path)
	case MCPInjectGemini:
		cfg := map[string]any{}
		for _, n := range names {
			cfg[n] = standardMCPEntry(servers[n], "httpUrl")
		}
		path := filepath.Join(runtimeDir, "gemini-settings.json")
		if err := writePrivateJSON(path, map[string]any{"mcpServers": cfg}); err != nil {
			return out, fmt.Errorf("write gemini settings: %w", err)
		}
		out.Env = map[string]string{"GEMINI_CLI_SYSTEM_SETTINGS_PATH": path}
		out.CreatedFiles = append(out.CreatedFiles, path)
	case MCPInjectCursor:
		dir := filepath.Join(cwd, ".cursor")
		path := filepath.Join(dir, "mcp.json")
		if _, err := os.Stat(path); err == nil {
			// Respect the project's own Cursor MCP config.
			return out, nil
		}
		cfg := map[string]any{}
		for _, n := range names {
			cfg[n] = standardMCPEntry(servers[n], "url")
		}
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			out.CreatedDirs = append(out.CreatedDirs, dir)
		}
		if err := writePrivateJSON(path, map[string]any{"mcpServers": cfg}); err != nil {
			return out, fmt.Errorf("write cursor mcp config: %w", err)
		}
		out.CreatedFiles = append(out.CreatedFiles, path)
	default:
		return out, fmt.Errorf("unknown MCP injection mode %q", mode)
	}
	return out, nil
}

var tomlBareKeyRE = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func tomlKey(k string) string {
	if tomlBareKeyRE.MatchString(k) {
		return k
	}
	return tomlString(k)
}

// tomlString renders s as a TOML basic string.
func tomlString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 || r == 0x7f {
				fmt.Fprintf(&b, `\u%04X`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// acpMCPServers converts prover.yaml mcpServers into ACP session/new mcpServers.
func acpMCPServers(in map[string]protocol.MCPServerConfig) []map[string]any {
	servers := enabledMCPServers(in)
	out := make([]map[string]any, 0, len(servers))
	for _, n := range sortedNames(servers) {
		s := servers[n]
		if s.URL != "" && s.Command == "" {
			out = append(out, map[string]any{"type": "http", "name": n, "url": s.URL, "headers": []any{}})
			continue
		}
		env := make([]map[string]string, 0, len(s.Env))
		keys := make([]string, 0, len(s.Env))
		for k := range s.Env {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			env = append(env, map[string]string{"name": k, "value": s.Env[k]})
		}
		args := s.Args
		if args == nil {
			args = []string{}
		}
		out = append(out, map[string]any{"name": n, "command": s.Command, "args": args, "env": env})
	}
	return out
}

// claudeHookSettings builds the Claude Code --settings JSON wiring a PreToolUse
// hook that POSTs the hook payload to proverd and blocks until resolved.
func claudeHookSettings(hookURL, threadID, token string) map[string]any {
	url := hookURL
	sep := "?"
	if strings.Contains(url, "?") {
		sep = "&"
	}
	url += sep + "threadId=" + threadID + "&token=" + token
	cmd := `curl -sS --max-time 86400 -X POST -H "Content-Type: application/json" --data-binary @- "` + url + `"`
	return map[string]any{
		"hooks": map[string]any{
			"PreToolUse": []any{
				map[string]any{
					"matcher": "*",
					"hooks": []any{
						map[string]any{"type": "command", "command": cmd, "timeout": 86400},
					},
				},
			},
		},
	}
}
