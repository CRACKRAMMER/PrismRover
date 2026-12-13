package p2p

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pion/webrtc/v4"
)

const (
	// DefaultCertValidity is the lifetime of a persisted ECDSA P-256 DTLS/TLS certificate.
	DefaultCertValidity = 365 * 24 * time.Hour
	// DefaultRotationWindow triggers pre-expiry certificate rotation 30 days before NotAfter.
	DefaultRotationWindow = 30 * 24 * time.Hour
)

// DeviceIdentity persists the host/client's long-lived Ed25519 device keypair and
// rotatable ECDSA P-256 certificate (used for BOTH direct pinned TLS/WSS and WebRTC DTLS).
type DeviceIdentity struct {
	mu          sync.RWMutex
	dir         string
	commonName  string
	edPub       ed25519.PublicKey
	edPriv      ed25519.PrivateKey
	ecPriv      *ecdsa.PrivateKey
	x509Cert    *x509.Certificate
	tlsCert     tls.Certificate
	fingerprint string // normalized "sha-256 AA:BB:..."
}

// LoadOrCreateIdentity loads or generates persistent 0600 Ed25519 + ECDSA P-256 identity files in dir.
func LoadOrCreateIdentity(dir, commonName string) (*DeviceIdentity, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create p2p identity dir: %w", err)
	}
	if strings.TrimSpace(commonName) == "" {
		commonName = "prism-rover-node"
	}

	id := &DeviceIdentity{
		dir:        dir,
		commonName: commonName,
	}

	if err := id.loadOrCreateEd25519(); err != nil {
		return nil, err
	}
	if err := id.loadOrCreateCert(); err != nil {
		return nil, err
	}
	return id, nil
}

func (id *DeviceIdentity) ed25519Path() string { return filepath.Join(id.dir, "device_ed25519.key") }
func (id *DeviceIdentity) certPath() string    { return filepath.Join(id.dir, "dtls_cert.pem") }
func (id *DeviceIdentity) keyPath() string     { return filepath.Join(id.dir, "dtls_key.pem") }

func (id *DeviceIdentity) loadOrCreateEd25519() error {
	raw, err := os.ReadFile(id.ed25519Path())
	if err == nil {
		decoded, derr := base64.RawStdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if derr == nil && len(decoded) == ed25519.PrivateKeySize {
			priv := ed25519.PrivateKey(decoded)
			id.edPriv = priv
			id.edPub = priv.Public().(ed25519.PublicKey)
			return nil
		}
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return fmt.Errorf("generate ed25519 key: %w", err)
	}
	encoded := base64.RawStdEncoding.EncodeToString(priv)
	if err := os.WriteFile(id.ed25519Path(), []byte(encoded+"\n"), 0o600); err != nil {
		return fmt.Errorf("persist ed25519 key: %w", err)
	}
	id.edPub = pub
	id.edPriv = priv
	return nil
}

func (id *DeviceIdentity) loadOrCreateCert() error {
	certPEM, cerr := os.ReadFile(id.certPath())
	keyPEM, kerr := os.ReadFile(id.keyPath())
	if cerr == nil && kerr == nil {
		if err := id.installPEM(certPEM, keyPEM); err == nil {
			// If already expired, rotate immediately.
			if time.Now().UTC().Before(id.x509Cert.NotAfter) {
				return nil
			}
		}
	}
	return id.RotateCert()
}

func (id *DeviceIdentity) installPEM(certPEM, keyPEM []byte) error {
	tlsCert, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return err
	}
	if len(tlsCert.Certificate) == 0 {
		return fmt.Errorf("empty certificate chain")
	}
	parsed, err := x509.ParseCertificate(tlsCert.Certificate[0])
	if err != nil {
		return err
	}
	ecPriv, ok := tlsCert.PrivateKey.(*ecdsa.PrivateKey)
	if !ok {
		return fmt.Errorf("expected ECDSA private key")
	}
	tlsCert.Leaf = parsed
	id.ecPriv = ecPriv
	id.x509Cert = parsed
	id.tlsCert = tlsCert
	id.fingerprint = FormatCertFingerprint(parsed.Raw)
	return nil
}

// RotateCert generates a new persistent ECDSA P-256 self-signed certificate (0600),
// updating both TLS and WebRTC DTLS material atomically.
func (id *DeviceIdentity) RotateCert() error {
	ecPriv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return fmt.Errorf("generate ecdsa p256 key: %w", err)
	}

	serialLimit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, serialLimit)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: serial,
		Subject: pkix.Name{
			CommonName:   id.commonName,
			Organization: []string{"PrismRover"},
		},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(DefaultCertValidity),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"localhost", id.commonName},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
	}

	derBytes, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &ecPriv.PublicKey, ecPriv)
	if err != nil {
		return fmt.Errorf("create ecdsa cert: %w", err)
	}
	keyDER, err := x509.MarshalECPrivateKey(ecPriv)
	if err != nil {
		return fmt.Errorf("marshal ecdsa key: %w", err)
	}

	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: derBytes})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})

	if err := os.WriteFile(id.certPath(), certPEM, 0o600); err != nil {
		return fmt.Errorf("persist cert: %w", err)
	}
	if err := os.WriteFile(id.keyPath(), keyPEM, 0o600); err != nil {
		return fmt.Errorf("persist key: %w", err)
	}

	id.mu.Lock()
	defer id.mu.Unlock()
	return id.installPEM(certPEM, keyPEM)
}

// Ed25519PublicKey returns the device's Ed25519 public key.
func (id *DeviceIdentity) Ed25519PublicKey() ed25519.PublicKey {
	id.mu.RLock()
	defer id.mu.RUnlock()
	return id.edPub
}

// Ed25519PrivateKey returns the device's Ed25519 private key.
func (id *DeviceIdentity) Ed25519PrivateKey() ed25519.PrivateKey {
	id.mu.RLock()
	defer id.mu.RUnlock()
	return id.edPriv
}

// Ed25519PubkeyBase64 returns raw base64url encoding of the Ed25519 public key.
func (id *DeviceIdentity) Ed25519PubkeyBase64() string {
	return base64.RawURLEncoding.EncodeToString(id.Ed25519PublicKey())
}

// Fingerprint returns the normalized SHA-256 fingerprint ("sha-256 AA:BB:...") of the active cert.
func (id *DeviceIdentity) Fingerprint() string {
	id.mu.RLock()
	defer id.mu.RUnlock()
	return id.fingerprint
}

// CertExpiresAt returns the active ECDSA P-256 certificate NotAfter timestamp.
func (id *DeviceIdentity) CertExpiresAt() time.Time {
	id.mu.RLock()
	defer id.mu.RUnlock()
	if id.x509Cert == nil {
		return time.Time{}
	}
	return id.x509Cert.NotAfter
}

// NeedsRotation returns true if the active certificate expires within window.
func (id *DeviceIdentity) NeedsRotation(window time.Duration) bool {
	if window <= 0 {
		window = DefaultRotationWindow
	}
	exp := id.CertExpiresAt()
	if exp.IsZero() {
		return true
	}
	return time.Now().UTC().Add(window).After(exp)
}

// WebRTCCertificate returns a pion/webrtc/v4 Certificate backed by the persisted ECDSA P-256 cert.
func (id *DeviceIdentity) WebRTCCertificate() webrtc.Certificate {
	id.mu.RLock()
	defer id.mu.RUnlock()
	return webrtc.CertificateFromX509(id.ecPriv, id.x509Cert)
}

// ServerTLSConfig returns a TLS 1.3-capable server config using the persisted ECDSA P-256 cert
// for direct fingerprint-pinned WSS connections over LAN / Tailscale / ZeroTier.
func (id *DeviceIdentity) ServerTLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			id.mu.RLock()
			c := id.tlsCert
			id.mu.RUnlock()
			return &c, nil
		},
	}
}

// FormatCertFingerprint computes the normalized SDP/TLS SHA-256 fingerprint ("sha-256 AA:BB:...").
func FormatCertFingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	hexStr := strings.ToUpper(hex.EncodeToString(sum[:]))
	var b strings.Builder
	b.Grow(len("sha-256 ") + len(hexStr) + 31)
	b.WriteString("sha-256 ")
	for i := 0; i < len(hexStr); i += 2 {
		if i > 0 {
			b.WriteByte(':')
		}
		b.WriteString(hexStr[i : i+2])
	}
	return b.String()
}

// NormalizeFingerprint canonicalizes "SHA-256 aa:bb:..." or bare "aa:bb:..." into "sha-256 AA:BB:...".
func NormalizeFingerprint(fp string) string {
	s := strings.TrimSpace(fp)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "sha-256 ") {
		s = strings.TrimSpace(s[len("sha-256 "):])
	} else if strings.HasPrefix(lower, "sha256:") {
		s = strings.TrimSpace(s[len("sha256:"):])
	}
	// Strip colons/spaces and re-colonize uppercase hex.
	clean := strings.ToUpper(strings.NewReplacer(":", "", " ", "", "-", "").Replace(s))
	if len(clean) != 64 {
		return "sha-256 " + strings.ToUpper(s)
	}
	var b strings.Builder
	b.WriteString("sha-256 ")
	for i := 0; i < len(clean); i += 2 {
		if i > 0 {
			b.WriteByte(':')
		}
		b.WriteString(clean[i : i+2])
	}
	return b.String()
}

// VerifyFingerprint performs constant-time comparison of two SHA-256 certificate fingerprints.
func VerifyFingerprint(expected, actual string) bool {
	e := NormalizeFingerprint(expected)
	a := NormalizeFingerprint(actual)
	if e == "" || a == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(e), []byte(a)) == 1
}

// ExtractSDPFingerprint extracts the first `a=fingerprint:sha-256 ...` line from an SDP body.
func ExtractSDPFingerprint(sdp string) string {
	for _, line := range strings.Split(sdp, "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(strings.ToLower(line), "a=fingerprint:") {
			val := strings.TrimSpace(line[len("a=fingerprint:"):])
			return NormalizeFingerprint(val)
		}
	}
	return ""
}
