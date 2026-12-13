package auth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestCitadelForwardAuthV2Verification(t *testing.T) {
	now := time.Unix(1794800000, 0)
	secret := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	makeReq := func(ts int64, appID, allowAdmin string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/admin/devices", nil)
		tsStr := strconv.FormatInt(ts, 10)
		sig := ComputeCitadelSignatureV2(secret, tsStr, appID, "uid-1", "dev@example.com", "Dev", "super_admin", "admin", allowAdmin, "admin:*,devices:read")
		r.Header.Set("X-Citadel-Timestamp", tsStr)
		r.Header.Set("X-Citadel-App-ID", appID)
		r.Header.Set("X-Citadel-User-ID", "uid-1")
		r.Header.Set("X-Citadel-Email", "dev@example.com")
		r.Header.Set("X-Citadel-Name", "Dev")
		r.Header.Set("X-Citadel-Global-Role", "super_admin")
		r.Header.Set("X-Citadel-App-Role", "admin")
		r.Header.Set("X-Citadel-Allow-Admin", allowAdmin)
		r.Header.Set("X-Citadel-Permissions", "admin:*,devices:read")
		r.Header.Set("X-Citadel-Signature", sig)
		return r
	}

	// Valid request passes
	id, err := VerifyCitadelForwardAuthV2(makeReq(now.Unix()-10, "prismrover", "true"), "prismrover", secret, now)
	if err != nil {
		t.Fatalf("expected valid ForwardAuth v2, got %v", err)
	}
	if id.UserID != "uid-1" || !id.IsAdmin() || len(id.Permissions) != 2 {
		t.Fatalf("unexpected identity: %+v", id)
	}

	// Replay (>60s) rejected
	if _, err := VerifyCitadelForwardAuthV2(makeReq(now.Unix()-65, "prismrover", "true"), "prismrover", secret, now); !errors.Is(err, ErrReplayDetected) {
		t.Fatalf("expected ErrReplayDetected, got %v", err)
	}

	// Wrong AppID rejected
	if _, err := VerifyCitadelForwardAuthV2(makeReq(now.Unix(), "otherapp", "true"), "prismrover", secret, now); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for wrong appId, got %v", err)
	}

	// Tampered Name header rejected
	tampered := makeReq(now.Unix(), "prismrover", "true")
	tampered.Header.Set("X-Citadel-Name", "Evil")
	if _, err := VerifyCitadelForwardAuthV2(tampered, "prismrover", secret, now); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for tampered header, got %v", err)
	}
}

func TestCitadelIntrospectOAuthPKCEAndAutoRegister(t *testing.T) {
	var registeredAppID string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/v1/apps/register":
			if r.Header.Get("Authorization") != "Bearer internal-sec" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			registeredAppID, _ = body["app_id"].(string)
			fmt.Fprint(w, `{"app_id":"prismrover","oauth_client_id":"cit_app_prismrover"}`)
		case "/internal/v1/auth/introspect":
			if r.Header.Get("Authorization") != "Bearer internal-sec" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var body struct {
				Token string `json:"token"`
				AppID string `json:"app_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Token == "cit_pat_valid" {
				fmt.Fprint(w, `{"active":true,"token_kind":"pat","user":{"id":"u-42","email":"a@example.com","name":"Alice","global_role":"super_admin"},"app_id":"prismrover","allow_login":true,"allow_admin":true,"app_role":"admin","scopes":["admin:*"]}`)
				return
			}
			fmt.Fprint(w, `{"active":false}`)
		case "/internal/v1/oauth/token":
			fmt.Fprint(w, `{"access_token":"cit_at_123","refresh_token":"cit_rt_456","token_type":"Bearer","expires_in":3600,"user":{"id":"u-99","email":"b@example.com","name":"Bob","global_role":"user"},"app_grant":{"allow_admin":false,"app_role":"member"}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cp, err := NewCitadelProvider(CitadelConfig{
		AppID:          "prismrover",
		PublicURL:      srv.URL,
		InternalURL:    srv.URL,
		InternalSecret: "internal-sec",
		AutoRegister:   true,
	})
	if err != nil {
		t.Fatalf("NewCitadelProvider: %v", err)
	}

	ctx := context.Background()
	if err := cp.RegisterApp(ctx); err != nil {
		t.Fatalf("RegisterApp: %v", err)
	}
	if registeredAppID != "prismrover" {
		t.Fatalf("expected app_id prismrover registered, got %q", registeredAppID)
	}

	id, err := cp.AuthenticateToken(ctx, "cit_pat_valid")
	if err != nil || id.UserID != "u-42" || !id.IsAdmin() || id.TokenKind != "pat" {
		t.Fatalf("introspect valid PAT failed: id=%+v err=%v", id, err)
	}
	if _, err := cp.AuthenticateToken(ctx, "cit_pat_expired"); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("expected ErrUnauthenticated for inactive token, got %v", err)
	}

	verifier, challenge, err := GeneratePKCE()
	if err != nil || verifier == "" || challenge == "" {
		t.Fatalf("GeneratePKCE failed: %v", err)
	}
	authURL := cp.AuthorizeURL("st-1", challenge, "prismrover://auth/callback")
	if !strings.Contains(authURL, "client_id=cit_app_prismrover") || !strings.Contains(authURL, "code_challenge_method=S256") {
		t.Fatalf("unexpected authorize url: %s", authURL)
	}
	ex, err := cp.ExchangeCode(ctx, "code-1", verifier, "prismrover://auth/callback")
	if err != nil || ex.AccessToken != "cit_at_123" || ex.Identity.UserID != "u-99" || ex.Identity.IsAdmin() {
		t.Fatalf("unexpected ExchangeCode result: %+v err=%v", ex, err)
	}
}

func TestOIDCJWKSLocalVerificationES256(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]string{
				"issuer":                 srvURL,
				"authorization_endpoint": srvURL + "/authorize",
				"token_endpoint":         srvURL + "/token",
				"jwks_uri":               srvURL + "/jwks.json",
			})
		case "/jwks.json":
			xb := make([]byte, 32)
			yb := make([]byte, 32)
			priv.X.FillBytes(xb)
			priv.Y.FillBytes(yb)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]string{{
					"kty": "EC",
					"kid": "k1",
					"crv": "P-256",
					"x":   base64.RawURLEncoding.EncodeToString(xb),
					"y":   base64.RawURLEncoding.EncodeToString(yb),
				}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	signJWT := func(claims map[string]any) string {
		hRaw, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": "k1", "typ": "JWT"})
		pRaw, _ := json.Marshal(claims)
		inp := base64.RawURLEncoding.EncodeToString(hRaw) + "." + base64.RawURLEncoding.EncodeToString(pRaw)
		sum := sha256.Sum256([]byte(inp))
		r, s, err := ecdsa.Sign(rand.Reader, priv, sum[:])
		if err != nil {
			t.Fatal(err)
		}
		sig := make([]byte, 64)
		r.FillBytes(sig[:32])
		s.FillBytes(sig[32:])
		return inp + "." + base64.RawURLEncoding.EncodeToString(sig)
	}

	op, err := NewOIDCProvider(OIDCConfig{
		IssuerURL: srvURL,
		ClientID:  "prover-client",
		AdminRole: "coord_admin",
	})
	if err != nil {
		t.Fatal(err)
	}

	tok := signJWT(map[string]any{
		"iss":   srvURL,
		"sub":   "oidc-user-1",
		"aud":   "prover-client",
		"exp":   time.Now().Add(time.Hour).Unix(),
		"email": "u@example.com",
		"roles": []string{"coord_admin"},
	})
	id, err := op.AuthenticateToken(context.Background(), tok)
	if err != nil || id.UserID != "oidc-user-1" || !id.IsAdmin() {
		t.Fatalf("expected valid OIDC JWT, got id=%+v err=%v", id, err)
	}

	expired := signJWT(map[string]any{
		"iss": srvURL,
		"sub": "oidc-user-1",
		"aud": "prover-client",
		"exp": time.Now().Add(-2 * time.Minute).Unix(),
	})
	if _, err := op.AuthenticateToken(context.Background(), expired); !errors.Is(err, ErrUnauthenticated) {
		t.Fatalf("expected ErrUnauthenticated for expired JWT, got %v", err)
	}
}
