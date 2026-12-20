package daemon

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/prism-rover/prover/apps/daemon/internal/p2p"
	"github.com/prism-rover/prover/apps/daemon/internal/pty"
)

func TestPairedTerminalHandoff(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	app, err := Start(ctx, Options{DesktopManaged: true, DataDir: t.TempDir(), ConfigDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(context.Background())
	info := app.Info()
	dial := func(url, token string, allow bool) *websocket.Conn {
		t.Helper()
		client := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
			InsecureSkipVerify: true, // Test the exact pinned leaf instead of a CA.
			VerifyConnection: func(cs tls.ConnectionState) error {
				if p2p.FormatCertFingerprint(cs.PeerCertificates[0].Raw) != info.DTLSFingerprint {
					return fmt.Errorf("pin mismatch")
				}
				return nil
			}}}}
		ws, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"Authorization": {"Bearer " + token}}})
		if allow && err != nil {
			t.Fatal(err)
		}
		if !allow && err == nil {
			ws.CloseNow()
			t.Fatal("unexpected access")
		}
		if ws != nil {
			t.Cleanup(func() { ws.CloseNow() })
		}
		return ws
	}
	n := 0
	rpc := func(ws *websocket.Conn, method string, params any, allow bool) map[string]any {
		t.Helper()
		n++
		if err := wsjson.Write(ctx, ws, map[string]any{"jsonrpc": "2.0", "id": n, "method": method, "params": params}); err != nil {
			t.Fatal(err)
		}
		for {
			var msg struct {
				ID     int
				Result map[string]any
				Error  any
			}
			if err := wsjson.Read(ctx, ws, &msg); err != nil {
				t.Fatal(method, err)
			}
			if msg.ID != n {
				continue
			}
			if (msg.Error == nil) != allow {
				t.Fatal(method, msg.Error, msg.Result)
			}
			return msg.Result
		}
	}
	desktop := dial(info.LocalWSURL, info.AuthToken, true)
	defer desktop.CloseNow()
	enable := func(on bool) { rpc(desktop, "engine.setRemote", map[string]bool{"enabled": on}, true) }
	enable(true)
	port, err := app.store.RemotePort()
	if err != nil {
		t.Fatal(err)
	}
	base := fmt.Sprintf("wss://127.0.0.1:%d", port)
	dial(base+"/ws", info.AuthToken, false)
	inv := rpc(desktop, "device.invite", nil, true)
	var code struct{ Invite string }
	if err := json.Unmarshal([]byte(inv["code"].(string)), &code); err != nil {
		t.Fatal(err)
	}
	pair := dial(base+"/pair", code.Invite, true)
	creds := rpc(pair, "device.pair", map[string]string{"name": "phone"}, true)
	dial(base+"/pair", code.Invite, false)
	token := creds["token"].(string)
	dial(base+"/ws", token, false)
	change := func(role string) {
		rpc(desktop, "device.setAccess", map[string]any{"id": creds["id"], "access": role}, true)
	}
	change("view")
	phone := dial(base+"/ws", token, true)
	rpc(phone, "device.invite", nil, false)
	grant := map[string]any{"devices": []string{creds["id"].(string)}}
	rpc(phone, "appearance.configure", grant, false)
	rpc(phone, "appearance.get", nil, false)
	rpc(desktop, "appearance.configure", grant, true)
	pref := map[string]any{"value": map[string]string{"style": "glass"}}
	rpc(phone, "appearance.save", pref, false)
	saved := rpc(desktop, "appearance.save", pref, true)
	if got := rpc(phone, "appearance.get", nil, true); got["devices"] != nil || got["revision"] != saved["revision"] {
		t.Fatal(got)
	}

	rpc(phone, "repo.list", nil, true)
	rpc(phone, "fs.writeFile", nil, false)
	session, err := app.ptyMgr.Create(pty.CreateOptions{Shell: "/bin/sh"})
	if err != nil {
		t.Skip(err)
	}
	sid := session.Metadata().ID
	attach := map[string]any{"sessionId": sid}
	resize := map[string]any{"sessionId": sid, "cols": 80, "rows": 30}
	if rpc(desktop, "pty.attach", attach, true)["controlling"] != true {
		t.Fatal("owner")
	}
	if rpc(phone, "pty.attach", attach, true)["controlling"] != false {
		t.Fatal("viewer")
	}
	rpc(phone, "pty.takeControl", attach, false)
	change("control")
	rpc(phone, "appearance.save", pref, false)
	pref["revision"] = saved["revision"]
	pref["value"] = map[string]any{"style": "glass", "fontSize": 14}
	rpc(phone, "appearance.save", pref, false)
	pref["value"] = map[string]string{"style": "paper"}
	rpc(phone, "appearance.save", pref, true)
	rpc(desktop, "appearance.save", pref, false)
	rpc(desktop, "appearance.configure", map[string]any{"devices": []string{}}, true)
	rpc(phone, "appearance.get", nil, false)

	rpc(phone, "pty.resize", resize, false)
	rpc(phone, "pty.takeControl", attach, true)
	rpc(desktop, "pty.resize", resize, false)
	rpc(desktop, "pty.input", attach, false)
	rpc(phone, "pty.resize", resize, true)
	change("view")
	rpc(phone, "pty.resize", resize, false)
	rpc(phone, "pty.list", nil, true)
	rpc(desktop, "pty.takeControl", attach, true)
	enable(false)
	rpc(desktop, "pty.resize", resize, true)
	if !app.activity().Busy || app.activity().Remote {
		t.Fatal("terminal lost or listener active")
	}
	enable(true)
	phone = dial(base+"/ws", token, true)
	rpc(desktop, "appearance.configure", grant, true)
	rpc(desktop, "appearance.save", map[string]any{"value": map[string]string{"style": "mono"}}, true)
	change("revoke")
	if after := rpc(desktop, "appearance.get", nil, true); after["value"] != nil || after["devices"] != nil {
		t.Fatal("revoked grant retained", after)
	}
	for {
		if _, _, err := phone.Read(ctx); err != nil {
			break
		}
	}
	if ctx.Err() != nil {
		t.Fatal(ctx.Err())
	}
	dial(base+"/ws", token, false)
}
