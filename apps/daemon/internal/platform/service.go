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
	"os/exec"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

var binaryName = regexp.MustCompile(`^[a-zA-Z0-9_-]+(\.exe)?$`)

type worker struct {
	lock  chan struct{}
	cmd   *exec.Cmd
	in    io.WriteCloser
	out   *bufio.Scanner
	seq   uint64
	timer *time.Timer
}

func (w *worker) stop() {
	if w.timer != nil {
		w.timer.Stop()
	}
	if w.cmd != nil {
		w.in.Close()
		w.cmd.Process.Kill()
		w.cmd.Wait()
		w.cmd = nil
	}
}
func (h *Host) Close() {
	h.mu.Lock()
	h.closed = true
	workers := h.pool
	h.pool = nil
	h.mu.Unlock()
	for _, w := range workers {
		<-w.lock
		w.stop()
		w.lock <- struct{}{}
	}
}
func (h *Host) invoke(ctx context.Context, s Scope, d Service, method string, args map[string]any) (json.RawMessage, error) {
	key := fmt.Sprintf("%x", sha256.Sum256([]byte(d.ID+"\x00"+s.Workspace+"\x00"+s.Root)))
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil, errors.New("service manager closed")
	}
	w := h.pool[key]
	if w == nil {
		w = &worker{lock: make(chan struct{}, 1)}
		w.lock <- struct{}{}
		h.pool[key] = w
	}
	h.mu.Unlock()
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-w.lock:
	}
	defer func() { w.lock <- struct{}{} }()
	h.mu.Lock()
	closed := h.closed
	h.mu.Unlock()
	if closed {
		return nil, errors.New("service manager closed")
	}
	if w.timer != nil {
		w.timer.Stop()
	}
	done := make(chan struct{})
	var out json.RawMessage
	var err error
	go func() {
		defer close(done)
		if w.cmd == nil {
			if err = w.start(ctx, d, s, filepath.Join(h.dir, "services", key)); err != nil {
				return
			}
		}
		if d.Protocol == "mcp" {
			out, err = w.request("tools/call", map[string]any{"name": method, "arguments": args})
		} else {
			out, err = w.request(method, map[string]any{"args": args, "context": s.Context, "thread": s.Thread})
		}
	}()
	select {
	case <-done:
	case <-ctx.Done():
		w.kill()
		<-done
		w.stop()
		return nil, ctx.Err()
	}
	if err != nil && !errors.As(err, new(serviceError)) {
		w.stop()
	} else {
		w.timer = time.AfterFunc(5*time.Minute, func() {
			select {
			case <-w.lock:
				w.stop()
				w.lock <- struct{}{}
			default:
			}
		})
	}
	return out, err
}

type serviceError string

func (e serviceError) Error() string { return string(e) }

var processMu sync.Mutex

func (w *worker) kill() {
	processMu.Lock()
	defer processMu.Unlock()
	if w.cmd != nil {
		w.cmd.Process.Kill()
	}
}
func (w *worker) start(ctx context.Context, d Service, s Scope, dir string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	path := filepath.Join(filepath.Dir(exe), d.Binary)
	f, err := os.Open(path)
	if err != nil {
		return errors.New("service binary unavailable")
	}
	hash := sha256.New()
	_, err = io.Copy(hash, f)
	f.Close()
	if err != nil || fmt.Sprintf("%x", hash.Sum(nil)) != d.SHA256 {
		return errors.New("service integrity check failed")
	}
	if err = os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	cmd := exec.Command(path)
	cmd.Dir = dir
	cmd.Env = []string{"HOME=" + dir, "LANG=C.UTF-8", "SYSTEMROOT=" + os.Getenv("SYSTEMROOT")}
	if w.in, err = cmd.StdinPipe(); err != nil {
		return err
	}
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	w.out = bufio.NewScanner(pipe)
	w.out.Buffer(make([]byte, 8192), 4<<20)
	processMu.Lock()
	if err = ctx.Err(); err == nil {
		err = cmd.Start()
	}
	if err == nil {
		w.cmd = cmd
	}
	processMu.Unlock()
	if err != nil {
		return errors.New("service failed to start")
	}
	if d.Protocol == "mcp" {
		v, err := w.request("initialize", map[string]any{"protocolVersion": "2025-06-18", "capabilities": map[string]any{}, "clientInfo": map[string]string{"name": Current.ProductID, "version": "1.0.0"}})
		var reply struct{ ProtocolVersion string }
		if err != nil || json.Unmarshal(v, &reply) != nil || reply.ProtocolVersion != "2025-06-18" {
			return errors.New("unsupported MCP protocol")
		}
		return json.NewEncoder(w.in).Encode(map[string]string{"jsonrpc": "2.0", "method": "notifications/initialized"})
	}
	v, err := w.request("initialize", map[string]any{"version": 1, "root": s.Root, "dataDir": dir, "workspace": s.Workspace})
	var reply struct{ Version int }
	if err != nil || json.Unmarshal(v, &reply) != nil || reply.Version != 1 {
		return errors.New("service protocol mismatch")
	}
	return nil
}
func (w *worker) request(method string, params any) (json.RawMessage, error) {
	w.seq++
	if err := json.NewEncoder(w.in).Encode(map[string]any{"jsonrpc": "2.0", "id": w.seq, "method": method, "params": params}); err != nil {
		return nil, errors.New("service disconnected")
	}
	for w.out.Scan() {
		var resp struct {
			JSONRPC string
			ID      uint64
			Method  string
			Result  json.RawMessage
			Error   *struct{ Message string }
		}
		if json.Unmarshal(w.out.Bytes(), &resp) != nil || resp.JSONRPC != "2.0" {
			break
		}
		if resp.ID == 0 && resp.Method != "" {
			continue
		}
		if resp.ID != w.seq {
			break
		}
		if resp.Error != nil {
			return nil, serviceError(resp.Error.Message)
		}
		if resp.Result != nil {
			return resp.Result, nil
		}
		break
	}
	return nil, errors.New("service disconnected or invalid response")
}
