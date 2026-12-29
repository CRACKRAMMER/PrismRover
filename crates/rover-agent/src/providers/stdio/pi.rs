//! Pi RPC (https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md).
//! Do not use raw message objects as transcript text. User echoes, internal
//! reasoning blocks, credentials and tool payloads are not display events.
use super::*;

pub(super) fn arguments(
    base: &[String],
    model: &str,
    flag: &str,
    effort: &str,
    readonly: bool,
) -> Result<Vec<String>, String> {
    let mut args = base.to_vec();
    let mut rpc = false;
    for (i, arg) in base.iter().enumerate() {
        match arg.split('=').next().unwrap_or("") {
            "--mode" => {
                if rpc
                    || arg
                        .split_once('=')
                        .map(|v| v.1)
                        .or_else(|| base.get(i + 1).map(String::as_str))
                        != Some("rpc")
                {
                    return Err("Pi requires --mode rpc".into());
                }
                rpc = true;
            }
            "-c" | "--continue" | "-r" | "--resume" | "--session" | "--session-dir" | "--fork"
            | "--api-key" | "--print" | "-p" | "--" => {
                return Err("Pi session and credential switches are managed by the host".into())
            }
            _ => {}
        }
    }
    if !rpc {
        args.extend(["--mode".to_string(), "rpc".into()]);
    }
    if !args.iter().any(|s| s == "--no-session") {
        args.push("--no-session".into());
    }
    if !model.is_empty() {
        if model.starts_with('-')
            || model.chars().any(char::is_control)
            || !matches!(flag, "" | "--model" | "-m")
        {
            return Err("Invalid Pi model selection".into());
        }
        args.extend(["--model".into(), model.into()]);
    }
    if !effort.is_empty() {
        if !matches!(
            effort,
            "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
        ) {
            return Err("Unsupported Pi thinking level".into());
        }
        args.extend(["--thinking".into(), effort.into()]);
    }
    if readonly {
        args.extend(
            [
                "--no-tools",
                "--no-mcp",
                "--no-extensions",
                "--no-skills",
                "--no-prompt-templates",
                "--no-context-files",
            ]
            .map(String::from),
        );
    }
    Ok(args)
}

fn label(value: &Value, max: usize) -> String {
    value
        .as_str()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect()
}

async fn dialog(request: &Request<'_>, frame: &Value) -> Result<Option<Value>, String> {
    let method = frame["method"].as_str().unwrap_or("");
    if !matches!(method, "select" | "confirm" | "input" | "editor") {
        return Ok(None);
    }
    let id = frame["id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 256)
        .ok_or("invalid Pi dialog ID")?;
    let mut answer = json!({"type":"extension_ui_response","id":id,"cancelled":true});
    let title = label(&frame["title"], 256);
    let message = label(&frame["message"], 1200);
    if method == "confirm" {
        if request.policy != crate::policy::POLICY_READ_ONLY {
            let allow = (request.approval)(
                ACTION_SHELL.into(),
                format!("Pi · {title}"),
                String::new(),
                String::new(),
                message,
            )
            .await
            .is_ok();
            answer = json!({"type":"extension_ui_response","id":id,"confirmed":allow});
        }
    } else if !title.is_empty() && frame["password"] != true && frame["secret"] != true {
        let mut options = Vec::new();
        if method == "select" {
            let Some(rows) = frame["options"]
                .as_array()
                .filter(|o| !o.is_empty() && o.len() <= 50)
            else {
                return Ok(Some(answer));
            };
            for (idx, row) in rows.iter().enumerate() {
                let label = label(row, 512);
                if label.trim().is_empty() || row.as_str() != Some(label.as_str()) {
                    return Ok(Some(answer));
                }
                options.push(QuestionOption {
                    id: idx.to_string(),
                    label,
                    description: String::new(),
                    recommended: false,
                });
            }
        }
        let q = QuestionItem {
            id: "pi".into(),
            prompt: title,
            context: message,
            multi_select: false,
            options,
            allow_custom: method != "select",
        };
        if let Ok(choices) = (request.question)("Pi".into(), vec![q]).await {
            if let Some(value) = choices
                .get("pi")
                .and_then(|v| v.first())
                .filter(|v| !v.is_empty())
            {
                answer = json!({"type":"extension_ui_response","id":id,"value":value});
            }
        }
    }
    Ok(Some(answer))
}

#[derive(Default)]
struct Progress {
    out: TurnOutcome,
    sent: usize,
    pending: HashMap<String, String>,
    streamed: String,
    failed: bool,
    streaming: bool,
}
impl Progress {
    fn message(&mut self, m: &Value) -> Result<(), String> {
        if m["role"] != "assistant" {
            return Ok(());
        }
        let reason = m["stopReason"].as_str();
        self.failed = matches!(reason, Some("aborted" | "error"));
        if self.failed || reason == Some("toolUse") {
            self.out.assistant_text.clear();
        } else {
            let text = m["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| p["type"] == "text")
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if text.len() > MAX_ANSWER {
                return Err("Pi reply exceeds limit".into());
            }
            self.out.assistant_text = if text.is_empty() {
                self.streamed.clone()
            } else {
                text
            };
        }
        let u = &m["usage"];
        let count = |k: &str| u[k].as_i64().unwrap_or_default().clamp(0, 1_000_000_000);
        let read = count("cacheRead");
        let write = count("cacheWrite");
        self.out.cached_input_tokens += read;
        self.out.cache_creation_tokens += write;
        self.out.input_tokens += count("input") + read + write;
        self.out.output_tokens += count("output");
        if let Some(total) = u["cost"]["total"]
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.)
        {
            self.out.reported_cost_usd = Some(self.out.reported_cost_usd.unwrap_or(0.) + total);
        }
        if let Some(model) = m["model"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256)
        {
            let provider = m["provider"].as_str().unwrap_or("");
            if !provider.is_empty() && provider.len() <= 128 && !model.contains('/') {
                self.out.effective_model = Some(format!("{provider}/{model}"));
            }
        }
        self.streamed.clear();
        self.streaming = false;
        Ok(())
    }

    fn delta(&mut self, change: &Value, send: &EmitDeltaFn) -> Result<(), String> {
        if change["type"] == "text_delta" {
            let delta = change["delta"].as_str().ok_or("invalid Pi text delta")?;
            self.sent += delta.len();
            if self.sent > MAX_ANSWER {
                return Err("Pi reply exceeds limit".into());
            }
            self.streamed.push_str(delta);
            self.streaming = true;
            send(delta);
        }
        Ok(())
    }

    fn tool(&mut self, frame: &Value, request: &Request<'_>) -> Result<(), String> {
        if request.policy == crate::policy::POLICY_READ_ONLY {
            return Err("Pi did not honor the read-only tool restriction".into());
        }
        let id = frame["toolCallId"]
            .as_str()
            .filter(|s| s.len() <= 256 && !s.is_empty())
            .ok_or("invalid Pi tool ID")?;
        if frame["type"] == "tool_execution_start" {
            if self.pending.len() >= 128 {
                return Err("too many Pi tool requests".into());
            }
            let name = label(&frame["toolName"], 128);
            if self.pending.insert(id.into(), name).is_some() {
                return Err("duplicate Pi tool ID".into());
            }
        } else {
            let name = self.pending.remove(id).ok_or("unmatched Pi tool result")?;
            let ok = frame["isError"] == false;
            (request.tool)(
                &name,
                &json!({}),
                if ok { "Completed" } else { "Failed" },
                ok,
            );
        }
        Ok(())
    }
}

pub(super) async fn exchange(
    request: &Request<'_>,
    mut stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
) -> Result<TurnOutcome, String> {
    let mut reader = BufReader::new(stdout);
    let id = "turn"; // The process accepts a single prompt, never reused by another thread.
    send_json_line(
        &mut stdin,
        &json!({"id":id,"type":"prompt","message":request.prompt}),
    )
    .await?;
    let mut state = Progress::default();
    let (mut accepted, mut legacy, mut ended, mut settled) = (false, false, false, false);
    let mut bytes = 0usize;
    let mut line = String::new();
    for _ in 0..100_000 {
        line.clear();
        let n = read_rpc_line(&mut reader, &mut line).await?;
        if n == 0 {
            return Err("Pi disconnected before completing this turn".into());
        }
        bytes += n;
        if bytes > 64 * 1024 * 1024 {
            return Err("Pi response stream exceeds limit".into());
        }
        if line.trim().is_empty() {
            continue;
        }
        let frame: Value = serde_json::from_str(&line).map_err(|_| "Invalid JSONL from Pi")?;
        match frame["type"].as_str() {
            Some("response") if frame["id"] == id => {
                if accepted || frame["command"] != "prompt" || frame["success"] != true {
                    return Err("Pi rejected the prompt or returned an invalid receipt".into());
                }
                match frame.pointer("/data/disposition").and_then(Value::as_str) {
                    Some("started") => {}
                    Some("handled") => {
                        return Err("Pi consumed the command without starting a model turn".into())
                    }
                    None => legacy = true,
                    _ => return Err("Pi did not start this turn".into()),
                }
                accepted = true;
            }
            Some("agent_start") => {
                ended = false;
                settled = false;
                state.out.assistant_text.clear();
            }
            Some("message_update") => {
                state.delta(&frame["assistantMessageEvent"], &request.delta)?
            }
            Some("message_end") => state.message(&frame["message"])?,
            Some("tool_execution_start" | "tool_execution_end") => state.tool(&frame, request)?,
            Some("extension_ui_request") => {
                if let Some(answer) = dialog(request, &frame).await? {
                    send_json_line(&mut stdin, &answer).await?;
                }
            }
            Some("agent_end") => {
                ended = frame["willRetry"] != true;
            }
            Some("agent_settled") => {
                if frame["aborted"] == true {
                    return Err("Pi cancelled this turn".into());
                }
                settled = true;
            }
            Some("auto_retry_start" | "compaction_start") => {
                ended = false;
            }
            _ => {}
        }
        if accepted && (settled || (legacy && ended)) {
            if !ended || state.failed || !state.pending.is_empty() || state.streaming {
                return Err("Pi finished with an incomplete or failed response".into());
            }
            return Ok(state.out);
        }
    }
    Err("Pi event limit reached".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pi_arguments_are_stateless_and_do_not_allow_credential_or_session_override() {
        for flag in [
            "--api-key",
            "--continue",
            "--session=something",
            "--mode=json",
            "--fork",
            "--",
        ] {
            assert!(arguments(&[flag.into()], "", "", "", false).is_err());
        }
        let args = arguments(
            &["--mode".into(), "rpc".into(), "--no-session".into()],
            "fixture/model",
            "",
            "medium",
            true,
        )
        .unwrap();
        assert_eq!(
            args.iter()
                .filter(|a| *a == "--mode" || *a == "--no-session")
                .count(),
            2
        );
        for arg in [
            "--no-tools",
            "--no-extensions",
            "--no-mcp",
            "--model",
            "fixture/model",
            "medium",
        ] {
            assert!(args.contains(&arg.to_string()));
        }
    }

    #[test]
    fn keep_final_public_text_instead_of_temporary_progress_or_reasoning() {
        let mut p = Progress::default();
        p.message(&json!({"role":"user","content":"never echo this"}))
            .unwrap();
        p.message(&json!({"role":"assistant","content":[{"type":"text","text":"working"}],"stopReason":"toolUse","usage":{"input":10,"cacheRead":3,"output":4}})).unwrap();
        assert!(p.out.assistant_text.is_empty());
        p.message(&json!({"role":"assistant","content":[{"type":"thinking","thinking":"private"},{"type":"text","text":"ready"}],"usage":{"input":6,"cacheWrite":4,"output":2}})).unwrap();
        assert_eq!(p.out.assistant_text, "ready");
        assert_eq!(
            (
                p.out.input_tokens,
                p.out.output_tokens,
                p.out.cached_input_tokens,
                p.out.cache_creation_tokens
            ),
            (23, 6, 3, 4)
        );
    }
}
