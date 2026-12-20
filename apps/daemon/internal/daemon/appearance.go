package daemon

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"regexp"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

// Only the portable preset is shared. Permissions are scoped to the current
// pairing id, never an alias or a client-supplied device identity.
type appearanceRecord struct {
	Revision string          `json:"revision"`
	Value    json.RawMessage `json:"value"`
	Devices  map[string]bool `json:"devices,omitempty"`
}

const appearanceKey = "appearance.v1"

var accentPattern = regexp.MustCompile("^#[0-9a-fA-F]{6}$")

func validAppearance(raw json.RawMessage) bool {
	if len(raw) == 0 || len(raw) > 65536 {
		return false
	}
	var data map[string]json.RawMessage
	if json.Unmarshal(raw, &data) != nil {
		return false
	}
	var style, accent string
	for key, val := range data {
		switch key {
		case "style":
			if json.Unmarshal(val, &style) != nil {
				return false
			}
		case "accent":
			if json.Unmarshal(val, &accent) != nil || !accentPattern.MatchString(accent) {
				return false
			}
		case "config":
			var config struct{ Version int }
			if json.Unmarshal(val, &config) != nil || config.Version != 1 {
				return false
			}
		default:
			return false
		}
	}
	switch style {
	case "custom":
		return data["config"] != nil
	case "rover", "core", "glass", "material", "fluent", "paper", "mono":
		return data["config"] == nil
	}
	return false
}

func (a *App) registerAppearance() {
	for _, method := range []string{"appearance.get", "appearance.save", "appearance.configure"} {
		a.server.RegisterMethod(method, func(ctx context.Context, c *transport.ClientConn, raw json.RawMessage) (any, error) {
			deny := protocol.NewRPCError(protocol.ErrCodePermissionDenied, "appearance sync not enabled for this device")
			if !a.Info().DesktopManaged || (!c.Local() && (c.PairedID() == "" || method == "appearance.configure")) {
				return nil, deny
			}
			var p struct {
				Devices  []string
				Revision string
				Value    json.RawMessage
			}
			if method != "appearance.get" {
				if len(raw) > 70000 {
					return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "appearance too large")
				}
				if err := transport.DecodeParams(raw, &p); err != nil {
					return nil, err
				}
			}
			// Serialize grants, revocation and compare-and-swap under the same lock.
			r := &a.remote
			r.mu.Lock()
			defer r.mu.Unlock()
			rec, err := a.loadAppearance(ctx)
			if err != nil {
				return nil, err
			}
			writable := c.Local()
			if !c.Local() {
				d, ok := r.devices[c.PairedID()]
				if !ok || r.srv == nil || !rec.Devices[d.ID] {
					return nil, deny
				}
				writable = d.Access == "control"
			}
			switch method {
			case "appearance.configure":
				rec.Devices = map[string]bool{}
				for _, id := range p.Devices {
					if _, ok := r.devices[id]; !ok || r.srv == nil {
						return nil, deny
					}
					rec.Devices[id] = true
				}
			case "appearance.save":
				if !writable || len(rec.Devices) == 0 {
					return nil, deny
				}
				if p.Revision != rec.Revision {
					return nil, protocol.NewRPCError(protocol.ErrCodeConflict, "appearance changed")
				}
				if !validAppearance(p.Value) {
					return nil, protocol.NewRPCError(protocol.ErrCodeInvalidParams, "invalid appearance")
				}
				rec.Revision = rand.Text()
				rec.Value = p.Value
			}
			if method != "appearance.get" {
				if err := a.storeAppearance(ctx, rec); err != nil {
					return nil, err
				}
			}
			if !c.Local() {
				rec.Devices = nil
			}
			return struct {
				appearanceRecord
				Writable bool `json:"writable"`
			}{rec, writable}, nil
		})
	}
}

// Callers hold remote.mu so revocation cannot race with a write or regrant.
func (a *App) loadAppearance(ctx context.Context) (appearanceRecord, error) {
	var rec appearanceRecord
	str, err := a.store.GetMeta(ctx, appearanceKey)
	if errors.Is(err, store.ErrNotFound) {
		return rec, nil
	}
	if err != nil {
		return rec, err
	}
	err = json.Unmarshal([]byte(str), &rec)
	return rec, err
}

func (a *App) storeAppearance(ctx context.Context, rec appearanceRecord) error {
	if len(rec.Devices) == 0 {
		rec = appearanceRecord{}
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return a.store.SetMeta(ctx, appearanceKey, string(encoded))
}

func (a *App) dropAppearanceGrant(ctx context.Context, id string) error {
	rec, err := a.loadAppearance(ctx)
	if err != nil || !rec.Devices[id] {
		return err
	}
	delete(rec.Devices, id)
	return a.storeAppearance(ctx, rec)
}
