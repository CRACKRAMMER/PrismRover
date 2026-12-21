// Package platform hosts only build-time trusted product contributions.
package platform

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed product.json
var data []byte

type Product struct {
	ProductID, DefaultRole, DefaultAgent, DefaultWorkspace string
	Features                                               struct{ CodingAgents, Git, Worktree, RemoteAccess, Automation, Terminal bool }
	Agents                                                 []Profile
	Services                                               []Service
	Tools                                                  []Tool
	Contexts                                               []string
	WorkspaceKinds                                         []string
}
type Profile struct {
	ReadOnly                          bool
	LocalActions                      bool
	ID, Name, Instructions            string
	Tools, Skills, Contexts           []string
	InputPerMillion, OutputPerMillion float64
}
type Service struct{ ID, Binary, SHA256, Protocol string }
type Tool struct {
	ID, Description, Service, Method, Permission, Risk string
	Parameters                                         map[string]any
	UI, Agent, Write                                   bool
	ApprovalFields                                     []string
	TimeoutSec                                         int
	schema                                             *jsonschema.Schema
}
type Snapshot struct {
	WorkspaceID string                     `json:"workspaceId"`
	ThreadID    string                     `json:"threadId"`
	Values      map[string]json.RawMessage `json:"values"`
}
type Scope struct {
	Workspace, Thread, Root string
	Context                 *Snapshot
}
type Registry struct {
	mu       sync.RWMutex
	tools    map[string]Tool
	disabled map[string]bool
}

var Current = func() Product {
	var p Product
	if err := json.Unmarshal(data, &p); err != nil || p.ProductID == "" {
		panic("invalid product profile")
	}
	return p
}()

func (p Product) Profile(id string) (Profile, bool) {
	for _, a := range p.Agents {
		if a.ID == id {
			return a, true
		}
	}
	return Profile{}, false
}
func (p Product) Validate(s *Snapshot, workspace, thread, agent string) error {
	if s == nil {
		return nil
	}
	b, err := json.Marshal(s)
	if err != nil || len(b) > 16384 || s.WorkspaceID != workspace || s.ThreadID != thread || thread == "" || len(s.Values) == 0 {
		return errors.New("invalid context scope or size")
	}
	profile, ok := p.Profile(agent)
	if !ok {
		return errors.New("agent does not support extension context")
	}
	for k, v := range s.Values {
		if !slices.Contains(p.Contexts, k) || !slices.Contains(profile.Contexts, k) || len(v) == 0 || v[0] != '{' {
			return errors.New("unsupported context provider")
		}
	}
	return nil
}
func (p Product) Allows(method string) bool {
	f := p.Features
	prefix, _, _ := strings.Cut(method, ".")
	switch prefix {
	case "git", "checkpoint", "review":
		return f.Git
	case "worktree":
		return method == "worktree.list" || f.Git && f.Worktree
	case "pty":
		return f.Terminal
	case "ssh", "port", "pair", "device":
		return method == "device.access" || f.RemoteAccess
	case "automation":
		return f.Automation
	}
	if method == "agent.saveProvider" || method == "agent.deleteProvider" {
		return f.CodingAgents
	}
	if method == "engine.setRemote" || method == "engine.coordinate" {
		return f.RemoteAccess
	}
	return true
}
func (t Tool) Wire() string { return strings.ReplaceAll(t.ID, ".", "__") }

var toolID = regexp.MustCompile(`^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$`)

func (r *Registry) Register(t Tool) error {
	if !toolID.MatchString(t.ID) || strings.Contains(t.ID, "__") || len(t.Wire()) > 64 || !toolID.MatchString(t.Permission) || t.Parameters["type"] != "object" || t.TimeoutSec < 0 || t.TimeoutSec > 60 || !slices.Contains([]string{"read", "write", "high"}, t.Risk) || t.Write != (t.Risk != "read") || !t.Agent && !t.UI {
		return errors.New("invalid tool declaration: " + t.ID)
	}
	c := jsonschema.NewCompiler()
	if err := c.AddResource("schema.json", t.Parameters); err != nil {
		return err
	}
	var err error
	if t.schema, err = c.Compile("schema.json"); err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.tools == nil {
		r.tools = map[string]Tool{}
		r.disabled = map[string]bool{}
	}
	if _, ok := r.tools[t.ID]; ok {
		return errors.New("duplicate tool")
	}
	r.tools[t.ID] = t
	return nil
}
func (r *Registry) Unregister(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.tools, id)
	delete(r.disabled, id)
}
func (r *Registry) Enable(id string, on bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, ok := r.tools[id]; ok {
		r.disabled[id] = !on
	}
}
func (r *Registry) Lookup(id string) (Tool, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	t, ok := r.tools[id]
	return t, ok && !r.disabled[id]
}
func (r *Registry) List(a Profile) []Tool {
	var ts []Tool
	for _, id := range a.Tools {
		if t, ok := r.Lookup(id); ok && t.Agent {
			ts = append(ts, t)
		}
	}
	return ts
}

type Host struct {
	Registry
	product  Product
	dir      string
	mu       sync.Mutex
	closed   bool
	pool     map[string]*worker
	services map[string]Service
}

func New(p Product, dir string) (*Host, error) {
	h := &Host{product: p, dir: dir, pool: map[string]*worker{}, services: map[string]Service{}}
	for _, s := range p.Services {
		if _, ok := h.services[s.ID]; ok || !toolID.MatchString(s.ID) || !binaryName.MatchString(s.Binary) || len(s.SHA256) != 64 || s.Protocol != "rpc1" && s.Protocol != "mcp" {
			return nil, errors.New("invalid service: " + s.ID)
		}
		h.services[s.ID] = s
	}
	for _, t := range p.Tools {
		if _, ok := h.services[t.Service]; !ok || t.Method == "" {
			return nil, errors.New("unknown tool service")
		}
		if err := h.Register(t); err != nil {
			return nil, err
		}
	}
	seen := map[string]bool{}
	for _, a := range p.Agents {
		if !toolID.MatchString(a.ID) || seen[a.ID] || strings.TrimSpace(a.Name) == "" {
			return nil, errors.New("invalid or duplicate agent")
		}
		seen[a.ID] = true
		if len(h.List(a)) != len(a.Tools) {
			return nil, errors.New("invalid profile tool list")
		}
	}
	return h, nil
}

// Execute validates the selected entry again after approval. A disabled or
// replaced tool never inherits an earlier grant.
func (h *Host) Execute(ctx context.Context, s Scope, t Tool, args map[string]any, authorize func(context.Context, Tool) error) (json.RawMessage, error) {
	if s.Workspace == "" || s.Root == "" || authorize == nil || t.schema == nil {
		return nil, errors.New("invalid execution scope")
	}
	if t.schema.Validate(args) != nil {
		return nil, fmt.Errorf("invalid arguments for %s", t.ID)
	}
	if err := authorize(ctx, t); err != nil {
		return nil, err
	}
	if active, ok := h.Lookup(t.ID); !ok || active.schema != t.schema {
		return nil, errors.New("tool unavailable")
	}
	timeout := t.TimeoutSec
	if timeout == 0 {
		timeout = 30
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeout)*time.Second)
	defer cancel()
	return h.invoke(ctx, s, h.services[t.Service], t.Method, args)
}
