package auth

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// OIDCConfig configures the optional generic OIDC / OAuth2 PKCE + JWKS provider
// for open-source users who deploy prover-coord without Citadel.
type OIDCConfig struct {
	IssuerURL  string
	ClientID   string
	Audience   string
	AdminRole  string // role/group claim value granting coord admin rights (default "admin")
	HTTPClient *http.Client
	Now        func() time.Time
}

type oidcDiscovery struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	JWKSURI               string `json:"jwks_uri"`
}

// OIDCProvider implements local JWKS JWT verification (RS256, ES256, EdDSA) and PKCE exchange.
type OIDCProvider struct {
	cfg    OIDCConfig
	client *http.Client
	nowFn  func() time.Time

	mu        sync.RWMutex
	discovery *oidcDiscovery
	keys      map[string]crypto.PublicKey
	jwksAt    time.Time
}

// NewOIDCProvider constructs an OIDC/JWKS AuthProvider.
func NewOIDCProvider(cfg OIDCConfig) (*OIDCProvider, error) {
	cfg.IssuerURL = strings.TrimRight(strings.TrimSpace(cfg.IssuerURL), "/")
	if cfg.IssuerURL == "" {
		return nil, fmt.Errorf("oidc issuerUrl is required")
	}
	if strings.TrimSpace(cfg.ClientID) == "" {
		return nil, fmt.Errorf("oidc clientId is required")
	}
	if cfg.Audience == "" {
		cfg.Audience = cfg.ClientID
	}
	if cfg.AdminRole == "" {
		cfg.AdminRole = "admin"
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return &OIDCProvider{
		cfg:    cfg,
		client: client,
		nowFn:  nowFn,
		keys:   make(map[string]crypto.PublicKey),
	}, nil
}

func (o *OIDCProvider) Name() string          { return "oidc" }
func (o *OIDCProvider) Start(context.Context) {}

func (o *OIDCProvider) AuthorizeURL(state, codeChallenge, redirectURI string) string {
	o.mu.RLock()
	authEP := ""
	if o.discovery != nil {
		authEP = o.discovery.AuthorizationEndpoint
	}
	o.mu.RUnlock()
	if authEP == "" {
		authEP = o.cfg.IssuerURL + "/authorize"
	}
	q := url.Values{}
	q.Set("response_type", "code")
	q.Set("client_id", o.cfg.ClientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", "openid profile email")
	q.Set("state", state)
	q.Set("code_challenge", codeChallenge)
	q.Set("code_challenge_method", "S256")
	return authEP + "?" + q.Encode()
}

func (o *OIDCProvider) AuthenticateRequest(ctx context.Context, r *http.Request) (*Identity, error) {
	tok := ExtractBearer(r)
	if tok == "" {
		return nil, ErrUnauthenticated
	}
	return o.AuthenticateToken(ctx, tok)
}

func (o *OIDCProvider) AuthenticateToken(ctx context.Context, rawJWT string) (*Identity, error) {
	parts := strings.Split(strings.TrimSpace(rawJWT), ".")
	if len(parts) != 3 {
		return nil, ErrUnauthenticated
	}
	hdrBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, ErrUnauthenticated
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, ErrUnauthenticated
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, ErrUnauthenticated
	}

	var hdr struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	if err := json.Unmarshal(hdrBytes, &hdr); err != nil {
		return nil, ErrInvalidSignature
	}

	pub, err := o.resolveKey(ctx, hdr.Kid)
	if err != nil {
		return nil, err
	}

	signingInput := []byte(parts[0] + "." + parts[1])
	if err := verifyJWTSignature(hdr.Alg, pub, signingInput, sigBytes); err != nil {
		return nil, err
	}

	var claims struct {
		Iss    string   `json:"iss"`
		Sub    string   `json:"sub"`
		Aud    any      `json:"aud"`
		Exp    int64    `json:"exp"`
		Nbf    int64    `json:"nbf"`
		Email  string   `json:"email"`
		Name   string   `json:"name"`
		Role   string   `json:"role"`
		Roles  []string `json:"roles"`
		Groups []string `json:"groups"`
	}
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, ErrInvalidSignature
	}
	nowUnix := o.nowFn().Unix()
	if claims.Sub == "" {
		return nil, ErrUnauthenticated
	}
	if claims.Iss != "" && strings.TrimRight(claims.Iss, "/") != o.cfg.IssuerURL {
		return nil, ErrInvalidSignature
	}
	if claims.Exp > 0 && nowUnix >= claims.Exp+30 {
		return nil, ErrUnauthenticated
	}
	if claims.Nbf > 0 && nowUnix+30 < claims.Nbf {
		return nil, ErrUnauthenticated
	}
	if o.cfg.Audience != "" && claims.Aud != nil && !audContains(claims.Aud, o.cfg.Audience) {
		return nil, ErrForbidden
	}

	isAdmin := strings.EqualFold(claims.Role, o.cfg.AdminRole)
	for _, r := range append(append([]string(nil), claims.Roles...), claims.Groups...) {
		if strings.EqualFold(r, o.cfg.AdminRole) {
			isAdmin = true
			break
		}
	}

	return &Identity{
		UserID:     claims.Sub,
		Email:      claims.Email,
		Name:       claims.Name,
		GlobalRole: claims.Role,
		AppRole:    claims.Role,
		AllowLogin: true,
		AllowAdmin: isAdmin,
		TokenKind:  "oidc",
	}, nil
}

func (o *OIDCProvider) ExchangeCode(ctx context.Context, code, codeVerifier, redirectURI string) (*TokenExchangeResult, error) {
	disc, err := o.ensureDiscovery(ctx)
	if err != nil {
		return nil, err
	}
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("client_id", o.cfg.ClientID)
	form.Set("code", code)
	form.Set("redirect_uri", redirectURI)
	form.Set("code_verifier", codeVerifier)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, disc.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := o.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, ErrUnauthenticated
	}
	var tok struct {
		AccessToken  string `json:"access_token"`
		IDToken      string `json:"id_token"`
		RefreshToken string `json:"refresh_token"`
		TokenType    string `json:"token_type"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&tok); err != nil {
		return nil, err
	}
	jwtToVerify := tok.IDToken
	if jwtToVerify == "" {
		jwtToVerify = tok.AccessToken
	}
	ident, err := o.AuthenticateToken(ctx, jwtToVerify)
	if err != nil {
		return nil, err
	}
	return &TokenExchangeResult{
		AccessToken:  jwtToVerify,
		RefreshToken: tok.RefreshToken,
		TokenType:    tok.TokenType,
		ExpiresIn:    tok.ExpiresIn,
		Identity:     ident,
	}, nil
}

func (o *OIDCProvider) ensureDiscovery(ctx context.Context) (*oidcDiscovery, error) {
	o.mu.RLock()
	d := o.discovery
	o.mu.RUnlock()
	if d != nil {
		return d, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, o.cfg.IssuerURL+"/.well-known/openid-configuration", nil)
	if err != nil {
		return nil, err
	}
	resp, err := o.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch oidc discovery: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("oidc discovery HTTP %d", resp.StatusCode)
	}
	var disc oidcDiscovery
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&disc); err != nil {
		return nil, err
	}
	o.mu.Lock()
	o.discovery = &disc
	o.mu.Unlock()
	return &disc, nil
}

func (o *OIDCProvider) resolveKey(ctx context.Context, kid string) (crypto.PublicKey, error) {
	o.mu.RLock()
	fresh := o.nowFn().Sub(o.jwksAt) < 10*time.Minute
	key, ok := o.keys[kid]
	if !ok && kid == "" && len(o.keys) == 1 {
		for _, k := range o.keys {
			key, ok = k, true
		}
	}
	o.mu.RUnlock()
	if ok && fresh {
		return key, nil
	}
	if err := o.refreshJWKS(ctx); err != nil {
		return nil, err
	}
	o.mu.RLock()
	defer o.mu.RUnlock()
	if k, found := o.keys[kid]; found {
		return k, nil
	}
	if kid == "" && len(o.keys) == 1 {
		for _, k := range o.keys {
			return k, nil
		}
	}
	return nil, ErrInvalidSignature
}

func (o *OIDCProvider) refreshJWKS(ctx context.Context) error {
	disc, err := o.ensureDiscovery(ctx)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, disc.JWKSURI, nil)
	if err != nil {
		return err
	}
	resp, err := o.client.Do(req)
	if err != nil {
		return fmt.Errorf("fetch jwks: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("jwks HTTP %d", resp.StatusCode)
	}
	var jwks struct {
		Keys []struct {
			Kty string `json:"kty"`
			Kid string `json:"kid"`
			Crv string `json:"crv"`
			X   string `json:"x"`
			Y   string `json:"y"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256*1024)).Decode(&jwks); err != nil {
		return err
	}
	parsed := make(map[string]crypto.PublicKey, len(jwks.Keys))
	for _, k := range jwks.Keys {
		switch k.Kty {
		case "RSA":
			nb, err1 := base64.RawURLEncoding.DecodeString(k.N)
			eb, err2 := base64.RawURLEncoding.DecodeString(k.E)
			if err1 == nil && err2 == nil {
				parsed[k.Kid] = &rsa.PublicKey{
					N: new(big.Int).SetBytes(nb),
					E: int(new(big.Int).SetBytes(eb).Int64()),
				}
			}
		case "EC":
			if k.Crv == "P-256" {
				xb, err1 := base64.RawURLEncoding.DecodeString(k.X)
				yb, err2 := base64.RawURLEncoding.DecodeString(k.Y)
				if err1 == nil && err2 == nil {
					parsed[k.Kid] = &ecdsa.PublicKey{
						Curve: elliptic.P256(),
						X:     new(big.Int).SetBytes(xb),
						Y:     new(big.Int).SetBytes(yb),
					}
				}
			}
		case "OKP":
			if k.Crv == "Ed25519" {
				xb, err1 := base64.RawURLEncoding.DecodeString(k.X)
				if err1 == nil && len(xb) == ed25519.PublicKeySize {
					parsed[k.Kid] = ed25519.PublicKey(xb)
				}
			}
		}
	}
	o.mu.Lock()
	o.keys = parsed
	o.jwksAt = o.nowFn()
	o.mu.Unlock()
	return nil
}

func verifyJWTSignature(alg string, pub crypto.PublicKey, input, sig []byte) error {
	switch alg {
	case "RS256":
		rsaPub, ok := pub.(*rsa.PublicKey)
		if !ok {
			return ErrInvalidSignature
		}
		sum := sha256.Sum256(input)
		if err := rsa.VerifyPKCS1v15(rsaPub, crypto.SHA256, sum[:], sig); err != nil {
			return ErrInvalidSignature
		}
		return nil
	case "ES256":
		ecPub, ok := pub.(*ecdsa.PublicKey)
		if !ok || len(sig) != 64 {
			return ErrInvalidSignature
		}
		sum := sha256.Sum256(input)
		r := new(big.Int).SetBytes(sig[:32])
		s := new(big.Int).SetBytes(sig[32:])
		if !ecdsa.Verify(ecPub, sum[:], r, s) {
			return ErrInvalidSignature
		}
		return nil
	case "EdDSA":
		edPub, ok := pub.(ed25519.PublicKey)
		if !ok || !ed25519.Verify(edPub, input, sig) {
			return ErrInvalidSignature
		}
		return nil
	default:
		return ErrInvalidSignature
	}
}

func audContains(aud any, want string) bool {
	switch v := aud.(type) {
	case string:
		return v == want
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok && s == want {
				return true
			}
		}
	}
	return false
}
