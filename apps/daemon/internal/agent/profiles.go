package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Supported API Profile protocols (SPEC.md §5.4).
const (
	APIProtocolOpenAICompat = "openai_compat"
	APIProtocolAnthropic    = "anthropic"
	APIProtocolGemini       = "gemini"
)

const apiProfilesFileName = "api_profiles.json"

var envVarRefRE = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$`)

// storedAPIProfile is the host-local 0600 persisted representation (including raw apiKey / ${ENV_VAR}).
// It is NEVER sent to prover-coord or exposed unmasked over RPC.
type storedAPIProfile struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Protocol       string `json:"protocol"`
	BaseURL        string `json:"baseUrl"`
	APIKey         string `json:"apiKey,omitempty"`
	Model          string `json:"model"`
	MaxTokens      int    `json:"maxTokens"`
	ContextWindow  int    `json:"contextWindow"`
	CLIPassthrough bool   `json:"cliPassthrough"`
	CreatedAt      string `json:"createdAt"`
	UpdatedAt      string `json:"updatedAt"`
}

func (p storedAPIProfile) toPublic() protocol.APIProfile {
	return protocol.APIProfile{
		ID:             p.ID,
		Name:           p.Name,
		Protocol:       p.Protocol,
		BaseURL:        p.BaseURL,
		APIKeyMasked:   MaskAPIKey(p.APIKey),
		HasAPIKey:      strings.TrimSpace(p.APIKey) != "",
		Model:          p.Model,
		MaxTokens:      p.MaxTokens,
		ContextWindow:  p.ContextWindow,
		CLIPassthrough: p.CLIPassthrough,
		CreatedAt:      p.CreatedAt,
		UpdatedAt:      p.UpdatedAt,
	}
}

// MaskAPIKey returns a redacted display form of an API key.
// Environment variable references like "${OPENAI_API_KEY}" remain visible as references
// without revealing their resolved runtime values.
func MaskAPIKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if envVarRefRE.MatchString(s) {
		return s
	}
	if len(s) <= 8 {
		return "••••••••"
	}
	return s[:4] + "••••" + s[len(s)-4:]
}

// ResolveAPIKey resolves literal keys or "${ENV_VAR}" references at execution time.
func ResolveAPIKey(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if m := envVarRefRE.FindStringSubmatch(s); len(m) == 2 {
		return strings.TrimSpace(os.Getenv(m[1]))
	}
	return s
}

func validAPIProtocol(p string) bool {
	switch p {
	case APIProtocolOpenAICompat, APIProtocolAnthropic, APIProtocolGemini:
		return true
	default:
		return false
	}
}

func defaultBaseURLForProtocol(proto string) string {
	switch proto {
	case APIProtocolAnthropic:
		return "https://api.anthropic.com"
	case APIProtocolGemini:
		return "https://generativelanguage.googleapis.com"
	default:
		return "https://api.openai.com"
	}
}

// ProfileStore manages host-local 0600 named API Profiles.
type ProfileStore struct {
	mu       sync.RWMutex
	filePath string
	profiles map[string]storedAPIProfile
	client   *http.Client
}

// NewProfileStore loads (or initializes) host-local API profiles at <dir>/api_profiles.json.
// If dir is empty, the store operates purely in memory (useful in tests).
func NewProfileStore(dir string) (*ProfileStore, error) {
	ps := &ProfileStore{
		profiles: make(map[string]storedAPIProfile),
		client:   &http.Client{Timeout: 15 * time.Second},
	}
	if strings.TrimSpace(dir) != "" {
		ps.filePath = filepath.Join(dir, apiProfilesFileName)
		if err := ps.load(); err != nil {
			return nil, err
		}
	}
	return ps, nil
}

func (ps *ProfileStore) load() error {
	raw, err := os.ReadFile(ps.filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read api profiles %s: %w", ps.filePath, err)
	}
	var list []storedAPIProfile
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("parse api profiles %s: %w", ps.filePath, err)
	}
	for _, p := range list {
		if p.ID != "" {
			ps.profiles[p.ID] = p
		}
	}
	return nil
}

func (ps *ProfileStore) saveLocked() error {
	if ps.filePath == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(ps.filePath), 0o700); err != nil {
		return fmt.Errorf("create api profiles dir: %w", err)
	}
	list := make([]storedAPIProfile, 0, len(ps.profiles))
	for _, p := range ps.profiles {
		list = append(list, p)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt < list[j].CreatedAt })
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	tmp := ps.filePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("write temp api profiles: %w", err)
	}
	if err := os.Chmod(tmp, 0o600); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, ps.filePath); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("atomic rename api profiles: %w", err)
	}
	return nil
}

// List returns all profiles with API keys strictly masked.
func (ps *ProfileStore) List() []protocol.APIProfile {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	out := make([]protocol.APIProfile, 0, len(ps.profiles))
	for _, p := range ps.profiles {
		out = append(out, p.toPublic())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].Name < out[j].Name
	})
	return out
}

func (ps *ProfileStore) getRaw(id string) (storedAPIProfile, bool) {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	p, ok := ps.profiles[id]
	return p, ok
}

func (ps *ProfileStore) defaultProfileForAPI() (storedAPIProfile, bool) {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	var list []storedAPIProfile
	for _, p := range ps.profiles {
		list = append(list, p)
	}
	if len(list) == 0 {
		return storedAPIProfile{}, false
	}
	sort.Slice(list, func(i, j int) bool { return list[i].CreatedAt < list[j].CreatedAt })
	return list[0], true
}

// Upsert validates and persists a named API profile with 0600 permissions.
// When updating an existing profile without supplying apiKey, the existing key is preserved.
func (ps *ProfileStore) Upsert(params protocol.ProviderUpsertProfileParams) (protocol.APIProfile, error) {
	name := strings.TrimSpace(params.Name)
	if name == "" {
		return protocol.APIProfile{}, invalidf("name is required")
	}
	proto := strings.TrimSpace(params.Protocol)
	if proto == "" {
		proto = APIProtocolOpenAICompat
	}
	if !validAPIProtocol(proto) {
		return protocol.APIProfile{}, invalidf("invalid protocol %q (want openai_compat | anthropic | gemini)", proto)
	}
	baseURL := strings.TrimRight(strings.TrimSpace(params.BaseURL), "/")
	if baseURL == "" {
		baseURL = defaultBaseURLForProtocol(proto)
	}
	if !strings.HasPrefix(baseURL, "http://") && !strings.HasPrefix(baseURL, "https://") {
		return protocol.APIProfile{}, invalidf("baseUrl must start with http:// or https://")
	}
	model := strings.TrimSpace(params.Model)
	if model == "" {
		return protocol.APIProfile{}, invalidf("model is required")
	}

	ps.mu.Lock()
	defer ps.mu.Unlock()

	id := strings.TrimSpace(params.ID)
	now := nowUTC()
	var prev storedAPIProfile
	var existed bool
	if id != "" {
		prev, existed = ps.profiles[id]
	} else {
		id = newID("prof")
	}

	apiKey := strings.TrimSpace(params.APIKey)
	if apiKey == "" && existed {
		apiKey = prev.APIKey
	}
	maxTokens := params.MaxTokens
	if maxTokens <= 0 {
		if existed && prev.MaxTokens > 0 {
			maxTokens = prev.MaxTokens
		} else {
			maxTokens = 4096
		}
	}
	ctxWindow := params.ContextWindow
	if ctxWindow <= 0 {
		if existed && prev.ContextWindow > 0 {
			ctxWindow = prev.ContextWindow
		} else {
			ctxWindow = 128000
		}
	}
	passthrough := prev.CLIPassthrough
	if params.CLIPassthrough != nil {
		passthrough = *params.CLIPassthrough
	}
	createdAt := now
	if existed && prev.CreatedAt != "" {
		createdAt = prev.CreatedAt
	}

	rec := storedAPIProfile{
		ID:             id,
		Name:           name,
		Protocol:       proto,
		BaseURL:        baseURL,
		APIKey:         apiKey,
		Model:          model,
		MaxTokens:      maxTokens,
		ContextWindow:  ctxWindow,
		CLIPassthrough: passthrough,
		CreatedAt:      createdAt,
		UpdatedAt:      now,
	}
	ps.profiles[id] = rec
	if err := ps.saveLocked(); err != nil {
		return protocol.APIProfile{}, err
	}
	return rec.toPublic(), nil
}

// Delete removes a named API profile from host storage.
func (ps *ProfileStore) Delete(id string) (bool, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return false, invalidf("id is required")
	}
	ps.mu.Lock()
	defer ps.mu.Unlock()
	if _, ok := ps.profiles[id]; !ok {
		return false, nil
	}
	delete(ps.profiles, id)
	if err := ps.saveLocked(); err != nil {
		return false, err
	}
	return true, nil
}

// CLIPassthroughEnv builds environment variable overrides for claude_code or codex
// when an API profile with cliPassthrough is selected (explicitly via profileID
// or automatically matching the CLI's native protocol).
func (ps *ProfileStore) CLIPassthroughEnv(providerName, profileID string) map[string]string {
	if ps == nil {
		return nil
	}
	var prof storedAPIProfile
	var found bool

	if strings.TrimSpace(profileID) != "" {
		p, ok := ps.getRaw(profileID)
		if ok && p.CLIPassthrough {
			prof, found = p, true
		}
	} else {
		wantProto := ""
		switch providerName {
		case "claude_code":
			wantProto = APIProtocolAnthropic
		case "codex":
			wantProto = APIProtocolOpenAICompat
		}
		if wantProto != "" {
			ps.mu.RLock()
			var matches []storedAPIProfile
			for _, p := range ps.profiles {
				if p.CLIPassthrough && p.Protocol == wantProto {
					matches = append(matches, p)
				}
			}
			ps.mu.RUnlock()
			if len(matches) > 0 {
				sort.Slice(matches, func(i, j int) bool { return matches[i].UpdatedAt > matches[j].UpdatedAt })
				prof, found = matches[0], true
			}
		}
	}
	if !found {
		return nil
	}

	env := make(map[string]string)
	resolvedKey := ResolveAPIKey(prof.APIKey)
	switch providerName {
	case "claude_code":
		if prof.BaseURL != "" {
			env["ANTHROPIC_BASE_URL"] = prof.BaseURL
		}
		if resolvedKey != "" {
			env["ANTHROPIC_API_KEY"] = resolvedKey
		}
	case "codex":
		if prof.BaseURL != "" {
			env["OPENAI_BASE_URL"] = prof.BaseURL
		}
		if resolvedKey != "" {
			env["OPENAI_API_KEY"] = resolvedKey
		}
	}
	if len(env) == 0 {
		return nil
	}
	return env
}

// Test probes connectivity and latency for a stored profile or ad-hoc config.
func (ps *ProfileStore) Test(ctx context.Context, params protocol.ProviderTestProfileParams) (protocol.ProviderTestProfileResult, error) {
	proto := strings.TrimSpace(params.Protocol)
	baseURL := strings.TrimRight(strings.TrimSpace(params.BaseURL), "/")
	rawKey := strings.TrimSpace(params.APIKey)
	model := strings.TrimSpace(params.Model)

	if strings.TrimSpace(params.ID) != "" {
		rec, ok := ps.getRaw(strings.TrimSpace(params.ID))
		if !ok {
			return protocol.ProviderTestProfileResult{}, protocol.NewRPCError(protocol.ErrCodeNotFound, "api profile not found: "+params.ID)
		}
		if proto == "" {
			proto = rec.Protocol
		}
		if baseURL == "" {
			baseURL = rec.BaseURL
		}
		if rawKey == "" {
			rawKey = rec.APIKey
		}
		if model == "" {
			model = rec.Model
		}
	}
	if proto == "" {
		proto = APIProtocolOpenAICompat
	}
	if !validAPIProtocol(proto) {
		return protocol.ProviderTestProfileResult{}, invalidf("invalid protocol %q", proto)
	}
	if baseURL == "" {
		baseURL = defaultBaseURLForProtocol(proto)
	}
	key := ResolveAPIKey(rawKey)

	var reqURL string
	switch proto {
	case APIProtocolAnthropic:
		if strings.HasSuffix(baseURL, "/v1") {
			reqURL = baseURL + "/models"
		} else {
			reqURL = baseURL + "/v1/models"
		}
	case APIProtocolGemini:
		if strings.HasSuffix(baseURL, "/v1beta") {
			reqURL = baseURL + "/models"
		} else {
			reqURL = baseURL + "/v1beta/models"
		}
	default:
		if strings.HasSuffix(baseURL, "/v1") {
			reqURL = baseURL + "/models"
		} else {
			reqURL = baseURL + "/v1/models"
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return protocol.ProviderTestProfileResult{}, invalidf("invalid baseUrl: %v", err)
	}
	switch proto {
	case APIProtocolAnthropic:
		req.Header.Set("anthropic-version", "2023-06-01")
		if key != "" {
			req.Header.Set("x-api-key", key)
		}
	case APIProtocolGemini:
		if key != "" {
			req.Header.Set("x-goog-api-key", key)
		}
	default:
		if key != "" {
			req.Header.Set("Authorization", "Bearer "+key)
		}
	}

	start := time.Now()
	resp, err := ps.client.Do(req)
	rtt := time.Since(start).Milliseconds()
	if err != nil {
		return protocol.ProviderTestProfileResult{
			OK:      false,
			RTTMs:   rtt,
			Model:   model,
			Message: err.Error(),
		}, nil
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 2<<20))

	ok := resp.StatusCode >= 200 && resp.StatusCode < 300
	var listed *bool
	if ok && model != "" {
		var catalog struct {
			Data   []struct{ ID string }
			Models []struct{ Name string }
		}
		if json.Unmarshal(body, &catalog) == nil && (catalog.Data != nil || catalog.Models != nil) {
			found := false
			for _, item := range catalog.Data {
				if item.ID == model {
					found = true
				}
			}
			for _, item := range catalog.Models {
				if strings.TrimPrefix(item.Name, "models/") == strings.TrimPrefix(model, "models/") {
					found = true
				}
			}
			listed = &found
		}
	}
	msg := "Connected"
	if !ok {
		msg = fmt.Sprintf("HTTP %d: %s", resp.StatusCode, truncate(strings.TrimSpace(string(body)), 200))
	}
	return protocol.ProviderTestProfileResult{
		ModelListed: listed,
		OK:          ok,
		RTTMs:       rtt,
		StatusCode:  resp.StatusCode,
		Model:       model,
		Message:     msg,
	}, nil
}
