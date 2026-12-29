use super::ForkMessage;
use crate::{Store, StoreError, StoreResult};
use rover_protocol::{
    ContextCompactionRecord, StoredEvent, Thread, ThreadEvent, ThreadEventNotification,
    EVENT_CONTEXT_COMPACTED, EVENT_THREAD_EVENT,
};
use rusqlite::{params, OptionalExtension};

/// A summary has its own slot, independent of how many events followed it.
/// Only projected text is read. In particular do not load inline images or
/// replay a private selection handle in another turn.
#[derive(Default)]
pub struct ChatWindow {
    pub summary: Option<ForkMessage>,
    pub entries: Vec<ForkMessage>,
    pub omitted: bool,
}

/// Pins the same read transaction used to obtain the text. A model call
/// may take a minute; never hold a DB connection or the agent admission
/// lock while waiting for it, or replace messages that arrived meanwhile.
pub struct CompactionGuard {
    thread_id: String,
    turn: i32,
    version: i64,
    marker: i64,
}

fn marker(conn: &rusqlite::Connection, thread: &str) -> StoreResult<i64> {
    Ok(conn
        .query_row(
            "SELECT rowid FROM thread_events WHERE thread_id=?1 AND kind IN
           ('user_message','assistant_message','handoff','context_compacted','context_rebuilt')
         ORDER BY event_id DESC, rowid DESC LIMIT 1",
            [thread],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or(0))
}

impl Store {
    pub fn compaction_input(&self, th: &Thread) -> StoreResult<(ChatWindow, CompactionGuard)> {
        let mut conn = self.lock_read_conn();
        let tx = conn.transaction()?;
        let guard = CompactionGuard {
            thread_id: th.id.clone(),
            turn: th.turn_count,
            version: th.state_version,
            marker: marker(&tx, &th.id)?,
        };
        Ok((
            Self::chat_window_in(&tx, &th.id, th.turn_count.saturating_add(1))?,
            guard,
        ))
    }

    pub fn commit_compaction(
        &self,
        guard: CompactionGuard,
        rec: &ContextCompactionRecord,
    ) -> StoreResult<[StoredEvent; 2]> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        super::peer::writable(&tx, &guard.thread_id)?;
        let current = Self::read_thread(&tx, &guard.thread_id)?;
        if current.state_version != guard.version
            || current.turn_count != guard.turn
            || current.status == "working"
            || !current.pty_session_id.is_empty()
            || !matches!(current.lifecycle.as_str(), "" | "active")
            || rec.thread_id != guard.thread_id
            || rec.turn != guard.turn
            || rec.summary_markdown.trim().is_empty()
            || marker(&tx, &guard.thread_id)? != guard.marker
        {
            return Err(StoreError::Invalid(
                "Session changed during compaction. Refresh and retry.".into(),
            ));
        }
        tx.execute(
            "INSERT INTO context_compactions (id,thread_id,turn,strategy,reason,before_tokens,after_tokens,summary_markdown,created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![rec.id,rec.thread_id,rec.turn,rec.strategy,rec.reason,rec.before_tokens,rec.after_tokens,rec.summary_markdown,rec.created_at])?;
        let stream = format!("thread:{}", rec.thread_id);
        let notification = ThreadEventNotification {
            event: ThreadEvent {
                id: format!("ev_{}", rec.id),
                event_id: 0,
                thread_id: rec.thread_id.clone(),
                turn: rec.turn,
                kind: "context_compacted".into(),
                timestamp: rec.created_at.clone(),
                payload: serde_json::to_value(rec)?,
            },
        };
        let events = [
            Self::append_tx(&tx, &stream, EVENT_THREAD_EVENT, &notification, None)?,
            Self::append_tx(&tx, &stream, EVENT_CONTEXT_COMPACTED, rec, None)?,
        ];
        tx.commit()?;
        Ok(events)
    }

    pub fn compaction_count(&self, thread_id: &str) -> StoreResult<usize> {
        Ok(self.lock_read_conn().query_row(
            "SELECT COUNT(*) FROM context_compactions WHERE thread_id=?1",
            [thread_id],
            |r| r.get(0),
        )?)
    }

    pub fn chat_window(&self, id: &str, before_turn: i32) -> StoreResult<ChatWindow> {
        let mut conn = self.lock_read_conn();
        let tx = conn.transaction()?;
        Self::chat_window_in(&tx, id, before_turn)
    }

    pub(super) fn context_boundary(
        tx: &rusqlite::Transaction<'_>,
        id: &str,
        before_turn: i32,
    ) -> StoreResult<Option<(i64, i64, ForkMessage)>> {
        tx
            .query_row(
                "SELECT event_id, rowid, turn, kind,
                  CASE WHEN kind='context_rebuilt' AND json_extract(payload_json,'$.reason')='clear_history'
                       THEN '' ELSE json_extract(payload_json,'$.summaryMarkdown') END
             FROM thread_events
             WHERE thread_id=?1 AND turn<?2 AND kind IN ('context_compacted','context_rebuilt')
               AND json_valid(payload_json)
               AND ((kind='context_rebuilt' AND json_extract(payload_json,'$.reason')='clear_history')
                    OR (json_type(payload_json,'$.summaryMarkdown')='text'
                    AND length(trim(json_extract(payload_json,'$.summaryMarkdown'),char(9,10,13,32)))>0))
             ORDER BY event_id DESC, rowid DESC LIMIT 1",
                params![id, before_turn],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        ForkMessage {
                            turn: r.get(2)?,
                            kind: r.get(3)?,
                            text: r.get(4)?,
                        },
                    ))
                },
            )
            .optional().map_err(Into::into)
    }

    fn chat_window_in(
        tx: &rusqlite::Transaction<'_>,
        id: &str,
        before_turn: i32,
    ) -> StoreResult<ChatWindow> {
        let mut window = ChatWindow::default();
        let boundary = Self::context_boundary(tx, id, before_turn)?;
        let (event, row) = if let Some((event, row, summary)) = boundary {
            if !summary.text.is_empty() {
                window.summary = Some(summary);
            }
            (event, row)
        } else {
            (-1, -1)
        };

        // Defensive memory limit in addition to the per-model token budget.
        // Fetch one lookahead so the oldest retained turn is never cut in half.
        let mut remaining = 8 * 1024 * 1024usize;
        let mut stmt=tx.prepare_cached(
            "SELECT turn, kind,
                CASE kind WHEN 'handoff' THEN json_extract(payload_json,'$.summary')
                          ELSE json_extract(payload_json,'$.text') END
             FROM thread_events
             WHERE thread_id=?1 AND turn<?2 AND (event_id,rowid)>(?3,?4)
               AND kind IN ('user_message','assistant_message','handoff') AND json_valid(payload_json)
               AND json_type(payload_json, CASE kind WHEN 'handoff' THEN '$.summary' ELSE '$.text' END)='text'
               AND length(trim(json_extract(payload_json, CASE kind WHEN 'handoff' THEN '$.summary' ELSE '$.text' END),char(9,10,13,32)))>0
             ORDER BY event_id DESC,rowid DESC LIMIT 2049"
        )?;
        let mut rows = stmt.query(params![id, before_turn, event, row])?;
        while let Some(r) = rows.next()? {
            let turn = r.get::<_, i32>(0)?;
            let Ok(text) = r.get_ref(2)?.as_str() else {
                continue;
            };
            // Old provider switches embedded the entire local transcript and
            // absolute path in a handoff. Keep only the user's additional note.
            let kind: String = r.get(1)?;
            let text = if kind == "handoff"
                && text.starts_with("Handoff from ")
                && text.contains("## Compacted Session Context")
            {
                let Some((_, note)) = text.rsplit_once("\n### Handoff Instructions\n") else {
                    continue;
                };
                note.trim()
            } else {
                text
            };
            if text.is_empty() {
                continue;
            }
            if window.entries.len() == 2048 || text.len() > remaining {
                window.omitted = true;
                while window.entries.last().is_some_and(|item| item.turn == turn) {
                    window.entries.pop();
                }
                break;
            }
            remaining -= text.len();
            window.entries.push(ForkMessage {
                turn,
                kind,
                text: text.to_owned(),
            });
        }
        window.entries.reverse();
        Ok(window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{Thread, ThreadEvent};
    use serde_json::json;

    #[test]
    fn compaction_is_atomic_and_rejects_an_older_result_for_the_same_turn() {
        let store = Store::open_in_memory().unwrap();
        let id = "summary";
        store
            .upsert_thread(Thread {
                id: id.into(),
                status: "idle".into(),
                ..Default::default()
            })
            .unwrap();
        let th = store.get_thread(id).unwrap();
        let rec = |key: &str| ContextCompactionRecord {
            id: key.into(),
            thread_id: id.into(),
            turn: th.turn_count,
            strategy: "l2_llm_summary".into(),
            reason: "manual".into(),
            before_tokens: 24,
            after_tokens: 4,
            summary_markdown: key.into(),
            created_at: crate::now_utc(),
        };
        let (_, slow) = store.compaction_input(&th).unwrap();
        let (_, failed) = store.compaction_input(&th).unwrap();
        let head = store.latest_event_id().unwrap();
        store
            .lock_conn()
            .execute_batch(&format!(
                "CREATE TRIGGER fail_replay BEFORE INSERT ON events WHEN NEW.method='{}'
             BEGIN SELECT RAISE(ABORT,'rollback the entire compaction'); END",
                EVENT_CONTEXT_COMPACTED
            ))
            .unwrap();
        assert!(store.commit_compaction(failed, &rec("failed")).is_err());
        assert_eq!(store.latest_event_id().unwrap(), head);
        assert_eq!(store.compaction_count(id).unwrap(), 0);
        assert!(store.chat_window(id, 1).unwrap().summary.is_none());
        store
            .lock_conn()
            .execute_batch("DROP TRIGGER fail_replay")
            .unwrap();
        let (_, fast) = store.compaction_input(&th).unwrap();
        let [first, second] = store.commit_compaction(fast, &rec("winner")).unwrap();
        assert_eq!(first.method, EVENT_THREAD_EVENT);
        assert_eq!(second.method, EVENT_CONTEXT_COMPACTED);
        assert_eq!(second.event_id, first.event_id + 1);
        assert!(store.commit_compaction(slow, &rec("loser")).is_err());
        assert_eq!(store.compaction_count(id).unwrap(), 1);
        assert_eq!(
            store.chat_window(id, 1).unwrap().summary.unwrap().text,
            "winner"
        );
    }

    #[test]
    fn invalid_or_empty_text_never_displaces_an_earlier_pair() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_thread(Thread {
                id: "long".into(),
                ..Default::default()
            })
            .unwrap();
        store.lock_conn().execute_batch(r#"
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2060)
            INSERT INTO thread_events(id,event_id,thread_id,turn,kind,payload_json,created_at)
            SELECT CAST(i AS TEXT),i,'long',1,CASE i WHEN 1 THEN 'user_message' ELSE 'assistant_message' END,
               CASE WHEN i<3 THEN '{"text":"kept"}'
                    WHEN i%3=1 THEN '{"text":[]}' WHEN i%3=2 THEN '{"text":"  "}' ELSE 'invalid' END,
               'test' FROM n;
        "#).unwrap();
        let history = store.chat_window("long", 2).unwrap();
        assert!(!history.omitted);
        assert_eq!(history.entries.len(), 2);
        assert!(history.entries.iter().all(|m| m.text == "kept"));
    }

    #[test]
    fn chat_window_preserves_summary_and_excludes_noise_future_and_incomplete_pages() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_thread(Thread {
                id: "thread".into(),
                ..Default::default()
            })
            .unwrap();
        let add = |i: i64, turn: i32, kind: &str, payload| {
            store
                .append_thread_event(ThreadEvent {
                    id: i.to_string(),
                    event_id: 0,
                    thread_id: "thread".into(),
                    turn,
                    kind: kind.into(),
                    payload,
                    timestamp: String::new(),
                })
                .unwrap();
        };
        add(1, 1, "user_message", json!({"text":"before"}));
        add(
            2,
            2,
            "context_rebuilt",
            json!({"summaryMarkdown":"summary"}),
        );
        for i in 0..2049 {
            add(
                3 + i,
                3 + (i / 2) as i32,
                if i % 2 == 0 {
                    "user_message"
                } else {
                    "assistant_message"
                },
                json!({"text":i.to_string()}),
            );
        }
        add(
            2052,
            1028,
            "context_compacted",
            json!({"strategy":"native"}),
        );
        add(
            2053,
            1028,
            "context_rebuilt",
            json!({"summaryMarkdown":"\n\t "}),
        );
        add(
            2054,
            1028,
            "context_compacted",
            json!({"summaryMarkdown":["invalid"]}),
        );
        add(2055, 1029, "user_message", json!({"text":"current"}));
        let window = store.chat_window("thread", 1029).unwrap();
        assert_eq!(window.summary.unwrap().text, "summary");
        assert!(window.omitted);
        assert_eq!(window.entries[0].text, "2");
        assert_eq!(window.entries.last().unwrap().text, "2048");
    }
}
