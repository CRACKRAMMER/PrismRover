package agent

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// DiscoverCommands scans built-in slash commands, installed Skills (SKILL.md),
// custom prompt/command markdown files, and configured MCP servers for the given
// provider and worktree.
func DiscoverCommands(worktreePath, provider string, proverMCP map[string]protocol.MCPServerConfig) []protocol.AgentCommandItem {
	home, _ := os.UserHomeDir()
	return discoverCommandsWithHome(home, worktreePath, provider, proverMCP)
}

func discoverCommandsWithHome(homeDir, worktreePath, provider string, proverMCP map[string]protocol.MCPServerConfig) []protocol.AgentCommandItem {
	provider = strings.TrimSpace(provider)
	if provider == "" {
		provider = "claude_code"
	}

	seen := make(map[string]bool)
	var out []protocol.AgentCommandItem
	add := func(item protocol.AgentCommandItem) {
		if item.Name == "" {
			return
		}
		if !strings.HasPrefix(item.Name, "/") {
			item.Name = "/" + item.Name
		}
		key := strings.ToLower(item.Name) + "|" + item.Category
		if seen[key] {
			return
		}
		seen[key] = true
		item.Provider = provider
		out = append(out, item)
	}

	// 1. Provider built-in slash commands.
	for _, b := range builtinSlashCommands(provider) {
		add(b)
	}

	// 2. Installed skills (SKILL.md) and custom markdown commands.
	switch provider {
	case "claude_code":
		if worktreePath != "" {
			scanSkillsDir(filepath.Join(worktreePath, ".claude", "skills"), add)
			scanMarkdownCommandsDir(filepath.Join(worktreePath, ".claude", "commands"), add)
			scanSkillsDir(filepath.Join(worktreePath, ".agents", "skills"), add)
		}
		if homeDir != "" {
			scanSkillsDir(filepath.Join(homeDir, ".claude", "skills"), add)
			scanMarkdownCommandsDir(filepath.Join(homeDir, ".claude", "commands"), add)
			scanClaudeMCPConfig(filepath.Join(homeDir, ".claude.json"), add)
			scanClaudeMCPConfig(filepath.Join(homeDir, ".claude", "settings.json"), add)
		}
		if worktreePath != "" {
			scanClaudeMCPConfig(filepath.Join(worktreePath, ".mcp.json"), add)
		}
	case "codex":
		if worktreePath != "" {
			scanSkillsDir(filepath.Join(worktreePath, ".agents", "skills"), add)
			scanSkillsDir(filepath.Join(worktreePath, ".codex", "skills"), add)
			scanMarkdownCommandsDir(filepath.Join(worktreePath, ".codex", "prompts"), add)
		}
		if homeDir != "" {
			scanSkillsDir(filepath.Join(homeDir, ".codex", "skills"), add)
			scanSkillsDir(filepath.Join(homeDir, ".agents", "skills"), add)
			scanMarkdownCommandsDir(filepath.Join(homeDir, ".codex", "prompts"), add)
			scanCodexMCPConfig(filepath.Join(homeDir, ".codex", "config.toml"), add)
		}
	case "opencode", "pi", "agy":
		dirs := map[string]string{"opencode": ".opencode", "pi": ".pi", "agy": ".agents"}
		for _, root := range []string{homeDir, worktreePath} {
			if root == "" {
				continue
			}
			dir := filepath.Join(root, dirs[provider])
			if root == homeDir && provider == "opencode" {
				dir = filepath.Join(root, ".config", "opencode")
			}
			if root == homeDir && provider == "pi" {
				dir = filepath.Join(dir, "agent")
			}
			scanSkillsDir(filepath.Join(root, ".agents", "skills"), add)
			scanSkillsDir(filepath.Join(dir, "skills"), add)
			if provider == "opencode" {
				scanMarkdownCommandsDir(filepath.Join(dir, "commands"), add)
			}
			if provider == "pi" {
				scanMarkdownCommandsDir(filepath.Join(dir, "prompts"), add)
			}
		}
	default: // api / other
		if worktreePath != "" {
			scanSkillsDir(filepath.Join(worktreePath, ".agents", "skills"), add)
			scanSkillsDir(filepath.Join(worktreePath, ".claude", "skills"), add)
			scanSkillsDir(filepath.Join(worktreePath, ".codex", "skills"), add)
		}
		if homeDir != "" {
			scanSkillsDir(filepath.Join(homeDir, ".agents", "skills"), add)
		}
	}

	// 3. Project prover.yaml mcpServers.
	for _, name := range sortedNames(enabledMCPServers(proverMCP)) {
		s := proverMCP[name]
		desc := "MCP server"
		if s.URL != "" {
			desc = "MCP HTTP"
		} else if s.Command != "" {
			desc = "MCP stdio"
		}
		add(protocol.AgentCommandItem{
			Name:        "/mcp:" + name,
			Category:    "mcp",
			Description: desc,
			ServerName:  name,
		})
	}

	categoryRank := map[string]int{
		"skill":   0,
		"command": 1,
		"mcp":     2,
		"builtin": 3,
	}
	sort.SliceStable(out, func(i, j int) bool {
		ri, rj := categoryRank[out[i].Category], categoryRank[out[j].Category]
		if ri != rj {
			return ri < rj
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out
}

func builtinSlashCommands(provider string) []protocol.AgentCommandItem {
	switch provider {
	case "claude_code":
		return []protocol.AgentCommandItem{
			{Name: "/compact", Category: "builtin", Description: "Compact conversation context while keeping key summary"},
			{Name: "/clear", Category: "builtin", Description: "Clear conversation history and start fresh"},
			{Name: "/review", Category: "builtin", Description: "Review pending code changes in the current branch"},
			{Name: "/plan", Category: "builtin", Description: "Enter read-only architecture and planning mode"},
			{Name: "/model", Category: "builtin", Description: "Select or switch Claude model"},
			{Name: "/mcp", Category: "builtin", Description: "Inspect connected MCP servers and tools"},
			{Name: "/cost", Category: "builtin", Description: "Show token and cost usage for this session"},
			{Name: "/doctor", Category: "builtin", Description: "Check Claude Code installation and configuration health"},
		}
	case "codex":
		return []protocol.AgentCommandItem{
			{Name: "/review", Category: "builtin", Description: "Review current Git changes for bugs and regressions"},
			{Name: "/compact", Category: "builtin", Description: "Summarize conversation to free context window"},
			{Name: "/plan", Category: "builtin", Description: "Collaborate on an implementation plan before editing"},
			{Name: "/model", Category: "builtin", Description: "Choose OpenAI Codex model and reasoning effort"},
			{Name: "/approvals", Category: "builtin", Description: "Inspect or adjust Codex approval policy"},
			{Name: "/diff", Category: "builtin", Description: "Show Git diff summary inside Codex"},
			{Name: "/mcp", Category: "builtin", Description: "List configured Codex MCP servers"},
			{Name: "/new", Category: "builtin", Description: "Start a new Codex conversation"},
		}
	case "api":
		return []protocol.AgentCommandItem{
			{Name: "/review", Category: "builtin", Description: "Review current worktree changes"},
			{Name: "/plan", Category: "builtin", Description: "Draft an implementation plan before editing files"},
			{Name: "/compact", Category: "builtin", Description: "Summarize conversation context"},
			{Name: "/clear", Category: "builtin", Description: "Reset active conversation turns"},
		}
	}
	return nil
}

func scanSkillsDir(root string, add func(protocol.AgentCommandItem)) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		skillFile := filepath.Join(root, entry.Name(), "SKILL.md")
		info, err := os.Stat(skillFile)
		if err != nil || info.IsDir() {
			continue
		}
		raw, err := os.ReadFile(skillFile)
		if err != nil {
			continue
		}
		name, desc := parseMarkdownFrontmatter(string(raw), entry.Name())
		if desc == "" {
			desc = "Skill from " + filepath.Base(root)
		}
		add(protocol.AgentCommandItem{
			Name:        "/" + name,
			Category:    "skill",
			Description: truncate(desc, 140),
			SourcePath:  skillFile,
		})
	}
}

func scanMarkdownCommandsDir(root string, add func(protocol.AgentCommandItem)) {
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return
	}
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if path != root && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(strings.ToLower(d.Name()), ".md") {
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return nil
		}
		stem := strings.TrimSuffix(filepath.ToSlash(rel), filepath.Ext(rel))
		cmdName := strings.ReplaceAll(stem, "/", ":")
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil
		}
		name, desc := parseMarkdownFrontmatter(string(raw), cmdName)
		if desc == "" {
			desc = firstParagraphLine(string(raw))
		}
		if desc == "" {
			desc = "Custom slash command"
		}
		add(protocol.AgentCommandItem{
			Name:        "/" + name,
			Category:    "command",
			Description: truncate(desc, 140),
			SourcePath:  path,
		})
		return nil
	})
}

func parseMarkdownFrontmatter(content, fallbackName string) (name, desc string) {
	name = fallbackName
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "---\n") {
		return name, firstParagraphLine(normalized)
	}
	rest := normalized[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return name, firstParagraphLine(normalized)
	}
	fm := rest[:end]
	for _, line := range strings.Split(fm, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		k, v, ok := strings.Cut(trimmed, ":")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		switch k {
		case "name":
			if v != "" {
				name = v
			}
		case "description":
			if v != "" && v != "|" && v != ">" {
				desc = v
			}
		}
	}
	if desc == "" {
		desc = firstParagraphLine(rest[end+4:])
	}
	return name, desc
}

func firstParagraphLine(s string) string {
	for _, line := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "#") || strings.HasPrefix(t, "---") || strings.HasPrefix(t, "```") {
			continue
		}
		return t
	}
	return ""
}

func scanClaudeMCPConfig(path string, add func(protocol.AgentCommandItem)) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var doc struct {
		MCPServers map[string]struct {
			Command string `json:"command"`
			URL     string `json:"url"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return
	}
	names := make([]string, 0, len(doc.MCPServers))
	for k := range doc.MCPServers {
		names = append(names, k)
	}
	sort.Strings(names)
	for _, n := range names {
		srv := doc.MCPServers[n]
		desc := "Claude MCP server"
		if srv.URL != "" {
			desc = "MCP HTTP"
		} else if srv.Command != "" {
			desc = "MCP stdio"
		}
		add(protocol.AgentCommandItem{
			Name:        "/mcp:" + n,
			Category:    "mcp",
			Description: truncate(desc, 140),
			ServerName:  n,
			SourcePath:  path,
		})
	}
}

var codexMCPHeaderRE = regexp.MustCompile(`^\s*\[mcp_servers\.([^\]]+)\]\s*$`)

func scanCodexMCPConfig(path string, add func(protocol.AgentCommandItem)) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
		m := codexMCPHeaderRE.FindStringSubmatch(line)
		if len(m) != 2 {
			continue
		}
		seg := strings.Split(m[1], ".")[0]
		name := strings.Trim(strings.TrimSpace(seg), `"'`)
		if name == "" {
			continue
		}
		add(protocol.AgentCommandItem{
			Name:        "/mcp:" + name,
			Category:    "mcp",
			Description: "Codex MCP server (" + name + ")",
			ServerName:  name,
			SourcePath:  path,
		})
	}
}
