package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestLoadCreatesAndReloadsGlobalConfig(t *testing.T) {
	dir := t.TempDir()
	cfg1, err := Load(dir)
	if err != nil {
		t.Fatalf("Load failed: %v", err)
	}
	if !strings.HasPrefix(cfg1.NodeID, "node_") {
		t.Fatalf("expected node_ prefix, got %q", cfg1.NodeID)
	}
	if cfg1.ListenAddr != "127.0.0.1:7420" {
		t.Fatalf("unexpected default listenAddr: %q", cfg1.ListenAddr)
	}
	if cfg1.PTYBufferBytes != protocol.DefaultPTYBufferBytes {
		t.Fatalf("unexpected PTY buffer size: %d", cfg1.PTYBufferBytes)
	}
	if cfg1.AuthToken == "" {
		t.Fatalf("expected auto-generated auth token")
	}

	cfg2, err := Load(dir)
	if err != nil {
		t.Fatalf("second Load failed: %v", err)
	}
	if cfg2.NodeID != cfg1.NodeID || cfg2.AuthToken != cfg1.AuthToken {
		t.Fatalf("expected persisted nodeId/token across reloads")
	}
}

func TestLoadProjectConfig(t *testing.T) {
	repoDir := t.TempDir()

	// Missing prover.yaml returns nil without error
	pc, err := LoadProjectConfig(repoDir)
	if err != nil {
		t.Fatalf("expected nil error for absent prover.yaml, got %v", err)
	}
	if pc != nil {
		t.Fatalf("expected nil project config when absent")
	}

	yamlContent := `
worktree:
  sharedDirectories:
    - node_modules
    - .venv
  setupCommands:
    - npm run codegen
  baseDir: .worktrees
agent:
  defaultProvider: claude_code
  defaultPolicy: supervised
mcpServers:
  github:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-github"]
`
	if err := os.WriteFile(filepath.Join(repoDir, ProjectConfigFile), []byte(yamlContent), 0o644); err != nil {
		t.Fatalf("write prover.yaml: %v", err)
	}

	pc, err = LoadProjectConfig(repoDir)
	if err != nil {
		t.Fatalf("LoadProjectConfig failed: %v", err)
	}
	if pc == nil || pc.Worktree == nil || len(pc.Worktree.SharedDirectories) != 2 {
		t.Fatalf("unexpected worktree config: %+v", pc)
	}
	if pc.Worktree.SharedDirectories[0] != "node_modules" || pc.Worktree.SharedDirectories[1] != ".venv" {
		t.Fatalf("unexpected sharedDirectories: %v", pc.Worktree.SharedDirectories)
	}
	if pc.Agent == nil || pc.Agent.DefaultProvider != "claude_code" || pc.Agent.DefaultPolicy != "supervised" {
		t.Fatalf("unexpected agent config: %+v", pc.Agent)
	}
	if srv, ok := pc.MCPServers["github"]; !ok || srv.Command != "npx" {
		t.Fatalf("unexpected mcpServers: %+v", pc.MCPServers)
	}
}
