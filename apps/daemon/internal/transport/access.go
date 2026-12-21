package transport

import (
	"context"
	"encoding/json"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

func (c *ClientConn) PairedID() string { return c.device }

func (c *ClientConn) dropConnection() {
	select {
	case <-c.done:
		return
	default:
	}
	if c.disconnect != nil {
		go c.disconnect()
	}
	if c.ws != nil {
		go c.ws.CloseNow()
	}
}

// Ownership changes can run under controlMu. Never block other terminals on
// a slow peer, or leave that peer displaying controls it no longer has.
func (c *ClientConn) notifyControl(method string, params any) {
	if !c.SendJSON(protocol.Notification{JSONRPC: protocol.JSONRPCVersion, Method: method, Params: params}) {
		c.dropConnection()
	}
}

func (c *ClientConn) canControl() bool { return c.role == nil || c.role() == "control" }
func (c *ClientConn) allowed(method string) bool {
	if c.role == nil {
		return true
	}
	role := c.role()
	if role != "control" && role != "view" {
		return false
	}
	switch method {
	case "agent.listProviders", "appearance.get", "node.info", "node.telemetry", "sync.hello", "sync.replay", "repo.list", "worktree.list", "git.status", "git.diff", "fs.listTree", "fs.searchFiles", "fs.readFile", "checkpoint.list", "checkpoint.diff", "pty.list", "pty.attach", "pty.detach", "thread.list", "thread.get", "thread.events", "permission.list", "port.list", "device.access":
		return true
	case "reference.preview", "desk.edit", "appearance.save", "worktree.linkFolder", "worktree.create", "worktree.remove", "git.stage", "git.unstage", "git.commit", "git.draftCommit", "git.push", "git.operation", "fs.createFile", "fs.writeFile", "checkpoint.preview", "checkpoint.rollback", "pty.create", "pty.input", "pty.resize", "pty.kill", "pty.takeControl", "thread.create", "thread.fork", "thread.prompt", "thread.cancel", "thread.setViewMode", "thread.setPolicy", "thread.restart", "thread.handoff", "agent.listCommands", "agent.listModels", "question.answer", "review.sendInlineComments", "permission.resolve":
		return role == "control"
	}
	return false
}

func (s *Server) DeviceChanged(id string) {
	s.mu.RLock()
	var peers []*ClientConn
	for _, c := range s.conns {
		if c.role != nil && (id == "" || id == c.device) {
			peers = append(peers, c)
		}
	}
	s.mu.RUnlock()
	for _, c := range peers {
		role := c.role()
		if role != "control" {
			s.releaseControls(c)
		}
		if role == "" {
			c.dropConnection()
			continue
		}
		c.notifyControl("device.accessChanged", map[string]string{"access": role})
	}
}
func (s *Server) registerControl() {
	s.owners = make(map[string]*ClientConn)
	s.RegisterMethod("device.access", func(_ context.Context, c *ClientConn, _ json.RawMessage) (any, error) {
		access := "control"
		if c.role != nil {
			access = c.role()
		}
		return map[string]string{"access": access}, nil
	})
	s.RegisterMethod("pty.takeControl", func(_ context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
		var p protocol.PTYAttachParams
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if !s.acquire(c, p.SessionID, true) {
			return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "attach before taking control")
		}
		return map[string]bool{"controlling": true}, nil
	})
}
func (s *Server) acquire(c *ClientConn, id string, take bool) bool {
	s.controlMu.Lock()
	defer s.controlMu.Unlock()
	c.ptyMu.Lock()
	attached := c.ptyHooks[id] != nil
	c.ptyMu.Unlock()
	if !attached || !c.canControl() {
		return false
	}
	select {
	case <-c.done:
		return false
	default:
	}
	prev := s.owners[id]
	if prev != nil && prev != c {
		if !take {
			return false
		}
		prev.notifyControl("pty.controlChanged", map[string]any{"sessionId": id, "controlling": false})
	}
	s.owners[id] = c
	return true
}
func (s *Server) releaseControl(c *ClientConn, id string) {
	s.controlMu.Lock()
	defer s.controlMu.Unlock()
	if s.owners[id] == c {
		delete(s.owners, id)
	}
}
func (s *Server) releaseControls(c *ClientConn) {
	s.controlMu.Lock()
	defer s.controlMu.Unlock()
	for id, owner := range s.owners {
		if owner == c {
			delete(s.owners, id)
			c.notifyControl("pty.controlChanged", map[string]any{"sessionId": id, "controlling": false})
		}
	}
}
