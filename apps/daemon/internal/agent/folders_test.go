package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAdditionalFolderTools(t *testing.T) {
	root := t.TempDir()
	extra, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := &threadHost{mgr: &Manager{}, ts: &threadState{folders: []string{extra}}}
	st, err := newSandboxTools(root, h)
	if err != nil {
		t.Fatal(err)
	}
	read := func(path string) apiToolOutcome {
		raw, _ := json.Marshal(map[string]string{"path": path})
		return st.Execute(context.Background(), apiToolCall{Name: toolReadFile, Arguments: raw})
	}
	p := filepath.Join(extra, "target.txt")
	if err := os.WriteFile(p, []byte("attached"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := read(p); !got.OK || !strings.Contains(got.Output, "attached") {
		t.Fatal(got)
	}
	if read("target.txt").OK {
		t.Fatal("primary root changed")
	}
	if err := os.Symlink(root, filepath.Join(extra, "outside")); err == nil {
		if err := os.WriteFile(filepath.Join(root, "secret"), []byte("private"), 0600); err != nil {
			t.Fatal(err)
		}
		if read(filepath.Join(extra, "outside", "secret")).OK {
			t.Fatal("followed escaping symlink")
		}
	}
	h.ts.thread.Policy = PolicyAuto
	raw, _ := json.Marshal(map[string]string{"path": p, "content": "updated"})
	edit := apiToolCall{Name: toolEditFile, Arguments: raw}
	if got := st.Execute(context.Background(), edit); !got.OK || got.FilePath != p {
		t.Fatal(got)
	}
	if b, err := os.ReadFile(p); err != nil || string(b) != "updated" {
		t.Fatal("wrong write target", err)
	}
	h.ts.folders = nil
	if st.Execute(context.Background(), edit).OK {
		t.Fatal("removed folder still writable")
	}
	if read(p).OK {
		t.Fatal("removed folder still accessible")
	}
}
