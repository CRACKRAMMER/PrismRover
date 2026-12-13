package ssh

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"

	gossh "golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

// HostKeyMode selects how unknown host keys are treated.
type HostKeyMode string

const (
	// HostKeyStrict rejects any host whose key is not already present in known_hosts.
	HostKeyStrict HostKeyMode = "strict"
	// HostKeyTOFU (trust-on-first-use, OpenSSH "accept-new") appends unseen hosts and
	// still rejects changed keys for already-known hosts.
	HostKeyTOFU HostKeyMode = "tofu"
)

// ErrHostKeyMismatch indicates a known host presented a different key (possible MITM).
var ErrHostKeyMismatch = errors.New("ssh: REMOTE HOST IDENTIFICATION HAS CHANGED")

// ErrHostKeyUnknown indicates strict mode rejected a host absent from known_hosts.
var ErrHostKeyUnknown = errors.New("ssh: host key is not in known_hosts (strict mode)")

// HostKeyError carries verification details for user-facing error messages.
type HostKeyError struct {
	Host        string
	Fingerprint string
	KeyType     string
	Known       []string // fingerprints of keys recorded for the host (mismatch case)
	Err         error
}

func (e *HostKeyError) Error() string {
	if errors.Is(e.Err, ErrHostKeyMismatch) {
		return fmt.Sprintf("%v: host %s presented %s %s, known_hosts expects %s",
			e.Err, e.Host, e.KeyType, e.Fingerprint, strings.Join(e.Known, ", "))
	}
	return fmt.Sprintf("%v: host %s presented %s %s", e.Err, e.Host, e.KeyType, e.Fingerprint)
}

func (e *HostKeyError) Unwrap() error { return e.Err }

// KnownHosts verifies SSH host keys against OpenSSH known_hosts files.
// The primary (first) file receives TOFU appends.
type KnownHosts struct {
	mu    sync.Mutex
	files []string
	mode  HostKeyMode
	// OnLearn is invoked after a new host key is appended in TOFU mode.
	OnLearn func(host, fingerprint string)
}

// DefaultKnownHostsPath returns ~/.ssh/known_hosts.
func DefaultKnownHostsPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".ssh", "known_hosts")
}

// NewKnownHosts creates a verifier. files[0] is the writable primary file; extra files are
// read-only references (e.g. /etc/ssh/ssh_known_hosts).
func NewKnownHosts(mode HostKeyMode, files ...string) *KnownHosts {
	if mode != HostKeyStrict {
		mode = HostKeyTOFU
	}
	var clean []string
	for _, f := range files {
		if f = strings.TrimSpace(f); f != "" {
			clean = append(clean, ExpandPath(f))
		}
	}
	if len(clean) == 0 {
		if p := DefaultKnownHostsPath(); p != "" {
			clean = append(clean, p)
		}
	}
	return &KnownHosts{files: clean, mode: mode}
}

// Mode returns the configured verification mode.
func (k *KnownHosts) Mode() HostKeyMode { return k.mode }

// Files returns the known_hosts files consulted (primary first).
func (k *KnownHosts) Files() []string { return append([]string(nil), k.files...) }

// HostKeyCallback returns an ssh.HostKeyCallback that re-reads known_hosts on every
// handshake (so TOFU appends and external edits take effect immediately).
func (k *KnownHosts) HostKeyCallback() gossh.HostKeyCallback {
	return func(hostname string, remote net.Addr, key gossh.PublicKey) error {
		return k.Verify(hostname, remote, key)
	}
}

// Verify checks key for hostname (host:port) according to the configured mode.
func (k *KnownHosts) Verify(hostname string, remote net.Addr, key gossh.PublicKey) error {
	k.mu.Lock()
	defer k.mu.Unlock()

	if remote == nil {
		remote = &net.TCPAddr{IP: net.IPv4zero}
	}
	existing := k.existingFiles()
	if len(existing) > 0 {
		cb, err := knownhosts.New(existing...)
		if err != nil {
			return fmt.Errorf("load known_hosts: %w", err)
		}
		err = cb(hostname, remote, key)
		if err == nil {
			return nil
		}
		var keyErr *knownhosts.KeyError
		var revoked *knownhosts.RevokedError
		switch {
		case errors.As(err, &revoked):
			return &HostKeyError{Host: hostname, Fingerprint: Fingerprint(key), KeyType: key.Type(), Err: fmt.Errorf("ssh: host key is revoked: %w", err)}
		case errors.As(err, &keyErr) && len(keyErr.Want) > 0:
			known := make([]string, 0, len(keyErr.Want))
			for _, w := range keyErr.Want {
				known = append(known, fmt.Sprintf("%s %s (%s:%d)", w.Key.Type(), Fingerprint(w.Key), w.Filename, w.Line))
			}
			return &HostKeyError{Host: hostname, Fingerprint: Fingerprint(key), KeyType: key.Type(), Known: known, Err: ErrHostKeyMismatch}
		case errors.As(err, &keyErr):
			// Unknown host: fall through to the TOFU/strict decision.
		default:
			return err
		}
	}

	if k.mode == HostKeyStrict {
		return &HostKeyError{Host: hostname, Fingerprint: Fingerprint(key), KeyType: key.Type(), Err: ErrHostKeyUnknown}
	}
	if err := k.appendLocked(hostname, key); err != nil {
		return err
	}
	if k.OnLearn != nil {
		k.OnLearn(hostname, Fingerprint(key))
	}
	return nil
}

// Add records hostname's key in the primary known_hosts file (no-op if already present).
func (k *KnownHosts) Add(hostname string, key gossh.PublicKey) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	if existing := k.existingFiles(); len(existing) > 0 {
		if cb, err := knownhosts.New(existing...); err == nil {
			if cb(hostname, &net.TCPAddr{IP: net.IPv4zero}, key) == nil {
				return nil
			}
		}
	}
	return k.appendLocked(hostname, key)
}

func (k *KnownHosts) appendLocked(hostname string, key gossh.PublicKey) error {
	if len(k.files) == 0 {
		return errors.New("ssh: no known_hosts file configured")
	}
	primary := k.files[0]
	if err := os.MkdirAll(filepath.Dir(primary), 0o700); err != nil {
		return fmt.Errorf("create known_hosts dir: %w", err)
	}
	f, err := os.OpenFile(primary, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("open known_hosts for append: %w", err)
	}
	defer f.Close()

	// Ensure the previous content ends with a newline before appending.
	if info, statErr := f.Stat(); statErr == nil && info.Size() > 0 {
		if rf, rerr := os.Open(primary); rerr == nil {
			buf := make([]byte, 1)
			if _, serr := rf.ReadAt(buf, info.Size()-1); serr == nil && buf[0] != '\n' {
				_, _ = f.WriteString("\n")
			}
			_ = rf.Close()
		}
	}
	line := knownhosts.Line([]string{knownhosts.Normalize(hostname)}, key)
	if _, err := f.WriteString(line + "\n"); err != nil {
		return fmt.Errorf("append known_hosts: %w", err)
	}
	return nil
}

func (k *KnownHosts) existingFiles() []string {
	out := make([]string, 0, len(k.files))
	for _, f := range k.files {
		if info, err := os.Stat(f); err == nil && !info.IsDir() {
			out = append(out, f)
		}
	}
	return out
}

// Fingerprint returns the OpenSSH-style "SHA256:<base64>" fingerprint of key.
func Fingerprint(key gossh.PublicKey) string {
	if key == nil {
		return ""
	}
	return gossh.FingerprintSHA256(key)
}

// FingerprintMD5 returns the legacy colon-separated MD5 fingerprint (for display only).
func FingerprintMD5(key gossh.PublicKey) string {
	if key == nil {
		return ""
	}
	return "MD5:" + gossh.FingerprintLegacyMD5(key)
}
