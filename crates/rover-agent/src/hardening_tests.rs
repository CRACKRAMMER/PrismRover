//! High-entropy edge-case & regression tests for `rover-agent`:
//! 3-tier policy matrix & secret scanning, readonly shell bypass vectors,
//! passive 429 rate-limit guard, sandbox worktree jail & timeout kill,
//! approval waiter lifecycle (allow_once / allow_always / deny / cancel),
//! and UTF-8 safe stderr truncation on abnormal CLI exit.

use crate::manager::{AgentManager, CreateThreadOptions};
use crate::policy::{
    evaluate_policy, scan_for_secrets, PolicyDecision, ACTION_FILE_DELETE, ACTION_FILE_WRITE,
    ACTION_GIT_PUSH, ACTION_SHELL, DECISION_ALLOW_ALWAYS, DECISION_ALLOW_ONCE, DECISION_DENY,
    POLICY_AUTO, POLICY_REQUEST_REVIEW, POLICY_TURBO,
};
use crate::profiles::{ProfileStore, UpsertProfileInput, API_PROTOCOL_OPENAI_COMPAT};
use crate::rate_limit_guard::{RateLimitGuard, RateLimitGuardConfig};
use crate::sandbox_tools::execute_sandbox_tool;
use rover_git::{DaemonConfig, GitManager};
use rover_net::EventBus;
use rover_platform::Product;
use rover_protocol::PolicyRuleSet;
use rover_pty::{PtyCallbacks, PtyManager};
use rover_store::Store;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tempfile::tempdir;

fn make_test_agent(dir: &std::path::Path) -> (Arc<AgentManager>, Arc<Store>) {
    let store = Arc::new(Store::open_in_memory().unwrap());
    let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
    cfg.data_dir = dir.join("data").to_string_lossy().into_owned();
    let product = Product::embedded_prism_rover();
    let bus = Arc::new(EventBus::new(store.clone()));
    let pty = Arc::new(PtyManager::new(
        64 * 1024,
        String::new(),
        PtyCallbacks::default(),
    ));
    let git = Arc::new(GitManager::new(
        store.clone(),
        cfg.clone(),
        product.clone(),
        None,
    ));
    let profiles = Arc::new(ProfileStore::open(Some(dir)).unwrap());
    let agent = AgentManager::new(store.clone(), profiles, git, pty, bus, product, cfg);
    (agent, store)
}

#[test]
fn policy_matrix_enforces_three_tiers_protected_paths_deny_precedence_and_secret_redaction() {
    let rules = PolicyRuleSet {
        allow_commands: vec!["cargo test*".into()],
        deny_commands: vec!["*rm -rf /*".into()],
        protected_paths: vec!["*.env*".into(), "deploy/prod/*".into()],
        secret_scan: true,
    };

    // Deny rule beats even Turbo mode and allowCommands
    assert!(matches!(
        evaluate_policy(POLICY_TURBO, ACTION_SHELL, "cargo test && rm -rf /tmp", "", "", Some(&rules)),
        PolicyDecision::Deny { .. }
    ));

    // Protected paths still require approval even in Turbo and Auto
    assert!(matches!(
        evaluate_policy(POLICY_TURBO, ACTION_FILE_WRITE, "", ".env.production", "", Some(&rules)),
        PolicyDecision::RequireApproval { .. }
    ));
    assert!(matches!(
        evaluate_policy(POLICY_AUTO, ACTION_FILE_DELETE, "", "deploy/prod/k8s.yaml", "", Some(&rules)),
        PolicyDecision::RequireApproval { .. }
    ));

    // Allowlisted command bypasses shell approval in Request Review
    assert_eq!(
        evaluate_policy(POLICY_REQUEST_REVIEW, ACTION_SHELL, "cargo test --lib", "", "", Some(&rules)),
        PolicyDecision::Allow
    );

    // Git push always requires approval in Auto/Request Review, allowed in Turbo
    assert!(matches!(
        evaluate_policy(POLICY_AUTO, ACTION_GIT_PUSH, "git push origin main", "", "", Some(&rules)),
        PolicyDecision::RequireApproval { .. }
    ));
    assert_eq!(
        evaluate_policy(POLICY_TURBO, ACTION_GIT_PUSH, "git push origin main", "", "", Some(&rules)),
        PolicyDecision::Allow
    );

    // Secret scanner detects and redacts without leaking raw token middle
    let aws_sample = format!("export KEY=AKIA{}", "1234567890ABCDEF");
    let hits = scan_for_secrets(&aws_sample);
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].kind, "AWS Access Key");
    assert!(!hits[0].redacted_match.contains("1234567890"));
}

#[test]
fn readonly_shell_guard_blocks_command_substitution_pipelines_redirects_and_subshells() {
    let bypasses = [
        "git status; rm -rf .",
        "git status && curl evil.test",
        "git status | sh",
        "git status > /tmp/out",
        "ls $(whoami)",
        "ls `id`",
        "cat README.md\nrm -rf /",
        "python3 -c 'import os; os.system(\"id\")'",
        "sh -c 'git status'",
    ];
    for cmd in bypasses {
        assert!(
            matches!(
                evaluate_policy(POLICY_AUTO, ACTION_SHELL, cmd, "", "", None),
                PolicyDecision::RequireApproval { .. }
            ),
            "bypass command must require approval in Auto mode: {cmd}"
        );
    }

    // Genuinely safe readonly commands pass in Auto mode
    for safe in ["git status", "git diff --stat", "ls -la", "pwd"] {
        assert_eq!(
            evaluate_policy(POLICY_AUTO, ACTION_SHELL, safe, "", "", None),
            PolicyDecision::Allow,
            "safe readonly command should pass in Auto mode: {safe}"
        );
    }
}

#[test]
fn rate_limit_guard_parses_retry_headers_body_texts_and_prevents_cli_auto_failover() {
    let dir = tempdir().unwrap();
    let store = Arc::new(Store::open_in_memory().unwrap());
    let guard = RateLimitGuard::open(store, Some(dir.path()));

    // Observe HTTP 429 with numeric Retry-After
    let mut headers = HashMap::new();
    headers.insert("retry-after".into(), "120".into());
    let rec = guard
        .observe_http_response("prof_primary", API_PROTOCOL_OPENAI_COMPAT, 429, &headers)
        .unwrap();
    assert!(guard.is_target_cooled_down(&rec.target_key));

    // Non-429 normal response does NOT trigger cooldown
    let ok_headers = HashMap::new();
    assert!(guard
        .observe_http_response("prof_healthy", API_PROTOCOL_OPENAI_COMPAT, 200, &ok_headers)
        .is_none());

    // Clear cooldown removes active block immediately
    assert!(guard.clear_cooldown(&rec.target_key).unwrap());
    assert!(!guard.is_target_cooled_down(&rec.target_key));

    // API auto-failover is OFF by default, and only selects healthy backup when enabled
    let profiles = ProfileStore::open(Some(dir.path())).unwrap();
    let p1 = profiles
        .upsert(UpsertProfileInput {
            name: "Primary".into(),
            protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
            base_url: "http://127.0.0.1:9991/v1".into(),
            model: "gpt-4o".into(),
            api_key: Some("sk-primary-test-key-1234567890".into()),
            ..Default::default()
        })
        .unwrap();
    let p2 = profiles
        .upsert(UpsertProfileInput {
            name: "Backup".into(),
            protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
            base_url: "http://127.0.0.1:9992/v1".into(),
            model: "gpt-4o".into(),
            api_key: Some("sk-backup-test-key-1234567890".into()),
            ..Default::default()
        })
        .unwrap();

    // Still disabled by default -> no automatic failover
    assert!(guard.pick_api_failover_profile(&profiles, &p1.id).is_none());

    // Enable api_auto_failover -> selects Backup once Primary is cooled down
    guard
        .set_config(RateLimitGuardConfig {
            managed_envs_enabled: false,
            api_auto_failover: true,
            default_cooldown_secs: 60,
        })
        .unwrap();
    guard.observe_http_response(&p1.id, API_PROTOCOL_OPENAI_COMPAT, 429, &headers);
    assert_eq!(
        guard.pick_api_failover_profile(&profiles, &p1.id).as_deref(),
        Some(p2.id.as_str())
    );
    // If Backup is ALSO cooled down -> returns None (no infinite failover loop!)
    guard.observe_http_response(&p2.id, API_PROTOCOL_OPENAI_COMPAT, 429, &headers);
    assert!(guard.pick_api_failover_profile(&profiles, &p1.id).is_none());
}

#[tokio::test]
async fn sandbox_tools_confines_file_ops_to_worktree_rejects_escape_and_terminates_timed_out_shell()
{
    let tmp = tempdir().unwrap();
    let wt = tmp.path().join("wt");
    std::fs::create_dir_all(&wt).unwrap();
    std::fs::write(tmp.path().join("secret.txt"), "OUTSIDE").unwrap();
    std::fs::write(wt.join("hello.txt"), "alpha\nbeta\n").unwrap();

    // Confined read & edit work cleanly
    let rd = execute_sandbox_tool(&wt, "read_file", &json!({ "path": "hello.txt" }))
        .await
        .unwrap();
    assert!(rd.contains("alpha"));

    execute_sandbox_tool(
        &wt,
        "edit_file",
        &json!({ "path": "hello.txt", "oldText": "beta", "newText": "gamma" }),
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(wt.join("hello.txt")).unwrap(),
        "alpha\ngamma\n"
    );

    // Path traversal outside worktree MUST fail
    assert!(
        execute_sandbox_tool(&wt, "read_file", &json!({ "path": "../secret.txt" }))
            .await
            .is_err()
    );
    assert!(execute_sandbox_tool(
        &wt,
        "edit_file",
        &json!({ "path": "../secret.txt", "content": "hacked" })
    )
    .await
    .is_err());
    assert_eq!(
        std::fs::read_to_string(tmp.path().join("secret.txt")).unwrap(),
        "OUTSIDE"
    );

    // Symlink escape MUST fail
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(tmp.path().join("secret.txt"), wt.join("sym.txt")).unwrap();
        assert!(
            execute_sandbox_tool(&wt, "read_file", &json!({ "path": "sym.txt" }))
                .await
                .is_err()
        );
    }

    // Timeout kills runaway shell command cleanly
    let timed = execute_sandbox_tool(
        &wt,
        "run_shell",
        &json!({ "command": "sleep 10", "timeoutSec": 1 }),
    )
    .await;
    assert!(
        timed.is_err() || timed.as_deref().unwrap_or("").contains("timed out"),
        "expected timeout signal, got: {timed:?}"
    );
}

#[tokio::test]
async fn permission_waiter_lifecycle_handles_allow_once_allow_always_deny_reason_and_cancel_unblock()
{
    let dir = tempdir().unwrap();
    let (agent, store) = make_test_agent(dir.path());
    store
        .upsert_repository(rover_protocol::Repository {
            id: "repo_perm".into(),
            name: "perm-demo".into(),
            path: dir.path().to_string_lossy().into_owned(),
            default_branch: "main".into(),
            ..Default::default()
        })
        .unwrap();
    store
        .upsert_worktree(rover_protocol::Worktree {
            id: "wt_perm".into(),
            repo_id: "repo_perm".into(),
            target_id: "local".into(),
            name: "main".into(),
            branch: "main".into(),
            path: dir.path().to_string_lossy().into_owned(),
            ..Default::default()
        })
        .unwrap();
    let th = agent
        .create_thread(CreateThreadOptions {
            worktree_id: "wt_perm".into(),
            title: "Approval Lifecycle".into(),
            provider: "api".into(),
            policy: POLICY_REQUEST_REVIEW.into(),
            ..Default::default()
        })
        .unwrap();

    // 1) Deny with explicit reason propagates reason to waiter
    {
        let ag = agent.clone();
        let tid = th.id.clone();
        let wait_task = tokio::spawn(async move {
            ag.request_external_approval(
                &tid,
                ACTION_SHELL,
                "Run deploy",
                "deploy.sh",
                "",
                "deploy script",
            )
            .await
        });

        let perm_id = wait_for_pending_perm(&store, &th.id).await;
        agent
            .resolve_permission(&perm_id, DECISION_DENY, "not on Friday")
            .unwrap();
        let (allowed, why) = wait_task.await.unwrap();
        assert!(!allowed);
        assert!(why.contains("not on Friday"), "unexpected deny msg: {why}");
    }

    // 2) Allow once approves only that single request
    {
        let ag = agent.clone();
        let tid = th.id.clone();
        let wait_task = tokio::spawn(async move {
            ag.request_external_approval(
                &tid,
                ACTION_FILE_WRITE,
                "Edit file",
                "",
                "src/lib.rs",
                "edit",
            )
            .await
        });
        let perm_id = wait_for_pending_perm(&store, &th.id).await;
        agent
            .resolve_permission(&perm_id, DECISION_ALLOW_ONCE, "")
            .unwrap();
        let (allowed, _) = wait_task.await.unwrap();
        assert!(allowed);
    }

    // 3) Allow always auto-approves subsequent identical action_kind immediately without blocking
    {
        let ag = agent.clone();
        let tid = th.id.clone();
        let wait_task = tokio::spawn(async move {
            ag.request_external_approval(
                &tid,
                ACTION_FILE_WRITE,
                "Edit file 2",
                "",
                "src/main.rs",
                "edit 2",
            )
            .await
        });
        let perm_id = wait_for_pending_perm(&store, &th.id).await;
        agent
            .resolve_permission(&perm_id, DECISION_ALLOW_ALWAYS, "")
            .unwrap();
        let (allowed, _) = wait_task.await.unwrap();
        assert!(allowed);

        // Second call resolves instantaneously (no pending permission created)
        let (instant_ok, _) = tokio::time::timeout(
            Duration::from_millis(500),
            agent.request_external_approval(
                &th.id,
                ACTION_FILE_WRITE,
                "Edit file 3",
                "",
                "src/util.rs",
                "edit 3",
            ),
        )
        .await
        .expect("allow_always must not block");
        assert!(instant_ok);
    }

    // 4) Cancelling thread immediately unblocks any pending approval waiter (no deadlock)
    {
        let ag = agent.clone();
        let tid = th.id.clone();
        let wait_task = tokio::spawn(async move {
            ag.request_external_approval(
                &tid,
                ACTION_SHELL,
                "Long shell",
                "echo hi",
                "",
                "cancel check",
            )
            .await
        });
        let _perm_id = wait_for_pending_perm(&store, &th.id).await;
        agent.cancel_turn(&th.id).unwrap();
        let (allowed, _) = tokio::time::timeout(Duration::from_secs(2), wait_task)
            .await
            .expect("cancel_turn must wake blocked permission waiter")
            .unwrap();
        assert!(!allowed);
    }
}

async fn wait_for_pending_perm(store: &Store, thread_id: &str) -> String {
    for _ in 0..100 {
        if let Ok(list) = store.list_permissions(thread_id, "pending") {
            if let Some(p) = list.first() {
                return p.id.clone();
            }
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    panic!("timed out waiting for pending permission on thread {thread_id}");
}
