//! 5 atomic worktree-confined sandbox tools (`read_file`, `edit_file`, `list_dir`,
//! `grep_search`, `run_shell`) + `!grill-me` structured question parser.

mod files;
pub(crate) use files::Edit;
pub(crate) mod questions;
pub use questions::parse_grill_me_questions;
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

pub fn sandbox_tool_definitions() -> Vec<Value> {
    api_tool_definitions(false)
}

pub(crate) fn api_tool_definitions(active_swarm: bool) -> Vec<Value> {
    let mut tools = vec![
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
    ];
    // Map the same audited schemas used by prover mcp. CLI-only tools stay
    // private until the API runner has a handler for them.
    let mut shared = crate::mcp_server::built_in_mcp_tools();
    if active_swarm {
        shared.extend(crate::mcp_server::swarm_mcp_tool_definitions());
    }
    for tool in shared {
        let Some(name) = tool["name"].as_str() else { continue };
        if is_rover_meta_tool(name) || matches!(name, "ask_user_question" | "browser_read" | "browser_use" | "computer_use") {
            tools.push(json!({
                "type": "function",
                "function": {
                    "name": name,
                    "description": tool["description"],
                    "parameters": tool["inputSchema"],
                }
            }));
        }
    }
    tools
}

/// Positive list shared by native API turns and the host-injected MCP server.
/// New tools start out unavailable to planning, interview and consult turns.
pub fn read_only_tool(name: &str) -> bool {
    matches!(name, "read_file" | "grep_search" | "list_dir" | "read_repo_memory" | "read_diff_comments"
        | "browser_read" | "ask_user_question" | "rover_workbench_overview"
        | "rover_list_context" | "rover_search_threads" | "rover_skill_list"
        | "rover_skill_read" | "rover_mcp_list" | "agent_list_available"
        | "agent_status" | "agent_wait" | "swarm_board_read" | "swarm_task_list")
}

pub fn is_host_automation_tool(name: &str) -> bool {
    matches!(name,"rover_create_schedule" | "rover_upsert_bot")
}

pub fn is_rover_meta_tool(name: &str) -> bool {
    name.starts_with("mcp__")
        || matches!(
            name,
            "read_repo_memory"
                | "read_diff_comments"
                | "create_checkpoint"
                | "open_preview"
                | "rover_workbench_overview"
                | "rover_list_context"
                | "rover_search_threads"
                | "rover_save_memory"
                | "rover_create_schedule"
                | "rover_upsert_bot"
                | "rover_dispatch_worker"
                | "rover_skill_list"
                | "rover_skill_read"
                | "rover_skill_install"
                | "rover_skill_remove"
                | "rover_mcp_list"
                | "rover_mcp_install"
                | "rover_mcp_remove"
                | "rover_mcp_call"
                | "agent_list_available"
                | "agent_invoke"
                | "agent_send_message"
                | "agent_wait"
                | "agent_status"
                | "agent_cancel"
                | "swarm_board_read"
                | "swarm_board_post"
                | "swarm_task_list"
                | "swarm_task_claim"
                | "swarm_task_update"
                | "swarm_spawn_member"
                | "swarm_request_merge"
        )
}

pub fn is_rover_write_tool(name: &str) -> bool {
    matches!(
        name,
        "rover_save_memory"
            | "open_preview"
            | "create_checkpoint"
            | "rover_create_schedule"
            | "rover_upsert_bot"
            | "rover_dispatch_worker"
            | "rover_skill_install"
            | "rover_skill_remove"
            | "rover_mcp_install"
            | "rover_mcp_remove"
    )
}

fn path_enters_git_dir(canonical_root: &Path, target: &Path) -> bool {
    target.strip_prefix(canonical_root).ok().is_some_and(|rel| {
        rel.components().any(|c| match c {
            Component::Normal(s) => s.eq_ignore_ascii_case(".git"),
            _ => false,
        })
    })
}

fn resolve_confined(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let canonical_root = std::fs::canonicalize(root).map_err(|e| format!("worktree root: {e}"))?;
    let trimmed = rel.replace('\\', "/");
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
    if std::fs::symlink_metadata(&full).is_ok() {
        let real = std::fs::canonicalize(&full)
            .map_err(|_| format!("refusing to access dangling symlink: {rel:?}"))?;
        if !real.starts_with(&canonical_root) {
            return Err(format!("symlink escapes worktree: {rel:?}"));
        }
        if path_enters_git_dir(&canonical_root, &real) {
            return Err(".git internals are forbidden".into());
        }
        return Ok(real);
    }
    Err(format!("not found: {rel}"))
}

pub async fn execute_sandbox_tool(
    worktree_root: &Path,
    name: &str,
    args: &Value,
) -> Result<String, String> {
    match name {
        "read_file" | "list_dir" | "grep_search" => files::inspect(worktree_root,name,args).await,
        "edit_file" => Edit::prepare(worktree_root,args)?.publish(),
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
            let (stdout, stderr, status) = rover_git::shell::run(
                worktree_root, command, Duration::from_secs(timeout_sec), rover_git::shell::Capture::Head,
            ).await.map_err(|e| e.to_string())?;
            render_shell_output((stdout, stderr, status))
        }
        other => Err(format!("unknown sandbox tool: {other}")),
    }
}

pub(crate) fn render_shell_output(
    (stdout, stderr, status): rover_git::shell::ShellOutput,
) -> Result<String, String> {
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
    let output = format!("exit_code={code}\n{text}");
    if status.success() {
        Ok(output)
    } else {
        Err(output)
    }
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
    async fn failing_shell_reports_failure_and_preserves_diagnostics() {
        let dir = tempfile::tempdir().unwrap();
        let err = execute_sandbox_tool(
            dir.path(),
            "run_shell",
            &serde_json::json!({"command":"printf explanation >&2; exit 42"}),
        ).await.unwrap_err();
        assert_eq!(err, "exit_code=42\nexplanation");
    }

    #[test]
    fn pending_edits_preserve_newer_files_and_detect_ambiguous_patterns() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let dst = root.join("文件 1.txt");
        let create = Edit::prepare(&root, &serde_json::json!({"path":"文件 1.txt", "content":"new"})).unwrap();
        std::fs::write(&dst, "AAAA").unwrap();
        assert!(create.publish().is_err());
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "AAAA");
        let pattern = serde_json::json!({"path":"文件 1.txt", "oldText":"AAA", "newText":"x"});
        assert!(Edit::prepare(&root, &pattern).is_err(), "overlapping matches");
        std::fs::write(&dst, "AABAAA").unwrap();
        let update = Edit::prepare(&root, &pattern).unwrap();
        std::fs::write(&dst, "newer").unwrap();
        assert!(update.publish().unwrap_err().contains("revision conflict"));
        assert_eq!(std::fs::read_to_string(&dst).unwrap(), "newer");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shell_bounds_output_and_stops_descendants() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().canonicalize().unwrap();
        let out=execute_sandbox_tool(&path,"run_shell",&serde_json::json!({"command":"printf x; yes 中文 | head -c 80000; yes stderr | head -c 80000 >&2"})).await.unwrap();
        assert!(out.ends_with("[truncated]") && out.len() < 25000);
        let cancelled = path.clone();
        let job = tokio::spawn(async move {
            execute_sandbox_tool(
                &cancelled,
                "run_shell",
                &serde_json::json!({"command":"(touch ready; sleep 1; touch orphan) & wait"}),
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
            &serde_json::json!({"command":"(touch running; sleep 2; touch late) & wait","timeoutSec":1})
        )
        .await
        .unwrap_err()
        .contains("timed out"));
        assert!(path.join("running").exists(), "timeout must exercise a live helper");
        tokio::time::sleep(std::time::Duration::from_millis(1300)).await;
        assert!(!path.join("orphan").exists(), "cancelled child survived");
        assert!(!path.join("late").exists(), "timed out child survived");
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
        assert!(read_only_tool("read_diff_comments"));
        assert!(is_rover_meta_tool("read_diff_comments"));
        for tool in ["create_checkpoint","open_preview"] {
            assert!(!read_only_tool(tool));
            assert!(is_rover_meta_tool(tool));
            assert!(is_rover_write_tool(tool));
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn grep_search_skips_symlinks_escaping_worktree() {
        let outside = tempfile::tempdir().unwrap();
        let outside_file = outside.path().join("secret.txt");
        std::fs::write(&outside_file, "TOP_SECRET_NEEDLE_123\n").unwrap();

        let worktree = tempfile::tempdir().unwrap();
        let root = worktree.path().canonicalize().unwrap();
        std::fs::write(worktree.path().join("inside.txt"), "INSIDE_MATCH_OK\n").unwrap();
        std::os::unix::fs::symlink(outside.path(), worktree.path().join("link_dir")).unwrap();
        std::os::unix::fs::symlink(&outside_file, worktree.path().join("link_file.txt")).unwrap();

        let secret_out = execute_sandbox_tool(
            &root,
            "grep_search",
            &json!({ "query": "TOP_SECRET_NEEDLE_123" }),
        )
        .await
        .unwrap();
        assert_eq!(secret_out, "no matches");

        let direct_err = execute_sandbox_tool(
            &root,
            "grep_search",
            &json!({ "query": "TOP_SECRET_NEEDLE_123", "path": "link_dir" }),
        )
        .await;
        assert!(direct_err.is_err());

        let inside_out = execute_sandbox_tool(
            &root,
            "grep_search",
            &json!({ "query": "INSIDE_MATCH_OK" }),
        )
        .await
        .unwrap();
        assert!(inside_out.contains("inside.txt:1: INSIDE_MATCH_OK"));
    }

    #[tokio::test]
    async fn read_and_search_bound_a_single_long_line_with_utf8() {
        let worktree=tempfile::tempdir().unwrap();
        let root = &worktree.path().canonicalize().unwrap();
        std::fs::write(root.join("large"),"测试".repeat(42000)).unwrap();
        for tool in ["read_file","grep_search"] {
            let response=execute_sandbox_tool(root,tool,&json!({"path":"large","query":"测试"})).await.unwrap();
            assert!(response.len()<=33*1024);
            assert!(response.contains("[truncated]"));
        }
        let large=std::fs::File::create(root.join("sparse")).unwrap();
        large.set_len(12*1024*1024).unwrap();
        assert!(execute_sandbox_tool(root,"read_file",&json!({"path":"sparse"})).await.is_err());
        assert!(execute_sandbox_tool(root,"edit_file",&json!({"path":"sparse","oldText":"old","newText":"new"})).await.is_err());
        std::fs::write(root.join("multi"),"one\ntwo\nthree\n").unwrap();
        assert_eq!(execute_sandbox_tool(root,"read_file",&json!({"path":"multi","startLine":2,"endLine":2})).await.unwrap(),"2: two\n");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn edit_file_rejects_symlinked_parent_escaping_worktree() {
        let outside = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();
        let root = worktree.path().canonicalize().unwrap();
        std::os::unix::fs::symlink(outside.path(), worktree.path().join("escape_dir")).unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("nonexistent_dir"),
            worktree.path().join("dangling_dir"),
        )
        .unwrap();

        let err1 = execute_sandbox_tool(
            &root,
            "edit_file",
            &json!({ "path": "escape_dir/sub/pwn.txt", "content": "pwned" }),
        )
        .await;
        assert!(err1.is_err(), "expected symlink parent write to be rejected");
        assert!(!outside.path().join("sub").exists());

        let err2 = execute_sandbox_tool(
            &root,
            "edit_file",
            &json!({ "path": "dangling_dir/sub/pwn.txt", "content": "pwned" }),
        )
        .await;
        assert!(err2.is_err(), "expected dangling symlink parent write to be rejected");
        assert!(!outside.path().join("nonexistent_dir").exists());

        let ok = execute_sandbox_tool(
            &root,
            "edit_file",
            &json!({ "path": "nested/ok.txt", "content": "safe" }),
        )
        .await;
        assert!(ok.is_ok());
        assert_eq!(
            std::fs::read_to_string(worktree.path().join("nested/ok.txt")).unwrap(),
            "safe"
        );
    }
}
