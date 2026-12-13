package coord

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
)

// AdminCommand is sent over the local VPS Unix Domain Socket (/run/prover-coord.sock).
type AdminCommand struct {
	Action     string `json:"action"` // status | device.list | device.revoke | token.create | reload
	DeviceID   string `json:"deviceId,omitempty"`
	OwnerSub   string `json:"ownerSub,omitempty"`
	Role       string `json:"role,omitempty"`
	TTLSeconds int    `json:"ttlSeconds,omitempty"`
}

// AdminResponse is returned over the local VPS Unix Domain Socket.
type AdminResponse struct {
	OK    bool            `json:"ok"`
	Error string          `json:"error,omitempty"`
	Data  json.RawMessage `json:"data,omitempty"`
}

// UnixAdminServer serves local-only VPS administration over a 0600 Unix Domain Socket.
type UnixAdminServer struct {
	path   string
	ln     net.Listener
	server *Server
	closed atomic.Bool
	done   chan struct{}
}

// StartUnixAdmin creates and listens on socketPath with 0600 permissions.
func StartUnixAdmin(socketPath string, srv *Server) (*UnixAdminServer, error) {
	if err := os.MkdirAll(filepath.Dir(socketPath), 0o700); err != nil {
		return nil, fmt.Errorf("create unix socket dir: %w", err)
	}
	_ = os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("listen unix socket %s: %w", socketPath, err)
	}
	_ = os.Chmod(socketPath, 0o600)

	u := &UnixAdminServer{
		path:   socketPath,
		ln:     ln,
		server: srv,
		done:   make(chan struct{}),
	}
	go u.acceptLoop()
	return u, nil
}

// Close closes and cleans up the Unix Domain Socket.
func (u *UnixAdminServer) Close() error {
	if u == nil || !u.closed.CompareAndSwap(false, true) {
		return nil
	}
	err := u.ln.Close()
	<-u.done
	_ = os.Remove(u.path)
	return err
}

func (u *UnixAdminServer) acceptLoop() {
	defer close(u.done)
	for {
		conn, err := u.ln.Accept()
		if err != nil {
			if u.closed.Load() {
				return
			}
			continue
		}
		go u.handleConn(conn)
	}
}

func (u *UnixAdminServer) handleConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 64*1024), 512*1024)
	if !scanner.Scan() {
		return
	}
	var cmd AdminCommand
	if err := json.Unmarshal(scanner.Bytes(), &cmd); err != nil {
		_ = writeUnixResp(conn, AdminResponse{OK: false, Error: "invalid command json"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	resp := u.dispatch(ctx, cmd)
	_ = writeUnixResp(conn, resp)
}

func (u *UnixAdminServer) dispatch(ctx context.Context, cmd AdminCommand) AdminResponse {
	switch strings.TrimSpace(cmd.Action) {
	case "status":
		return AdminResponse{OK: true, Data: mustMarshal(u.server.Status(ctx))}
	case "device.list":
		devices, err := u.server.store.ListDevices(ctx, strings.TrimSpace(cmd.OwnerSub))
		if err != nil {
			return AdminResponse{OK: false, Error: err.Error()}
		}
		return AdminResponse{OK: true, Data: mustMarshal(u.server.decorateOnline(devices))}
	case "device.revoke":
		if strings.TrimSpace(cmd.DeviceID) == "" {
			return AdminResponse{OK: false, Error: "deviceId is required"}
		}
		ok, err := u.server.RevokeAndDisconnect(ctx, strings.TrimSpace(cmd.DeviceID), "")
		if err != nil {
			return AdminResponse{OK: false, Error: err.Error()}
		}
		if !ok {
			return AdminResponse{OK: false, Error: "device not found"}
		}
		return AdminResponse{OK: true, Data: mustMarshal(map[string]any{"revoked": true, "deviceId": cmd.DeviceID})}
	case "token.create":
		ownerSub := strings.TrimSpace(cmd.OwnerSub)
		if ownerSub == "" {
			return AdminResponse{OK: false, Error: "ownerSub is required"}
		}
		tok, err := u.server.store.CreatePairingToken(ctx, ownerSub, cmd.Role, time.Duration(cmd.TTLSeconds)*time.Second)
		if err != nil {
			return AdminResponse{OK: false, Error: err.Error()}
		}
		return AdminResponse{OK: true, Data: mustMarshal(tok)}
	case "reload":
		if u.server.cfg.OnReload != nil {
			if err := u.server.cfg.OnReload(); err != nil {
				return AdminResponse{OK: false, Error: err.Error()}
			}
		}
		return AdminResponse{OK: true, Data: mustMarshal(map[string]any{"reloaded": true})}
	default:
		return AdminResponse{OK: false, Error: fmt.Sprintf("unknown action %q", cmd.Action)}
	}
}

func writeUnixResp(conn net.Conn, resp AdminResponse) error {
	raw, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	_, err = conn.Write(raw)
	return err
}

// SendUnixAdminCommand sends a single command to a running prover-coord Unix Domain Socket.
func SendUnixAdminCommand(socketPath string, cmd AdminCommand) (*AdminResponse, error) {
	conn, err := net.DialTimeout("unix", socketPath, 5*time.Second)
	if err != nil {
		return nil, fmt.Errorf("connect unix socket %s: %w", socketPath, err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))

	raw, err := json.Marshal(cmd)
	if err != nil {
		return nil, err
	}
	raw = append(raw, '\n')
	if _, err := conn.Write(raw); err != nil {
		return nil, err
	}

	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	if !scanner.Scan() {
		if err := scanner.Err(); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("empty response from prover-coord unix socket")
	}
	var resp AdminResponse
	if err := json.Unmarshal(scanner.Bytes(), &resp); err != nil {
		return nil, err
	}
	return &resp, nil
}
