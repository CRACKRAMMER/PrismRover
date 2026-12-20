package main

import (
	"bytes"
	"errors"
	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAgyAuditReadOnly(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PRISM_ROVER_CONFIG_DIR", dir)
	t.Setenv("PRISM_ROVER_DATA_DIR", dir)
	raw := "authToken: not-for-export\nagy:\n  bin_path: relative-unsafe\n  rate_limit:\n    max_concurrency: 4\n"
	if err := os.WriteFile(filepath.Join(dir, "config.yaml"), []byte(raw), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := newRootCmd()
	var buf bytes.Buffer
	cmd.SetOut(&buf)
	cmd.SetArgs([]string{"audit-agy"})
	var exit *exitError
	if !errors.As(cmd.Execute(), &exit) || exit.code != 2 {
		t.Fatal("missing block status")
	}
	msg := buf.String()
	if !strings.Contains(msg, "CRITICAL / BLOCK") || !strings.Contains(msg, "缺少运行时证据") || strings.Contains(msg, dir) || strings.Contains(msg, "not-for-export") || strings.Contains(msg, "relative-unsafe") {
		t.Fatal("missing finding or sensitive output")
	}
	files, err := os.ReadDir(dir)
	if err != nil || len(files) != 1 {
		t.Fatal("unexpected file creation")
	}
}

// A startup probe can consume a slot without completing any user prompt.
func TestAgyAuditDoesNotCountHandshake(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PRISM_ROVER_CONFIG_DIR", dir)
	t.Setenv("PRISM_ROVER_DATA_DIR", dir)
	if err := os.WriteFile(filepath.Join(dir, config.GlobalConfigFile), []byte("agy:\n  bin_path: invalid-fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{DataDir: dir}
	st, err := store.Open(cfg.DBPath())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	g := agy.New(agy.Defaults(), st)
	if err = g.Begin(time.Now()); err != nil {
		t.Fatal(err)
	}
	g.End(time.Now(), false, false)
	check := func() string {
		cmd := newRootCmd()
		var buf bytes.Buffer
		cmd.SetOut(&buf)
		cmd.SetArgs([]string{"audit-agy"})
		var exit *exitError
		if !errors.As(cmd.Execute(), &exit) || exit.code != 2 {
			t.Fatal("expected audit to block")
		}
		return buf.String()
	}
	report := check()
	if !strings.Contains(report, "no successful agy prompt recorded") || !strings.Contains(report, "no agy process exit recorded") {
		t.Fatal(report)
	}
	g.Exit(1)
	report = check()
	if !strings.Contains(report, "no successful agy prompt recorded") || strings.Contains(report, "no agy process exit recorded") {
		t.Fatal(report)
	}
}
