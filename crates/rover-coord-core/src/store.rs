//! Zero-log control-plane SQLite store for `prover-coord`.
//!
//! Strictly persists ONLY the two minimal tables (`devices` and `pairing_tokens`),
//! matching the Go `coord/store.go` schema byte-for-byte so existing VPS
//! `coord.db` files migrate in-place with zero downtime.

use chrono::{Duration as ChronoDuration, Utc};
use rand::RngCore;
use ring::digest;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoordStoreError {
    #[error("coord: device not found")]
    DeviceNotFound,
    #[error("coord: pairing token invalid or expired")]
    TokenInvalid,
    #[error("coord: public key already bound to another owner")]
    OwnerConflict,
    #[error("coord sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("coord io: {0}")]
    Io(#[from] std::io::Error),
    #[error("coord json: {0}")]
    Json(#[from] serde_json::Error),
}

pub type CoordStoreResult<T> = Result<T, CoordStoreError>;

/// Minimal control-plane identity record. ZERO business metadata permitted.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub device_id: String,
    pub owner_sub: String,
    pub alias: String,
    pub role: String,
    pub ed25519_pubkey: String,
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_expires_at: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advertised_endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub push_endpoint: String,
    pub last_seen_at: String,
    pub revoked: bool,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PairingToken {
    pub token: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_sub: String,
    pub role: String,
    pub expires_at: String,
}

const COORD_SCHEMA: &str = r#"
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
"#;

#[derive(Clone)]
pub struct CoordStore {
    conn: Arc<Mutex<Connection>>,
}

impl CoordStore {
    pub fn open(db_path: &str) -> CoordStoreResult<Self> {
        let is_memory = db_path == ":memory:" || db_path.starts_with("file::memory:");
        let conn = if is_memory {
            Connection::open_in_memory()?
        } else {
            let p = Path::new(db_path);
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        let _ = std::fs::set_permissions(
                            parent,
                            std::fs::Permissions::from_mode(0o700),
                        );
                    }
                }
            }
            Connection::open(p)?
        };

        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        if !is_memory {
            conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
        }
        conn.execute_batch(COORD_SCHEMA)?;
        let has_push_col = conn
            .prepare("PRAGMA table_info(devices)")?
            .query_map([], |r| r.get::<_, String>(1))?
            .filter_map(Result::ok)
            .any(|c| c == "push_endpoint");
        if !has_push_col {
            conn.execute(
                "ALTER TABLE devices ADD COLUMN push_endpoint TEXT NOT NULL DEFAULT ''",
                [],
            )?;
        }
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn register_device(&self, mut d: Device) -> CoordStoreResult<Device> {
        let now = Utc::now().to_rfc3339();
        if d.device_id.is_empty() {
            d.device_id = format!("dev_{}", rand_hex(8));
        }
        if d.created_at.is_empty() {
            d.created_at = now.clone();
        }
        d.last_seen_at = now;
        if d.role.is_empty() {
            d.role = "client".to_string();
        }
        let ep_json = serde_json::to_string(&d.advertised_endpoints)?;

        let conn = self.conn.lock().expect("coord db lock");
        let existing: Option<(String, String)> = conn
            .query_row(
                "SELECT device_id, owner_sub FROM devices WHERE ed25519_pubkey = ?1",
                params![d.ed25519_pubkey],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;

        if let Some((existing_id, existing_owner)) = existing {
            if existing_owner != d.owner_sub {
                return Err(CoordStoreError::OwnerConflict);
            }
            d.device_id = existing_id;
            conn.execute(
                "UPDATE devices
                 SET alias = ?1, role = ?2, dtls_fingerprint = ?3, dtls_expires_at = ?4,
                     advertised_endpoints = ?5, last_seen_at = ?6, revoked = 0
                 WHERE device_id = ?7",
                params![
                    d.alias,
                    d.role,
                    d.dtls_fingerprint,
                    d.dtls_expires_at,
                    ep_json,
                    d.last_seen_at,
                    d.device_id,
                ],
            )?;
            drop(conn);
            return self.get_device(&d.device_id);
        }

        conn.execute(
            "INSERT INTO devices
                (device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint,
                 dtls_expires_at, advertised_endpoints, push_endpoint, last_seen_at, revoked, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 0, ?11)",
            params![
                d.device_id,
                d.owner_sub,
                d.alias,
                d.role,
                d.ed25519_pubkey,
                d.dtls_fingerprint,
                d.dtls_expires_at,
                ep_json,
                d.push_endpoint,
                d.last_seen_at,
                d.created_at,
            ],
        )?;
        d.revoked = false;
        Ok(d)
    }

    pub fn get_device(&self, device_id: &str) -> CoordStoreResult<Device> {
        let conn = self.conn.lock().expect("coord db lock");
        conn.query_row(
            "SELECT device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint,
                    dtls_expires_at, advertised_endpoints, push_endpoint, last_seen_at, revoked, created_at
             FROM devices WHERE device_id = ?1",
            params![device_id],
            row_to_device,
        )
        .optional()?
        .ok_or(CoordStoreError::DeviceNotFound)
    }

    pub fn list_devices(&self, owner_sub: &str) -> CoordStoreResult<Vec<Device>> {
        let conn = self.conn.lock().expect("coord db lock");
        let mut out = Vec::new();
        if owner_sub.is_empty() {
            let mut stmt = conn.prepare(
                "SELECT device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint,
                        dtls_expires_at, advertised_endpoints, push_endpoint, last_seen_at, revoked, created_at
                 FROM devices ORDER BY created_at ASC",
            )?;
            let rows = stmt.query_map([], row_to_device)?;
            for r in rows {
                out.push(r?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT device_id, owner_sub, alias, role, ed25519_pubkey, dtls_fingerprint,
                        dtls_expires_at, advertised_endpoints, push_endpoint, last_seen_at, revoked, created_at
                 FROM devices WHERE owner_sub = ?1 ORDER BY created_at ASC",
            )?;
            let rows = stmt.query_map(params![owner_sub], row_to_device)?;
            for r in rows {
                out.push(r?);
            }
        }
        Ok(out)
    }

    pub fn update_device_push_endpoint(
        &self,
        device_id: &str,
        push_endpoint: &str,
    ) -> CoordStoreResult<()> {
        let conn = self.conn.lock().expect("coord db lock");
        let n = conn.execute(
            "UPDATE devices SET push_endpoint = ?1, last_seen_at = ?2
             WHERE device_id = ?3 AND revoked = 0",
            params![push_endpoint, Utc::now().to_rfc3339(), device_id],
        )?;
        if n == 0 {
            return Err(CoordStoreError::DeviceNotFound);
        }
        Ok(())
    }

    pub fn update_device_endpoints(
        &self,
        device_id: &str,
        endpoints: &[String],
    ) -> CoordStoreResult<()> {
        let ep_json = serde_json::to_string(endpoints)?;
        let conn = self.conn.lock().expect("coord db lock");
        let n = conn.execute(
            "UPDATE devices SET advertised_endpoints = ?1, last_seen_at = ?2
             WHERE device_id = ?3 AND revoked = 0",
            params![ep_json, Utc::now().to_rfc3339(), device_id],
        )?;
        if n == 0 {
            return Err(CoordStoreError::DeviceNotFound);
        }
        Ok(())
    }

    pub fn rotate_device_dtls(
        &self,
        device_id: &str,
        fingerprint: &str,
        expires_at: &str,
    ) -> CoordStoreResult<Device> {
        let conn = self.conn.lock().expect("coord db lock");
        let n = conn.execute(
            "UPDATE devices SET dtls_fingerprint = ?1, dtls_expires_at = ?2, last_seen_at = ?3
             WHERE device_id = ?4 AND revoked = 0",
            params![fingerprint, expires_at, Utc::now().to_rfc3339(), device_id],
        )?;
        if n == 0 {
            return Err(CoordStoreError::DeviceNotFound);
        }
        drop(conn);
        self.get_device(device_id)
    }

    pub fn touch_device(&self, device_id: &str) -> CoordStoreResult<()> {
        let conn = self.conn.lock().expect("coord db lock");
        conn.execute(
            "UPDATE devices SET last_seen_at = ?1 WHERE device_id = ?2",
            params![Utc::now().to_rfc3339(), device_id],
        )?;
        Ok(())
    }

    pub fn revoke_device(&self, device_id: &str, owner_sub: &str) -> CoordStoreResult<bool> {
        let conn = self.conn.lock().expect("coord db lock");
        let n = if owner_sub.is_empty() {
            conn.execute(
                "UPDATE devices SET revoked = 1 WHERE device_id = ?1",
                params![device_id],
            )?
        } else {
            conn.execute(
                "UPDATE devices SET revoked = 1 WHERE device_id = ?1 AND owner_sub = ?2",
                params![device_id, owner_sub],
            )?
        };
        Ok(n > 0)
    }

    /// Generates a short-lived single-use pairing token (default 5 min, max 30 min).
    /// Persists ONLY its SHA-256 hash.
    pub fn create_pairing_token(
        &self,
        owner_sub: &str,
        role: &str,
        ttl_secs: i64,
    ) -> CoordStoreResult<PairingToken> {
        let role = if role == "client" { "client" } else { "host" };
        let ttl = if ttl_secs <= 0 || ttl_secs > 1800 {
            300
        } else {
            ttl_secs
        };
        let raw_tok = format!("ptk_{}", rand_hex(24));
        let hash = sha256_hex(raw_tok.as_bytes());
        let now = Utc::now();
        let exp = now + ChronoDuration::seconds(ttl);

        let conn = self.conn.lock().expect("coord db lock");
        let _ = conn.execute(
            "DELETE FROM pairing_tokens WHERE expires_at < ?1 OR used_at != ''",
            params![now.to_rfc3339()],
        );
        conn.execute(
            "INSERT INTO pairing_tokens (token_hash, owner_sub, role, expires_at, used_at, created_at)
             VALUES (?1, ?2, ?3, ?4, '', ?5)",
            params![hash, owner_sub, role, exp.to_rfc3339(), now.to_rfc3339()],
        )?;
        Ok(PairingToken {
            token: raw_tok,
            owner_sub: owner_sub.to_string(),
            role: role.to_string(),
            expires_at: exp.to_rfc3339(),
        })
    }

    /// Atomically verifies and deletes a single-use pairing token.
    pub fn consume_pairing_token(&self, raw_token: &str) -> CoordStoreResult<(String, String)> {
        let raw = raw_token.trim();
        if raw.is_empty() {
            return Err(CoordStoreError::TokenInvalid);
        }
        let hash = sha256_hex(raw.as_bytes());
        let now = Utc::now();

        let mut conn = self.conn.lock().expect("coord db lock");
        let tx = conn.transaction()?;
        let row: Option<(String, String, String, String)> = tx
            .query_row(
                "SELECT owner_sub, role, expires_at, used_at FROM pairing_tokens WHERE token_hash = ?1",
                params![hash],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?;
        let Some((owner_sub, role, exp_str, used_at)) = row else {
            return Err(CoordStoreError::TokenInvalid);
        };
        if !used_at.is_empty() {
            return Err(CoordStoreError::TokenInvalid);
        }
        let expired = chrono::DateTime::parse_from_rfc3339(&exp_str)
            .map(|dt| now > dt.with_timezone(&Utc))
            .unwrap_or(true);
        tx.execute("DELETE FROM pairing_tokens WHERE token_hash = ?1", params![hash])?;
        tx.commit()?;
        if expired {
            return Err(CoordStoreError::TokenInvalid);
        }
        Ok((owner_sub, role))
    }
}

fn row_to_device(r: &rusqlite::Row<'_>) -> rusqlite::Result<Device> {
    let ep_str: String = r.get(7)?;
    let push_endpoint: String = r.get(8)?;
    let revoked: i32 = r.get(10)?;
    let advertised_endpoints: Vec<String> = serde_json::from_str(&ep_str).unwrap_or_default();
    Ok(Device {
        device_id: r.get(0)?,
        owner_sub: r.get(1)?,
        alias: r.get(2)?,
        role: r.get(3)?,
        ed25519_pubkey: r.get(4)?,
        dtls_fingerprint: r.get(5)?,
        dtls_expires_at: r.get(6)?,
        advertised_endpoints,
        push_endpoint,
        last_seen_at: r.get(9)?,
        revoked: revoked != 0,
        created_at: r.get(11)?,
    })
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, bytes).as_ref())
}

fn rand_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}
