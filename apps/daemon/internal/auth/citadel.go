package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// CitadelMaxClockSkewSeconds matches Citadel ForwardAuth v2 ±60s anti-replay window.
	CitadelMaxClockSkewSeconds int64 = 60
)

// CitadelConfig configures the Citadel Native authentication adapter.
// All endpoints and secrets are provided via runtime config/env (never hardcoded).
type CitadelConfig struct {
	AppID             string
	AppName           string
	PublicURL         string   // e.g. https://auth.example.com
	InternalURL       string   // e.g. http://127.0.0.1:8082 (optional when standalone)
	InternalSecret    string   // CITADEL_INTERNAL_SECRET (optional when standalone)
	HeaderHMACSecret  string   // CITADEL_HEADER_HMAC_SECRET (for Nginx ForwardAuth v2)
	CoordPublicURL    string   // e.g. https://coord.example.com
	CoordUpstreamURL  string   // e.g. http://127.0.0.1:8092
	OAuthRedirectURIs []string // e.g. prismrover://auth/callback, http://127.0.0.1:14291/auth/callback
	AutoRegister      bool
	AllowForwardAuth  bool
	HTTPClient        *http.Client
	Now               func() time.Time
	OnLog             func(format string, args ...any)
}

// CitadelProvider integrates natively with Citadel's OAuth2+PKCE, Token Introspection
// (/internal/v1/auth/introspect), UserInfo (/api/v1/oauth/userinfo), ForwardAuth v2
// HMAC-SHA256 headers, and non-blocking startup auto-registration (/internal/v1/apps/register).
type CitadelProvider struct {
	cfg    CitadelConfig
	client *http.Client
	nowFn  func() time.Time
}

// NewCitadelProvider constructs a Citadel Native AuthProvider.
func NewCitadelProvider(cfg CitadelConfig) (*CitadelProvider, error) {
	if strings.TrimSpace(cfg.AppID) == "" {
		cfg.AppID = "prismrover"
	}
	if strings.TrimSpace(cfg.AppName) == "" {
		cfg.AppName = "PrismRover"
	}
	cfg.PublicURL = strings.TrimRight(strings.TrimSpace(cfg.PublicURL), "/")
	cfg.InternalURL = strings.TrimRight(strings.TrimSpace(cfg.InternalURL), "/")
	if cfg.PublicURL == "" && cfg.InternalURL == "" && cfg.HeaderHMACSecret == "" {
		return nil, fmt.Errorf("citadel auth requires at least one of publicUrl, internalUrl, or headerHmacSecret")
	}
	if len(cfg.OAuthRedirectURIs) == 0 {
		cfg.OAuthRedirectURIs = []string{
			"prismrover://auth/callback",
			"http://127.0.0.1:14291/auth/callback",
		}
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &CitadelProvider{
		cfg:    cfg,
		client: client,
		nowFn:  nowFn,
	}, nil
}

func (c *CitadelProvider) Name() string { return "citadel" }

func (c *CitadelProvider) ClientID() string { return "cit_app_" + c.cfg.AppID }

// AuthorizeURL builds the Citadel OAuth2 Authorization Code + PKCE (S256) URL.
func (c *CitadelProvider) AuthorizeURL(state, codeChallenge, redirectURI string) string {
	base := c.cfg.PublicURL
	if base == "" {
		base = c.cfg.InternalURL
	}
	q := url.Values{}
	q.Set("response_type", "code")
	q.Set("client_id", c.ClientID())
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", "profile email")
	q.Set("state", state)
	q.Set("code_challenge", codeChallenge)
	q.Set("code_challenge_method", "S256")
	return base + "/oauth/authorize?" + q.Encode()
}

// AuthenticateRequest verifies either Bearer token (cit_at_* / cit_pat_*) or
// Nginx ForwardAuth v2 HMAC-SHA256 signed X-Citadel-* headers.
func (c *CitadelProvider) AuthenticateRequest(ctx context.Context, r *http.Request) (*Identity, error) {
	if tok := ExtractBearer(r); tok != "" {
		return c.AuthenticateToken(ctx, tok)
	}
	if c.cfg.AllowForwardAuth && c.cfg.HeaderHMACSecret != "" && r.Header.Get("X-Citadel-Signature") != "" {
		return VerifyCitadelForwardAuthV2(r, c.cfg.AppID, c.cfg.HeaderHMACSecret, c.nowFn())
	}
	return nil, ErrUnauthenticated
}

// AuthenticateToken validates a Citadel access token (cit_at_*) or PAT (cit_pat_*).
// Uses internal /internal/v1/auth/introspect when configured, falling back to
// public /api/v1/oauth/userinfo for standalone deployments.
func (c *CitadelProvider) AuthenticateToken(ctx context.Context, token string) (*Identity, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		return nil, ErrUnauthenticated
	}

	if c.cfg.InternalURL != "" && c.cfg.InternalSecret != "" {
		return c.introspectToken(ctx, token)
	}
	if c.cfg.PublicURL != "" {
		return c.fetchUserInfo(ctx, token)
	}
	return nil, ErrUnauthenticated
}

func (c *CitadelProvider) introspectToken(ctx context.Context, token string) (*Identity, error) {
	body, err := json.Marshal(map[string]string{
		"token":  token,
		"app_id": c.cfg.AppID,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.InternalURL+"/internal/v1/auth/introspect", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.InternalSecret)

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("citadel introspect: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, ErrUnauthenticated
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("citadel introspect HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}

	var parsed struct {
		Active    bool   `json:"active"`
		TokenKind string `json:"token_kind"`
		User      struct {
			ID         string `json:"id"`
			Email      string `json:"email"`
			Name       string `json:"name"`
			GlobalRole string `json:"global_role"`
		} `json:"user"`
		AppID      string   `json:"app_id"`
		AllowLogin bool     `json:"allow_login"`
		AllowAdmin bool     `json:"allow_admin"`
		AppRole    string   `json:"app_role"`
		Scopes     []string `json:"scopes"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode citadel introspect: %w", err)
	}
	if !parsed.Active || parsed.User.ID == "" {
		return nil, ErrUnauthenticated
	}
	if parsed.AppID != "" && parsed.AppID != c.cfg.AppID {
		return nil, ErrForbidden
	}
	if !parsed.AllowLogin && parsed.User.GlobalRole != "super_admin" {
		return nil, ErrForbidden
	}
	return &Identity{
		UserID:      parsed.User.ID,
		Email:       parsed.User.Email,
		Name:        parsed.User.Name,
		GlobalRole:  parsed.User.GlobalRole,
		AppRole:     parsed.AppRole,
		AllowLogin:  parsed.AllowLogin || parsed.User.GlobalRole == "super_admin",
		AllowAdmin:  parsed.AllowAdmin || parsed.User.GlobalRole == "super_admin",
		Permissions: parsed.Scopes,
		TokenKind:   parsed.TokenKind,
	}, nil
}

func (c *CitadelProvider) fetchUserInfo(ctx context.Context, token string) (*Identity, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.cfg.PublicURL+"/api/v1/oauth/userinfo", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("citadel userinfo: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, ErrUnauthenticated
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("citadel userinfo HTTP %d", resp.StatusCode)
	}

	var parsed struct {
		Sub        string `json:"sub"`
		ID         string `json:"id"`
		Email      string `json:"email"`
		Name       string `json:"name"`
		GlobalRole string `json:"global_role"`
		AppRole    string `json:"app_role"`
		AllowAdmin bool   `json:"allow_admin"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode citadel userinfo: %w", err)
	}
	uid := parsed.ID
	if uid == "" {
		uid = parsed.Sub
	}
	if uid == "" {
		return nil, ErrUnauthenticated
	}
	return &Identity{
		UserID:     uid,
		Email:      parsed.Email,
		Name:       parsed.Name,
		GlobalRole: parsed.GlobalRole,
		AppRole:    parsed.AppRole,
		AllowLogin: true,
		AllowAdmin: parsed.AllowAdmin || parsed.GlobalRole == "super_admin",
		TokenKind:  "oauth",
	}, nil
}

// ExchangeCode exchanges an OAuth2 authorization code + PKCE verifier via Citadel.
func (c *CitadelProvider) ExchangeCode(ctx context.Context, code, codeVerifier, redirectURI string) (*TokenExchangeResult, error) {
	endpoint := c.cfg.PublicURL + "/oauth/token"
	useInternal := false
	if c.cfg.InternalURL != "" && c.cfg.InternalSecret != "" {
		endpoint = c.cfg.InternalURL + "/internal/v1/oauth/token"
		useInternal = true
	}

	payload, err := json.Marshal(map[string]string{
		"grant_type":    "authorization_code",
		"client_id":     c.ClientID(),
		"code":          code,
		"redirect_uri":  redirectURI,
		"code_verifier": codeVerifier,
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if useInternal {
		req.Header.Set("Authorization", "Bearer "+c.cfg.InternalSecret)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("citadel token exchange: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusBadRequest {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return nil, fmt.Errorf("%w: %s", ErrUnauthenticated, strings.TrimSpace(string(raw)))
	}
	if resp.StatusCode == http.StatusForbidden {
		return nil, ErrForbidden
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("citadel token exchange HTTP %d", resp.StatusCode)
	}

	var parsed struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		ExpiresIn    int64  `json:"expires_in"`
		User         struct {
			ID         string `json:"id"`
			Email      string `json:"email"`
			Name       string `json:"name"`
			GlobalRole string `json:"global_role"`
		} `json:"user"`
		AppGrant struct {
			AllowAdmin bool   `json:"allow_admin"`
			AppRole    string `json:"app_role"`
		} `json:"app_grant"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&parsed); err != nil {
		return nil, fmt.Errorf("decode citadel token exchange: %w", err)
	}
	if parsed.AccessToken == "" || parsed.User.ID == "" {
		return nil, ErrUnauthenticated
	}
	return &TokenExchangeResult{
		AccessToken:  parsed.AccessToken,
		RefreshToken: parsed.RefreshToken,
		TokenType:    parsed.TokenType,
		ExpiresIn:    parsed.ExpiresIn,
		Identity: &Identity{
			UserID:     parsed.User.ID,
			Email:      parsed.User.Email,
			Name:       parsed.User.Name,
			GlobalRole: parsed.User.GlobalRole,
			AppRole:    parsed.AppGrant.AppRole,
			AllowLogin: true,
			AllowAdmin: parsed.AppGrant.AllowAdmin || parsed.User.GlobalRole == "super_admin",
			TokenKind:  "oauth",
		},
	}, nil
}

// Start launches non-blocking startup auto-registration against Citadel if configured.
func (c *CitadelProvider) Start(ctx context.Context) {
	if !c.cfg.AutoRegister || c.cfg.InternalURL == "" || c.cfg.InternalSecret == "" {
		return
	}
	go func() {
		backoff := time.Second
		for attempt := 0; attempt < 8; attempt++ {
			if err := c.RegisterApp(ctx); err == nil {
				if c.cfg.OnLog != nil {
					c.cfg.OnLog("citadel app %q registered cleanly", c.cfg.AppID)
				}
				return
			} else if c.cfg.OnLog != nil {
				c.cfg.OnLog("citadel auto-register attempt %d failed: %v", attempt+1, err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
				if backoff < 30*time.Second {
					backoff *= 2
				}
			}
		}
	}()
}

// RegisterApp idempotently registers PrismRover Coord with Citadel's /internal/v1/apps/register.
func (c *CitadelProvider) RegisterApp(ctx context.Context) error {
	upstream := strings.TrimSpace(c.cfg.CoordUpstreamURL)
	if upstream == "" {
		upstream = "http://127.0.0.1:8092"
	}
	payload := map[string]any{
		"app_id":                   c.cfg.AppID,
		"name":                     c.cfg.AppName,
		"description":              "PrismRover Zero-Log Coordination & Pure-P2P Signaling Node",
		"public_url":               c.cfg.CoordPublicURL,
		"api_origin":               c.cfg.CoordPublicURL,
		"upstream_url":             upstream,
		"health_url":               strings.TrimRight(upstream, "/") + "/healthz",
		"login_policy":             "grant_required",
		"registration_policy":      "disabled",
		"legacy_token_passthrough": false,
		"public_visible":           false,
		"oauth_redirect_uris":      c.cfg.OAuthRedirectURIs,
		"defined_roles": []map[string]any{
			{
				"role":        "member",
				"label":       "设备成员",
				"permissions": []string{"devices:read", "devices:write", "signal:connect"},
			},
			{
				"role":        "admin",
				"label":       "协调节点管理员",
				"permissions": []string{"admin:*", "devices:read", "devices:write", "devices:revoke", "tokens:create", "signal:connect"},
			},
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.cfg.InternalURL+"/internal/v1/apps/register", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.cfg.InternalSecret)

	resp, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(b)))
	}
	return nil
}

// ComputeCitadelSignatureV2 computes the canonical Citadel ForwardAuth v2 HMAC-SHA256 signature.
func ComputeCitadelSignatureV2(secret, ts, appID, userID, email, name, globalRole, appRole, allowAdmin, perms string) string {
	payload := "v2\n" +
		ts + "\n" +
		appID + "\n" +
		userID + "\n" +
		email + "\n" +
		name + "\n" +
		globalRole + "\n" +
		appRole + "\n" +
		allowAdmin + "\n" +
		perms
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(payload))
	return "v2=" + hex.EncodeToString(mac.Sum(nil))
}

// VerifyCitadelForwardAuthV2 validates Nginx ForwardAuth X-Citadel-* headers according
// to Citadel's canonical v2 HMAC-SHA256 protocol with ±60s anti-replay enforcement.
func VerifyCitadelForwardAuthV2(r *http.Request, expectedAppID, hmacSecret string, now time.Time) (*Identity, error) {
	if expectedAppID == "" || hmacSecret == "" {
		return nil, ErrUnauthenticated
	}
	tsStr := r.Header.Get("X-Citadel-Timestamp")
	appID := r.Header.Get("X-Citadel-App-ID")
	userID := r.Header.Get("X-Citadel-User-ID")
	email := r.Header.Get("X-Citadel-Email")
	name := r.Header.Get("X-Citadel-Name")
	globalRole := r.Header.Get("X-Citadel-Global-Role")
	appRole := r.Header.Get("X-Citadel-App-Role")
	allowAdminStr := r.Header.Get("X-Citadel-Allow-Admin")
	permsStr := r.Header.Get("X-Citadel-Permissions")
	sig := r.Header.Get("X-Citadel-Signature")

	if tsStr == "" || appID == "" || userID == "" || sig == "" {
		return nil, ErrUnauthenticated
	}
	if appID != expectedAppID {
		return nil, ErrForbidden
	}
	if allowAdminStr != "true" && allowAdminStr != "false" {
		return nil, ErrInvalidSignature
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return nil, ErrInvalidSignature
	}
	diff := now.Unix() - ts
	if diff < 0 {
		diff = -diff
	}
	if diff > CitadelMaxClockSkewSeconds {
		return nil, ErrReplayDetected
	}
	if !strings.HasPrefix(sig, "v2=") {
		return nil, ErrInvalidSignature
	}

	expectedSig := ComputeCitadelSignatureV2(hmacSecret, tsStr, appID, userID, email, name, globalRole, appRole, allowAdminStr, permsStr)
	if !hmac.Equal([]byte(sig), []byte(expectedSig)) {
		return nil, ErrInvalidSignature
	}

	var perms []string
	if permsStr != "" {
		for _, p := range strings.Split(permsStr, ",") {
			if p = strings.TrimSpace(p); p != "" {
				perms = append(perms, p)
			}
		}
	}
	return &Identity{
		UserID:      userID,
		Email:       email,
		Name:        name,
		GlobalRole:  globalRole,
		AppRole:     appRole,
		AllowLogin:  true,
		AllowAdmin:  allowAdminStr == "true" || globalRole == "super_admin",
		Permissions: perms,
		TokenKind:   "forward_auth",
	}, nil
}
