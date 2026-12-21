//! 3-tier access modes (`request_review` / `auto` / `turbo`), declarative policy
//! rules (`allowCommands` / `denyCommands` / `protectedPaths`), and Secret Scanner.

use regex::Regex;
use rover_protocol::PolicyRuleSet;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

pub const POLICY_REQUEST_REVIEW: &str = "request_review";
pub const POLICY_AUTO: &str = "auto";
pub const POLICY_TURBO: &str = "turbo";

pub const ACTION_SHELL: &str = "shell";
pub const ACTION_FILE_WRITE: &str = "file_write";
pub const ACTION_FILE_DELETE: &str = "file_delete";
pub const ACTION_MCP_TOOL: &str = "mcp_tool";
pub const ACTION_GIT_PUSH: &str = "git_push";
pub const ACTION_OTHER: &str = "other";

pub const DECISION_ALLOW_ONCE: &str = "allow_once";
pub const DECISION_ALLOW_ALWAYS: &str = "allow_always";
pub const DECISION_DENY: &str = "deny";

static SAFE_READONLY_SHELL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:git\s+(?:status|diff|log|branch|show|rev-parse|ls-files)\b|ls\b|pwd\b|cat\b|head\b|tail\b|wc\b|rg\b|grep\b|find\b)")
        .unwrap()
});

static SECRET_PATTERNS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("AWS Access Key", Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").unwrap()),
        ("Anthropic API Key", Regex::new(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b").unwrap()),
        ("OpenAI API Key", Regex::new(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b").unwrap()),
        ("GitHub Token", Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b").unwrap()),
        ("Slack Token", Regex::new(r"\bxox[baprs]-[A-Za-z0-9-]{16,}\b").unwrap()),
        ("Private Key Block", Regex::new(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----").unwrap()),
    ]
});

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretHit {
    pub kind: String,
    pub redacted_match: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow,
    RequireApproval { reason: String, risk_level: String },
    Deny { reason: String },
}

/// Maps canonical and legacy (`supervised`/`auto_edit`/`full_access`) policies to canonical names.
pub fn normalize_policy(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "request_review" | "supervised" => POLICY_REQUEST_REVIEW,
        "auto" | "auto_edit" => POLICY_AUTO,
        "turbo" | "full_access" => POLICY_TURBO,
        _ => POLICY_REQUEST_REVIEW,
    }
}

pub fn is_gated(policy: &str, action_kind: &str) -> bool {
    match normalize_policy(policy) {
        POLICY_TURBO => false,
        POLICY_AUTO => matches!(
            action_kind,
            ACTION_SHELL | ACTION_FILE_DELETE | ACTION_MCP_TOOL | ACTION_GIT_PUSH
        ),
        _ => matches!(
            action_kind,
            ACTION_SHELL
                | ACTION_FILE_WRITE
                | ACTION_FILE_DELETE
                | ACTION_MCP_TOOL
                | ACTION_GIT_PUSH
        ),
    }
}

pub fn is_safe_readonly_shell(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() || trimmed.contains([';', '|', '&', '>', '<', '`', '$']) {
        return false;
    }
    SAFE_READONLY_SHELL_RE.is_match(trimmed)
}

/// Evaluates declarative policy rules (`denyCommands`, `protectedPaths`, `allowCommands`,
/// `secretScan`) BEFORE falling back to the thread's 3-tier access mode.
pub fn evaluate_policy(
    policy: &str,
    action_kind: &str,
    command: &str,
    file_path: &str,
    content_or_diff: &str,
    rules: Option<&PolicyRuleSet>,
) -> PolicyDecision {
    // 1. Secret scanner blocks/escalates credential leaks even in Turbo mode!
    let secret_scan_on = rules.map(|r| r.secret_scan).unwrap_or(true);
    if secret_scan_on {
        let hits = scan_for_secrets(content_or_diff);
        if !hits.is_empty() {
            let kinds: Vec<&str> = hits.iter().map(|h| h.kind.as_str()).collect();
            return PolicyDecision::RequireApproval {
                reason: format!("Secret scanner flagged potential credential(s): {}", kinds.join(", ")),
                risk_level: "high".to_string(),
            };
        }
    }

    // 2. Declarative denyCommands always hard-deny (even in Turbo mode).
    if let Some(r) = rules {
        if action_kind == ACTION_SHELL && !command.trim().is_empty() {
            for pat in &r.deny_commands {
                if glob_match(pat, command.trim()) {
                    return PolicyDecision::Deny {
                        reason: format!("command blocked by policy denyCommands rule {pat:?}"),
                    };
                }
            }
        }
        // 3. Protected paths always require explicit approval (even in Auto/Turbo).
        if matches!(action_kind, ACTION_FILE_WRITE | ACTION_FILE_DELETE) && !file_path.is_empty() {
            let norm_path = file_path.trim().replace('\\', "/");
            for pat in &r.protected_paths {
                if glob_match(pat, &norm_path) {
                    return PolicyDecision::RequireApproval {
                        reason: format!("file {norm_path:?} matches protectedPaths rule {pat:?}"),
                        risk_level: "high".to_string(),
                    };
                }
            }
        }
        // 4. Declarative allowCommands bypass shell approval when matched.
        if action_kind == ACTION_SHELL && !command.trim().is_empty() {
            for pat in &r.allow_commands {
                if glob_match(pat, command.trim()) {
                    return PolicyDecision::Allow;
                }
            }
        }
    }

    // 5. Fallback to 3-tier access mode.
    if !is_gated(policy, action_kind) {
        return PolicyDecision::Allow;
    }
    if normalize_policy(policy) == POLICY_AUTO
        && action_kind == ACTION_SHELL
        && is_safe_readonly_shell(command)
    {
        return PolicyDecision::Allow;
    }

    let risk = match action_kind {
        ACTION_FILE_DELETE | ACTION_GIT_PUSH => "high",
        ACTION_SHELL | ACTION_MCP_TOOL => "medium",
        _ => "low",
    };
    PolicyDecision::RequireApproval {
        reason: format!("action {action_kind} requires approval under {}", normalize_policy(policy)),
        risk_level: risk.to_string(),
    }
}

pub fn scan_for_secrets(text: &str) -> Vec<SecretHit> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for (kind, re) in SECRET_PATTERNS.iter() {
        if let Some(m) = re.find(text) {
            let s = m.as_str();
            let redacted = if s.len() > 10 {
                format!("{}••••{}", &s[..4], &s[s.len() - 4..])
            } else {
                "••••••••".to_string()
            };
            hits.push(SecretHit {
                kind: (*kind).to_string(),
                redacted_match: redacted,
            });
        }
    }
    hits
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.trim().chars().collect();
    let t: Vec<char> = text.trim().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut m) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            m = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            m += 1;
            ti = m;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}
