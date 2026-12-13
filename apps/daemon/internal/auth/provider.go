package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"strings"
)

var (
	// ErrUnauthenticated indicates missing, invalid, or expired credentials.
	ErrUnauthenticated = errors.New("auth: unauthenticated")
	// ErrForbidden indicates valid identity without required application/admin grant.
	ErrForbidden = errors.New("auth: forbidden")
	// ErrInvalidSignature indicates an HMAC or JWT signature verification failure.
	ErrInvalidSignature = errors.New("auth: invalid signature")
	// ErrReplayDetected indicates a timestamp outside the allowed anti-replay window.
	ErrReplayDetected = errors.New("auth: timestamp outside replay window")
)

// Identity represents a verified human or PAT user identity from Citadel or OIDC.
type Identity struct {
	UserID      string   `json:"userId"`
	Email       string   `json:"email"`
	Name        string   `json:"name"`
	GlobalRole  string   `json:"globalRole"`
	AppRole     string   `json:"appRole"`
	AllowLogin  bool     `json:"allowLogin"`
	AllowAdmin  bool     `json:"allowAdmin"`
	Permissions []string `json:"permissions,omitempty"`
	TokenKind   string   `json:"tokenKind"` // pat | oauth | forward_auth | oidc
}

// IsAdmin returns true if the identity has administrative privileges for PrismRover.
func (id *Identity) IsAdmin() bool {
	if id == nil {
		return false
	}
	return id.AllowAdmin || id.GlobalRole == "super_admin" || id.AppRole == "admin"
}

// TokenExchangeResult holds the OAuth2 PKCE token exchange response.
type TokenExchangeResult struct {
	AccessToken  string    `json:"accessToken"`
	RefreshToken string    `json:"refreshToken,omitempty"`
	TokenType    string    `json:"tokenType"`
	ExpiresIn    int64     `json:"expiresIn"`
	Identity     *Identity `json:"identity"`
}

// Provider abstracts pluggable human authentication backends (Citadel Native or generic OIDC/JWKS).
type Provider interface {
	Name() string
	AuthenticateRequest(ctx context.Context, r *http.Request) (*Identity, error)
	AuthenticateToken(ctx context.Context, token string) (*Identity, error)
	AuthorizeURL(state, codeChallenge, redirectURI string) string
	ExchangeCode(ctx context.Context, code, codeVerifier, redirectURI string) (*TokenExchangeResult, error)
	Start(ctx context.Context)
}

// ExtractBearer extracts a Bearer token from the Authorization header.
func ExtractBearer(r *http.Request) string {
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

// GeneratePKCE produces a cryptographically random PKCE verifier and S256 challenge.
func GeneratePKCE() (verifier string, challenge string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	verifier = base64.RawURLEncoding.EncodeToString(buf)
	sum := sha256.Sum256([]byte(verifier))
	challenge = base64.RawURLEncoding.EncodeToString(sum[:])
	return verifier, challenge, nil
}
