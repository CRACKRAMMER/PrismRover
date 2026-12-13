package coord

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	HeaderDeviceID  = "X-Prover-Device-ID"
	HeaderTimestamp = "X-Prover-Timestamp"
	HeaderSignature = "X-Prover-Signature"

	MaxDeviceClockSkewSeconds int64 = 60
)

var (
	ErrDeviceAuthInvalid = errors.New("coord: invalid ed25519 device signature")
	ErrDeviceRevoked     = errors.New("coord: device has been revoked")
)

// CanonicalDevicePayload constructs the canonical string signed by a device's Ed25519 private key.
func CanonicalDevicePayload(method, path, ts string, body []byte) []byte {
	sum := sha256.Sum256(body)
	return []byte(strings.ToUpper(method) + "\n" + path + "\n" + ts + "\n" + hex.EncodeToString(sum[:]))
}

// SignDeviceRequest attaches Ed25519 authentication headers to an outgoing HTTP request.
func SignDeviceRequest(req *http.Request, deviceID string, priv ed25519.PrivateKey, body []byte, now time.Time) {
	ts := strconv.FormatInt(now.Unix(), 10)
	payload := CanonicalDevicePayload(req.Method, req.URL.Path, ts, body)
	sig := ed25519.Sign(priv, payload)
	req.Header.Set(HeaderDeviceID, deviceID)
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderSignature, base64.RawURLEncoding.EncodeToString(sig))
}

// SignDeviceQuery generates query-safe (ts, sig) values for WebSocket upgrades (/ws/signal).
func SignDeviceQuery(method, path string, priv ed25519.PrivateKey, now time.Time) (ts, sig string) {
	ts = strconv.FormatInt(now.Unix(), 10)
	payload := CanonicalDevicePayload(method, path, ts, nil)
	sig = base64.RawURLEncoding.EncodeToString(ed25519.Sign(priv, payload))
	return ts, sig
}

// EncodeEd25519Pubkey encodes an Ed25519 public key as raw base64url.
func EncodeEd25519Pubkey(pub ed25519.PublicKey) string {
	return base64.RawURLEncoding.EncodeToString(pub)
}

// DecodeEd25519Pubkey decodes a raw base64url (or standard base64) Ed25519 public key.
func DecodeEd25519Pubkey(s string) (ed25519.PublicKey, error) {
	s = strings.TrimSpace(s)
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		raw, err = base64.StdEncoding.DecodeString(s)
		if err != nil {
			return nil, ErrDeviceAuthInvalid
		}
	}
	if len(raw) != ed25519.PublicKeySize {
		return nil, ErrDeviceAuthInvalid
	}
	return ed25519.PublicKey(raw), nil
}

// VerifyDeviceSignature verifies a signed HTTP or WebSocket request against pubkey + ±60s window.
func VerifyDeviceSignature(method, path, tsStr, sigStr string, body []byte, pubKeyStr string, now time.Time) error {
	if tsStr == "" || sigStr == "" || pubKeyStr == "" {
		return ErrDeviceAuthInvalid
	}
	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return ErrDeviceAuthInvalid
	}
	diff := now.Unix() - ts
	if diff < 0 {
		diff = -diff
	}
	if diff > MaxDeviceClockSkewSeconds {
		return ErrDeviceAuthInvalid
	}
	pub, err := DecodeEd25519Pubkey(pubKeyStr)
	if err != nil {
		return err
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(sigStr))
	if err != nil || len(sigBytes) != ed25519.SignatureSize {
		return ErrDeviceAuthInvalid
	}
	payload := CanonicalDevicePayload(method, path, tsStr, body)
	if !ed25519.Verify(pub, payload, sigBytes) {
		return ErrDeviceAuthInvalid
	}
	return nil
}
