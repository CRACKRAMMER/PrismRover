//! The continuation belongs to a single API turn. Opaque provider fields must
//! travel back to that same endpoint, never into chat history, logs or events.
use super::{ApiStepToolCall, ChatMessage, API_PROTOCOL_ANTHROPIC, API_PROTOCOL_GEMINI};
use rover_platform::schema::CompiledSchema;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

const MAX_CALLS_PER_BATCH: usize = 16;
const MAX_CALLS_PER_TURN: usize = 48;

pub(super) struct ToolExchange {
    pub definitions: Vec<Value>,
    wire_messages: BTreeMap<usize, Value>,
    total: usize,
}

impl ToolExchange {
    pub fn new(active_swarm: bool) -> Self {
        Self {
            definitions: crate::sandbox_tools::api_tool_definitions(active_swarm),
            wire_messages: BTreeMap::new(),
            total: 0,
        }
    }

    /// Image offsets are collected before insertion, in UTF-8 bytes, while
    /// building the last user message. Never search and replace data markers
    /// in untrusted prompt text or replay images into a later conversation.
    pub fn attach_images(
        &mut self,
        protocol: &str,
        history: &[ChatMessage],
        images: &[(usize, &rover_protocol::ContextAttachment)],
    ) -> Result<(), String> {
        if images.is_empty() {
            return Ok(());
        }
        let user = history
            .last()
            .filter(|m| m.role == "user")
            .ok_or("missing current image message")?;
        let gemini = protocol == API_PROTOCOL_GEMINI;
        let text_block = |s: &str| {
            if gemini {
                json!({"text":s})
            } else {
                json!({"type":"text","text":s})
            }
        };
        let mut parts = Vec::with_capacity(2 * images.len() + 1);
        let mut start = 0;
        for &(end, image) in images {
            let text = user
                .content
                .get(start..end)
                .ok_or("invalid image position")?;
            if !text.is_empty() {
                parts.push(text_block(text));
            }
            parts.push(match protocol {
                API_PROTOCOL_GEMINI => json!({"inlineData":{"mimeType":image.mime,"data":image.content}}),
                API_PROTOCOL_ANTHROPIC => json!({"type":"image","source":{"type":"base64","media_type":image.mime,"data":image.content}}),
                _ => json!({"type":"image_url","image_url":{"url":format!("data:{};base64,{}", image.mime,image.content)}}),
            });
            start = end;
        }
        if start < user.content.len() {
            parts.push(text_block(&user.content[start..]));
        }
        let wire = if gemini {
            json!({"role":"user","parts":parts})
        } else {
            json!({"role":"user","content":parts})
        };
        self.wire_messages.insert(history.len() - 1, wire);
        Ok(())
    }

    /// Drop the oldest whole turns before each request. The fixed prefix,
    /// newest user message, image slots and current tool exchange are atomic.
    /// Image content is not tokenized as base64 text. Providers meter media
    /// separately. This is the same text estimate used by the context meter.
    pub fn fit_history(
        &mut self,
        messages: &mut Vec<ChatMessage>,
        pinned: usize,
        current: i32,
        budget: i64,
    ) -> Result<bool, String> {
        use crate::telemetry::estimate_tokens;
        let mut cost = 0;
        let mut past = Vec::new();
        let mut end = pinned;
        for (i, message) in messages.iter().enumerate() {
            let tokens = 4 + match self.wire_messages.get(&i) {
                Some(wire) if message.role == "assistant" => estimate_tokens(&wire.to_string()),
                _ => estimate_tokens(&message.content),
            };
            if i < pinned || message.turn >= current {
                cost += tokens;
            } else {
                past.push((message.turn, tokens));
                end = i + 1;
            }
        }
        if cost > budget {
            return Err("The current request, summary, tools and reserved output exceed the estimated context window. Shorten the request or choose a larger context window. / 当前请求、摘要、工具和预留输出超过估算的上下文窗口。请精简内容或选择更大窗口。".into());
        }
        for turn in past.chunk_by(|a,b|a.0==b.0).rev() {
            cost += turn.iter().map(|item|item.1).sum::<i64>();
            if cost > budget { break; }
            end -= turn.len();
        }
        if end == pinned { return Ok(false); }
        messages.drain(pinned..end);
        self.wire_messages = std::mem::take(&mut self.wire_messages)
            .into_iter()
            .filter_map(|(i,wire)| {
                if i < pinned { Some((i,wire)) }
                else if i >= end { Some((i - (end - pinned),wire)) }
                else { None }
            }).collect();
        Ok(true)
    }

    pub fn restrict_to_reads(&mut self) {
        self.definitions.retain(|d| {
            d["function"]["name"]
                .as_str()
                .is_some_and(crate::read_only_tool)
        });
    }

    /// Validate the entire batch before the first side effect. A provider
    /// cannot opt a non-member into Swarm or invent a host RPC name.
    pub fn record(
        &mut self,
        position: usize,
        text: &str,
        calls: &[ApiStepToolCall],
        replay: Option<Value>,
    ) -> Result<(), String> {
        if calls.len() > MAX_CALLS_PER_BATCH || self.total + calls.len() > MAX_CALLS_PER_TURN {
            return Err("provider tool call budget exceeded".into());
        }
        // A question is a turn barrier. It must not hold an unrelated
        // edit until the user replies, or execute one before they see it.
        if calls.len() > 1 && calls.iter().any(|call| call.name == "ask_user_question") {
            return Err("ask_user_question must be called on its own".into());
        }
        let mut ids = HashSet::new();
        for call in calls {
            if !call.id.is_empty() && !ids.insert(call.id.as_str()) {
                return Err("duplicate provider tool call id".into());
            }
            let declared = self
                .definitions
                .iter()
                .find(|d| d["function"]["name"] == call.name)
                .ok_or("provider requested an unavailable tool")?;
            let parameters = &declared["function"]["parameters"];
            let schema = CompiledSchema::compile(parameters)?;
            schema.validate(&call.args).map_err(|_| {
                // A bad reference is actionable, but don't echo arguments or
                // resource IDs, and never retry with an inferred selection.
                if parameters["properties"]["refId"]["enum"]
                    .as_array()
                    .is_some_and(|ids| !ids.is_empty() && !ids.contains(&call.args["refId"]))
                    && (call.args.get("refId").is_some()
                        || parameters["required"]
                            .as_array()
                            .is_some_and(|keys| keys.iter().any(|key| key == "refId")))
                {
                    "The agent did not select a valid reference. Edit the prompt to name one or remove the others. / 助手未能选定有效引用。请重新编辑消息，写明目标名称或只保留一个引用。".into()
                } else {
                    format!("invalid arguments to {}", call.name)
                }
            })?;
        }
        self.total += calls.len();
        let message = replay.unwrap_or_else(|| {
            let blocks: Vec<_> = calls
                .iter()
                .map(|call| {
                    json!({
                        "id": call.id, "type": "function",
                        "function": { "name": call.name, "arguments": call.args.to_string() }
                    })
                })
                .collect();
            json!({"role":"assistant", "content":text, "tool_calls":blocks})
        });
        self.wire_messages.insert(position, message);
        Ok(())
    }

    pub fn declarations(&self, protocol: &str) -> Vec<Value> {
        self.definitions
            .iter()
            .map(|tool| {
                let spec = &tool["function"];
                let mut out = json!({"name":spec["name"], "description":spec["description"]});
                out[if protocol == API_PROTOCOL_ANTHROPIC {
                    "input_schema"
                } else {
                    "parametersJsonSchema"
                }] = spec["parameters"].clone();
                out
            })
            .collect()
    }
}

pub(super) fn messages(
    protocol: &str,
    history: &[ChatMessage],
    exchange: Option<&ToolExchange>,
) -> Vec<Value> {
    let gemini = protocol == API_PROTOCOL_GEMINI;
    let anthropic = protocol == API_PROTOCOL_ANTHROPIC;
    let mut result = Vec::new();
    let mut i = 0;
    while i < history.len() {
        let message = &history[i];
        if let Some(assistant) = exchange.and_then(|e| e.wire_messages.get(&i)) {
            result.push(assistant.clone());
        } else if message.role == "tool" && (gemini || anthropic) {
            let mut blocks = vec![];
            while let Some(m) = history.get(i).filter(|m| m.role == "tool") {
                if gemini {
                    let mut response = json!({"name":m.tool_name, "response":{"output":m.content}});
                    if !m.tool_call_id.is_empty() {
                        response["id"] = json!(m.tool_call_id);
                    }
                    blocks.push(json!({"functionResponse":response}));
                } else {
                    blocks.push(json!({"type":"tool_result", "tool_use_id":m.tool_call_id,
                        "content":m.content, "is_error":m.content.starts_with("Error: ")}));
                }
                i += 1;
            }
            result.push(if gemini {
                json!({"role":"user", "parts":blocks})
            } else {
                json!({"role":"user", "content":blocks})
            });
            continue;
        } else if message.role == "tool" {
            result.push(json!({"role":"tool","tool_call_id":message.tool_call_id,"content":message.content}));
        } else if !(message.role == "system" && (gemini || anthropic)) {
            result.push(if gemini {
                json!({"role": if message.role == "assistant" { "model" } else { "user" },
                       "parts":[{"text":message.content}]})
            } else {
                json!({"role":message.role,"content":message.content})
            });
        }
        i += 1;
    }
    result
}

fn required_string<'a>(value: &'a Value, key: &str) -> Result<&'a str, String> {
    value[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 512)
        .ok_or_else(|| format!("invalid tool {key}"))
}

pub(super) fn parse_openai_calls(message: &Value) -> Result<Vec<ApiStepToolCall>, String> {
    if message["tool_calls"].is_null() {
        return Ok(vec![]);
    }
    let array = message["tool_calls"]
        .as_array()
        .ok_or("invalid tool calls")?;
    array
        .iter()
        .map(|tc| {
            if !tc["type"].is_null() && tc["type"] != "function" {
                return Err("unexpected provider tool type".into());
            }
            let args = tc["function"]["arguments"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .filter(Value::is_object)
                .ok_or("invalid tool arguments")?;
            Ok(ApiStepToolCall {
                id: required_string(tc, "id")?.to_owned(),
                name: required_string(&tc["function"], "name")?.to_owned(),
                args,
            })
        })
        .collect()
}

/// Preserve each provider's original assistant blocks (including any required
/// signatures), while exposing only visible text and tool inputs to the host.
pub(super) fn parse_blocks(
    protocol: &str,
    response: &Value,
) -> Result<(String, Vec<ApiStepToolCall>, Value), String> {
    let gemini = protocol == API_PROTOCOL_GEMINI;
    let (parts, replay) = if gemini {
        let first = &response["candidates"][0];
        if first["finishReason"].as_str().is_some_and(|s| s != "STOP") {
            return Err("incomplete Gemini response".into());
        }
        let parts = &first["content"]["parts"];
        (parts, json!({"role":"model", "parts":parts}))
    } else {
        if response["stop_reason"]
            .as_str()
            .is_some_and(|s| !matches!(s, "tool_use" | "end_turn" | "stop_sequence"))
        {
            return Err("incomplete Anthropic response".into());
        }
        let parts = &response["content"];
        (parts, json!({"role":"assistant", "content":parts}))
    };
    let mut text = String::new();
    let mut calls = Vec::new();
    for block in parts.as_array().ok_or("missing provider response blocks")? {
        if (gemini && block["thought"] != true) || (!gemini && block["type"] == "text") {
            if let Some(t) = block["text"].as_str() {
                text.push_str(t);
            }
        }
        let (call, args_key) = if gemini && block.get("functionCall").is_some() {
            (&block["functionCall"], "args")
        } else if !gemini && block["type"] == "tool_use" {
            (block, "input")
        } else {
            continue;
        };
        let id = if gemini && call.get("id").is_none() {
            String::new()
        } else {
            required_string(call, "id")?.to_owned()
        };
        let args = match call.get(args_key) {
            None if gemini => json!({}),
            Some(v) if v.is_object() => v.clone(),
            _ => return Err("invalid provider tool arguments".into()),
        };
        calls.push(ApiStepToolCall {
            id,
            name: required_string(call, "name")?.to_owned(),
            args,
        });
    }
    if gemini {
        if !calls.is_empty() && response["candidates"][0]["finishReason"] != "STOP" {
            return Err("incomplete Gemini tool call".into());
        }
    } else if calls.is_empty() == (response["stop_reason"] == "tool_use") {
        return Err("incomplete Anthropic tool call".into());
    }
    if text.is_empty() && calls.is_empty() {
        return Err("empty provider response".into());
    }
    Ok((text, calls, replay))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(id: &str, name: &str, args: Value) -> ApiStepToolCall {
        ApiStepToolCall {
            id: id.into(),
            name: name.into(),
            args,
        }
    }

    #[test]
    fn questions_are_typed_turn_boundaries_even_in_read_only_mode() {
        let mut exchange = ToolExchange::new(false);
        let ask = || call("a", "ask_user_question", json!({
            "title":"Scope","questions":[{"id":"site","prompt":"Which site?",
                "options":[{"id":"a","label":"North"}]}]
        }));
        let write = call("b", "edit_file", json!({"path":"out","content":"after"}));
        assert!(exchange.record(0, "", &[write, ask()], None).is_err());
        exchange.restrict_to_reads();
        for bad in [
            json!({"title":"Scope", "questions":[]}),
            json!({"title":"Scope", "questions":[{"id":"site","prompt":"Q","options":[{"id":"a"}]}]}),
            json!({"title":"Scope", "questions":[{"id":"site","prompt":"Q","options":[]}], "threadId":"other"}),
        ] {
            let attempt = call("a", "ask_user_question", bad);
            assert!(exchange.record(0, "", &[attempt], None).is_err());
        }
        assert_eq!(exchange.total, 0);
        assert!(exchange.wire_messages.is_empty());
        exchange.record(0, "", &[ask()], None).expect("scoped question");
    }

    #[test]
    fn invalid_references_report_a_recovery_without_revealing_ids_or_replaying_calls() {
        let mut exchange = ToolExchange::new(false);
        exchange.definitions.push(json!({"function":{
            "name":"choose","parameters":{"type":"object","properties":{
                "refId":{"type":"string","enum":["first","second"]}
            },"required":["refId"]}
        }}));
        for args in [json!({}), json!({"refId":"private-old-id"})] {
            let error = exchange.record(0, "", &[call("1","choose",args)], None)
                .expect_err("ambiguous calls must stop before dispatch");
            assert!(error.contains("Edit the prompt"));
            assert!(!error.contains("private-old-id") && !error.contains("first"));
            assert_eq!(exchange.total, 0);
            assert!(exchange.wire_messages.is_empty());
        }
        exchange.record(0, "", &[call("1","choose",json!({"refId":"second"}))], None)
            .expect("explicit current reference");
    }

    #[test]
    fn a_whole_batch_must_be_valid_before_execution() {
        let mut exchange = ToolExchange::new(false);
        for bad in [
            call("first", "read_file", json!({"path":"README.md"})),
            call("second", "rover_unknown_internal", json!({})),
            call("second", "edit_file", json!({"path":true})),
            call("second", "swarm_board_read", json!({})),
        ] {
            let first = call(
                "first",
                "edit_file",
                json!({"path":"README.md", "content":"test"}),
            );
            assert!(exchange.record(0, "", &[first, bad], None).is_err());
            assert!(exchange.wire_messages.is_empty());
            assert_eq!(exchange.total, 0);
        }
        exchange.restrict_to_reads();
        for name in [
            "browser_use",
            "computer_use",
            "edit_file",
            "agent_send_message",
            "rover_mcp_call",
        ] {
            assert!(!exchange
                .definitions
                .iter()
                .any(|t| t["function"]["name"] == name));
        }
        assert!(exchange
            .record(
                0,
                "",
                &[call("a", "read_file", json!({"path":"README.md"}))],
                None
            )
            .is_ok());
    }

    #[test]
    fn incomplete_responses_cannot_authorize_side_effects() {
        let entry = json!({"type":"tool_use","id":"a","name":"edit_file","input":{}});
        let google = json!({"functionCall":{"name":"edit_file","args":{}}});
        assert!(parse_blocks(API_PROTOCOL_ANTHROPIC, &json!({"content":[entry]})).is_err());
        assert!(parse_blocks(
            API_PROTOCOL_GEMINI,
            &json!({"candidates":[{"content":{"parts":[google]}}]})
        )
        .is_err());
        for value in [
            json!({}),
            json!({"id":"  "}),
            json!({"id":"ok","function":{"name":"edit_file","arguments":"[]"}}),
        ] {
            assert!(parse_openai_calls(&json!({"tool_calls":[value]})).is_err());
        }
    }
}

#[cfg(test)]
mod window_tests {
    use super::*;

    #[test]
    fn token_window_keeps_turn_pairs_and_reindexes_image_and_tool_continuations() {
        let msg=|turn,role:&str,n|ChatMessage{
            role:role.into(),turn,content:"x".repeat(n),tool_name:String::new(),tool_call_id:String::new()
        };
        let mut messages=vec![msg(0,"system",12),msg(1,"user",12),msg(2,"user",280),
            msg(2,"assistant",16),msg(3,"user",12),msg(3,"assistant",12),msg(4,"user",12)];
        let mut exchange=ToolExchange::new(false);
        exchange.wire_messages.insert(6,json!({"type":"image"}));
        assert_eq!(exchange.fit_history(&mut messages,2,4,70),Ok(true));
        assert_eq!(messages.iter().map(|m|m.turn).collect::<Vec<_>>(),[0,1,3,3,4]);
        assert_eq!(exchange.wire_messages[&4]["type"],"image");
        messages.push(msg(4,"assistant",0));
        exchange.wire_messages.insert(5,json!({"tool_calls":["sample"]}));
        messages.push(msg(4,"tool",120));
        assert_eq!(exchange.fit_history(&mut messages,2,4,70),Ok(true));
        assert_eq!(exchange.wire_messages[&2]["type"],"image");
        assert_eq!(exchange.wire_messages[&3]["tool_calls"][0],"sample");
        assert_eq!(messages.iter().map(|m|m.turn).collect::<Vec<_>>(),[0,1,4,4,4]);
        assert!(exchange.fit_history(&mut messages,2,4,10).is_err());
    }
}

