package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestNormalizeWSURL(t *testing.T) {
	tests := []struct {
		name      string
		input     string
		wantURL   string
		wantToken string
		wantErr   bool
	}{
		{
			name:    "ws with path",
			input:   "ws://127.0.0.1:7420/ws",
			wantURL: "ws://127.0.0.1:7420/ws",
		},
		{
			name:    "ws without path",
			input:   "ws://127.0.0.1:7420",
			wantURL: "ws://127.0.0.1:7420/ws",
		},
		{
			name:      "http pairing url extracts token",
			input:     "http://127.0.0.1:7420/?token=secret123",
			wantURL:   "ws://127.0.0.1:7420/ws",
			wantToken: "secret123",
		},
		{
			name:      "https tsnet pairing url",
			input:     "https://devbox.tailnet.ts.net/?token=abc&foo=bar",
			wantURL:   "wss://devbox.tailnet.ts.net/ws?foo=bar",
			wantToken: "abc",
		},
		{
			name:    "bare host port",
			input:   "127.0.0.1:7420",
			wantURL: "ws://127.0.0.1:7420/ws",
		},
		{
			name:    "unsupported scheme",
			input:   "ftp://127.0.0.1:7420",
			wantErr: true,
		},
		{
			name:    "empty",
			input:   "   ",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			gotURL, gotTok, err := normalizeWSURL(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got url=%q", tc.input, gotURL)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if gotURL != tc.wantURL {
				t.Fatalf("url mismatch: got %q, want %q", gotURL, tc.wantURL)
			}
			if gotTok != tc.wantToken {
				t.Fatalf("token mismatch: got %q, want %q", gotTok, tc.wantToken)
			}
		})
	}
}

func TestParseEnvPairs(t *testing.T) {
	m, err := parseEnvPairs([]string{"FOO=bar", "EMPTY=", "EQ=a=b=c"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if m["FOO"] != "bar" || m["EMPTY"] != "" || m["EQ"] != "a=b=c" {
		t.Fatalf("unexpected env map: %#v", m)
	}
	if _, err := parseEnvPairs([]string{"NOEQUALS"}); err == nil {
		t.Fatalf("expected error for missing =")
	}
	if _, err := parseEnvPairs([]string{"=value"}); err == nil {
		t.Fatalf("expected error for empty key")
	}
}

func TestVersionCommand(t *testing.T) {
	var out bytes.Buffer
	root := newRootCmd()
	root.SetOut(&out)
	root.SetErr(&bytes.Buffer{})
	root.SetArgs([]string{"version", "--json"})

	if err := root.Execute(); err != nil {
		t.Fatalf("version --json failed: %v", err)
	}

	var parsed map[string]string
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil {
		t.Fatalf("invalid json output: %v\nraw: %s", err, out.String())
	}
	for _, k := range []string{"version", "commit", "protocolVersion", "goVersion", "os", "arch"} {
		if strings.TrimSpace(parsed[k]) == "" {
			t.Fatalf("missing key %q in version output: %#v", k, parsed)
		}
	}
}

func TestCommandTreeRegistered(t *testing.T) {
	root := newRootCmd()
	expected := map[string]bool{
		"up":       false,
		"status":   false,
		"pty":      false,
		"worktree": false,
		"ssh":      false,
		"forward":  false,
		"version":  false,
	}
	for _, c := range root.Commands() {
		if _, ok := expected[c.Name()]; ok {
			expected[c.Name()] = true
		}
	}
	for name, seen := range expected {
		if !seen {
			t.Fatalf("expected subcommand %q to be registered", name)
		}
	}
}
