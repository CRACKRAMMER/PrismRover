package daemon

import (
	"context"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
	"testing"
)

func TestManagedLifecycle(t *testing.T) {
	opts := Options{DesktopManaged: true, DataDir: t.TempDir(), ConfigDir: t.TempDir()}
	app, err := Start(context.Background(), opts)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(context.Background())
	if a, e := Start(context.Background(), opts); e == nil {
		a.Shutdown(context.Background())
		t.Fatal("duplicate writer")
	}
	if s := app.activity(); s.Busy || s.Remote || !s.Managed || s.Instance == "" {
		t.Fatal(s)
	}
	if app.Info().AuthToken == "" {
		t.Fatal("missing local auth")
	}
	_, err = app.ptyMgr.Create(pty.CreateOptions{Shell: "/bin/sh", Internal: true})
	if err != nil {
		t.Skip(err)
	}
	if app.activity().Busy {
		t.Fatal("idle agent")
	}
	if _, err := app.ptyMgr.Create(pty.CreateOptions{Shell: "/bin/sh"}); err != nil {
		t.Fatal(err)
	}
	if !app.activity().Busy {
		t.Fatal("user terminal not protected")
	}
}
