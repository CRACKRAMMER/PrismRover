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

pub(crate) fn make_test_agent(dir: &std::path::Path) -> (Arc<AgentManager>, Arc<Store>) {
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
    let profiles = ProfileStore::open(None).unwrap();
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
    let wt = wt.canonicalize().unwrap();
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
    let root = dir.path().canonicalize().unwrap();
    let (agent, store) = make_test_agent(&root);
    store
        .upsert_repository(rover_protocol::Repository {
            id: "repo_perm".into(),
            kind: "folder".into(),
            name: "perm-demo".into(),
            path: root.to_string_lossy().into_owned(),
            default_branch: "main".into(),
            ..Default::default()
        })
        .unwrap();
    store
        .upsert_worktree(rover_protocol::Worktree {
            id: "wt_perm".into(),
            kind: "folder".into(),
            status: "ready".into(),
            is_main: true,
            repo_id: "repo_perm".into(),
            target_id: "local".into(),
            name: "main".into(),
            branch: "main".into(),
            path: root.to_string_lossy().into_owned(),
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

    // 3) Allow always auto-approves only the same action and scope in this session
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
                "Edit file 2",
                "",
                "src/main.rs",
                "edit 2",
            ),
        )
        .await
        .expect("allow_always must not block");
        assert!(instant_ok);

        let ag = agent.clone();
        let tid = th.id.clone();
        let different_path = tokio::spawn(async move {
            ag.request_external_approval(
                &tid, ACTION_FILE_WRITE, "Edit file 2", "", "src/util.rs", "edit 2",
            ).await
        });
        let new_id = wait_for_pending_perm(&store, &th.id).await;
        assert_ne!(new_id, perm_id);
        agent.resolve_permission(&new_id, DECISION_DENY, "wrong file").unwrap();
        assert!(!different_path.await.unwrap().0);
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

    // Dropping the caller must close the exact waiter and make late grants impossible.
    {
        let ag = agent.clone();
        let tid = th.id.clone();
        let task = tokio::spawn(async move {
            ag.request_external_approval(&tid, "mcp_tool", "Panel action", "submit", "", "").await
        });
        let id = wait_for_pending_perm(&store, &th.id).await;
        let pending = store.list_permissions(&th.id, "pending").unwrap();
        assert!(pending[0].single, "embedded tools must not gain a standing approval");
        assert!(agent.resolve_permission(&id, DECISION_ALLOW_ALWAYS, "").is_err());
        assert!(!task.is_finished());
        task.abort();
        let _ = task.await;
        assert!(store.list_permissions(&th.id, "pending").unwrap().is_empty());
        assert!(!agent.is_thread_running(&th.id));
        assert!(agent.resolve_permission(&id, DECISION_ALLOW_ONCE, "").is_err());
        assert_eq!(agent.get_thread(&th.id).unwrap().status, "idle");
        let ag = agent.clone();
        let tid = th.id.clone();
        let native = tokio::spawn(async move {
            ag.ask_question_and_wait(&tid, "Ends early", crate::sandbox_tools::questions::sample_question()).await
        });
        for _ in 0..100 {
            if !agent.list_pending_questions().is_empty() {break;}
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(agent.list_pending_questions().len(), 1);
        native.abort();
        let _ = native.await;
        assert!(agent.list_pending_questions().is_empty());
        assert_eq!(agent.get_thread(&th.id).unwrap().status, "idle");
    }

    // 5) Question card sets thread to blocked, populates collect_needs_you, and answering restores status
    {
        let mut rx = agent.bus.subscribe();
        assert!(agent.create_question_card(&th, "Pick framework", vec![]).is_err());
        assert!(agent.list_pending_questions().is_empty());
        let q = agent.create_question_card(&th, "Pick framework", crate::sandbox_tools::questions::sample_question()).unwrap();
        assert_eq!(agent.get_thread(&th.id).unwrap().status, "blocked");
        let needs = agent.collect_needs_you();
        assert!(needs.iter().any(|i| i.id == q.id && i.kind == "question"));

        let mut saw_needs_you_event = false;
        while let Ok(frame) = rx.try_recv() {
            if frame.contains(rover_protocol::EVENT_NEEDS_YOU_UPDATED) {
                saw_needs_you_event = true;
            }
        }
        assert!(
            saw_needs_you_event,
            "creating a question card must emit EVENT_NEEDS_YOU_UPDATED"
        );

        assert!(agent.answer_question(&q.id, std::collections::HashMap::new()).is_err());
        let reply = std::collections::HashMap::from([("framework".into(), vec!["React".into()])]);
        let answered = agent.answer_question(&q.id, reply).unwrap();
        assert_eq!(answered.status, "answered");
        assert_eq!(agent.get_thread(&th.id).unwrap().status, "idle");
        assert!(agent.collect_needs_you().iter().all(|i| i.id != q.id));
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

#[test]
fn needs_you_requires_direct_current_turn_quota_evidence() {
    let dir=tempfile::tempdir().unwrap();
    let (agent,db)=make_test_agent(dir.path());
    db.upsert_thread(rover_protocol::Thread {
      id:"blocked".into(),status:"blocked".into(),turn_count:2,..Default::default()
    }).unwrap();
    let quota=||agent.checked_needs_you().unwrap().iter().any(|item|item.kind=="quota_429");
    let error=|n:i64,turn:i32,flag:serde_json::Value|db.append_thread_event(rover_protocol::ThreadEvent{
      id:format!("evt-{n}"),event_id:n,thread_id:"blocked".into(),turn,kind:"error".into(),
      timestamp:String::new(),payload:json!({"quotaExhausted":flag})
    }).unwrap();
    assert!(!quota());
    error(1,1,json!(true));
    error(2,2,json!("true"));
    assert!(!quota());
    error(3,2,json!(true));
    assert!(quota());
    error(4,2,json!(false));
    assert!(!quota());
}

#[test]
fn bot_home_cannot_drift_to_an_unrelated_checkout() {
    let dir = tempdir().unwrap();
    let (agent,store)=make_test_agent(dir.path());
    let bot = agent.save_bot(rover_protocol::BotConfig{
        id:"checker".into(),name:"Checker".into(),enabled:true,provider:"codex".into(),..Default::default()
    },None).unwrap();
    let mut th=agent.ensure_bot_thread(&bot).unwrap();
    let bound=store.get_bot("checker").unwrap();
    assert_eq!(agent.ensure_bot_thread(&bound).unwrap().id,th.id);
    th.id="other".into();
    th.worktree_id="not-its-own".into();
    store.upsert_thread(th.clone()).unwrap();
    let stale=store.upsert_bot(rover_protocol::BotConfig{thread_id:th.id,..bound}).unwrap();
    assert!(agent.ensure_bot_thread(&stale).unwrap_err().to_string().contains("rebinding"));
}


// A single-threaded executor lets us rotate the profile between synchronous
// admission and the first poll of the provider task without racing a timer.
#[tokio::test(flavor = "current_thread")]
async fn admitted_scheduled_turn_cannot_send_to_a_replacement_endpoint() {
    let dir = tempdir().unwrap();
    let (agent, store) = make_test_agent(dir.path());
    let server = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    server.set_nonblocking(true).unwrap();
    let profile = |id: String, path: &str| {
        agent.profiles.upsert(UpsertProfileInput {
            id,
            name: "fixture".into(),
            model: "test".into(),
            protocol: API_PROTOCOL_OPENAI_COMPAT.into(),
            base_url: format!("http://{}/{path}", server.local_addr().unwrap()),
            ..Default::default()
        }).unwrap()
    };
    let first = profile(String::new(), "first");
    let thread = agent.ensure_rover_thread("api", "test", &first.id).unwrap();
    let pin = agent.queue_snapshot(&thread, "local").unwrap();
    agent.prompt_scheduled(crate::manager::PromptOptions {
        thread_id: thread.id.clone(),
        text: "Fixture".into(),
        mode: "execute".into(),
        ..Default::default()
    }, "run-1", &pin).unwrap();
    profile(first.id, "replacement");
    tokio::time::timeout(Duration::from_secs(4), async {
        while agent.active_turn_count() != 0 {
            tokio::task::yield_now().await;
        }
    }).await.unwrap();
    assert_eq!(server.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
    assert!(store.list_thread_events(&thread.id, 0, 100).unwrap().iter().any(|event| {
        event.kind == "error" && event.payload["message"].as_str()
            .is_some_and(|message| message.contains("receiver_drifted"))
    }));
    assert_eq!(store.get_thread(&thread.id).unwrap().status, "error");
}
