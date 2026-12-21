package agent

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestLocalActionsPolicy(t *testing.T) {
	root := t.TempDir()
	outside := filepath.Join(t.TempDir(), "example.csv")
	if err := os.WriteFile(outside, []byte("value\n16"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, act := range []string{"read", "list", "shell", "python"} {
		args := map[string]any{"action": act, "path": root}
		switch act {
		case "read":
			args["path"] = outside
		case "python":
			args["command"] = "print(16)"
		case "shell":
			args["command"] = "ls"
		}
		called := false
		out := performLocal(context.Background(), root, args, func(_ context.Context, ask PermissionAsk) (Verdict, error) {
			called = true
			if !ask.Single || !isAskGated(PolicyAuto, ask) || !isAskGated(PolicyRequestReview, ask) || isAskGated(PolicyTurbo, ask) || ask.FilePath != args["path"] {
				t.Fatal(ask)
			}
			return Verdict{Decision: DecisionDeny}, nil
		})
		if !called || out.OK || out.Output != "permission denied" {
			t.Fatal(out)
		}
	}
	allow := func(context.Context, PermissionAsk) (Verdict, error) {
		return Verdict{Decision: DecisionAllowOnce}, nil
	}
	out := performLocal(context.Background(), root, map[string]any{"action": "read", "path": outside}, allow)
	if !out.OK || out.Output != "value\n16" {
		t.Fatal(out)
	}
	if runtime.GOOS != "windows" {
		t.Setenv("ROVER_EXAMPLE_SECRET", "private")
		out = performLocal(context.Background(), root, map[string]any{"action": "shell", "path": ".", "command": "printf 16$ROVER_EXAMPLE_SECRET"}, allow)
		if !out.OK || out.Output != "16" {
			t.Fatal(out)
		}
	}
}
