package platform

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The fixture runs as a separate process using the test executable. The
// production manager still resolves and verifies it as it would a sidecar.
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) != "fixture" {
		os.Exit(m.Run())
	}
	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		var p struct {
			ID     int
			Method string
			Params map[string]any
		}
		if json.Unmarshal(scanner.Bytes(), &p) != nil {
			os.Exit(2)
		}
		switch p.Method {
		case "crash":
			os.Exit(3)
		case "wait":
			time.Sleep(time.Minute)
		case "notifications/initialized":
			continue
		}
		_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"jsonrpc": "2.0", "id": p.ID, "result": map[string]any{"version": 1, "protocolVersion": "2025-06-18", "pid": os.Getpid(), "method": p.Method}})
	}
	os.Exit(0)
}
func TestService(t *testing.T) {
	exe, _ := os.Executable()
	src, err := os.Open(exe)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	bin := filepath.Join(filepath.Dir(exe), "fixture")
	dst, err := os.OpenFile(bin, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0700)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(bin)
	hash := sha256.New()
	_, err = io.Copy(io.MultiWriter(dst, hash), src)
	dst.Close()
	if err != nil {
		t.Fatal(err)
	}
	service := Service{"demo.engine", "fixture", fmt.Sprintf("%x", hash.Sum(nil)), "rpc1"}
	host, err := New(Product{Services: []Service{service}}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer host.Close()
	scope := Scope{Workspace: "w", Root: t.TempDir(), Thread: "t"}
	ctx := context.Background()
	pid := func(s Scope) float64 {
		data, err := host.invoke(ctx, s, service, "ping", nil)
		if err != nil {
			t.Fatal(err)
		}
		var r map[string]any
		if json.Unmarshal(data, &r) != nil {
			t.Fatal("response")
		}
		return r["pid"].(float64)
	}
	old := pid(scope)
	if pid(scope) != old || pid(Scope{Workspace: "two", Root: scope.Root}) == old {
		t.Fatal("workspace isolation")
	}
	if _, err = host.invoke(ctx, scope, service, "crash", nil); err == nil || pid(scope) == old {
		t.Fatal("crash not recovered")
	}
	c, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err = host.invoke(c, scope, service, "wait", nil); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	c2, stop := context.WithCancel(ctx)
	time.AfterFunc(60*time.Millisecond, stop)
	if _, err = host.invoke(c2, scope, service, "wait", nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	service.Protocol = "mcp"
	if data, err := host.invoke(ctx, scope, service, "action", nil); err != nil || !json.Valid(data) {
		t.Fatal(err)
	}
	service.SHA256 = "bogus"
	if _, err = host.invoke(ctx, Scope{Workspace: "other"}, service, "ping", nil); err == nil {
		t.Fatal("bad hash accepted")
	}
	host.Close()
	if _, err = host.invoke(ctx, scope, service, "ping", nil); err == nil {
		t.Fatal("request after close")
	}
}
func TestRegistry(t *testing.T) {
	tool := Tool{ID: "demo.read", Permission: "demo.data.read", Agent: true, Service: "demo.engine", Method: "read", Risk: "read", Parameters: map[string]any{"type": "object", "required": []any{"name"}, "properties": map[string]any{"name": map[string]any{"type": "string"}}}}
	p := Profile{ID: "demo.analyst", Tools: []string{tool.ID}, Contexts: []string{"demo.selection"}}
	h, err := New(Product{}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = h.Register(tool); err != nil {
		t.Fatal(err)
	}
	if h.Register(tool) == nil || len(h.List(p)) != 1 {
		t.Fatal("duplicate")
	}
	cached, _ := h.Lookup(tool.ID)
	denied := errors.New("denied")
	scope := Scope{Workspace: "w", Root: t.TempDir()}
	run := func(args map[string]any) error {
		_, e := h.Execute(context.Background(), scope, cached, args, func(context.Context, Tool) error { return denied })
		return e
	}
	if e := run(map[string]any{"name": "x"}); e != denied {
		t.Fatal(e)
	}
	if e := run(map[string]any{"name": 1}); e == nil || e == denied {
		t.Fatal(e)
	}
	h.Enable(tool.ID, false)
	if len(h.List(p)) != 0 {
		t.Fatal("visible")
	}
	h.Enable(tool.ID, true)
	h.Unregister(tool.ID)
	if len(h.List(p)) != 0 {
		t.Fatal("not removed")
	}
	product := Product{Agents: []Profile{p}, Contexts: p.Contexts}
	s := Snapshot{"w", "t", map[string]json.RawMessage{"demo.selection": json.RawMessage(`{"path":"one"}`)}}
	if product.Validate(&s, "w", "t", p.ID) != nil || product.Validate(&s, "b", "t", p.ID) == nil || product.Validate(&s, "w", "b", p.ID) == nil || product.Validate(&s, "w", "t", "other") == nil {
		t.Fatal("snapshot boundary")
	}
	if product.Allows("git.status") || product.Allows("pty.create") || product.Allows("engine.setRemote") {
		t.Fatal("disabled feature")
	}
}
