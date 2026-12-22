//! SQLite FTS5 cross-agent AI Vault full-text search & stat-cache persistence.

use crate::{now_utc, Store, StoreResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultDocInput {
    pub doc_id: String,
    pub source_kind: String,
    pub ref_id: String,
    pub thread_id: String,
    pub title: String,
    pub body: String,
    pub file_path: String,
    pub mtime_ms: i64,
    pub size_bytes: i64,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultDocStat {
    pub doc_id: String,
    pub file_path: String,
    pub mtime_ms: i64,
    pub size_bytes: i64,
    pub indexed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSearchHit {
    pub doc_id: String,
    pub source_kind: String,
    pub ref_id: String,
    pub thread_id: String,
    pub title: String,
    pub snippet: String,
    pub file_path: String,
    pub updated_at: String,
    pub rank: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFtsStats {
    pub total_docs: i64,
    pub thread_docs: i64,
    pub memory_docs: i64,
    pub external_docs: i64,
    pub last_indexed_at: String,
}

/// Converts arbitrary user text (including code paths, punctuation, CJK) into a
/// safe FTS5 MATCH expression with prefix matching (`"tok1"* AND "tok2"*`).
pub fn build_safe_fts5_query(raw: &str) -> Option<String> {
    let mut terms = Vec::new();
    for piece in raw.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if !piece.is_empty() {
            terms.push(format!("\"{piece}\"*"));
        }
    }
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

impl Store {
    pub fn upsert_vault_doc(&self, doc: &VaultDocInput) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let now = now_utc();
        let updated = if doc.updated_at.trim().is_empty() {
            now.as_str()
        } else {
            doc.updated_at.as_str()
        };
        tx.execute(
            r#"
INSERT INTO vault_fts_docs
  (doc_id, source_kind, ref_id, thread_id, title, file_path, mtime_ms, size_bytes, indexed_at, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
ON CONFLICT(doc_id) DO UPDATE SET
  source_kind = excluded.source_kind,
  ref_id      = excluded.ref_id,
  thread_id   = excluded.thread_id,
  title       = excluded.title,
  file_path   = excluded.file_path,
  mtime_ms    = excluded.mtime_ms,
  size_bytes  = excluded.size_bytes,
  indexed_at  = excluded.indexed_at,
  updated_at  = excluded.updated_at
"#,
            params![
                doc.doc_id,
                doc.source_kind,
                doc.ref_id,
                doc.thread_id,
                doc.title,
                doc.file_path,
                doc.mtime_ms,
                doc.size_bytes,
                now,
                updated,
            ],
        )?;
        tx.execute("DELETE FROM vault_fts WHERE doc_id = ?1", params![doc.doc_id])?;
        tx.execute(
            r#"
INSERT INTO vault_fts (doc_id, title, body, source_kind, ref_id, thread_id)
VALUES (?1, ?2, ?3, ?4, ?5, ?6)
"#,
            params![
                doc.doc_id,
                doc.title,
                doc.body,
                doc.source_kind,
                doc.ref_id,
                doc.thread_id,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_vault_doc(&self, doc_id: &str) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM vault_fts WHERE doc_id = ?1", params![doc_id])?;
        tx.execute("DELETE FROM vault_fts_docs WHERE doc_id = ?1", params![doc_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_vault_doc_stat(&self, doc_id: &str) -> StoreResult<Option<VaultDocStat>> {
        let conn = self.lock_conn();
        conn.query_row(
            r#"
SELECT doc_id, file_path, mtime_ms, size_bytes, indexed_at
FROM vault_fts_docs
WHERE doc_id = ?1
"#,
            params![doc_id],
            |row| {
                Ok(VaultDocStat {
                    doc_id: row.get(0)?,
                    file_path: row.get(1)?,
                    mtime_ms: row.get(2)?,
                    size_bytes: row.get(3)?,
                    indexed_at: row.get(4)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn search_vault_fts(
        &self,
        query: &str,
        source_kind: Option<&str>,
        limit: usize,
    ) -> StoreResult<Vec<VaultSearchHit>> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let cap = limit.clamp(1, 100) as i64;
        let kind_filter = source_kind.map(str::trim).filter(|s| !s.is_empty());
        let conn = self.lock_conn();

        let mut hits = Vec::new();
        if let Some(fts_query) = build_safe_fts5_query(trimmed) {
            let sql = if kind_filter.is_some() {
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       snippet(vault_fts, 2, '[[', ']]', '…', 20) AS snip,
       d.file_path, d.updated_at, bm25(vault_fts) AS rank
FROM vault_fts f
JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE vault_fts MATCH ?1 AND d.source_kind = ?2
ORDER BY rank ASC, d.updated_at DESC
LIMIT ?3
"#
            } else {
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       snippet(vault_fts, 2, '[[', ']]', '…', 20) AS snip,
       d.file_path, d.updated_at, bm25(vault_fts) AS rank
FROM vault_fts f
JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE vault_fts MATCH ?1
ORDER BY rank ASC, d.updated_at DESC
LIMIT ?2
"#
            };
            let mut stmt = conn.prepare(sql)?;
            let rows = if let Some(kind) = kind_filter {
                stmt.query_map(params![fts_query, kind, cap], row_to_hit)?
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                stmt.query_map(params![fts_query, cap], row_to_hit)?
                    .collect::<Result<Vec<_>, _>>()?
            };
            hits = rows;
        }

        // Fallback LIKE scan for CJK substrings or symbol-heavy code tokens that unicode61 skips.
        if hits.is_empty() {
            let like_pat = format!("%{}%", trimmed.replace('%', "\\%").replace('_', "\\_"));
            let sql = if kind_filter.is_some() {
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       substr(f.body, 1, 220) AS snip,
       d.file_path, d.updated_at, 0.0 AS rank
FROM vault_fts f
JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE (f.title LIKE ?1 ESCAPE '\' OR f.body LIKE ?1 ESCAPE '\') AND d.source_kind = ?2
ORDER BY d.updated_at DESC
LIMIT ?3
"#
            } else {
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       substr(f.body, 1, 220) AS snip,
       d.file_path, d.updated_at, 0.0 AS rank
FROM vault_fts f
JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE (f.title LIKE ?1 ESCAPE '\' OR f.body LIKE ?1 ESCAPE '\')
ORDER BY d.updated_at DESC
LIMIT ?2
"#
            };
            let mut stmt = conn.prepare(sql)?;
            hits = if let Some(kind) = kind_filter {
                stmt.query_map(params![like_pat, kind, cap], row_to_hit)?
                    .collect::<Result<Vec<_>, _>>()?
            } else {
                stmt.query_map(params![like_pat, cap], row_to_hit)?
                    .collect::<Result<Vec<_>, _>>()?
            };
        }

        Ok(hits)
    }

    pub fn vault_fts_stats(&self) -> StoreResult<VaultFtsStats> {
        let conn = self.lock_conn();
        let total_docs: i64 =
            conn.query_row("SELECT COUNT(1) FROM vault_fts_docs", [], |r| r.get(0))?;
        let thread_docs: i64 = conn.query_row(
            "SELECT COUNT(1) FROM vault_fts_docs WHERE source_kind = 'thread'",
            [],
            |r| r.get(0),
        )?;
        let memory_docs: i64 = conn.query_row(
            "SELECT COUNT(1) FROM vault_fts_docs WHERE source_kind = 'memory'",
            [],
            |r| r.get(0),
        )?;
        let external_docs: i64 = conn.query_row(
            "SELECT COUNT(1) FROM vault_fts_docs WHERE source_kind = 'external_session'",
            [],
            |r| r.get(0),
        )?;
        let last_indexed_at: String = conn
            .query_row(
                "SELECT COALESCE(MAX(indexed_at), '') FROM vault_fts_docs",
                [],
                |r| r.get(0),
            )?;
        Ok(VaultFtsStats {
            total_docs,
            thread_docs,
            memory_docs,
            external_docs,
            last_indexed_at,
        })
    }
}

fn row_to_hit(row: &rusqlite::Row<'_>) -> rusqlite::Result<VaultSearchHit> {
    Ok(VaultSearchHit {
        doc_id: row.get(0)?,
        source_kind: row.get(1)?,
        ref_id: row.get(2)?,
        thread_id: row.get(3)?,
        title: row.get(4)?,
        snippet: row.get(5)?,
        file_path: row.get(6)?,
        updated_at: row.get(7)?,
        rank: row.get(8)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fts5_indexes_searches_english_cjk_punctuation_and_updates_idempotently() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "thread:th_1".into(),
                source_kind: "thread".into(),
                ref_id: "th_1".into(),
                thread_id: "th_1".into(),
                title: "WebRTC DTLS fingerprint fix".into(),
                body: "Fixed DTLS SHA-256 pinning and 16KiB DataChannel chunk reassembly.".into(),
                file_path: String::new(),
                mtime_ms: 1000,
                size_bytes: 64,
                updated_at: "2026-12-22T10:00:00Z".into(),
            })
            .unwrap();
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "ext:claude_1".into(),
                source_kind: "external_session".into(),
                ref_id: "claude_1".into(),
                thread_id: String::new(),
                title: "修复 Android 推送通知权限".into(),
                body: "在 MainActivity.kt 中申请 POST_NOTIFICATIONS 权限并触发 UnifiedPush 唤醒。".into(),
                file_path: "/tmp/claude_1.jsonl".into(),
                mtime_ms: 2000,
                size_bytes: 128,
                updated_at: "2026-12-22T11:00:00Z".into(),
            })
            .unwrap();

        let en = store.search_vault_fts("DTLS pinning", None, 10).unwrap();
        assert_eq!(en.len(), 1);
        assert_eq!(en[0].doc_id, "thread:th_1");

        // Punctuation-heavy query never causes FTS5 syntax error.
        let sym = store.search_vault_fts("SHA-256::16KiB", None, 10).unwrap();
        assert_eq!(sym.len(), 1);

        // CJK search with source filter.
        let zh = store
            .search_vault_fts("推送通知", Some("external_session"), 10)
            .unwrap();
        assert_eq!(zh.len(), 1);
        assert_eq!(zh[0].doc_id, "ext:claude_1");

        // Re-upsert updates stat cache without creating duplicate FTS rows.
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "thread:th_1".into(),
                source_kind: "thread".into(),
                ref_id: "th_1".into(),
                thread_id: "th_1".into(),
                title: "WebRTC DTLS fingerprint fix v2".into(),
                body: "Updated DTLS pinning test".into(),
                file_path: String::new(),
                mtime_ms: 3000,
                size_bytes: 99,
                updated_at: "2026-12-22T12:00:00Z".into(),
            })
            .unwrap();
        let stats = store.vault_fts_stats().unwrap();
        assert_eq!(stats.total_docs, 2);
        assert_eq!(stats.thread_docs, 1);
        assert_eq!(stats.external_docs, 1);
        assert_eq!(
            store.get_vault_doc_stat("thread:th_1").unwrap().unwrap().mtime_ms,
            3000
        );

        store.delete_vault_doc("thread:th_1").unwrap();
        assert!(store.search_vault_fts("DTLS", None, 10).unwrap().is_empty());
    }
}
