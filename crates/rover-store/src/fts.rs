//! SQLite FTS5 cross-agent AI Vault full-text search & stat-cache persistence.

use crate::{now_utc, Store, StoreResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

/// Set by the authenticated connection, never by a caller's search filter.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum VaultVisibility {
    Workspace,
    Host,
}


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

/// Keep SQL's MATCH expression bounded, including for remote callers and
/// paste from a terminal. Use scalar counts so CJK queries get the same limit.
pub fn validate_vault_query(raw: &str) -> Result<(), &'static str> {
    if raw.chars().nth(512).is_some() || raw.contains('\0') {
        return Err("Use up to 512 characters of search text without NUL.");
    }
    if query_terms(raw).nth(64).is_some() {
        return Err("Search supports at most 64 terms.");
    }
    Ok(())
}

fn query_terms(raw: &str) -> impl Iterator<Item = &str> {
    raw.split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|part| !part.is_empty())
}

/// Converts arbitrary user text (including code paths, punctuation, CJK) into a
/// safe FTS5 MATCH expression with prefix matching (`"tok1"* AND "tok2"*`).
pub fn build_safe_fts5_query(raw: &str) -> Option<String> {
    validate_vault_query(raw).ok()?;
    let terms = query_terms(raw)
        .map(|piece| format!("\"{piece}\"*"))
        .collect::<Vec<_>>();
    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

impl Store {
    /// Some imports append messages without changing the thread header.
    /// Track the actual tail as part of an incremental search revision.
    pub fn vault_thread_tail(&self, thread_id: &str) -> StoreResult<i64> {
        self.lock_read_conn()
            .query_row(
                "SELECT COALESCE(MAX(event_id),0) FROM thread_events WHERE thread_id=?1",
                [thread_id],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }

    /// Read text only, newest first. A long tool trace must not displace
    /// the dialogue or pull images and private reference objects into FTS.
    pub fn vault_thread_text(&self, thread_id: &str, max_bytes: usize) -> StoreResult<String> {
        let conn = self.lock_read_conn();
        let mut excerpts = Vec::new();
        let mut remaining = max_bytes.min(128 * 1024);
        for (kinds, budget) in [
            (
                "'user_message','assistant_message','plan'",
                remaining * 3 / 4,
            ),
            ("'tool_call','tool_result','error'", remaining),
        ] {
            // Only the fixed event sets above may be interpolated. A field
            // containing an object or array is never serialized as text.
            let sql = format!(
                r#"
                SELECT event_id, substr(CASE WHEN length(CAST(payload_json AS BLOB)) > 2097152 THEN NULL
                    WHEN json_valid(payload_json) THEN coalesce(
                    CASE WHEN json_type(payload_json,'$.text') = 'text' THEN nullif(json_extract(payload_json,'$.text'),'') END,
                    CASE WHEN json_type(payload_json,'$.content') = 'text' THEN nullif(json_extract(payload_json,'$.content'),'') END,
                    CASE WHEN json_type(payload_json,'$.message') = 'text' THEN nullif(json_extract(payload_json,'$.message'),'') END,
                    CASE WHEN json_type(payload_json,'$.summary') = 'text' THEN nullif(json_extract(payload_json,'$.summary'),'') END,
                    CASE WHEN json_type(payload_json,'$.output') = 'text' THEN nullif(json_extract(payload_json,'$.output'),'') END,
                    CASE WHEN json_type(payload_json,'$.command') = 'text' THEN json_extract(payload_json,'$.command') END
                ) END,1,?2)
                FROM thread_events WHERE thread_id=?1 AND kind IN ({kinds})
                ORDER BY event_id DESC,rowid DESC LIMIT 1000"#
            );
            let mut stmt = conn.prepare_cached(&sql)?;
            let mut available = remaining.min(budget);
            let mut rows = stmt.query(params![thread_id, available])?;
            while available > 1 {
                let Some(row) = rows.next()? else {
                    break;
                };
                let Some(mut text) = row.get::<_, Option<String>>(1)? else {
                    continue;
                };
                let mut len = text.len().min(available - 1);
                while !text.is_char_boundary(len) {
                    len -= 1;
                }
                if len == 0 {
                    continue;
                }
                text.truncate(len);
                excerpts.push((row.get::<_, i64>(0)?, text));
                remaining -= len + 1;
                available -= len + 1;
            }
        }
        excerpts.sort_by_key(|(id, _)| *id);
        Ok(excerpts
            .into_iter()
            .map(|(_, text)| text)
            .collect::<Vec<_>>()
            .join("\n"))
    }

    pub fn upsert_vault_doc(&self, doc: &VaultDocInput) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let now = now_utc();
        if doc.source_kind=="thread" && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM domain_events WHERE stream_id IN ('thread:'||?1,'thread:'||?2) AND event_type='thread.purged')",
            params![doc.thread_id,doc.ref_id],|r|r.get::<_,bool>(0))?{
            return Err(crate::StoreError::Invalid("cannot index a permanently deleted session".into()));
        }
        let updated = if doc.updated_at.trim().is_empty() {
            now.as_str()
        } else {
            doc.updated_at.as_str()
        };

        let existing_rowid: Option<Option<i64>> = tx
            .query_row(
                "SELECT fts_rowid FROM vault_fts_docs WHERE doc_id = ?1",
                params![doc.doc_id],
                |r| r.get(0),
            )
            .optional()?;
        match existing_rowid {
            Some(Some(rid)) => {
                tx.execute("DELETE FROM vault_fts WHERE rowid = ?1", params![rid])?;
            }
            Some(None) => {
                tx.execute(
                    "DELETE FROM vault_fts WHERE doc_id = ?1",
                    params![doc.doc_id],
                )?;
            }
            None => {}
        }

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
        let fts_rowid = tx.last_insert_rowid();

        tx.execute(
            r#"
INSERT INTO vault_fts_docs
  (doc_id, source_kind, ref_id, thread_id, title, file_path, mtime_ms, size_bytes, indexed_at, updated_at, fts_rowid)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
ON CONFLICT(doc_id) DO UPDATE SET
  source_kind = excluded.source_kind,
  ref_id      = excluded.ref_id,
  thread_id   = excluded.thread_id,
  title       = excluded.title,
  file_path   = excluded.file_path,
  mtime_ms    = excluded.mtime_ms,
  size_bytes  = excluded.size_bytes,
  indexed_at  = excluded.indexed_at,
  updated_at  = excluded.updated_at,
  fts_rowid   = excluded.fts_rowid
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
                fts_rowid,
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// A timed-out scan never authorizes pruning entries not yet visited.
    pub fn vault_doc_ids(&self, kind: &str) -> StoreResult<Vec<String>> {
        let conn = self.lock_read_conn();
        let mut stmt = conn.prepare("SELECT doc_id FROM vault_fts_docs WHERE source_kind=?1")?;
        let rows = stmt.query_map([kind], |r| r.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(Into::into)
    }

    pub fn delete_vault_doc(&self, doc_id: &str) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let existing_rowid: Option<i64> = tx
            .query_row(
                "SELECT fts_rowid FROM vault_fts_docs WHERE doc_id = ?1",
                params![doc_id],
                |r| r.get::<_, Option<i64>>(0),
            )
            .optional()?
            .flatten();
        if let Some(rid) = existing_rowid {
            tx.execute("DELETE FROM vault_fts WHERE rowid = ?1", params![rid])?;
        } else {
            tx.execute("DELETE FROM vault_fts WHERE doc_id = ?1", params![doc_id])?;
        }
        tx.execute(
            "DELETE FROM vault_fts_docs WHERE doc_id = ?1",
            params![doc_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn get_vault_doc_stat(&self, doc_id: &str) -> StoreResult<Option<VaultDocStat>> {
        let conn = self.lock_read_conn();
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
        self.search_visible_vault_fts(query, source_kind, limit, VaultVisibility::Host)
    }

    pub fn search_visible_vault_fts(
        &self,
        query: &str,
        source_kind: Option<&str>,
        limit: usize,
        visibility: VaultVisibility,
    ) -> StoreResult<Vec<VaultSearchHit>> {
        validate_vault_query(query)
            .map_err(|message| crate::StoreError::Invalid(message.into()))?;
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }
        let cap = limit.clamp(1, 100) as i64;
        let kind_filter = source_kind.map(str::trim).filter(|s| !s.is_empty());
        let host = visibility == VaultVisibility::Host;
        if !host && kind_filter.is_some_and(|k| !matches!(k, "thread" | "memory")) {
            return Ok(Vec::new());
        }
        let conn = self.lock_read_conn();
        // Filter both paths before ranking/limiting. A denied hit must not
        // displace visible conversations, suppress LIKE fallback, or expose
        // the BM25 statistics of the owner's private corpus to peers.
        let mut hits = Vec::new();
        if let Some(fts_query) = build_safe_fts5_query(trimmed) {
            let mut stmt = conn.prepare(
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       substr(snippet(vault_fts, 2, '[[', ']]', '…', 20), 1, 1024),
       d.file_path, d.updated_at, CASE WHEN ?3 THEN bm25(vault_fts) ELSE 0.0 END AS score
FROM vault_fts f JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE vault_fts MATCH ?1
  AND (?2 IS NULL OR d.source_kind = ?2)
  AND (?3 OR d.source_kind IN ('thread', 'memory'))
  AND NOT EXISTS (SELECT 1 FROM threads t WHERE d.source_kind='thread'
                  AND t.id=d.thread_id AND t.lifecycle='trashed')
ORDER BY score ASC, d.updated_at DESC
LIMIT ?4
"#,
            )?;
            hits = stmt.query_map(params![fts_query, kind_filter, host, cap], row_to_hit)?
                .collect::<Result<Vec<_>, _>>()?;
        }

        // Fallback for CJK substrings or symbol-heavy tokens unicode61 skips.
        if hits.is_empty() {
            let like_pat = format!(
                "%{}%",
                trimmed.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
            );
            let mut stmt = conn.prepare(
                r#"
SELECT f.doc_id, d.source_kind, d.ref_id, d.thread_id, d.title,
       substr(f.body, 1, 220), d.file_path, d.updated_at, 0.0
FROM vault_fts f JOIN vault_fts_docs d ON d.doc_id = f.doc_id
WHERE (f.title LIKE ?1 ESCAPE '\' OR f.body LIKE ?1 ESCAPE '\')
  AND (?2 IS NULL OR d.source_kind = ?2)
  AND (?3 OR d.source_kind IN ('thread', 'memory'))
  AND NOT EXISTS (SELECT 1 FROM threads t WHERE d.source_kind='thread'
                  AND t.id=d.thread_id AND t.lifecycle='trashed')
ORDER BY d.updated_at DESC
LIMIT ?4
"#,
            )?;
            hits = stmt.query_map(params![like_pat, kind_filter, host, cap], row_to_hit)?
                .collect::<Result<Vec<_>, _>>()?;
        }

        Ok(hits)
    }

    pub fn vault_fts_stats(&self) -> StoreResult<VaultFtsStats> {
        self.visible_vault_fts_stats(VaultVisibility::Host)
    }

    pub fn visible_vault_fts_stats(&self, visibility: VaultVisibility) -> StoreResult<VaultFtsStats> {
        let conn = self.lock_read_conn();
        let (total_docs, thread_docs, memory_docs, external_docs, last_indexed_at) = conn
            .query_row(
                r#"
SELECT
  COUNT(1),
  COALESCE(SUM(CASE WHEN source_kind = 'thread' THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN source_kind = 'memory' THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN source_kind = 'external_session' THEN 1 ELSE 0 END), 0),
  COALESCE(MAX(indexed_at), '')
FROM vault_fts_docs d
WHERE ?1 OR (d.source_kind IN ('thread','memory')
    AND NOT EXISTS (SELECT 1 FROM threads t WHERE d.source_kind='thread'
                    AND t.id=d.thread_id AND t.lifecycle='trashed'))
"#,
                params![visibility == VaultVisibility::Host],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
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
    fn paired_vault_visibility_covers_fts_substrings_unknown_kinds_and_stats() {
        let store = Store::open_in_memory().unwrap();
        let scope = VaultVisibility::Workspace;
        for (kind,body) in [
            ("external_session", "localdraft commonword 私有记录 X..Y"),
            ("future_history", "localdraft commonword 私有记录 X..Y"),
        ] {
            store.upsert_vault_doc(&VaultDocInput {
                doc_id:kind.into(), source_kind:kind.into(), ref_id:kind.into(),
                thread_id:String::new(), title:kind.into(), body:body.into(), file_path:"private.jsonl".into(),
                mtime_ms:0,size_bytes:0,updated_at:"2026-01-01".into()
            }).unwrap();
        }
        let stats=store.visible_vault_fts_stats(scope).unwrap();
        assert_eq!((stats.total_docs,stats.external_docs,stats.last_indexed_at.as_str()),(0,0,""));
        for token in ["localdraft","有记",".."] {
            assert!(!store.search_vault_fts(token,None,10).unwrap().is_empty());
            for kind in [None,Some("  "),Some("external_session"),Some("future_history")] {
                assert!(store.search_visible_vault_fts(token,kind,10,scope).unwrap().is_empty());
            }
        }
        store.upsert_vault_doc(&VaultDocInput {
            doc_id:"working".into(),source_kind:"thread".into(),ref_id:"working".into(),
            thread_id:"t".into(),title:"published".into(),body:"A long sentence with the commonword".into(),
            file_path:String::new(),mtime_ms:0,size_bytes:0,updated_at:"2024-01-01".into()
        }).unwrap();
        let rows=store.search_visible_vault_fts("commonword",None,1,scope).unwrap();
        assert_eq!(rows.len(),1);
        assert_eq!(rows[0].doc_id,"working");
        assert_eq!(rows[0].rank,0.0);
        assert_eq!(store.visible_vault_fts_stats(scope).unwrap().total_docs,1);
    }

    #[test]
    fn vault_limits_and_literal_path_separator() {
        let store = Store::open_in_memory().unwrap();
        for (id, text) in [("one", r"literal \ end"), ("two", "trailing %")] {
            store
                .upsert_vault_doc(&VaultDocInput {
                    doc_id: id.into(),
                    source_kind: "memory".into(),
                    ref_id: id.into(),
                    thread_id: String::new(),
                    title: "doc".into(),
                    body: text.into(),
                    file_path: String::new(),
                    mtime_ms: 0,
                    size_bytes: 0,
                    updated_at: String::new(),
                })
                .unwrap();
        }
        let rows = store.search_vault_fts(r"\", None, 10).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].doc_id, "one");
        assert!(store.search_vault_fts(&"字".repeat(513), None, 10).is_err());
        assert!(store.search_vault_fts(&"a ".repeat(65), None, 10).is_err());
        assert!(store.search_vault_fts("a\0b", None, 10).is_err());
        assert!(store.search_vault_fts(&"词".repeat(512), None, 10).is_ok());
    }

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
                body: "在 MainActivity.kt 中申请 POST_NOTIFICATIONS 权限并触发 UnifiedPush 唤醒。"
                    .into(),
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
            store
                .get_vault_doc_stat("thread:th_1")
                .unwrap()
                .unwrap()
                .mtime_ms,
            3000
        );

        store.delete_vault_doc("thread:th_1").unwrap();
        assert!(store.search_vault_fts("DTLS", None, 10).unwrap().is_empty());
    }

    #[test]
    fn fts5_stores_fts_rowid_updates_by_rowid_and_handles_legacy_null_rowid_on_disk() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("vault_rowid.sqlite");
        let store = Store::open(&db).unwrap();

        // 1. Fresh upsert stores non-null fts_rowid matching vault_fts.rowid.
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "doc_rowid_1".into(),
                source_kind: "thread".into(),
                ref_id: "th_r1".into(),
                thread_id: "th_r1".into(),
                title: "Initial Alpha".into(),
                body: "alpha_unique_token".into(),
                file_path: String::new(),
                mtime_ms: 100,
                size_bytes: 20,
                updated_at: "2026-12-24T10:00:00Z".into(),
            })
            .unwrap();

        let (doc_rowid_1, fts_actual_1): (Option<i64>, i64) = {
            let conn = store.lock_read_conn();
            let cached: Option<i64> = conn
                .query_row(
                    "SELECT fts_rowid FROM vault_fts_docs WHERE doc_id = 'doc_rowid_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let actual: i64 = conn
                .query_row(
                    "SELECT rowid FROM vault_fts WHERE doc_id = 'doc_rowid_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            (cached, actual)
        };
        assert_eq!(doc_rowid_1, Some(fts_actual_1));

        // 2. Update deletes old FTS row by rowid and stores the new rowid with zero ghosts.
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "doc_rowid_1".into(),
                source_kind: "thread".into(),
                ref_id: "th_r1".into(),
                thread_id: "th_r1".into(),
                title: "Updated Beta".into(),
                body: "beta_unique_token".into(),
                file_path: String::new(),
                mtime_ms: 200,
                size_bytes: 25,
                updated_at: "2026-12-24T11:00:00Z".into(),
            })
            .unwrap();
        assert!(store
            .search_vault_fts("alpha_unique_token", None, 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .search_vault_fts("beta_unique_token", None, 10)
                .unwrap()
                .len(),
            1
        );
        let (doc_rowid_2, fts_count): (Option<i64>, i64) = {
            let conn = store.lock_read_conn();
            let cached: Option<i64> = conn
                .query_row(
                    "SELECT fts_rowid FROM vault_fts_docs WHERE doc_id = 'doc_rowid_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(1) FROM vault_fts WHERE doc_id = 'doc_rowid_1'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            (cached, count)
        };
        assert!(doc_rowid_2.is_some());
        assert_eq!(fts_count, 1);

        // 3. Simulate pre-v16 row with fts_rowid IS NULL -> update falls back to doc_id cleanly.
        {
            let conn = store.lock_conn();
            conn.execute(
                "UPDATE vault_fts_docs SET fts_rowid = NULL WHERE doc_id = 'doc_rowid_1'",
                [],
            )
            .unwrap();
        }
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "doc_rowid_1".into(),
                source_kind: "thread".into(),
                ref_id: "th_r1".into(),
                thread_id: "th_r1".into(),
                title: "Legacy Gamma".into(),
                body: "gamma_unique_token".into(),
                file_path: String::new(),
                mtime_ms: 300,
                size_bytes: 30,
                updated_at: "2026-12-24T12:00:00Z".into(),
            })
            .unwrap();
        assert!(store
            .search_vault_fts("beta_unique_token", None, 10)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .search_vault_fts("gamma_unique_token", None, 10)
                .unwrap()
                .len(),
            1
        );

        // 4. Delete by rowid removes both vault_fts and vault_fts_docs.
        store.delete_vault_doc("doc_rowid_1").unwrap();
        assert!(store
            .search_vault_fts("gamma_unique_token", None, 10)
            .unwrap()
            .is_empty());
        assert_eq!(store.vault_fts_stats().unwrap().total_docs, 0);

        // 5. Simulate pre-v16 NULL fts_rowid on delete fallback.
        store
            .upsert_vault_doc(&VaultDocInput {
                doc_id: "doc_legacy_del".into(),
                source_kind: "memory".into(),
                ref_id: "m1".into(),
                thread_id: String::new(),
                title: "Legacy Delete".into(),
                body: "delta_legacy_token".into(),
                file_path: String::new(),
                mtime_ms: 400,
                size_bytes: 18,
                updated_at: "2026-12-24T13:00:00Z".into(),
            })
            .unwrap();
        {
            let conn = store.lock_conn();
            conn.execute(
                "UPDATE vault_fts_docs SET fts_rowid = NULL WHERE doc_id = 'doc_legacy_del'",
                [],
            )
            .unwrap();
        }
        store.delete_vault_doc("doc_legacy_del").unwrap();
        assert!(store
            .search_vault_fts("delta_legacy_token", None, 10)
            .unwrap()
            .is_empty());
        assert_eq!(store.vault_fts_stats().unwrap().total_docs, 0);
    }
}
