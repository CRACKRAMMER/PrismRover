package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"time"
)

// Use a non-interactive single turn. The manager restores the conversation
// from workbench events, without a native project journal or a raw PTY.
type roleClaude struct {
	spec    runtimeSpec
	command string
	closed  atomic.Bool
}

func (r *roleClaude) roleChannel() *roleBridge    { return r.spec.bridge }
func (r *roleClaude) Start(context.Context) error { return nil }
func (r *roleClaude) Alive() bool                 { return !r.closed.Load() }
func (r *roleClaude) PTYSessionID() string        { return "" }
func (r *roleClaude) Cancel() error               { return r.Close() }
func (r *roleClaude) Close() error                { r.closed.Store(true); r.spec.bridge.close(); return nil }
func (r *roleClaude) Prompt(ctx context.Context, in PromptInput) (TurnResult, error) {
	defer r.Close()
	cfg, err := injectMCP(MCPInjectClaude, r.spec.MCPServers, r.spec.RuntimeDir, "")
	if err != nil {
		return TurnResult{}, err
	}
	for _, file := range cfg.CreatedFiles {
		defer os.Remove(file)
	}
	dir, err := os.MkdirTemp(r.spec.RuntimeDir, "claude-")
	if err != nil {
		return TurnResult{}, err
	}
	defer os.RemoveAll(dir)
	args := []string{"--print", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--disable-slash-commands", "--tools", "", "--allowedTools", "mcp__workbench", "--setting-sources", ""}
	args = append(args, cfg.Args...)
	if r.spec.Model != "" {
		args = append(args, "--model", r.spec.Model)
	}
	args = append(args, effortArgs("claude_code", r.spec.ReasoningEffort)...)
	cmd := exec.CommandContext(ctx, r.command, args...)
	cmd.WaitDelay = 3 * time.Second
	cmd.Dir = dir
	cmd.Stdin = strings.NewReader(in.Text)
	raw, err := cmd.Output()
	if ctx.Err() != nil {
		return TurnResult{}, ctx.Err()
	}
	var result struct {
		Result string
		Failed bool `json:"is_error"`
		Usage  struct {
			Input  int64 `json:"input_tokens"`
			Output int64 `json:"output_tokens"`
		}
	}
	if err != nil || json.Unmarshal(raw, &result) != nil || result.Failed || strings.TrimSpace(result.Result) == "" {
		return TurnResult{}, errors.New("Claude Code did not complete the turn. Check the local CLI login, model and MCP support")
	}
	return TurnResult{Text: result.Result, InputTokens: result.Usage.Input, OutputTokens: result.Usage.Output}, nil
}
