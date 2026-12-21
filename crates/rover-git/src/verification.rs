//! `prover.yaml` Verification Gates runner + structured failure prompt formatter
//! for bounded Agent auto-fix loops.

use crate::config::rand_hex;
use crate::manager::{now_utc, GitError, GitResult};
use rover_protocol::{
    VerificationCheckOutcome, VerificationProjectConfig, VerificationReport,
};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;

const MAX_OUTPUT_TAIL_CHARS: usize = 4000;

/// Executes all checks configured in `prover.yaml`'s `verification` section inside `worktree_path`.
pub async fn run_verification_gates(
    worktree_path: &Path,
    worktree_id: &str,
    thread_id: &str,
    turn: i32,
    auto_fix_round: i32,
    cfg: &VerificationProjectConfig,
) -> GitResult<VerificationReport> {
    let mut outcomes = Vec::with_capacity(cfg.checks.len());
    let mut all_passed = true;

    for check in &cfg.checks {
        let timeout_sec = if check.timeout_sec <= 0 {
            120
        } else {
            check.timeout_sec as u64
        };
        let started = Instant::now();
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", &check.command]);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = {
            let mut c = Command::new("/bin/sh");
            c.args(["-c", &check.command]);
            c
        };
        cmd.current_dir(worktree_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let (passed, exit_code, combined) = match tokio::time::timeout(
            Duration::from_secs(timeout_sec),
            cmd.output(),
        )
        .await
        {
            Ok(Ok(out)) => {
                let code = out.status.code().unwrap_or(-1);
                let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&out.stderr);
                if !stderr.is_empty() {
                    if !text.is_empty() && !text.ends_with('\n') {
                        text.push('\n');
                    }
                    text.push_str(&stderr);
                }
                (out.status.success(), code, text)
            }
            Ok(Err(e)) => {
                return Err(GitError::GitCommand(format!(
                    "spawn verification check {}: {e}",
                    check.name
                )));
            }
            Err(_) => (
                false,
                124,
                format!("verification check '{}' timed out after {timeout_sec}s", check.name),
            ),
        };

        if !passed && (check.required || cfg.checks.iter().all(|c| !c.required)) {
            all_passed = false;
        }
        let tail = tail_chars(&combined, MAX_OUTPUT_TAIL_CHARS);
        outcomes.push(VerificationCheckOutcome {
            name: check.name.clone(),
            command: check.command.clone(),
            passed,
            exit_code,
            duration_ms: started.elapsed().as_millis() as i64,
            output_tail: tail,
        });
    }

    Ok(VerificationReport {
        id: format!("ver_{}", rand_hex(6)),
        worktree_id: worktree_id.to_string(),
        thread_id: thread_id.to_string(),
        turn,
        passed: all_passed,
        auto_fix_round,
        checks: outcomes,
        created_at: now_utc(),
    })
}

/// Formats failed verification checks into a concise, actionable prompt for the Agent auto-fix loop.
pub fn format_verification_failure_prompt(report: &VerificationReport) -> String {
    let mut out = format!(
        "Verification Gate failed (round {}). Please fix the failing checks and re-verify:\n\n",
        report.auto_fix_round + 1
    );
    for c in &report.checks {
        if !c.passed {
            out.push_str(&format!(
                "### Check `{}` (`{}` — exit {})\n```\n{}\n```\n\n",
                c.name, c.command, c.exit_code, c.output_tail
            ));
        }
    }
    out
}

fn tail_chars(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars {
        return s.to_string();
    }
    s.chars().skip(count - max_chars).collect()
}
