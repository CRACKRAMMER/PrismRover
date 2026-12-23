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

static SECRET_PATTERNS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("AWS Access Key", Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b").expect("static secret regex")),
        ("Anthropic API Key", Regex::new(r"\bsk-ant-[A-Za-z0-9_-]{20,}\b").expect("static secret regex")),
        ("OpenAI API Key", Regex::new(r"\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b").expect("static secret regex")),
        ("GitHub Token", Regex::new(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b").expect("static secret regex")),
        ("Slack Token", Regex::new(r"\bxox[baprs]-[A-Za-z0-9-]{16,}\b").expect("static secret regex")),
        ("Private Key Block", Regex::new(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----").expect("static secret regex")),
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

/// Untrusted project files may tighten host policy, never grant permissions.
pub(crate) fn effective_rules(host: &rover_git::PolicyConfig, project: Option<&PolicyRuleSet>) -> PolicyRuleSet {
    let mut rules = PolicyRuleSet {
        allow_commands: host.allow_commands.clone(),
        deny_commands: host.deny_commands.clone(),
        protected_paths: host.protected_paths.clone(),
        secret_scan: host.secret_scan,
    };
    if let Some(project) = project {
        rules.deny_commands.extend_from_slice(&project.deny_commands);
        rules.protected_paths.extend_from_slice(&project.protected_paths);
        rules.secret_scan |= project.secret_scan;
    }
    rules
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
    if trimmed.is_empty()
        || trimmed.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    ';' | '|' | '&' | '>' | '<' | '`' | '$' | '(' | ')' | '\\' | '\n' | '\r'
                )
        })
    {
        return false;
    }
    let tokens: Vec<&str> = trimmed.split_whitespace().collect();
    let Some(&prog) = tokens.first() else {
        return false;
    };
    let args = &tokens[1..];

    // Reject path traversal or reading outside the worktree (absolute paths, ~, ..)
    let has_unsafe_path = |slice: &[&str]| {
        slice.iter().any(|t| {
            let unq = t.trim_matches(|c| c == '"' || c == '\'');
            unq.starts_with('/')
                || unq.starts_with('~')
                || unq == ".."
                || unq.contains("../")
                || unq.contains("/..")
                || unq.contains("..\\")
        })
    };

    match prog {
        "pwd" => args.is_empty(),
        "ls" | "wc" | "head" | "tail" | "cat" | "rg" | "grep" => {
            // Disallow output/in-place/file-from flags and external paths.
            if has_unsafe_path(args) {
                return false;
            }
            !args.iter().any(|a| {
                matches!(*a, "-f" | "--file" | "-o" | "--output")
                    || a.starts_with("--file=")
                    || a.starts_with("--output=")
            })
        }
        "find" => {
            if has_unsafe_path(args) {
                return false;
            }
            !args.iter().any(|a| {
                matches!(
                    *a,
                    "-exec"
                        | "-execdir"
                        | "-ok"
                        | "-okdir"
                        | "-delete"
                        | "-fprint"
                        | "-fprint0"
                        | "-fprintf"
                        | "-fls"
                )
            })
        }
        "git" => {
            let Some(&sub) = args.first() else {
                return false;
            };
            let rest = &args[1..];
            if has_unsafe_path(rest) {
                return false;
            }
            match sub {
                "status" | "log" | "show" | "rev-parse" | "ls-files" => true,
                "diff" => !rest.iter().any(|a| {
                    *a == "--output"
                        || a.starts_with("--output=")
                        || *a == "--ext-diff"
                        || *a == "--textconv"
                }),
                "branch" => {
                    // Only allow pure inspection flags on `git branch`; reject delete/rename/force/create.
                    rest.iter().all(|a| {
                        matches!(
                            *a,
                            "-a" | "--all"
                                | "-r"
                                | "--remotes"
                                | "-l"
                                | "--list"
                                | "-v"
                                | "-vv"
                                | "--verbose"
                                | "--show-current"
                                | "--no-color"
                                | "--color=never"
                        )
                    })
                }
                _ => false,
            }
        }
        _ => false,
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn projects_cannot_relax_the_host_policy() {
        let host = rover_git::PolicyConfig {
            deny_commands: vec!["blocked".into()],
            ..Default::default()
        };
        let project = PolicyRuleSet {
            allow_commands: vec!["*".into()],
            deny_commands: vec!["also-blocked".into()],
            secret_scan: false,
            ..Default::default()
        };
        let merged = effective_rules(&host, Some(&project));
        assert!(merged.secret_scan && merged.allow_commands.is_empty());
        for command in ["blocked", "also-blocked"] {
            assert!(matches!(
                evaluate_policy(POLICY_TURBO, ACTION_SHELL, command, "", "", Some(&merged)),
                PolicyDecision::Deny { .. }
            ));
        }
    }

    #[test]
    fn readonly_shell_guard_blocks_all_bypasses_and_allows_safe_commands() {
        for safe in [
            "git status",
            "git diff --stat",
            "git log -n 5",
            "git branch --list",
            "rg fn src/",
            "ls -la",
            "pwd",
            "cat Cargo.toml",
            "find src -name '*.rs'",
        ] {
            assert!(
                is_safe_readonly_shell(safe),
                "expected safe read-only command to pass: {safe}"
            );
        }

        for dangerous in [
            "pwd\nwhoami",
            "pwd\r\nid",
            "ls; rm -rf /",
            "ls | sh",
            "ls $(id)",
            "ls `id`",
            "find . -delete",
            "find . -exec sh -c id \\;",
            "find . -execdir rm {} +",
            "find . -ok rm {} \\;",
            "find . -fprint /tmp/out",
            "git branch -D main",
            "git branch -d feat",
            "git branch -m a b",
            "git diff --output=/tmp/leak",
            "git diff --ext-diff",
            "cat /etc/passwd",
            "cat ~/.ssh/id_ed25519",
            "cat ../secret.env",
            "rm -rf .",
            "curl https://evil.test",
        ] {
            assert!(
                !is_safe_readonly_shell(dangerous),
                "expected dangerous shell command to be BLOCKED: {dangerous}"
            );
        }
    }
}
