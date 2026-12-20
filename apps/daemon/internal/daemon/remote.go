package daemon

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/prism-rover/prover/apps/daemon/internal/netroute"
	"github.com/prism-rover/prover/apps/daemon/internal/p2p"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
	"github.com/skip2/go-qrcode"
)

// The local listener and all work stay alive across remote generations.
// No desktop bearer token, static assets or administration routes on this mux.
type remoteState struct {
	coord     *p2p.CoordClient
	engine    *p2p.HostEngine
	mu        sync.Mutex
	srv       *http.Server
	endpoints []string
	invite    string
	deadline  time.Time
	pending   *store.Device
	devices   map[string]store.Device
}

func (r *remoteState) enabled() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.srv != nil }
func digest(token string) string     { return fmt.Sprintf("%x", sha256.Sum256([]byte(token))) }
func (a *App) startRemote(ctx context.Context) error {
	r := &a.remote
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.srv != nil {
		return nil
	}
	devices, err := a.store.Devices()
	if err != nil {
		return err
	}
	port, err := a.store.RemotePort()
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		return err
	}
	if port == 0 {
		if err := a.store.RememberRemotePort(ln.Addr().(*net.TCPAddr).Port); err != nil {
			ln.Close()
			return err
		}
	}
	r.devices = map[string]store.Device{}
	for _, d := range devices {
		r.devices[d.ID] = d
	}
	r.endpoints = netroute.BuildAdvertisedEndpoints(netroute.Discover(ctx), ln.Addr().(*net.TCPAddr).Port, "wss")
	mux := http.NewServeMux()
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
	r.srv = srv
	mux.HandleFunc("/pair", func(w http.ResponseWriter, req *http.Request) { r.pair(srv, w, req) })
	mux.HandleFunc("/ws", func(w http.ResponseWriter, req *http.Request) {
		token := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
		sum := digest(token)
		id := ""
		r.mu.Lock()
		if srv == r.srv && token != "" {
			for _, d := range r.devices {
				if d.Digest == sum {
					id = d.ID
					break
				}
			}
		}
		r.mu.Unlock()
		if id == "" {
			http.Error(w, "unauthorized", 401)
			return
		}
		a.server.ServeDevice(w, req, id, func() string {
			r.mu.Lock()
			defer r.mu.Unlock()
			if r.srv != srv {
				return ""
			}
			return r.devices[id].Access
		})
	})
	go func() {
		if err := srv.Serve(tls.NewListener(ln, a.p2pIdentity.ServerTLSConfig())); err != nil && !errors.Is(err, http.ErrServerClosed) {
			r.mu.Lock()
			if r.srv == srv {
				r.srv = nil
			}
			r.mu.Unlock()
			a.server.DeviceChanged("")
		}
	}()
	return nil
}
func (a *App) stopRemote() {
	r := &a.remote
	r.mu.Lock()
	srv := r.srv
	cc, engine := r.coord, r.engine
	r.coord = nil
	r.engine = nil
	r.srv = nil
	r.pending = nil
	r.invite = ""
	r.endpoints = nil
	r.mu.Unlock()
	if cc != nil {
		cc.Close()
	}
	if engine != nil {
		engine.CloseAll()
	}
	if srv != nil {
		_ = srv.Close()
		a.server.DeviceChanged("")
	}
}
func (r *remoteState) pair(srv *http.Server, w http.ResponseWriter, req *http.Request) {
	secret := strings.TrimPrefix(req.Header.Get("Authorization"), "Bearer ")
	r.mu.Lock()
	valid := r.srv == srv && r.invite != "" && r.invite == secret && time.Now().Before(r.deadline)
	r.mu.Unlock()
	if !valid {
		http.Error(w, "invalid invitation", 401)
		return
	}
	ws, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	defer ws.CloseNow()
	ws.SetReadLimit(4096)
	ctx, cancel := context.WithTimeout(req.Context(), 10*time.Second)
	defer cancel()
	_, data, err := ws.Read(ctx)
	if err != nil {
		return
	}
	var msg struct {
		ID     json.RawMessage
		Method string
		Params struct{ Name, Fingerprint string }
	}
	if json.Unmarshal(data, &msg) != nil || msg.Method != "device.pair" || len(msg.Params.Name) > 100 {
		return
	}
	token := rand.Text() + rand.Text()
	id := rand.Text()
	r.mu.Lock()
	if r.srv != srv || r.invite != secret || !time.Now().Before(r.deadline) {
		r.mu.Unlock()
		return
	}
	r.invite = ""
	r.pending = &store.Device{ID: id, Fingerprint: msg.Params.Fingerprint, Digest: digest(token), Name: msg.Params.Name, Access: "pending"}
	r.mu.Unlock()
	data, _ = json.Marshal(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]string{"id": id, "token": token}})
	_ = ws.Write(ctx, websocket.MessageText, data)
	_ = ws.Close(websocket.StatusNormalClosure, "await desktop confirmation")
}
func (a *App) registerRemote() {
	a.registerAppearance()
	r := &a.remote
	for _, method := range []string{"engine.coordinate", "device.invite", "device.list", "device.setAccess", "engine.setRemote"} {
		a.server.RegisterMethod(method, func(ctx context.Context, c *transport.ClientConn, raw json.RawMessage) (any, error) {
			if !c.Local() || !a.Info().DesktopManaged {
				return nil, protocol.NewRPCError(protocol.ErrCodePermissionDenied, "managed desktop only")
			}
			var p struct {
				ID, Access, URL, Token, Bearer string
				Enabled                        bool
			}
			if len(raw) > 0 {
				if err := transport.DecodeParams(raw, &p); err != nil {
					return nil, err
				}
			}
			if method == "engine.coordinate" {
				return a.coordinate(ctx, p.URL, p.Token, p.Bearer)
			}
			if method == "engine.setRemote" {
				if p.Enabled {
					if err := a.startRemote(ctx); err != nil {
						return nil, err
					}
				} else {
					a.stopRemote()
				}
				return a.activity(), nil
			}
			r.mu.Lock()
			defer r.mu.Unlock()
			if r.srv == nil {
				return nil, errors.New("remote access disabled")
			}
			if time.Now().After(r.deadline) {
				r.pending = nil
			}
			switch method {
			case "device.invite":
				if r.pending != nil {
					return nil, errors.New("resolve the pending request first")
				}
				r.invite = rand.Text()
				r.deadline = time.Now().Add(5 * time.Minute)
				var coord *p2p.CoordState
				if r.coord != nil {
					state := r.coord.State()
					coord = &state
				}
				payload, _ := json.Marshal(map[string]any{"coordinator": coord, "host": a.Info().NodeID, "urls": r.endpoints, "fingerprint": a.p2pIdentity.Fingerprint(), "invite": r.invite, "expires": r.deadline.UnixMilli()})
				png, err := qrcode.Encode(string(payload), qrcode.Medium, 384)
				if err != nil {
					return nil, err
				}
				return map[string]any{"code": string(payload), "image": "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)}, nil
			case "device.setAccess":
				d, ok := r.devices[p.ID]
				if r.pending != nil && r.pending.ID == p.ID {
					d = *r.pending
					ok = true
				}
				if !ok || (p.Access != "view" && p.Access != "control" && p.Access != "revoke") {
					return nil, errors.New("invalid device or access")
				}
				if p.Access != "revoke" && d.Fingerprint != "" {
					for _, old := range r.devices {
						if old.ID != d.ID && p2p.VerifyFingerprint(old.Fingerprint, d.Fingerprint) {
							return nil, errors.New("device already paired, revoke old pairing first")
						}
					}
				}
				if p.Access == "revoke" {
					if err := a.dropAppearanceGrant(ctx, d.ID); err != nil {
						return nil, err
					}
				}
				d.Access = p.Access
				if err := a.store.SaveDevice(d); err != nil {
					return nil, err
				}
				if r.pending != nil && r.pending.ID == p.ID {
					r.pending = nil
				}
				if p.Access == "revoke" {
					delete(r.devices, p.ID)
				} else {
					r.devices[p.ID] = d
				}
				r.mu.Unlock()
				a.server.DeviceChanged(p.ID)
				r.mu.Lock()
				return map[string]bool{"updated": true}, nil
			}
			devices := []store.Device{}
			if r.pending != nil {
				devices = append(devices, *r.pending)
			}
			for _, d := range r.devices {
				devices = append(devices, d)
			}
			return map[string]any{"devices": devices, "endpoints": r.endpoints}, nil
		})
	}
}

// Coordination is opt-in. Only the DTLS certificate explicitly confirmed on this
// desktop may open a session. The signaling service never receives a device grant.
func (a *App) coordinate(ctx context.Context, endpoint, token, bearer string) (any, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || (u.Scheme != "https" && !(u.Scheme == "http" && u.Hostname() == "127.0.0.1")) {
		return nil, errors.New("HTTPS coordinator required")
	}
	r := &a.remote
	r.mu.Lock()
	srv := r.srv
	eps := r.endpoints
	existing := r.coord
	r.mu.Unlock()
	if srv == nil {
		return nil, errors.New("enable remote first")
	}
	if existing != nil {
		return existing.State(), nil
	}
	engine, err := p2p.NewHostEngine(a.p2pIdentity, a.server, a.ptyMgr, nil, nil)
	if err != nil {
		return nil, err
	}
	engine.Authorize = func(fp string) (string, func() string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		if srv == r.srv && fp != "" {
			for id, d := range r.devices {
				if p2p.VerifyFingerprint(d.Fingerprint, fp) {
					return id, func() string {
						r.mu.Lock()
						defer r.mu.Unlock()
						if r.srv != srv {
							return ""
						}
						return r.devices[id].Access
					}
				}
			}
		}
		return "", nil
	}
	cc, err := p2p.NewCoordClient(p2p.CoordClientConfig{CoordURL: endpoint, DataDir: a.cfg.DataDir, Alias: a.cfg.NodeName, Role: "host", PairingToken: token, BearerToken: bearer, AdvertisedEndpoints: eps, Identity: a.p2pIdentity, HostEngine: engine})
	if err != nil {
		return nil, err
	}
	if err = cc.Start(context.Background()); err != nil {
		return nil, err
	}
	r.mu.Lock()
	if r.srv != srv || r.coord != nil {
		r.mu.Unlock()
		cc.Close()
		engine.CloseAll()
		return nil, errors.New("remote state changed")
	}
	r.coord = cc
	r.engine = engine
	r.mu.Unlock()
	return cc.State(), nil
}
