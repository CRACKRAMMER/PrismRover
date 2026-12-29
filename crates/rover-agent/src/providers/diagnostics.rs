//! Subprocess stderr and JSON-RPC messages can contain full prompts, URLs with
//! keys, paths, environment dumps, or terminal control sequences. Only return
//! fixed classifications and numeric protocol/exit codes across the RPC boundary.
use super::{is_codex_active_writer_error, is_codex_missing_rollout_error};
use crate::context_engine::detect_quota_exhausted;
use serde_json::Value;
use std::time::Duration;
use tokio::{io::AsyncReadExt, process::ChildStderr, task::JoinHandle};

const MAX_CLI_STDERR_BYTES: usize = 8192;
pub(super) struct StderrDrain(JoinHandle<String>);
impl Drop for StderrDrain {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(super) fn spawn_bounded_stderr_collector(mut stderr: ChildStderr) -> StderrDrain {
    StderrDrain(tokio::spawn(async move {
        let mut ring = Vec::with_capacity(MAX_CLI_STDERR_BYTES + 1024);
        let mut chunk = [0u8; 1024];
        while let Ok(n) = stderr.read(&mut chunk).await {
            if n == 0 {
                break;
            }
            ring.extend_from_slice(&chunk[..n]);
            if ring.len() > MAX_CLI_STDERR_BYTES {
                ring.drain(..ring.len() - MAX_CLI_STDERR_BYTES);
            }
        }
        String::from_utf8_lossy(&ring).trim().to_string()
    }))
}

pub(super) async fn collect_stderr_tail(mut handle: StderrDrain) -> String {
    tokio::time::timeout(Duration::from_millis(400), &mut handle.0)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default()
}

fn category(message: &str) -> Option<&'static str> {
    let low = message.to_ascii_lowercase();
    // Preserve the two classifications used for Codex session recovery.
    if is_codex_active_writer_error(message) {
        return Some("Codex session has an active writer");
    }
    if is_codex_missing_rollout_error(message) {
        return Some("Codex thread not found");
    }
    if low.contains("invalid auth token") {
        return Some("Error: invalid auth token");
    }
    if low.contains("not logged in")
        || low.contains("unauthorized")
        || low.contains("authentication failed")
        || low.contains("invalid api key")
    {
        return Some("Authentication required. Sign in with the original CLI.");
    }
    if low.contains("permission denied") || low.contains("eacces") {
        return Some("Permission denied");
    }
    if low.contains("connection refused") {
        return Some("Connection refused");
    }
    if low.contains("timed out") || low.contains("timeout") {
        return Some("Agent request timed out");
    }
    if low.contains("model not found") || low.contains("unsupported model") {
        return Some("Model unavailable. Check the selected model.");
    }
    if low.contains("unknown argument") || low.contains("unexpected argument") {
        return Some("Unsupported option. Check the CLI version.");
    }
    if low.contains("no space left") {
        return Some("No space left on device");
    }
    None
}

pub(super) fn rpc_error(origin: &str, error: &Value) -> String {
    let msg = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut label = format!("{origin} request failed");
    if let Some(code) = error
        .get("code")
        .and_then(Value::as_i64)
        .and_then(|v| i32::try_from(v).ok())
    {
        label.push_str(&format!(" ({code})"));
    }
    if let Some(qf) = detect_quota_exhausted(msg) {
        return format!("{label}: {}", qf.reason);
    }
    if let Some(detail) = category(msg) {
        label.push_str(": ");
        label.push_str(detail)
    }
    label
}

pub(crate) fn format_cli_exit_error(
    cli_name: &str,
    code: Option<i32>,
    stderr_tail: &str,
) -> String {
    let mut status = match code {
        Some(0) => format!("{cli_name} exited before confirming completion"),
        Some(c) => format!("{cli_name} exited with status {c}"),
        None => format!("{cli_name} terminated unexpectedly"),
    };
    if let Some(detail) = category(stderr_tail) {
        status.push_str(": ");
        status.push_str(detail)
    }
    status
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn never_returns_private_bytes_or_paths() {
        let raw="\u{1b}[0m PERMISSION DENIED /home/private/test\nBearer token_value\nfn confidential() {}";
        let crash = format_cli_exit_error("ACP", Some(42), raw);
        assert_eq!(crash, "ACP exited with status 42: Permission denied");
        let report = rpc_error("Codex", &json!({"code":-123,"message":raw}));
        assert_eq!(report, "Codex request failed (-123): Permission denied");
        assert_eq!(
            rpc_error("ACP", &json!({"message":"opaque secret"})),
            "ACP request failed"
        );
        let quota = rpc_error(
            "ACP",
            &json!({"message":format!("HTTP 429 {raw} Retry-After: 10 minutes")}),
        );
        assert!(quota.contains("429") && !quota.contains("home") && !quota.contains("token_value"));
        assert_eq!(
            format_cli_exit_error("x", Some(0), raw),
            "x exited before confirming completion: Permission denied"
        );
    }
    #[test]
    fn stale_rollout_and_writer_recovery_still_have_distinct_markers() {
        let clean = |msg: &str| rpc_error("Agent", &json!({"message":msg}));
        assert!(is_codex_active_writer_error(&clean(
            "Thread 123 already has an active writer"
        )));
        assert!(is_codex_missing_rollout_error(&clean(
            "no rollout found for /hidden/session.json"
        )));
    }
}
