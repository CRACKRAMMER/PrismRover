package daemon

import (
	"context"
	"encoding/json"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

type engineStatus struct {
	Core      map[string]any `json:"core"`
	Build     string         `json:"build,omitempty"`
	Managed   bool           `json:"managed"`
	Instance  string         `json:"instance"`
	Scheduled bool           `json:"scheduled"`
	Busy      bool           `json:"busy"`
	Remote    bool           `json:"remote"`
}

func (a *App) activity() engineStatus {
	info := a.Info()
	state := engineStatus{Build: info.DesktopBuild, Managed: info.DesktopManaged, Instance: info.InstanceID, Remote: a.remote.enabled() || (!info.DesktopManaged && !info.DirectOnly)}
	state.Core = a.core.Status()
	queued, planned := a.agentMgr.DeskActive()
	state.Scheduled = planned
	state.Busy = queued || a.core.Busy() || a.gitMgr.HasWork() || a.agentMgr.HasWork() || a.ptyMgr.HasUserTerminal()
	for _, f := range a.sshMgr.ListForwards("", "") {
		if f.Status == "active" {
			state.Busy = true
		}
	}
	return state
}

func (a *App) registerEngine() {
	a.server.RegisterMethod("engine.status", func(_ context.Context, c *transport.ClientConn, _ json.RawMessage) (any, error) {
		if !c.Local() {
			return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "local desktop only")
		}
		return a.activity(), nil
	})
	a.server.RegisterMethod("engine.quit", func(_ context.Context, c *transport.ClientConn, raw json.RawMessage) (any, error) {
		var p struct {
			Instance string
			Force    bool
			Upgrade  bool
		}
		if err := transport.DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		status := a.activity()
		if !c.Local() || !status.Managed || p.Instance != status.Instance {
			return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "not the managed desktop instance")
		}
		if !p.Force && (status.Busy || status.Remote || status.Scheduled && !p.Upgrade) {
			return nil, protocol.NewRPCError(protocol.ErrCodeConflict, "work is still active")
		}
		time.AfterFunc(100*time.Millisecond, func() {
			if !p.Force && !a.server.DrainIfIdle(func() bool {
				cur := a.activity()
				return !cur.Busy && !cur.Remote && a.agentMgr.PrepareDeskShutdown(p.Upgrade, time.Now().Unix())
			}) {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			_ = a.Shutdown(ctx)
		})
		return map[string]bool{"accepted": true}, nil
	})
}
