package transport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// The session service is the sole owner of PTYs, agents, port forwards and
// SQLite. Engine generations only receive explicitly routed calls.
type generation struct {
	conn  *ClientConn
	build uint64
}
type approval struct {
	ID       uint64         `json:"id"`
	Action   map[string]any `json:"action"`
	decision chan bool
}
type Engine struct {
	mu                    sync.Mutex
	serial                sync.Mutex
	current, backup, next generation
	owner                 *ClientConn
	kind, thread          string
	paused, sensitive     bool
	expires               time.Time
	updates               uint64
	pending               *approval
	seq, grant, requests  uint64
	revoked               chan struct{}
	reply                 chan response
	fault                 string
}
type response struct {
	ID     uint64         `json:"id"`
	Result map[string]any `json:"result"`
	Error  string         `json:"error"`
}

func (e *Engine) Busy() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.owner != nil || e.reply != nil
}
func (e *Engine) Status() map[string]any {
	e.mu.Lock()
	defer e.mu.Unlock()
	return map[string]any{"build": e.current.build, "standby": e.backup.build, "waiting": e.next.build, "error": e.fault, "active": e.kind, "paused": e.paused}
}
func (e *Engine) promote() {
	if e.next.conn == nil || e.owner != nil || e.reply != nil {
		return
	}
	if e.backup.conn != nil {
		e.backup.conn.SendJSON(map[string]any{"method": "core.retire"})
	}
	e.backup, e.current, e.next = e.current, e.next, generation{}
	e.fault = ""
}
func (e *Engine) reject() {
	if e.pending != nil {
		e.pending.decision <- false
		e.pending = nil
	}
}
func (e *Engine) clear() {
	e.reject()
	if e.revoked != nil {
		close(e.revoked)
		e.revoked = nil
	}
	e.owner, e.kind, e.thread, e.paused = nil, "", "", false
	e.expires = time.Time{}
	e.sensitive = false
	e.promote()
}
func (e *Engine) disconnected(c *ClientConn) {
	<-c.done
	e.mu.Lock()
	defer e.mu.Unlock()
	switch c {
	case e.current.conn:
		e.current, e.backup = e.backup, generation{}
		e.fault = "Engine disconnected"
		e.clear()
	case e.next.conn:
		e.next = generation{}
	case e.backup.conn:
		e.backup = generation{}
	}
}
func localOnly(c *ClientConn) error {
	if !c.Local() {
		return protocol.NewRPCError(protocol.ErrCodePermissionDenied, "local desktop only")
	}
	return nil
}
func (e *Engine) Register(s *Server) {
	s.RegisterMethod("core.register", func(_ context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
		if err := localOnly(c); err != nil {
			return nil, err
		}
		var p struct{ Build uint64 }
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		e.mu.Lock()
		defer e.mu.Unlock()
		if p.Build <= e.current.build || p.Build <= e.next.build || c == e.current.conn || c == e.backup.conn || c == e.next.conn {
			return false, nil
		}
		if e.next.conn != nil {
			e.next.conn.SendJSON(map[string]any{"method": "core.retire"})
		}
		e.next = generation{c, p.Build}
		e.promote()
		go e.disconnected(c)
		return true, nil
	})
	s.RegisterMethod("core.reply", func(_ context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
		e.mu.Lock()
		defer e.mu.Unlock()
		if c != e.current.conn || e.reply == nil {
			return false, nil
		}
		var p response
		if err := DecodeParams(raw, &p); err != nil {
			return nil, err
		}
		if p.ID == e.seq {
			select {
			case e.reply <- p:
			default:
			}
		}
		return true, nil
	})
	s.RegisterMethod("automation.run", e.run)
}

// Serialize physical side effects. Never retry a click after an ambiguous failure.
// Caller holds serial and mu. Only drop mu during the roundtrip.
func (e *Engine) invoke(action map[string]any) (map[string]any, error) {
	c := e.current.conn
	if c == nil {
		return nil, errors.New("Rust engine offline")
	}
	e.seq++
	ch := make(chan response, 1)
	if !c.SendJSON(map[string]any{"method": "core.request", "params": map[string]any{"id": e.seq, "action": action}}) {
		return nil, errors.New("engine busy")
	}
	e.reply = ch
	e.mu.Unlock()
	defer func() { e.mu.Lock(); e.reply = nil; e.promote() }()
	select {
	case p := <-ch:
		if p.Error != "" {
			return nil, errors.New(p.Error)
		}
		return p.Result, nil
	case <-c.done:
		return nil, errors.New("engine disconnected")
	case <-time.After(25 * time.Second):
		// Retire an unresponsive generation. Close the channel before allowing new work.
		if c.ws != nil {
			go c.ws.CloseNow()
		}
		return nil, errors.New("engine timed out")
	}
}
func (e *Engine) watch(c *ClientConn, done chan struct{}) {
	select {
	case <-c.done:
	case <-done:
		return
	}
	e.serial.Lock()
	defer e.serial.Unlock()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.owner == c {
		_, _ = e.invoke(map[string]any{"op": "stop"})
		e.clear()
	}
}

const automationGrantLifetime = 15 * time.Minute

// Called with mu held, including before every read and after approval waits.
func (e *Engine) expireGrant() {
	if !e.expires.IsZero() && !time.Now().Before(e.expires) {
		e.revoke()
	}
}
func (e *Engine) revoke() {
	e.grant++
	e.thread = ""
	e.expires = time.Time{}
	e.reject()
}

func (e *Engine) run(_ context.Context, c *ClientConn, raw json.RawMessage) (any, error) {
	if err := localOnly(c); err != nil {
		return nil, err
	}
	var a map[string]any
	if len(raw) > 16384 || json.Unmarshal(raw, &a) != nil {
		return nil, errors.New("invalid operation")
	}
	op, _ := a["op"].(string)
	e.serial.Lock()
	defer e.serial.Unlock()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.owner != nil && c != e.owner {
		return nil, errors.New("another desktop owns this session")
	}
	e.expireGrant()
	switch op {
	case "windows", "capabilities", "login":
		return e.invoke(a)
	case "start":
		if e.owner != nil {
			return nil, errors.New("stop current session first")
		}
		e.kind, _ = a["kind"].(string)
		e.owner = c
		e.thread, _ = a["threadId"].(string)
		out, err := e.invoke(a)
		if err != nil {
			e.clear()
			return nil, err
		}
		e.sensitive = out["sensitive"] == true
		e.paused = e.sensitive
		if e.thread != "" {
			e.expires = time.Now().Add(automationGrantLifetime)
		}
		e.grant++
		e.revoked = make(chan struct{})
		go e.watch(c, e.revoked)
		return out, nil
	case "status", "revoke", "stop", "pause", "resume", "approve", "deny", "inspect", "fill", "click", "scroll", "assert":
		if e.owner == nil {
			if op == "stop" {
				return map[string]bool{"stopped": true}, nil
			}
			return nil, errors.New("no active session")
		}
	default:
		return nil, errors.New("unknown operation")
	}
	if op == "approve" || op == "deny" {
		if e.pending == nil || a["id"] != float64(e.pending.ID) {
			return nil, errors.New("approval expired")
		}
		e.pending.decision <- op == "approve"
		e.pending = nil
		return map[string]bool{"ok": true}, nil
	}
	if op == "revoke" {
		e.revoke()
		return map[string]bool{"revoked": true}, nil
	}
	if op == "stop" || op == "pause" {
		e.grant++
		e.paused = true
		e.reject()
	}
	if op == "status" {
		return map[string]any{"pending": e.pending, "paused": e.paused, "sensitive": e.sensitive, "revision": e.updates, "authorized": e.thread != "", "remainingSec": max(0, int(time.Until(e.expires).Seconds()))}, nil
	}
	if op == "fill" || op == "click" || op == "scroll" {
		// Manual edits invalidate a pending request based on the previous page.
		e.grant++
		e.reject()
	}
	out, err := e.invoke(a)
	if err == nil && op != "pause" {
		e.sensitive = out["sensitive"] == true
	}
	if op == "resume" && err == nil {
		e.paused = false
	}
	if op == "stop" {
		e.clear()
	} else if out["sensitive"] == true {
		e.paused = true
		e.reject()
	}
	return out, err
}

func (e *Engine) Tool(ctx context.Context, thread, tool string, args map[string]any) (string, error) {
	e.mu.Lock()
	e.expireGrant()
	c := e.owner
	grant := e.grant
	op, _ := args["op"].(string)
	if len(fmt.Sprint(args)) > 8192 || c == nil || thread == "" || thread != e.thread || tool != e.kind+"_use" || e.paused || e.pending != nil {
		e.mu.Unlock()
		return "", errors.New("open Automation and grant this thread access on the host")
	}
	switch op {
	case "inspect", "assert":
	case "click", "fill", "scroll":
		target, _ := args["target"].(string)
		text, _ := args["text"].(string)
		if (op == "scroll" && (e.kind != "browser" || (text != "up" && text != "down"))) || (op != "scroll" && target == "") || (op == "fill" && text == "") {
			e.mu.Unlock()
			return "", errors.New("inspect controls first and specify a valid action")
		}
		e.requests++
		p := &approval{e.requests, args, make(chan bool, 1)}
		e.pending = p
		e.mu.Unlock()
		var ok bool
		select {
		case ok = <-p.decision:
		case <-time.After(90 * time.Second):
		case <-ctx.Done():
		}
		e.mu.Lock()
		if e.pending == p {
			e.pending = nil
		}
		if !ok {
			e.mu.Unlock()
			return "", errors.New("action not approved")
		}
	default:
		e.mu.Unlock()
		return "", errors.New("unsupported tool operation")
	}
	e.mu.Unlock()
	e.serial.Lock()
	defer e.serial.Unlock()
	e.mu.Lock()
	defer e.mu.Unlock()
	e.expireGrant()
	if ctx.Err() != nil || grant != e.grant || c != e.owner || e.paused || thread != e.thread || tool != e.kind+"_use" {
		return "", errors.New("access revoked")
	}
	select {
	case <-c.done:
		return "", errors.New("owner disconnected")
	default:
	}
	out, err := e.invoke(args)
	e.updates++
	e.expireGrant()
	if err != nil {
		return "", err
	}
	if out["sensitive"] == true {
		e.sensitive = true
		e.reject()
		e.paused = true
		return "", errors.New("sensitive input, paused")
	}
	if e.owner != c || grant != e.grant {
		return "", errors.New("access revoked")
	}
	delete(out, "logs")
	delete(out, "image")
	delete(out, "audit")
	data, err := json.Marshal(out)
	if len(data) > 64000 {
		return "", fmt.Errorf("snapshot too large")
	}
	return string(data), err
}
