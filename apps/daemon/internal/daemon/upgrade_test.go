package daemon

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

func TestUpgradeOrdering(t *testing.T) {
	for _, tc := range []struct {
		next, old string
		want      bool
	}{
		{"2", "", true}, {"", "", false}, {"100", "99", true}, {"50", "51", false}, {"2", "2", false}, {"bad", "1", false}, {"1", "bad", false}, {"0", "", false},
	} {
		if newerDesktopBuild(tc.next, tc.old) != tc.want {
			t.Errorf("unexpected eligibility for %+v", tc)
		}
	}
}

func TestUpgradeWaitsForUserWork(t *testing.T) {
	ctx := context.Background()
	opts := Options{DesktopManaged: true, ConfigDir: t.TempDir(), DataDir: t.TempDir()}
	app, err := Start(ctx, opts)
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(ctx)
	info := app.Info()
	wrong := info
	wrong.InstanceID = "not-this-instance"
	if _, accepted, err := checkUpgrade(ctx, &wrong, true); accepted || !errors.Is(err, errInstanceChanged) {
		t.Fatal("accepted stale instance", accepted, err)
	}
	if idle, accepted, err := checkUpgrade(ctx, &info, false); !idle || accepted || err != nil {
		t.Fatal(idle, accepted, err)
	}
	if err = app.startRemote(ctx); err != nil {
		t.Fatal(err)
	}
	if idle, accepted, err := checkUpgrade(ctx, &info, true); idle || accepted || err != nil {
		t.Fatal("remote access interrupted", idle, accepted, err)
	}
	app.stopRemote()
	if _, err = app.ptyMgr.Create(pty.CreateOptions{Shell: "/bin/sh"}); err != nil {
		t.Skip(err)
	}
	if idle, accepted, err := checkUpgrade(ctx, &info, true); idle || accepted || err != nil {
		t.Fatal("terminal interrupted", idle, accepted, err)
	}
}

func TestUpgradeWaitsForRawPTYButIgnoresExitedReplay(t *testing.T) {
	ctx := context.Background()
	app, err := Start(ctx, Options{DesktopManaged: true, ConfigDir: t.TempDir(), DataDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(ctx)
	info := app.Info()
	sess, err := app.ptyMgr.Create(pty.CreateOptions{Internal: true, Shell: "/bin/sh"})
	if err != nil {
		t.Skip(err)
	}
	th := protocol.Thread{ID: "demo", PTYSessionID: sess.Metadata().ID, Status: "idle", ViewMode: "raw_cli"}
	if err := app.store.UpsertThread(ctx, th); err != nil {
		t.Fatal(err)
	}
	if idle, accepted, err := checkUpgrade(ctx, &info, false); idle || accepted || err != nil {
		t.Fatal("raw terminal unprotected", idle, accepted, err)
	}
	if err := app.ptyMgr.Kill(th.PTYSessionID, "SIGKILL"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-sess.Done():
	case <-time.After(4 * time.Second):
		t.Fatal("test shell did not exit")
	}
	if idle, accepted, err := checkUpgrade(ctx, &info, false); !idle || accepted || err != nil {
		t.Fatal("exited replay blocked upgrade", idle, accepted, err)
	}
}
