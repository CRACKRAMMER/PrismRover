package coord

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

var (
	// ErrDeviceNotFound indicates an unknown device ID.
	ErrDeviceNotFound = errors.New("coord: device not found")
	// ErrTokenInvalid indicates an unknown, expired, or already-used pairing token.
	ErrTokenInvalid = errors.New("coord: pairing token invalid or expired")
)

// Device is the minimal control-plane identity record stored in prover-coord.
// Strictly ZERO project names, paths, commands, or business metadata are permitted.
type Device struct {
	DeviceID            string   `json:"deviceId"`
	OwnerSub            string   `json:"ownerSub"`
	Alias               string   `json:"alias"`
	Role                string   `json:"role"` // host | client | admin
	Ed25519Pubkey       string   `json:"ed25519Pubkey"`
	DTLSFingerprint     string   `json:"dtlsFingerprint"`
	DTLSExpiresAt       string   `json:"dtlsExpiresAt,omitempty"`
	AdvertisedEndpoints []string `json:"advertisedEndpoints,omitempty"`
	LastSeenAt          string   `json:"lastSeenAt"`
	Revoked             bool     `json:"revoked"`
	CreatedAt           string   `json:"createdAt"`
}

// PairingToken represents a short-lived (default 5 min), single-use onboarding token.
type PairingToken struct {
	Token     string `json:"token"`
	OwnerSub  string `json:"ownerSub,omitempty"`
	Role      string `json:"role"` // host | client
	ExpiresAt string `json:"expiresAt"`
}

// Store persists ONLY the two minimal control-plane tables: `devices` and `pairing_tokens`.
type Store struct {
	db *sql.DB
}

// OpenStore opens the minimal prover-coord SQLite database (pure Go, zero CGO).
func OpenStore(dbPath string) (*Store, error) {
	isMemory := dbPath == ":memory:" || strings.HasPrefix(dbPath, "file::memory:")
	if !isMemory {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
			return nil, fmt.Errorf("create coord db dir: %w", err)
		}
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, fmt.Errorf("open coord sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}

	pragmas := []string{
		"PRAGMA foreign_keys = ON;",
		"PRAGMA busy_timeout = 5000;",
	}
	if !isMemory {
		pragmas = append(pragmas, "PRAGMA journal_mode = WAL;", "PRAGMA synchronous = NORMAL;")
	}
	for _, p := range pragmas {
		if _, err := db.ExecContext(ctx, p); err != nil {
			_ = db.Close()
			return nil, err
		}
	}

	const schema = `
CREATE TABLE IF NOT EXISTS devices (
	device_id            TEXT PRIMARY KEY,
	owner_sub            TEXT NOT NULL,
	alias                TEXT NOT NULL,
	role                 TEXT NOT NULL,
	ed25519_pubkey       TEXT NOT NULL UNIQUE,
	dtls_fingerprint     TEXT NOT NULL,
	dtls_expires_at      TEXT NOT NULL DEFAULT '',
	advertised_endpoints TEXT NOT NULL DEFAULT '[]',
	last_seen_at         TEXT NOT NULL,
	revoked              INTEGER NOT NULL DEFAULT 0,
	created_at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_devices_owner ON devices(owner_sub);

CREATE TABLE IF NOT EXISTS pairing_tokens (
	token_hash TEXT PRIMARY KEY,
	owner_sub  TEXT NOT NULL,
	role       TEXT NOT NULL,
	expires_at TEXT NOT NULL,
	used_at    TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coord_tokens_exp ON pairing_tokens(expires_at);
`
	if _, err := db.ExecContext(ctx, schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init coord schema: %w", err)
	}
	return &Store{db: db}, nil
}

// Close closes the SQLite connection.
func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// RegisterDevice creates or updates a device bound to owner_sub and its Ed25519 public key.
func (s *Store) RegisterDevice(ctx context.Context, d Device) (Device, error) {
	now := nowUTC()
	if d.DeviceID == "" {
		d.DeviceID = "dev_" + randHex(8)
	}
	if d.CreatedAt == "" {
		d.CreatedAt = now
	}
	d.LastSeenAt = now
	if d.Role == "" {
		d.Role = "client"
	}
	epJSON, err := json.Marshal(d.AdvertisedEndpoints)
	if err != nil {
		return Device{}, err
	}
	if len(d.AdvertisedEndpoints) == 0 {
		epJSON = []byte("[]")
	}

	// If this ed25519_pubkey already exists for the same owner, update in place cleanly.
	var existingID, existingOwner string
	err = s.db.QueryRowContext(ctx, `SELECT device_id, owner_sub FROM devices WHERE ed25519_pubkey = ?`, d.Ed25519Pubkey).Scan(&existingID, &existingOwner)
	if err == nil {
		if existingOwner != d.OwnerSub {
			return Device{}, fmt.Errorf("coord: public key already bound to another owner")
		}
		d.DeviceID = existingID
		_, err = s.db.ExecContext(ctx, `
			UPDATE devices
			SET alias = ?, role = ?, dtls_fingerprint = ?, dtls_expires_at = ?, advertised_endpoints = ?, last_seen_at = ?, revoked = 0
			WHERE device_id = ?
		`, d.Alias, d.Role, d.DTLSFingerprint, d.DTLSExpiresAt, string(epJSON), d.LastSeenAt, d.DeviceID)
		if err != nil {
			return Device{}, err
		}
		return s.GetDevice(ctx, d.DeviceID)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return Device{}, err
	}

	_, err = s.db.ExecContext(ctx, `
		INSERT INTO devices (device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint, dtls_expires_at, advertised_endpoints, last_seen_at, revoked, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
	`, d.DeviceID, d.OwnerSub, d.Alias, d.Role, d.Ed25519Pubkey, d.DTLSFingerprint, d.DTLSExpiresAt, string(epJSON), d.LastSeenAt, d.CreatedAt)
	if err != nil {
		return Device{}, err
	}
	return d, nil
}

// GetDevice looks up a device by device_id.
func (s *Store) GetDevice(ctx context.Context, deviceID string) (Device, error) {
	var d Device
	var epStr string
	var revoked int
	err := s.db.QueryRowContext(ctx, `
		SELECT device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint, dtls_expires_at, advertised_endpoints, last_seen_at, revoked, created_at
		FROM devices WHERE device_id = ?
	`, deviceID).Scan(&d.DeviceID, &d.OwnerSub, &d.Alias, &d.Role, &d.Ed25519Pubkey, &d.DTLSFingerprint, &d.DTLSExpiresAt, &epStr, &d.LastSeenAt, &revoked, &d.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Device{}, ErrDeviceNotFound
	}
	if err != nil {
		return Device{}, err
	}
	d.Revoked = revoked != 0
	_ = json.Unmarshal([]byte(epStr), &d.AdvertisedEndpoints)
	return d, nil
}

// ListDevices returns all devices, optionally scoped to ownerSub.
func (s *Store) ListDevices(ctx context.Context, ownerSub string) ([]Device, error) {
	q := `SELECT device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint, dtls_expires_at, advertised_endpoints, last_seen_at, revoked, created_at FROM devices`
	var args []any
	if ownerSub != "" {
		q += ` WHERE owner_sub = ?`
		args = append(args, ownerSub)
	}
	q += ` ORDER BY created_at ASC`

	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Device, 0)
	for rows.Next() {
		var d Device
		var epStr string
		var revoked int
		if err := rows.Scan(&d.DeviceID, &d.OwnerSub, &d.Alias, &d.Role, &d.Ed25519Pubkey, &d.DTLSFingerprint, &d.DTLSExpiresAt, &epStr, &d.LastSeenAt, &revoked, &d.CreatedAt); err != nil {
			return nil, err
		}
		d.Revoked = revoked != 0
		_ = json.Unmarshal([]byte(epStr), &d.AdvertisedEndpoints)
		out = append(out, d)
	}
	return out, rows.Err()
}

// UpdateDeviceEndpoints refreshes advertised_endpoints and last_seen_at on heartbeat.
func (s *Store) UpdateDeviceEndpoints(ctx context.Context, deviceID string, endpoints []string) error {
	epJSON, err := json.Marshal(endpoints)
	if err != nil {
		return err
	}
	if len(endpoints) == 0 {
		epJSON = []byte("[]")
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE devices SET advertised_endpoints = ?, last_seen_at = ? WHERE device_id = ? AND revoked = 0
	`, string(epJSON), nowUTC(), deviceID)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrDeviceNotFound
	}
	return nil
}

// RotateDeviceDTLS atomically updates a device's pinned DTLS SHA-256 fingerprint and expiry.
func (s *Store) RotateDeviceDTLS(ctx context.Context, deviceID, fingerprint, expiresAt string) (Device, error) {
	res, err := s.db.ExecContext(ctx, `
		UPDATE devices SET dtls_fingerprint = ?, dtls_expires_at = ?, last_seen_at = ?
		WHERE device_id = ? AND revoked = 0
	`, fingerprint, expiresAt, nowUTC(), deviceID)
	if err != nil {
		return Device{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return Device{}, ErrDeviceNotFound
	}
	return s.GetDevice(ctx, deviceID)
}

// TouchDevice updates last_seen_at.
func (s *Store) TouchDevice(ctx context.Context, deviceID string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE devices SET last_seen_at = ? WHERE device_id = ?`, nowUTC(), deviceID)
	return err
}

// RevokeDevice marks a device revoked (optionally checking ownerSub when non-empty).
func (s *Store) RevokeDevice(ctx context.Context, deviceID, ownerSub string) (bool, error) {
	var res sql.Result
	var err error
	if ownerSub != "" {
		res, err = s.db.ExecContext(ctx, `UPDATE devices SET revoked = 1 WHERE device_id = ? AND owner_sub = ?`, deviceID, ownerSub)
	} else {
		res, err = s.db.ExecContext(ctx, `UPDATE devices SET revoked = 1 WHERE device_id = ?`, deviceID)
	}
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// CreatePairingToken generates a single-use pairing token (default TTL 5 minutes).
// Only its SHA-256 hash is persisted in SQLite.
func (s *Store) CreatePairingToken(ctx context.Context, ownerSub, role string, ttl time.Duration) (PairingToken, error) {
	if role != "host" && role != "client" {
		role = "host"
	}
	if ttl <= 0 || ttl > 30*time.Minute {
		ttl = 5 * time.Minute
	}
	rawTok := "ptk_" + randHex(24)
	hash := hashToken(rawTok)
	now := time.Now().UTC()
	exp := now.Add(ttl)

	// Opportunistically prune expired/used tokens to keep zero lingering metadata.
	_, _ = s.db.ExecContext(ctx, `DELETE FROM pairing_tokens WHERE expires_at < ? OR used_at != ''`, now.Format(time.RFC3339Nano))

	_, err := s.db.ExecContext(ctx, `
		INSERT INTO pairing_tokens (token_hash, owner_sub, role, expires_at, used_at, created_at)
		VALUES (?, ?, ?, ?, '', ?)
	`, hash, ownerSub, role, exp.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano))
	if err != nil {
		return PairingToken{}, err
	}
	return PairingToken{
		Token:     rawTok,
		OwnerSub:  ownerSub,
		Role:      role,
		ExpiresAt: exp.Format(time.RFC3339),
	}, nil
}

// ConsumePairingToken atomically verifies and destroys a single-use pairing token.
func (s *Store) ConsumePairingToken(ctx context.Context, rawToken string) (ownerSub, role string, err error) {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return "", "", ErrTokenInvalid
	}
	hash := hashToken(rawToken)
	now := time.Now().UTC()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", "", err
	}
	defer func() { _ = tx.Rollback() }()

	var expStr, usedAt string
	err = tx.QueryRowContext(ctx, `SELECT owner_sub, role, expires_at, used_at FROM pairing_tokens WHERE token_hash = ?`, hash).
		Scan(&ownerSub, &role, &expStr, &usedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrTokenInvalid
	}
	if err != nil {
		return "", "", err
	}
	if usedAt != "" {
		return "", "", ErrTokenInvalid
	}
	exp, perr := time.Parse(time.RFC3339Nano, expStr)
	if perr != nil || now.After(exp) {
		_, _ = tx.ExecContext(ctx, `DELETE FROM pairing_tokens WHERE token_hash = ?`, hash)
		_ = tx.Commit()
		return "", "", ErrTokenInvalid
	}

	// Single-use: immediately delete upon consumption.
	if _, err := tx.ExecContext(ctx, `DELETE FROM pairing_tokens WHERE token_hash = ?`, hash); err != nil {
		return "", "", err
	}
	if err := tx.Commit(); err != nil {
		return "", "", err
	}
	return ownerSub, role, nil
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func nowUTC() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}
