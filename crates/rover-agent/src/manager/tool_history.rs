//! Durable tool history is a public projection, independent of the provider
//! exchange. Never persist arbitrary argument maps, headers or media metadata.
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

const MAX_MEDIA: usize = 16;
const MAX_INLINE_BYTES: usize = 4 * 1024 * 1024;
const HIDDEN: &str = "[Output hidden: possible credential]";
static SENSITIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)(?:\b(?:bearer|basic)\s+\S{6,}|(?:access[_-]?token|refresh[_-]?token|password|passwd|api[_-]?key|secret(?:[_-]?key)?|authorization|token|cookie)["']?\s*[:=]\s*\S|://[^/\s:@]+:[^/\s@]+@|--(?:token|password|api[_-]?key)\s+\S)"#)
        .expect("static secret fields")
});

fn sensitive(text: &str) -> bool {
    !text.is_empty()
        && (SENSITIVE.is_match(text) || !crate::policy::scan_for_secrets(text).is_empty())
}

fn brief(text: &str, max: usize) -> &str {
    &text[..text.floor_char_boundary(max.min(text.len()))]
}

/// Avoid both false truncated commands and an unbounded second copy of input.
pub(super) fn project(kind: &str, mut payload: Value) -> Value {
    match kind {
        "tool_call" => {
            if let Some(map) = payload.as_object_mut() {
                map.remove("arguments");
                map.remove("input");
                for (field, max) in [
                    ("command", 16384),
                    ("filePath", 4096),
                    ("summary", 1024),
                    ("toolName", 128),
                ] {
                    let Some(Value::String(text)) = map.get_mut(field) else {
                        continue;
                    };
                    if sensitive(brief(text, max + 256)) {
                        text.clear();
                        if matches!(field, "summary" | "toolName") {
                            text.push_str("[hidden]");
                        }
                    } else if text.len() > max {
                        if matches!(field, "command" | "filePath") {
                            text.clear();
                        } else {
                            text.truncate(text.floor_char_boundary(max));
                        }
                    }
                }
            }
        }
        "tool_result" => {
            if let Some(Value::String(name)) = payload.get_mut("toolName") {
                if sensitive(brief(name, 384)) {
                    *name = "[hidden]".to_owned();
                } else if name.len() > 128 {
                    name.truncate(name.floor_char_boundary(128));
                }
            }
            if let Some(Value::String(output)) = payload.get_mut("output") {
                if sensitive(output) {
                    *output = HIDDEN.into();
                } else if output.contains("base64,")
                    || output.contains("\"imageBase64\"")
                    || (output.contains("\"data\"")
                        && (output.contains("\"_mcpContent\"") || output.contains("\"mimeType\"")))
                {
                    *output = "[Inline media]".into();
                }
            }
        }
        _ => {}
    }
    payload
}

fn add_media(
    out: &mut Vec<Value>,
    budget: &mut usize,
    kind: &str,
    data: &str,
    mime: Option<&str>,
    title: &Value,
) {
    if out.len() >= MAX_MEDIA || data.is_empty() || data.len() > *budget {
        return;
    }
    let default = match kind {
        "image" => "image/png",
        "audio" => "audio/mpeg",
        "video" => "video/mp4",
        _ => return,
    };
    let (format, body) = if let Some(url) = data.strip_prefix("data:") {
        let Some((mt, b)) = url.split_once(";base64,") else {
            return;
        };
        if mime.is_some_and(|v| v != mt) {
            return;
        }
        (mt, b)
    } else {
        (mime.unwrap_or(default), data)
    };
    if format.split('/').next() != Some(kind)
        || !matches!(
            format,
            "image/png"
                | "image/jpeg"
                | "image/webp"
                | "image/avif"
                | "image/gif"
                | "audio/mpeg"
                | "audio/wav"
                | "audio/ogg"
                | "audio/mp4"
                | "audio/webm"
                | "audio/flac"
                | "video/ogg"
                | "video/webm"
                | "video/mp4"
                | "video/quicktime"
        )
    {
        return;
    }
    let raw = body.trim_end_matches('=');
    if raw.is_empty()
        || raw.len() % 4 == 1
        || body.len() - raw.len() > 2
        || (body.len() != raw.len() && !body.len().is_multiple_of(4))
        || !raw
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/'))
    {
        return;
    }
    let url = format!("data:{format};base64,{body}");
    if url.len() > *budget || out.iter().any(|item| item["url"] == url.as_str()) {
        return;
    }
    *budget -= url.len();
    let alt = title
        .as_str()
        .map(|s| brief(s, 256))
        .filter(|s| !s.trim().is_empty() && !sensitive(s))
        .unwrap_or("Generated media");
    out.push(json!({"kind":kind,"url":url,"mime":format,"alt":alt}));
}

pub(crate) fn media_from_blocks(blocks: &Value) -> Vec<Value> {
    let mut out = vec![];
    let mut budget = MAX_INLINE_BYTES;
    if let Some(blocks) = blocks.as_array() {
        for b in blocks.iter().take(128) {
            if let (Some(kind), Some(data)) = (b["type"].as_str(), b["data"].as_str()) {
                add_media(
                    &mut out,
                    &mut budget,
                    kind,
                    data,
                    b["mimeType"].as_str(),
                    &b["alt"],
                );
            }
        }
    }
    out
}

pub(crate) fn extract_tool_media(output: &str) -> Vec<Value> {
    let text = output.trim();
    if !text.starts_with('{') || text.len() > 8 * 1024 * 1024 {
        return vec![];
    }
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return vec![];
    };
    let mut out = media_from_blocks(&val["_mcpContent"]);
    let mut budget = MAX_INLINE_BYTES
        - out
            .iter()
            .filter_map(|v| v["url"].as_str())
            .map(str::len)
            .sum::<usize>();
    if let Some(items) = val["media"].as_array() {
        for item in items.iter().take(128) {
            if let Some(url) = item["url"].as_str().filter(|u| u.starts_with("data:")) {
                add_media(
                    &mut out,
                    &mut budget,
                    item["kind"].as_str().unwrap_or("image"),
                    url,
                    item["mime"].as_str(),
                    &item["alt"],
                );
            }
        }
    }
    if let Some(data) = val["imageBase64"].as_str() {
        let mime = match val["format"].as_str() {
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("png") | None => "image/png",
            _ => return out,
        };
        add_media(
            &mut out,
            &mut budget,
            "image",
            data,
            Some(mime),
            &val["title"],
        );
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn do_not_store_raw_arguments_secrets_or_truncated_commands() {
        let call = project(
            "tool_call",
            json!({"toolName":"example","command":"example --token private-example","summary":"TOKEN=private-example","input":{"irrelevant":"private-example"}}),
        );
        assert_eq!(call["command"], "");
        assert!(!call.to_string().contains("private-example"));
        assert_eq!(
            project(
                "tool_result",
                json!({"output":"{\"api_key\":\"private-example\"}"})
            )["output"],
            HIDDEN
        );
        assert_eq!(
            project("tool_call", json!({"command":"a".repeat(16385)}))["command"],
            ""
        );
        assert_eq!(
            project("tool_call", json!({"command":"ls -al"}))["command"],
            "ls -al"
        );
    }

    #[test]
    fn media_is_bounded_deduped_and_not_a_metadata_passthrough() {
        let val = json!({"_mcpContent":[{"type":"image","data":"data:text/html;base64,AAAA"},{"type":"image","data":"AAAA","mimeType":"image/svg+xml"}],"media":[
            {"kind":"video","url":"data:image/png;base64,BBBB"},
            {"kind":"image","url":"data:image/png;base64,AAAA","path":"private-example","alt":{}},
            {"kind":"image","url":"data:image/png;base64,AAAA"},
            {"kind":"image","url":"data:image/png;base64,!!"},
        ]});
        let items = extract_tool_media(&val.to_string());
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["alt"], "Generated media");
        assert_eq!(items[0]["mime"], "image/png");
        assert!(items[0].get("path").is_none());
    }
}
