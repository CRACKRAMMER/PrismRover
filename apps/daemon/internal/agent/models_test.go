package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func TestCatalogFormats(t *testing.T) {
	for _, tc := range []struct{ name, output, want string }{
		{"pi", "provider model context max-out thinking images\nlocal test-1 64K 8K yes no\nNo models available.", "local/test-1"},
		{"opencode", "List all available models\nfoo/bar-1:12b\n", "foo/bar-1:12b"},
	} {
		if got := parseCatalog(tc.name, tc.output); !slices.Equal(got, []string{tc.want}) {
			t.Errorf("%s: %v", tc.name, got)
		}
	}
}

func TestHostModelOptions(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", dir)
	if err := os.WriteFile(filepath.Join(dir, "models_cache.json"), []byte(`{"models":[{"slug":"visible","visibility":"list"},{"slug":"hidden","visibility":"hide"},{"slug":"visible","visibility":"list"}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	m, _, _, _, _ := newTestHarness(t, nil, nil)
	options, err := m.ListModels(ctx, "codex", "")
	if err != nil || len(options) != 1 || options[0].ID != "visible" {
		t.Fatal(options, err)
	}
	p := CustomProvider{ID: "example", Label: "Example", Protocol: ProtocolCLI, Command: "missing-executable", Models: []string{"local/model"}}
	if m.SaveProvider(ctx, p) == nil {
		t.Fatal("accepted models without CLI flag")
	}
	p.ModelFlag = "--model"
	if err := m.SaveProvider(ctx, p); err != nil {
		t.Fatal(err)
	}
	p.Models[0] = "mutated"
	options, err = m.ListModels(ctx, p.ID, "")
	if err != nil || len(options) != 1 || options[0].ID != "local/model" {
		t.Fatal(options, err)
	}
	profile, err := m.UpsertProfile(protocol.ProviderUpsertProfileParams{Name: "office", Protocol: "openai_compat", Model: "test-chat", BaseURL: "https://example.invalid", APIKey: "never-expose-this"})
	if err != nil {
		t.Fatal(err)
	}
	options, err = m.ListModels(ctx, "api", "")
	raw, _ := json.Marshal(options)
	if err != nil || len(options) != 1 || options[0].ProfileID != profile.ID || options[0].ID != "test-chat" || strings.Contains(string(raw), "invalid") || strings.Contains(string(raw), "expose") {
		t.Fatal("unexpected profile options", err)
	}
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "api", ProfileID: profile.ID})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.Handoff(ctx, protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: "api", ToProfileID: "missing"}); err == nil {
		t.Fatal("expected profile error")
	}
	result, err := m.GetThread(ctx, th.ID)
	if err != nil || result.Thread.ProfileID != profile.ID || result.Thread.Model != "test-chat" {
		t.Fatal("changed thread on invalid selection", err)
	}
}

func TestEffortCatalogAndLaunch(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CODEX_HOME", dir)
	cache := `{"models":[{"slug":"selected","visibility":"list","supported_reasoning_levels":[{"effort":"high"},{"effort":"max"},{"effort":"invalid"},{"effort":"max"}]},{"slug":"simple","visibility":"list","supported_reasoning_levels":[]}]}`
	if err := os.WriteFile(filepath.Join(dir, "models_cache.json"), []byte(cache), 0600); err != nil {
		t.Fatal(err)
	}
	m, _, _, _, _ := newTestHarness(t, nil, nil)
	models, err := m.ListModels(t.Context(), "codex", "")
	if err != nil || len(models) != 2 || models[0].ReasoningEfforts == nil || !slices.Equal(*models[0].ReasoningEfforts, []string{"high", "max"}) || models[1].ReasoningEfforts == nil || len(*models[1].ReasoningEfforts) != 0 {
		t.Fatal(models, err)
	}
	codex := BuiltinProviders()["codex"]
	for _, tc := range []struct {
		model, effort string
		valid         bool
	}{{"selected", "max", true}, {"selected", "low", false}, {"selected", "invalid", false}, {"simple", "high", false}, {"simple", "", true}, {"", "medium", true}} {
		if err := m.validateEffort(codex, tc.model, "", tc.effort); (err == nil) != tc.valid {
			t.Fatal(tc, err)
		}
	}
	for _, tc := range []struct{ id, flag, arg string }{{"codex", "-c", `model_reasoning_effort="high"`}, {"claude_code", "--effort", "high"}} {
		r := &cliRuntime{cfg: BuiltinProviders()[tc.id], spec: runtimeSpec{Model: "selected", ReasoningEffort: "high"}}
		args, _, err := r.buildLaunch()
		if err != nil || len(args) < 4 || !slices.Equal(args[:4], []string{"--model", "selected", tc.flag, tc.arg}) {
			t.Fatal(tc, args, err)
		}
		r.spec.ReasoningEffort = ""
		if args, _, err := r.buildLaunch(); err != nil || slices.Contains(args, tc.flag) {
			t.Fatal("default overrode CLI config", args, err)
		}
	}
	if !slices.Equal(effortArgs("pi", "low"), []string{"--thinking", "low"}) {
		t.Fatal("pi flag")
	}
	if err := m.validateEffort(BuiltinProviders()["opencode"], "", "", "high"); err == nil {
		t.Fatal("unsupported provider accepted effort")
	}
}

func TestEffortStorageAndHandoff(t *testing.T) {
	ctx := t.Context()
	m, st, _, _, _ := newTestHarness(t, nil, nil)
	profile, err := m.UpsertProfile(protocol.ProviderUpsertProfileParams{Name: "test", Protocol: APIProtocolOpenAICompat, Model: "test", BaseURL: "https://example.invalid", APIKey: "placeholder"})
	if err != nil {
		t.Fatal(err)
	}
	th, err := m.CreateThread(ctx, protocol.ThreadCreateParams{WorktreeID: "wt_1", Provider: "api", ProfileID: profile.ID, ReasoningEffort: "medium"})
	if err != nil {
		t.Fatal(err)
	}
	check := func(want string) {
		t.Helper()
		threads, err := st.ListThreads(ctx, th.WorktreeID, "")
		if err != nil || len(threads) != 1 || threads[0].ReasoningEffort != want {
			t.Fatalf("persisted effort expected %q: %+v %v", want, threads, err)
		}
		live, err := m.GetThread(ctx, th.ID)
		if err != nil || live.Thread.ReasoningEffort != want {
			t.Fatalf("live effort expected %q: %+v %v", want, live.Thread, err)
		}
	}
	check("medium")
	params := protocol.ThreadHandoffParams{ThreadID: th.ID, ToProvider: "api", ToProfileID: profile.ID, ToReasoningEffort: "invalid"}
	if _, err := m.Handoff(ctx, params); err == nil {
		t.Fatal("accepted invalid effort")
	}
	check("medium")
	params.ToReasoningEffort = "high"
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := m.Handoff(cancelled, params); err == nil {
		t.Fatal("expected cancelled handoff")
	}
	check("medium")
	if _, err := m.Handoff(ctx, params); err != nil {
		t.Fatal(err)
	}
	check("high")
	params.ToReasoningEffort = ""
	if _, err := m.Handoff(ctx, params); err != nil {
		t.Fatal(err)
	}
	check("")
}
