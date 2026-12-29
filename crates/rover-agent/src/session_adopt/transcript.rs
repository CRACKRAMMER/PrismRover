//! Bounded transcript reader shared by discovery, import and local search.
//! Only message text and display metadata are retained. Never replay a CLI
//! envelope, tool payload, environment or access setting in another session.
use super::{
    clip_str, extract_text_content, fallback_session_id_from_path, first_line_title,
    ParsedExternalSession, MAX_IMPORTED_MESSAGES, MAX_MESSAGE_BYTES,
};
use chrono::{DateTime, Utc};
use rover_protocol::HistoryMessage;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
};

const WINDOW: u64 = 4 * 1024 * 1024;
const HEAD: u64 = 64 * 1024;
pub(super) const MAX_SNAPSHOT: u64 = WINDOW + HEAD;
const MAX_LINE: usize = 512 * 1024;
// Also enforced at the transaction boundary in Store::import_conversation.
const BODY_LIMIT: usize = 512 * 1024;

pub(super) struct Snapshot {
    header: Vec<u8>,
    body: Vec<u8>,
    pub revision: String,
    updated_at: String,
    truncated: bool,
    partial_start: bool,
}

impl Snapshot {
    pub(super) fn read(mut file: File) -> Result<Self, String> {
        let error = |_: std::io::Error| "could not read local transcript".to_string();
        let meta = file.metadata().map_err(error)?;
        if !meta.is_file() {
            return Err("transcript must be an ordinary file".into());
        }
        let size = meta.len();
        let modified = meta.modified().map_err(error)?;
        let mut header = Vec::new();
        // When the two windows would overlap, read once, without
        // discarding an otherwise valid record at the boundary.
        let truncated = size > MAX_SNAPSHOT;
        let mut partial_start = false;
        let mut body = Vec::new();
        if truncated {
            (&mut file)
                .take(HEAD)
                .read_to_end(&mut header)
                .map_err(error)?;
            file.seek(SeekFrom::Start(size - WINDOW - 1))
                .map_err(error)?;
            let mut prior = [0u8; 1];
            file.read_exact(&mut prior).map_err(error)?;
            partial_start = prior[0] != b'\n';
        }
        (&mut file)
            .take(if truncated { WINDOW } else { size })
            .read_to_end(&mut body)
            .map_err(error)?;
        let end = file.metadata().map_err(error)?;
        if end.len() != size
            || end.modified().map_err(error)? != modified
            || body.len() as u64 != if truncated { WINDOW } else { size }
        {
            return Err("transcript changed while reading; refresh and try again".into());
        }
        let updated_at = DateTime::<Utc>::from(modified).to_rfc3339();
        let mut digest = Sha256::new();
        digest.update(size.to_le_bytes());
        digest.update(updated_at.as_bytes());
        digest.update(&header);
        digest.update(&body);
        let revision = hex::encode(digest.finalize());
        Ok(Self {
            header,
            body,
            revision,
            updated_at,
            truncated,
            partial_start,
        })
    }

    pub(super) fn parse(
        self,
        provider: &str,
        path: &Path,
    ) -> Result<ParsedExternalSession, String> {
        let mut data = Transcript {
            truncated: self.truncated,
            ..Default::default()
        };
        // The tail can start inside a UTF-8 character or a giant base64
        // event. Decode only complete JSON records. The header supplies
        // identity, not old messages separated from the tail by a gap.
        for line in self
            .header
            .split_inclusive(|b| *b == b'\n')
            .filter(|line| line.ends_with(b"\n"))
        {
            data.record(line, provider, false)?;
        }
        let mut lines = self.body.split(|b| *b == b'\n');
        if self.partial_start {
            lines.next();
        }
        for line in lines {
            data.record(line, provider, true)?;
        }
        while data.messages.front().is_some_and(|m| m.role != "user") {
            data.truncated = true;
            data.messages.pop_front();
        }
        let native_id = !data.id.is_empty();
        if !native_id {
            data.id = fallback_session_id_from_path(path);
        }
        let title = data
            .messages
            .front()
            .map(|msg| first_line_title(&msg.text, "CLI Session"))
            .unwrap_or_else(|| "CLI Session".into());
        Ok(ParsedExternalSession {
            provider: provider.into(),
            session_id: data.id,
            cwd: data.cwd,
            model: data.model,
            updated_at: if data.timestamp.is_empty() {
                self.updated_at
            } else {
                data.timestamp
            },
            messages: data.messages.into(),
            title,
            revision: self.revision,
            truncated: data.truncated,
            native_id,
        })
    }
}

#[derive(Default)]
struct Transcript {
    id: String,
    cwd: String,
    model: String,
    timestamp: String,
    truncated: bool,
    messages: VecDeque<HistoryMessage>,
    bytes: usize,
    last_record: Option<(bool, String, String)>,
}

fn field<'a>(data: &'a Value, key: &str) -> &'a str {
    data.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
}

impl Transcript {
    fn identity(&mut self, id: &str) -> Result<(), String> {
        if id.is_empty() {
            return Ok(());
        }
        if !self.id.is_empty() && self.id != id {
            return Err("inconsistent CLI session identity".into());
        }
        if id.len() > 160
            || id.starts_with(['-', '.'])
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        {
            return Err("invalid CLI session identity".into());
        }
        self.id = id.to_owned();
        Ok(())
    }
    fn metadata(&mut self, value: &Value) {
        let cwd = value.get("cwd").and_then(Value::as_str).unwrap_or_default();
        if self.cwd.is_empty()
            && !cwd.is_empty()
            && cwd.len() <= 4096
            && !cwd.chars().any(char::is_control)
        {
            self.cwd = cwd.into();
        }
        let mut model = field(value, "model");
        if model.is_empty() {
            model = field(value, "model_name");
        }
        if self.model.is_empty()
            && !model.starts_with('-')
            && model.len() <= 256
            && !model.chars().any(char::is_control)
        {
            self.model = model.into();
        }
    }
    fn record(&mut self, line: &[u8], provider: &str, include_message: bool) -> Result<(), String> {
        if line.iter().all(u8::is_ascii_whitespace) {
            return Ok(());
        }
        if line.len() > MAX_LINE {
            self.truncated = true;
            return Ok(());
        }
        let Ok(value) = serde_json::from_slice::<Value>(line) else {
            self.truncated = true;
            return Ok(());
        };
        let stamp = field(&value, "timestamp");
        if stamp.len() <= 64 && DateTime::parse_from_rfc3339(stamp).is_ok() {
            self.timestamp = stamp.into();
        }
        let kind = field(&value, "type");
        if provider == "codex" {
            let payload = value.get("payload").unwrap_or(&value);
            if kind == "session_meta" {
                let id = [
                    field(payload, "id"),
                    field(payload, "session_id"),
                    field(&value, "id"),
                ]
                .into_iter()
                .find(|s| !s.is_empty())
                .unwrap_or_default();
                self.identity(id)?;
                self.metadata(payload);
            }
            if kind == "turn_context" {
                self.metadata(payload);
            }
            if !include_message {
                return Ok(());
            }
            if kind == "response_item" || kind == "message" {
                if !matches!(field(payload, "type"), "" | "message") {
                    return Ok(());
                }
                self.message(field(payload, "role"), payload.get("content"), false);
            } else if kind == "event_msg" {
                let role = match field(payload, "type") {
                    "user_message" => "user",
                    "agent_message" => "assistant",
                    _ => return Ok(()),
                };
                self.message(
                    role,
                    payload.get("message").or_else(|| payload.get("text")),
                    true,
                );
            }
        } else {
            self.identity(field(&value, "sessionId"))?;
            self.metadata(&value);
            if let Some(message) = value.get("message") {
                self.metadata(message);
            }
            if include_message && matches!(kind, "user" | "assistant") {
                let msg = value.get("message").unwrap_or(&value);
                let role = field(msg, "role");
                if role.is_empty() || role == kind {
                    self.message(
                        kind,
                        msg.get("content").or_else(|| value.get("content")),
                        false,
                    );
                }
            }
        }
        Ok(())
    }
    fn message(&mut self, role: &str, content: Option<&Value>, event: bool) {
        if !matches!(role, "user" | "assistant") {
            return;
        }
        let text = content.map(extract_text_content).unwrap_or_default();
        if text.trim().is_empty() {
            return;
        }
        if text.len() > MAX_MESSAGE_BYTES {
            self.truncated = true;
        }
        let mut clipped = clip_str(&text, MAX_MESSAGE_BYTES);
        // Codex may record both a response_item and a semantic event.
        // De-duplicate only that adjacent pair, not two intentional messages.
        if self
            .last_record
            .as_ref()
            .is_some_and(|(prev_event, prev_role, prev_text)| {
                *prev_event != event && prev_role == role && *prev_text == clipped
            })
        {
            self.last_record = None;
            return;
        }
        self.last_record = Some((event, role.to_string(), clipped.clone()));
        if let Some(last) = self.messages.back_mut().filter(|m| m.role == role) {
            self.bytes -= last.text.len();
            if last.text.len() + clipped.len() + 2 <= MAX_MESSAGE_BYTES {
                clipped = format!("{}\n\n{}", last.text, clipped);
            } else {
                self.truncated = true;
            }
            self.messages.pop_back();
        }
        self.bytes += clipped.len();
        self.messages.push_back(HistoryMessage {
            role: role.into(),
            text: clipped,
        });
        while self.messages.len() > MAX_IMPORTED_MESSAGES || self.bytes > BODY_LIMIT {
            self.truncated = true;
            if let Some(old) = self.messages.pop_front() {
                self.bytes -= old.text.len();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_adopt::{parse_claude_jsonl, parse_codex_jsonl, sources};
    use serde_json::json;
    use std::io::Write;

    #[test]
    fn large_tail_includes_the_first_whole_record_but_not_partial_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("large.jsonl");
        let mut f = File::create(&file).unwrap();
        let header = json!({"type":"session_meta","payload":{"id":"session_123","cwd":dir.path()}});
        let ask = json!({"type":"event_msg","payload":{"type":"user_message","message":"最早的完整问题"}});
        let reply = json!({"type":"event_msg","payload":{"type":"agent_message","message":"回答"}});
        let next =
            json!({"type":"event_msg","payload":{"type":"user_message","message":"后续问题"}});
        writeln!(f, "{header}").unwrap();
        let edge = HEAD + 128;
        f.seek(SeekFrom::Start(edge - 1)).unwrap();
        write!(f, "\n{ask}\r\n{reply}\n{next}\n").unwrap();
        f.set_len(edge + WINDOW).unwrap();
        let full = parse_codex_jsonl(&file).unwrap();
        assert!(full.truncated);
        assert_eq!(full.session_id, "session_123");
        assert!(full.can_resume(dir.path().to_str().unwrap()));
        assert_eq!(full.messages.len(), 3);
        assert_eq!(full.messages[0].text, "最早的完整问题");
        assert_eq!(full.messages[2].text, "后续问题");
        f.set_len(edge + WINDOW + ask.to_string().find('最').unwrap() as u64 + 1)
            .unwrap();
        let cut = parse_codex_jsonl(&file).unwrap();
        assert_eq!(cut.messages.len(), 1);
        assert_eq!(cut.messages[0].text, "后续问题");
        assert_ne!(cut.revision, full.revision);
    }

    #[test]
    fn transcript_keeps_intentional_code_indentation_and_skips_non_dialogue_blocks() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("history.jsonl");
        let ask = "    if active:\n        done()  \n";
        let mut f = File::create(&file).unwrap();
        for record in [
            json!({"type":"user","sessionId":"cc1","message":{"role":"user","content":ask}}),
            json!({"type":"assistant","sessionId":"cc1","message":{"role":"assistant","content":[
                {"type":"thinking","text":"hidden"},{"type":"tool_use","text":"hidden"},
                {"type":"text","text":"    return 42"}
            ]}}),
            json!({"type":"user","sessionId":"cc1","message":{"role":"user","content":[{"type":"tool_result","text":"hidden"}]}}),
        ] {
            writeln!(f, "{record}").unwrap();
        }
        let data = parse_claude_jsonl(&file).unwrap();
        assert_eq!(data.messages.len(), 2);
        assert_eq!(data.messages[0].text, ask);
        assert_eq!(data.messages[1].text, "    return 42");
        assert_eq!(data.title, "if active:");
        assert!(!data.truncated);
        assert!(parse_codex_jsonl(&file).unwrap().messages.is_empty());
    }

    #[test]
    fn native_identity_is_never_guessed_or_mixed_and_catalog_deduplicates_roots() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("copy.jsonl");
        for id in ["../other", "--flag", "a/b", "foo:1"] {
            let header = json!({"type":"session_meta","payload":{"id":id}});
            std::fs::write(&file, header.to_string()).unwrap();
            assert!(parse_codex_jsonl(&file).is_err());
        }
        let meta = |id: &str| json!({"type":"session_meta","payload":{"id":id}});
        std::fs::write(&file, format!("{}\n{}", meta("a"), meta("b"))).unwrap();
        assert!(parse_codex_jsonl(&file).is_err());
        let item = json!({"type":"message","role":"user","content":"twice"});
        let event = json!({"type":"event_msg","payload":{"type":"user_message","message":"twice"}});
        let ctx = json!({"type":"turn_context","payload":{"cwd":dir.path()}});
        std::fs::write(&file, format!("{ctx}\n{item}\n{event}\n{item}\n{event}")).unwrap();
        let log = parse_codex_jsonl(&file).unwrap();
        assert_eq!(log.session_id, "copy");
        assert!(!log.can_resume(dir.path().to_str().unwrap()));
        assert_eq!(log.messages[0].text, "twice\n\ntwice");
        let catalog = sources("codex", &[dir.path().into(), dir.path().into()], None).unwrap();
        assert_eq!(catalog.len(), 1);
        std::fs::write(&file, format!("{item}\n")).unwrap();
        assert!(catalog[0].read().is_none());
    }
}
