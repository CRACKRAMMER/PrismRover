//! 5 atomic worktree-confined sandbox tools (`read_file`, `edit_file`, `list_dir`,
//! `grep_search`, `run_shell`) + `!grill-me` structured question parser.

use rover_crypto::atomic;
use rover_protocol::{QuestionItem, QuestionOption};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

pub fn sandbox_tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "read_file",
                "description": "Read a UTF-8 file inside the active worktree (optional line range).",
                "parameters": {
                    "type": "object",
                    "required": ["path"],
                    "properties": {
                        "path": { "type": "string" },
                        "startLine": { "type": "integer" },
                        "endLine": { "type": "integer" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "edit_file",
                "description": "Create or edit a file inside the active worktree by replacing `oldText` with `newText` (or writing full `content`).",
                "parameters": {
                    "type": "object",
                    "required": ["path"],
                    "properties": {
                        "path": { "type": "string" },
                        "oldText": { "type": "string" },
                        "newText": { "type": "string" },
                        "content": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "list_dir",
                "description": "List files and subdirectories inside a directory of the active worktree.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "grep_search",
                "description": "Search for a literal or regex pattern across files inside the active worktree.",
                "parameters": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string" },
                        "path": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "run_shell",
                "description": "Execute a shell command inside the active worktree directory.",
                "parameters": {
                    "type": "object",
                    "required": ["command"],
                    "properties": {
                        "command": { "type": "string" },
                        "timeoutSec": { "type": "integer" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "browser_use",
                "description": "Control the authorized isolated Browser Use v2 session (Dev or Standalone Web) with an independent virtual cursor. Supports inspect, click, fill, press_key, select, hover, scroll, navigate, back, forward, reload, set_viewport, wait_for, assert, console_logs, visual_snapshot, and design_pick.",
                "parameters": {
                    "type": "object",
                    "required": ["op"],
                    "properties": {
                        "op": { "type": "string" },
                        "target": { "type": "string" },
                        "text": { "type": "string" },
                        "key": { "type": "string" },
                        "url": { "type": "string" },
                        "selector": { "type": "string" },
                        "x": { "type": "number" },
                        "y": { "type": "number" },
                        "width": { "type": "integer" },
                        "height": { "type": "integer" },
                        "button": { "type": "string" },
                        "clickCount": { "type": "integer" },
                        "deltaY": { "type": "number" },
                        "timeoutMs": { "type": "integer" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "computer_use",
                "description": "Control the authorized Computer Use v2 session (Isolated Virtual Display with zero host interference, or pinned Background A11y window). Supports inspect, visual_snapshot, move, click, fill, press_key, scroll, and assert.",
                "parameters": {
                    "type": "object",
                    "required": ["op"],
                    "properties": {
                        "op": { "type": "string" },
                        "target": { "type": "string" },
                        "text": { "type": "string" },
                        "key": { "type": "string" },
                        "x": { "type": "number" },
                        "y": { "type": "number" },
                        "button": { "type": "string" },
                        "clickCount": { "type": "integer" },
                        "deltaY": { "type": "number" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_workbench_overview",
                "description": "Read-only: inspect all registered repositories, worktrees, active/blocked threads, pending approvals, saved bots, schedules, and memory counts across the entire PrismRover workbench.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_list_context",
                "description": "Read-only: list unified context across PrismRover including global personal memories, cross-repo .prover/memory/ entries, discovered AGENTS.md/CLAUDE.md/prover.yaml files, skills, and MCP tools.",
                "parameters": { "type": "object", "properties": {} }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_search_threads",
                "description": "Read-only: search threads across all repositories by keyword or status (working, blocked, idle, error).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string" },
                        "status": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_save_memory",
                "description": "Write (approval-gated): save or update a persistent global personal memory in Rover's unified context hub.",
                "parameters": {
                    "type": "object",
                    "required": ["title", "content"],
                    "properties": {
                        "id": { "type": "string" },
                        "title": { "type": "string" },
                        "category": { "type": "string", "description": "preference | workflow | fact | daily" },
                        "content": { "type": "string" },
                        "pinned": { "type": "boolean" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_create_schedule",
                "description": "Write (approval-gated): create a recurring cron automation trigger (5-field cron expression) to run a prompt automatically.",
                "parameters": {
                    "type": "object",
                    "required": ["name", "spec", "prompt"],
                    "properties": {
                        "name": { "type": "string" },
                        "spec": { "type": "string", "description": "5-field cron expression, e.g. '0 9 * * 1-5'" },
                        "prompt": { "type": "string" },
                        "repoId": { "type": "string" },
                        "provider": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_upsert_bot",
                "description": "Write (approval-gated): create or update a reusable PrismRover Bot with custom system prompt, provider/model, policy, and optional schedule.",
                "parameters": {
                    "type": "object",
                    "required": ["name", "systemPrompt"],
                    "properties": {
                        "id": { "type": "string" },
                        "name": { "type": "string" },
                        "description": { "type": "string" },
                        "icon": { "type": "string" },
                        "systemPrompt": { "type": "string" },
                        "repoId": { "type": "string" },
                        "provider": { "type": "string" },
                        "model": { "type": "string" },
                        "policy": { "type": "string" },
                        "scheduleEvery": { "type": "string" }
                    }
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "rover_dispatch_worker",
                "description": "Write (approval-gated): dispatch a worker thread (optionally in a fresh isolated worktree) in a specific repository and send an initial prompt.",
                "parameters": {
                    "type": "object",
                    "required": ["repoId", "prompt"],
                    "properties": {
                        "repoId": { "type": "string" },
                        "name": { "type": "string" },
                        "prompt": { "type": "string" },
                        "provider": { "type": "string" },
                        "model": { "type": "string" },
                        "worktreeId": { "type": "string" }
                    }
                }
            }
        }),
    ]
}

pub fn is_rover_meta_tool(name: &str) -> bool {
    matches!(
        name,
        "rover_workbench_overview"
            | "rover_list_context"
            | "rover_search_threads"
            | "rover_save_memory"
            | "rover_create_schedule"
            | "rover_upsert_bot"
            | "rover_dispatch_worker"
    )
}

pub fn is_rover_write_tool(name: &str) -> bool {
    matches!(
        name,
        "rover_save_memory"
            | "rover_create_schedule"
            | "rover_upsert_bot"
            | "rover_dispatch_worker"
    )
}

fn resolve_confined(root: &Path, rel: &str, allow_missing: bool) -> Result<PathBuf, String> {
    let canonical_root = std::fs::canonicalize(root).map_err(|e| format!("worktree root: {e}"))?;
    let trimmed = rel.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed == "." {
        return Ok(canonical_root);
    }
    let p = Path::new(&trimmed);
    if p.is_absolute() {
        return Err("absolute paths are forbidden inside sandbox".into());
    }
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::Normal(s) => {
                if s.eq_ignore_ascii_case(".git") {
                    return Err(".git internals are forbidden".into());
                }
                clean.push(s);
            }
            Component::CurDir => {}
            _ => return Err(format!("path escapes worktree: {rel:?}")),
        }
    }
    let full = canonical_root.join(&clean);
    if full.exists() {
        let real = std::fs::canonicalize(&full).map_err(|e| e.to_string())?;
        if !real.starts_with(&canonical_root) {
            return Err(format!("symlink escapes worktree: {rel:?}"));
        }
        return Ok(real);
    }
    if !allow_missing {
        return Err(format!("not found: {rel}"));
    }
    let mut anc = full.parent().unwrap_or(&canonical_root);
    while !anc.exists() {
        anc = anc.parent().unwrap_or(&canonical_root);
    }
    let real_anc = std::fs::canonicalize(anc).map_err(|e| e.to_string())?;
    if !real_anc.starts_with(&canonical_root) {
        return Err(format!("target escapes worktree: {rel:?}"));
    }
    Ok(full)
}

pub async fn execute_sandbox_tool(
    worktree_root: &Path,
    name: &str,
    args: &Value,
) -> Result<String, String> {
    match name {
        "read_file" => {
            let rel = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "path is required".to_string())?;
            let full = resolve_confined(worktree_root, rel, false)?;
            let raw = std::fs::read_to_string(&full).map_err(|e| format!("read {rel}: {e}"))?;
            let start = args.get("startLine").and_then(Value::as_u64).unwrap_or(1).max(1) as usize;
            let end = args.get("endLine").and_then(Value::as_u64).map(|v| v as usize);
            let lines: Vec<&str> = raw.lines().collect();
            let lo = (start - 1).min(lines.len());
            let hi = end.unwrap_or(lines.len()).min(lines.len());
            let slice = &lines[lo..hi.max(lo)];
            let mut out = String::new();
            for (idx, line) in slice.iter().enumerate() {
                out.push_str(&format!("{}: {}\n", lo + idx + 1, line));
                if out.len() > 32 * 1024 {
                    out.push_str("...[truncated]\n");
                    break;
                }
            }
            Ok(out)
        }
        "edit_file" => {
            let rel = args
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "path is required".to_string())?;
            let full = resolve_confined(worktree_root, rel, true)?;
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            if let Some(content) = args.get("content").and_then(Value::as_str) {
                atomic::replace(&full, content.as_bytes()).map_err(|e| e.to_string())?;
                return Ok(format!("wrote {} bytes to {rel}", content.len()));
            }
            let old_text = args
                .get("oldText")
                .and_then(Value::as_str)
                .ok_or_else(|| "oldText or content is required".to_string())?;
            let new_text = args.get("newText").and_then(Value::as_str).unwrap_or("");
            let existing = std::fs::read_to_string(&full).map_err(|e| e.to_string())?;
            if !existing.contains(old_text) {
                return Err(format!("oldText not found in {rel}"));
            }
            let updated = existing.replacen(old_text, new_text, 1);
            atomic::replace(&full, updated.as_bytes()).map_err(|e| e.to_string())?;
            Ok(format!("edited {rel}"))
        }
        "list_dir" => {
            let rel = args.get("path").and_then(Value::as_str).unwrap_or(".");
            let full = resolve_confined(worktree_root, rel, false)?;
            let mut entries = Vec::new();
            for dent in std::fs::read_dir(&full).map_err(|e| e.to_string())? {
                let Ok(dent) = dent else { continue };
                let name = dent.file_name().to_string_lossy().into_owned();
                if name == ".git" {
                    continue;
                }
                let is_dir = dent.file_type().map(|t| t.is_dir()).unwrap_or(false);
                entries.push(if is_dir { format!("{name}/") } else { name });
            }
            entries.sort();
            Ok(entries.join("\n"))
        }
        "grep_search" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .ok_or_else(|| "query is required".to_string())?;
            let rel = args.get("path").and_then(Value::as_str).unwrap_or(".");
            let full = resolve_confined(worktree_root, rel, false)?;
            let re = regex::Regex::new(query)
                .unwrap_or_else(|_| regex::Regex::new(&regex::escape(query)).unwrap());
            let mut hits = Vec::new();
            let mut stack = vec![full];
            while let Some(dir) = stack.pop() {
                if dir.is_file() {
                    scan_file_matches(worktree_root, &dir, &re, &mut hits);
                    continue;
                }
                let Ok(rd) = std::fs::read_dir(&dir) else { continue };
                for dent in rd.flatten() {
                    let name = dent.file_name().to_string_lossy().into_owned();
                    if matches!(name.as_str(), ".git" | "node_modules" | "target") {
                        continue;
                    }
                    let p = dent.path();
                    if p.is_dir() {
                        stack.push(p);
                    } else {
                        scan_file_matches(worktree_root, &p, &re, &mut hits);
                        if hits.len() >= 100 {
                            return Ok(hits.join("\n"));
                        }
                    }
                }
            }
            Ok(if hits.is_empty() {
                "no matches".to_string()
            } else {
                hits.join("\n")
            })
        }
        "run_shell" => {
            let command = args
                .get("command")
                .and_then(Value::as_str)
                .ok_or_else(|| "command is required".to_string())?;
            let timeout_sec = args
                .get("timeoutSec")
                .and_then(Value::as_u64)
                .unwrap_or(60)
                .clamp(1, 300);
            #[cfg(windows)]
            let mut cmd = {
                let mut c = Command::new("cmd");
                c.args(["/C", command]);
                c
            };
            #[cfg(not(windows))]
            let mut cmd = {
                let mut c = Command::new("/bin/sh");
                c.args(["-c", command]);
                c
            };
            cmd.current_dir(worktree_root)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let mut wrapped = process_wrap::tokio::TokioCommandWrap::from(cmd);
            wrapped.wrap(process_wrap::tokio::KillOnDrop);
            #[cfg(unix)]
            wrapped.wrap(process_wrap::tokio::ProcessGroup::leader());
            #[cfg(windows)]
            wrapped.wrap(process_wrap::tokio::JobObject);
            let mut child = OwnedShell(Some(
                wrapped.spawn().map_err(|e| format!("spawn shell: {e}"))?,
            ));
            let proc = child.0.as_mut().unwrap();
            let stdout = proc.stdout().take().unwrap();
            let stderr = proc.stderr().take().unwrap();
            let result = tokio::time::timeout(Duration::from_secs(timeout_sec), async {
                tokio::try_join!(
                    drain_pipe(stdout),
                    drain_pipe(stderr),
                    std::pin::Pin::from(proc.wait())
                )
            })
            .await;
            let (stdout, stderr, status) = match result {
                Ok(Ok(result)) => result,
                other => {
                    if let Some(mut proc) = child.0.take() {
                        let _ = proc.start_kill();
                        let _ = std::pin::Pin::from(proc.wait()).await;
                    }
                    return Err(match other {
                        Ok(Err(e)) => e.to_string(),
                        _ => format!("command timed out after {timeout_sec}s"),
                    });
                }
            };
            child.0.take();
            let code = status.code().unwrap_or(-1);
            let mut text = String::from_utf8_lossy(&stdout).into_owned();
            let stderr = String::from_utf8_lossy(&stderr);
            if !stderr.is_empty() {
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&stderr);
            }
            if text.len() > 24 * 1024 {
                let mut cut = 24 * 1024;
                while !text.is_char_boundary(cut) {
                    cut -= 1;
                }
                text.truncate(cut);
                text.push_str("\n...[truncated]");
            }
            Ok(format!("exit_code={code}\n{text}"))
        }
        other => Err(format!("unknown sandbox tool: {other}")),
    }
}

// A cancelled turn drops this future without traversing the timeout branch.
struct OwnedShell(Option<Box<dyn process_wrap::tokio::TokioChildWrapper>>);
impl Drop for OwnedShell {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.start_kill();
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                runtime.spawn(async move {
                    let _ = std::pin::Pin::from(child.wait()).await;
                });
            }
        }
    }
}

async fn drain_pipe(mut pipe: impl tokio::io::AsyncRead + Unpin) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut result = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            return Ok(result);
        }
        result.extend_from_slice(&buf[..n.min(24 * 1024 + 1 - result.len())]);
    }
}

fn scan_file_matches(root: &Path, file: &Path, re: &regex::Regex, hits: &mut Vec<String>) {
    let Ok(meta) = std::fs::metadata(file) else {
        return;
    };
    if meta.len() > 2 * 1024 * 1024 {
        return;
    }
    let Ok(raw) = std::fs::read_to_string(file) else {
        return;
    };
    let rel = file
        .strip_prefix(root)
        .unwrap_or(file)
        .to_string_lossy()
        .replace('\\', "/");
    for (i, line) in raw.lines().enumerate() {
        if re.is_match(line) {
            hits.push(format!("{rel}:{}: {}", i + 1, line.trim()));
            if hits.len() >= 100 {
                return;
            }
        }
    }
}

/// Extracts structured `!grill-me` / `prover-question(s)` fenced JSON question items from assistant text.
pub fn parse_grill_me_questions(text: &str) -> Vec<QuestionItem> {
    for fence in [
        "```prover-questions",
        "```prover-question",
        "```grill-me-questions",
        "```questions",
    ] {
        if let Some(start) = text.find(fence) {
            let rest = &text[start + fence.len()..];
            let body = rest.trim_start_matches(['\r', '\n']);
            if let Some(end) = body.find("```") {
                let json_str = body[..end].trim();
                if let Ok(val) = serde_json::from_str::<Value>(json_str) {
                    let single_slice;
                    let arr: Option<&[Value]> = if let Some(a) = val.as_array() {
                        Some(a.as_slice())
                    } else if let Some(a) = val.get("questions").and_then(Value::as_array) {
                        Some(a.as_slice())
                    } else if val.is_object()
                        && (val.get("prompt").is_some() || val.get("question").is_some())
                    {
                        single_slice = [val.clone()];
                        Some(&single_slice)
                    } else {
                        None
                    };
                    if let Some(items) = arr {
                        let parsed: Vec<QuestionItem> = items
                            .iter()
                            .enumerate()
                            .filter_map(|(idx, q)| {
                                let prompt = q.get("prompt").or_else(|| q.get("question")).and_then(Value::as_str)?;
                                let opts: Vec<QuestionOption> = q
                                    .get("options")
                                    .and_then(Value::as_array)
                                    .map(|oa| {
                                        oa.iter()
                                            .enumerate()
                                            .filter_map(|(oi, o)| {
                                                if let Some(s) = o.as_str() {
                                                    return Some(QuestionOption {
                                                        id: format!("opt_{oi}"),
                                                        label: s.to_string(),
                                                        description: String::new(),
                                                        recommended: oi == 0,
                                                    });
                                                }
                                                let label = o.get("label")?.as_str()?.to_string();
                                                Some(QuestionOption {
                                                    id: o
                                                        .get("id")
                                                        .and_then(Value::as_str)
                                                        .map(str::to_string)
                                                        .unwrap_or_else(|| format!("opt_{oi}")),
                                                    label,
                                                    description: o
                                                        .get("description")
                                                        .and_then(Value::as_str)
                                                        .unwrap_or_default()
                                                        .to_string(),
                                                    recommended: o
                                                        .get("recommended")
                                                        .and_then(Value::as_bool)
                                                        .unwrap_or(false),
                                                })
                                            })
                                            .collect()
                                    })
                                    .unwrap_or_default();
                                Some(QuestionItem {
                                    id: q
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .map(str::to_string)
                                        .unwrap_or_else(|| format!("q_{idx}")),
                                    prompt: prompt.to_string(),
                                    context: q
                                        .get("context")
                                        .and_then(Value::as_str)
                                        .unwrap_or_default()
                                        .to_string(),
                                    multi_select: q
                                        .get("multiSelect")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false),
                                    options: opts,
                                    allow_custom: q
                                        .get("allowCustom")
                                        .and_then(Value::as_bool)
                                        .unwrap_or(true),
                                })
                            })
                            .collect();
                        if !parsed.is_empty() {
                            return parsed;
                        }
                    }
                }
            }
        }
    }
    Vec::new()
}

/// Extracts optional ` ```prover-memory ` fenced JSON memory entries emitted by Rover.
/// Returns `(title, category, content, pinned)`.
pub fn parse_rover_memories(text: &str) -> Vec<(String, String, String, bool)> {
    let mut out = Vec::new();
    let fence = "```prover-memory";
    let mut rest = text;
    while let Some(start) = rest.find(fence) {
        let after = &rest[start + fence.len()..];
        let body = after.trim_start_matches(['\r', '\n']);
        let Some(end) = body.find("```") else {
            break;
        };
        let json_str = body[..end].trim();
        if let Ok(val) = serde_json::from_str::<Value>(json_str) {
            let items: Vec<&Value> = if let Some(arr) = val.as_array() {
                arr.iter().collect()
            } else if val.is_object() {
                vec![&val]
            } else {
                Vec::new()
            };
            for item in items {
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let content = item
                    .get("content")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if title.is_empty() || content.is_empty() {
                    continue;
                }
                let category = item
                    .get("category")
                    .and_then(Value::as_str)
                    .unwrap_or("preference")
                    .trim()
                    .to_string();
                let pinned = item.get("pinned").and_then(Value::as_bool).unwrap_or(true);
                out.push((title.to_string(), category, content.to_string(), pinned));
            }
        }
        rest = &body[end + 3..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_bounds_output_and_stops_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_owned();
        let out=execute_sandbox_tool(&path,"run_shell",&serde_json::json!({"command":"printf x; yes 中文 | head -c 80000; yes stderr | head -c 80000 >&2"})).await.unwrap();
        assert!(out.ends_with("[truncated]") && out.len() < 25000);
        let cancelled = path.clone();
        let job = tokio::spawn(async move {
            execute_sandbox_tool(
                &cancelled,
                "run_shell",
                &serde_json::json!({"command":"touch ready; (sleep 1; touch orphan) & wait"}),
            )
            .await
        });
        for _ in 0..100 {
            if path.join("ready").exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(path.join("ready").exists());
        job.abort();
        let _ = job.await;
        assert!(execute_sandbox_tool(
            &path,
            "run_shell",
            &serde_json::json!({"command":"(sleep 1.2; touch late) & wait","timeoutSec":1})
        )
        .await
        .unwrap_err()
        .contains("timed out"));
        tokio::time::sleep(std::time::Duration::from_millis(450)).await;
        assert!(!path.join("late").exists() && !path.join("orphan").exists());
    }

    #[test]
    fn parses_rover_memory_fences() {
        let txt = "Noted!\n```prover-memory\n{\"title\":\"PR Style\",\"category\":\"preference\",\"content\":\"Keep PRs concise with bullet points\",\"pinned\":true}\n```";
        let mems = parse_rover_memories(txt);
        assert_eq!(mems.len(), 1);
        assert_eq!(mems[0].0, "PR Style");
        assert_eq!(mems[0].1, "preference");
        assert!(mems[0].3);
    }

    #[test]
    fn classifies_rover_meta_tools() {
        assert!(is_rover_meta_tool("rover_workbench_overview"));
        assert!(!is_rover_write_tool("rover_workbench_overview"));
        assert!(is_rover_meta_tool("rover_save_memory"));
        assert!(is_rover_write_tool("rover_save_memory"));
        assert!(is_rover_write_tool("rover_dispatch_worker"));
        assert!(!is_rover_meta_tool("read_file"));
    }
}
