package agent

import (
	"context"
	"encoding/json"

	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func roleOf(th protocol.Thread) string { return firstNonEmpty(th.RoleID, th.Provider) }
func normalizeRole(provider, role string) (string, string) {
	if platform.Current.DefaultRole != "" {
		if _, ok := platform.Current.Profile(provider); ok {
			return "api", provider
		}
		if role == "" {
			role = platform.Current.DefaultRole
		}
	}
	return provider, role
}

// Arbitrary ACP executables may use native tools outside the host's approval loop.
func needsFullAccess(name string) bool {
	switch name {
	case "api", "codex", "claude_code", "pi":
		return false
	}
	return true
}
func checkRole(p ProviderConfig, role, profile, policy, view string) error {
	if platform.Current.DefaultRole == "" {
		if role != "" {
			return invalidf("this product does not provide roles")
		}
		return nil
	}
	a, ok := platform.Current.Profile(role)
	if !ok || view != "chat" || a.ReadOnly && policy == PolicyTurbo {
		return invalidf("invalid role, view or access mode")
	}
	if p.Protocol != ProtocolAPI && profile != "" {
		return invalidf("select the agent's native model")
	}
	switch {
	case p.Protocol == ProtocolAPI && p.Name == "api":
	case p.Name == "codex" && p.BracketedPaste && len(p.Args) == 0 && p.Protocol == ProtocolCLI:
	case p.Name == "claude_code" && p.MCPInjection == MCPInjectClaude && p.Protocol == ProtocolCLI:
	case p.Name == "pi" && p.Protocol == ProtocolPi:
	case p.Protocol == ProtocolACP && p.Name != "agy" && needsFullAccess(p.Name) && policy == PolicyTurbo && !a.ReadOnly:
	default:
		return invalidf("agent cannot enforce role permissions or does not support business tools")
	}
	return nil
}

func roleDefinitions(st *sandboxTools) []map[string]any {
	if _, _, ok := st.profile(); !ok {
		return nil
	}
	defs := []map[string]any{}
	for _, s := range st.specs() {
		defs = append(defs, map[string]any{"name": s.Name, "description": s.Description, "inputSchema": s.Parameters})
	}
	return defs
}

// All native transports use the same validators, approvals and resource links as API turns.
func runRoleTool(ctx context.Context, host runtimeHost, cwd, name string, args json.RawMessage) apiToolOutcome {
	st, err := newSandboxTools(cwd, host)
	if err != nil || ctx.Err() != nil || len(args) > 1<<20 || !st.available(name) {
		return apiToolOutcome{Output: "tool unavailable"}
	}
	if _, _, ok := st.profile(); !ok {
		return apiToolOutcome{Output: "role unavailable"}
	}
	id := newID("tool")
	host.EmitEvent("tool_call", map[string]any{"callId": id, "toolName": name, "source": SourceMCP, "summary": name})
	out := st.Execute(ctx, apiToolCall{ID: id, Name: name, Arguments: args})
	host.EmitEvent("tool_result", map[string]any{"callId": id, "toolName": name, "source": SourceMCP, "ok": out.OK, "filePath": out.FilePath, "durationMs": out.Duration.Milliseconds()})
	return out
}
