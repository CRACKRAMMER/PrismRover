//! A portable snapshot transfers conversation text. Never persist imported
//! runtime bindings, decisions, tool payloads or recipient access settings.
use super::*;
use serde_json::json;

const TEXT_LIMIT: usize = 2 * 1024 * 1024;
const ROW_LIMIT: usize = 500;

pub(super) fn safe_thread(th: &Thread) -> Result<Thread, String> {
    if !(0..=1_000_000).contains(&th.turn_count) {
        return Err("Invalid handoff turn count".into());
    }
    let provider = match th.provider.as_str() {
        "codex" | "api" | "claude_code" | "opencode" | "pi" | "agy" => th.provider.clone(),
        _ => "api".into(),
    };
    let title = th
        .title
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(150)
        .collect::<String>();
    Ok(Thread {
        title: if title.is_empty() {
            "Imported conversation".into()
        } else {
            title
        },
        provider,
        policy: "request_review".into(),
        view_mode: "chat".into(),
        status: "idle".into(),
        turn_count: th.turn_count,
        ..Default::default()
    })
}

fn entry(i: usize, turn: i32, kind: &str, text: &str) -> Result<ThreadEvent, String> {
    let (kind, key) = match kind {
        "user_message" | "assistant_message" => (kind, "text"),
        "context_compacted" | "context_rebuilt" => ("context_rebuilt", "summaryMarkdown"),
        "handoff" => ("handoff", "summary"),
        _ => return Err("Only visible conversation text can be transferred.".into()),
    };
    let mut payload = json!({(key):text, "imported":true});
    if kind == "context_rebuilt" {
        payload["reason"] = json!("peer_import");
    }
    if kind == "handoff" {
        // Legacy routing notes can be used as context but can never change
        // the local provider or name a live thread.
        payload["fromProvider"] = json!("api");
        payload["toProvider"] = json!("api");
    }
    Ok(ThreadEvent {
        id: format!("peer_{i}"),
        event_id: 0,
        thread_id: String::new(),
        turn,
        kind: kind.to_owned(),
        timestamp: String::new(),
        payload,
    })
}

pub(super) fn snapshot(window: rover_store::ChatWindow) -> Result<Vec<ThreadEvent>, String> {
    let mut size = 0;
    let mut rows = Vec::new();
    if let Some(summary) = window.summary {
        size = summary.text.len();
        if size > TEXT_LIMIT {
            return Err("Compact this conversation before exporting.".into());
        }
        rows.push(entry(0, summary.turn, &summary.kind, &summary.text)?);
    }
    let mut tail = window.entries.len();
    for group in window.entries.chunk_by(|a, b| a.turn == b.turn).rev() {
        let bytes = group.iter().map(|m| m.text.len()).sum::<usize>();
        if size + bytes > TEXT_LIMIT
            || rows.len() + window.entries.len() - tail + group.len() > ROW_LIMIT
        {
            if tail == window.entries.len() {
                return Err("Compact the latest turn before exporting.".into());
            }
            break;
        }
        size += bytes;
        tail -= group.len();
    }
    for item in &window.entries[tail..] {
        rows.push(entry(rows.len(), item.turn, &item.kind, &item.text)?);
    }
    Ok(rows)
}

pub(super) fn checked_entries(
    bundle: &PeerThreadHandoffBundle,
) -> Result<Vec<ThreadEvent>, String> {
    if bundle.events.len() > ROW_LIMIT
        || bundle.source_node.len() > 512
        || bundle.source_node.chars().any(char::is_control)
    {
        return Err("Invalid handoff source or too many messages.".into());
    }
    let mut entries = Vec::new();
    let mut bytes = 0;
    let mut last = 0;
    for (i, event) in bundle.events.iter().enumerate() {
        let summary = matches!(event.kind.as_str(), "context_compacted" | "context_rebuilt");
        if event.turn < last || event.turn > bundle.thread.turn_count || (summary && i != 0) {
            return Err("Invalid handoff turn order.".into());
        }
        let key = if summary {
            "summaryMarkdown"
        } else if event.kind == "handoff" {
            "summary"
        } else {
            "text"
        };
        let text = event.payload[key]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .ok_or("Missing conversation text.")?;
        bytes += text.len();
        if bytes > TEXT_LIMIT {
            return Err("Handoff conversation is too large.".into());
        }
        entries.push(entry(i, event.turn, &event.kind, text)?);
        last = event.turn;
    }
    Ok(entries)
}
