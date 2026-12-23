//! In-process end-to-end daemon RPC integration tests for `proverd`:
//! - 3-way `access.rs` enforcement (`view` vs `control` vs `local_owner_only`)
//! - Checkout concurrency lock across ALL 5 destructive Git/Worktree RPCs
//! - `thread.rename` store + desk synchronization and `sync.replay` cursor integrity

use crate::rpc::{register_all_methods, DaemonHandles};
use crate::BusPublisher;
use rover_agent::{AgentManager, CreateThreadOptions, ProfileStore, PromptOptions, UpsertProfileInput};
use rover_crypto::DeviceVault;
use rover_git::{DaemonConfig, GitManager};
use rover_net::{ClientRole, EventBus, RpcServer, ServerOptions, VirtualSession};
use rover_orchestrator::{OrchestratorDesk, RacingOrchestrator};
use rover_platform::{Host as PlatformHost, Product};
use rover_protocol::{ERR_CODE_PERMISSION_DENIED, EVENT_THREAD_EVENT};
use rover_pty::{PtyCallbacks, PtyManager};
use rover_ssh::{PortForwardManager, SshManager};
use rover_store::Store;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::watch;

struct TempTestDir(PathBuf);

impl TempTestDir {
    fn new() -> Self {
        let p = std::env::temp_dir().join(format!(
            "prismrover_proverd_rpc_test_{}_{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        std::fs::create_dir_all(&p).unwrap();
        Self(p)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempTestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestDaemon {
    _dir: TempTestDir,
    server: Arc<RpcServer>,
    handles: Arc<DaemonHandles>,
}

impl TestDaemon {
    fn new() -> Self {
        let dir = TempTestDir::new();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();

        let mut cfg = DaemonConfig::default_for_product("prism-rover").unwrap();
        cfg.data_dir = data_dir.to_string_lossy().into_owned();
        let product = Product::embedded_prism_rover();

        let vault = Arc::new(DeviceVault::open_host(data_dir.clone(), "test-node").unwrap());
        let store = Arc::new(Store::open_in_memory().unwrap());
        let bus = Arc::new(EventBus::new(store.clone()));
        let pty = Arc::new(PtyManager::new(
            64 * 1024,
            String::new(),
            PtyCallbacks::default(),
        ));
        let ports = Arc::new(PortForwardManager::new());
        let ssh = Arc::new(SshManager::new(store.clone(), pty.clone(), ports.clone(), None));
        let git = Arc::new(GitManager::new(
            store.clone(),
            cfg.clone(),
            product.clone(),
            Some(Arc::new(BusPublisher(bus.clone()))),
        ));
        let profiles = Arc::new(ProfileStore::open(Some(&data_dir)).unwrap());
        let agent = AgentManager::new(
            store.clone(),
            profiles,
            git.clone(),
            pty.clone(),
            bus.clone(),
            product.clone(),
            cfg.clone(),
        );
        let desk = Arc::new(OrchestratorDesk::load(store.clone()));
        let racing = Arc::new(RacingOrchestrator::new(
            store.clone(),
            git.clone(),
            agent.clone(),
            bus.clone(),
        ));
        let workflows = crate::ecosystem_rpc::build_durable_workflow_engine(
            store.clone(),
            git.clone(),
            agent.clone(),
        );
        let platform_host = Arc::new(
            PlatformHost::new(product.clone(), data_dir.clone()).unwrap(),
        );
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let server = RpcServer::new(
            store.clone(),
            pty,
            bus,
            product,
            ServerOptions {
                node_id: "node_test".into(),
                node_name: "test-node".into(),
                auth_disabled: true,
                ..Default::default()
            },
        );

        let handles = Arc::new(DaemonHandles {
            instance_id: "inst_test".into(),
            desktop_managed: false,
            desktop_build: "1".into(),
            vault,
            platform_host,
            coord_client: Arc::new(RwLock::new(None)),
            p2p_engine: Arc::new(RwLock::new(None)),
            ports,
            git,
            ssh,
            agent,
            desk,
            racing,
            workflows,
            shutdown_tx,
            shutdown_rx,
        });
        register_all_methods(&server, handles.clone());

        Self {
            _dir: dir,
            server,
            handles,
        }
    }
}

async fn rpc_call(sess: &mut VirtualSession, id: u64, method: &str, params: Value) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    sess.handle_incoming(&req.to_string()).await;
    loop {
        let raw = tokio::time::timeout(Duration::from_secs(5), sess.next_outgoing())
            .await
            .expect("RPC response timed out")
            .expect("session closed prematurely");
        let v: Value = serde_json::from_str(&raw).unwrap();
        if v.get("id").and_then(Value::as_u64) == Some(id) {
            return v;
        }
    }
}

fn init_git_repo(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec!["config", "user.name", "Tester"],
        vec!["config", "user.email", "test@example.com"],
    ] {
        let st = Command::new("git")
            .current_dir(dir)
            .args(&args)
            .status()
            .unwrap();
        assert!(st.success());
    }
    std::fs::write(dir.join("app.txt"), "line1\nline2\nline3\n").unwrap();
    for args in [vec!["add", "."], vec!["commit", "-m", "init"]] {
        let st = Command::new("git")
            .current_dir(dir)
            .args(&args)
            .status()
            .unwrap();
        assert!(st.success());
    }
}

#[tokio::test]
async fn paired_view_and_control_roles_enforce_three_way_access_matrix_end_to_end() {
    let d = TestDaemon::new();

    // 1) Paired "view" device: allowed read methods, denied control & local_owner_only
    let mut view_sess = d.server.open_virtual_session(
        false,
        ClientRole::Paired {
            device_id: "dev_view".into(),
            role: Arc::new(|| "view".to_string()),
        },
    );
    let r_read = rpc_call(&mut view_sess, 1, "repo.list", json!({})).await;
    assert!(r_read.get("result").is_some(), "view should read repo.list: {r_read}");

    let r_ctrl = rpc_call(&mut view_sess, 2, "git.discard", json!({ "worktreeId": "x" })).await;
    assert_eq!(
        r_ctrl["error"]["code"].as_i64(),
        Some(ERR_CODE_PERMISSION_DENIED as i64)
    );

    let r_local = rpc_call(&mut view_sess, 3, "ssh.listTargets", json!({})).await;
    assert_eq!(
        r_local["error"]["code"].as_i64(),
        Some(ERR_CODE_PERMISSION_DENIED as i64)
    );

    // 2) Paired "control" device: allowed control methods, STILL denied local_owner_only
    let mut ctrl_sess = d.server.open_virtual_session(
        false,
        ClientRole::Paired {
            device_id: "dev_ctrl".into(),
            role: Arc::new(|| "control".to_string()),
        },
    );
    let r_alias_read = rpc_call(&mut ctrl_sess, 4, "telemetry.usage", json!({})).await;
    assert!(r_alias_read.get("result").is_some(), "control should call telemetry.usage: {r_alias_read}");

    for local_only in [
        "provider.upsertProfile",
        "device.list",
        "ssh.listTargets",
        "policy.setRules",
    ] {
        let resp = rpc_call(&mut ctrl_sess, 5, local_only, json!({})).await;
        assert_eq!(
            resp["error"]["code"].as_i64(),
            Some(ERR_CODE_PERMISSION_DENIED as i64),
            "paired control must NOT access local-only method {local_only}: {resp}"
        );
    }

    // 3) LocalOwner can call local-only methods cleanly
    let mut owner_sess = d.server.open_virtual_session(true, ClientRole::LocalOwner);
    let r_owner = rpc_call(&mut owner_sess, 6, "ssh.listTargets", json!({})).await;
    assert!(r_owner.get("result").is_some(), "local owner should call ssh.listTargets: {r_owner}");
}

#[tokio::test]
async fn destructive_git_and_worktree_rpcs_block_while_thread_holds_checkout() {
    let d = TestDaemon::new();
    let repo_dir = d._dir.path().join("repo");
    init_git_repo(&repo_dir);

    let repo = d
        .handles
        .git
        .open_workspace(&repo_dir.to_string_lossy(), "lock-demo", "git")
        .await
        .unwrap();
    let wt = d
        .handles
        .git
        .create_worktree(rover_git::CreateWorktreeOptions {
            repo_id: repo.id.clone(),
            name: "feat-busy".into(),
            branch: "wt/feat-busy".into(),
            base_branch: "main".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // Dirty a file and create a checkpoint so all 5 destructive targets exist
    d.handles
        .git
        .write_file(&wt.id, "app.txt", "line1_mod\nline2\nline3\n", "utf8", false)
        .unwrap();
    let cp = d
        .handles
        .git
        .create_checkpoint("th_lock", &wt.id, 1, "snap")
        .await
        .unwrap();

    // Spawn a local hanging HTTP endpoint so an API thread stays legitimately running in `wt`.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (release_tx, mut release_rx) = watch::channel(false);
    let server_task = tokio::spawn(async move {
        if let Ok((mut sock, _)) = listener.accept().await {
            let mut buf = [0u8; 1024];
            let _ = sock.read(&mut buf).await;
            let _ = release_rx.changed().await;
            let body = r#"data: {"choices":[{"delta":{"content":"done"}}]}

data: [DONE]

"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    });

    let prof = d
        .handles
        .agent
        .profiles
        .upsert(UpsertProfileInput {
            name: "SlowFake".into(),
            protocol: "openai_compat".into(),
            base_url: format!("http://{addr}/v1"),
            model: "fake-model".into(),
            api_key: Some("sk-fake-local-test-1234567890".into()),
            ..Default::default()
        })
        .unwrap();

    let th = d
        .handles
        .agent
        .create_thread(CreateThreadOptions {
            worktree_id: wt.id.clone(),
            title: "Busy Worker".into(),
            provider: "api".into(),
            model: "fake-model".into(),
            profile_id: prof.id.clone(),
            ..Default::default()
        })
        .unwrap();

    d.handles
        .agent
        .prompt(PromptOptions {
            thread_id: th.id.clone(),
            text: "hold checkout".into(),
            mode: "execute".into(),
            attachments: vec![],
            trigger_provenance: String::new(),
        })
        .await
        .unwrap();

    // Wait until the thread is genuinely registered as running
    for _ in 0..80 {
        if d.handles.agent.is_thread_running(&th.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert!(
        d.handles.agent.is_thread_running(&th.id),
        "expected thread to be running while holding checkout"
    );

    // Every one of the 5 destructive checkout RPCs MUST be rejected while `th` is active!
    let mut owner = d.server.open_virtual_session(true, ClientRole::LocalOwner);
    let destructive_calls = [
        ("git.discard", json!({ "worktreeId": wt.id, "paths": ["app.txt"] })),
        ("git.discardHunk", json!({ "worktreeId": wt.id, "path": "app.txt", "hunkIndex": 0 })),
        ("worktree.remove", json!({ "worktreeId": wt.id, "force": true })),
        (
            "worktree.cleanupExecute",
            json!({ "worktreeId": wt.id, "mode": "remove_worktree", "acknowledgedHolds": ["dirty_files", "unmerged_branch"] }),
        ),
        ("checkpoint.rollback", json!({ "checkpointId": cp.id })),
    ];

    for (idx, (method, params)) in destructive_calls.into_iter().enumerate() {
        let resp = rpc_call(&mut owner, 100 + idx as u64, method, params).await;
        assert!(
            resp.get("error").is_some(),
            "{method} MUST fail while active thread holds checkout; got: {resp}"
        );
        let msg = resp["error"]["message"].as_str().unwrap_or("");
        assert!(
            msg.contains("Busy Worker") || msg.contains("active"),
            "{method} error should mention busy checkout, got: {msg}"
        );
    }

    // Release & cancel cleanly so no background tasks leak
    let _ = release_tx.send(true);
    let _ = tokio::time::timeout(
        Duration::from_secs(3),
        d.handles.agent.cancel_and_wait(&th.id),
    )
    .await;
    server_task.abort();
}

#[tokio::test]
async fn thread_rename_syncs_store_and_desk_title_and_emits_replayable_events() {
    let d = TestDaemon::new();
    let repo_dir = d._dir.path().join("repo-rename");
    init_git_repo(&repo_dir);
    let repo = d
        .handles
        .git
        .open_workspace(&repo_dir.to_string_lossy(), "rename-demo", "git")
        .await
        .unwrap();
    let wts = d.handles.git.list_worktrees(&repo.id).unwrap();
    let wid = wts[0].id.clone();

    let th = d
        .handles
        .agent
        .create_thread(CreateThreadOptions {
            worktree_id: wid,
            title: "Original Title".into(),
            provider: "api".into(),
            ..Default::default()
        })
        .unwrap();

    let mut owner = d.server.open_virtual_session(true, ClientRole::LocalOwner);
    // Seed a stale desk session title (simulating an earlier desk-side rename).
    let _ = rpc_call(
        &mut owner,
        200,
        "desk.edit",
        json!({ "action": "session.title", "threadId": th.id, "text": "Stale Desk Title" }),
    )
    .await;
    let before_cursor = d.server.store.latest_event_id().unwrap();

    let renamed = rpc_call(
        &mut owner,
        201,
        "thread.rename",
        json!({ "threadId": th.id, "title": "Synced Title" }),
    )
    .await;
    assert_eq!(renamed["result"]["thread"]["title"], "Synced Title");

    // Store & Desk both reflect the renamed title
    assert_eq!(d.server.store.get_thread(&th.id).unwrap().title, "Synced Title");
    let desk_snap = d.handles.desk.snapshot();
    assert_eq!(
        desk_snap
            .sessions
            .get(&th.id)
            .and_then(|s| s.get("title"))
            .and_then(Value::as_str),
        Some("Synced Title")
    );

    // Durable event is replayable via `sync.replay`
    let replay = rpc_call(
        &mut owner,
        202,
        "sync.replay",
        json!({ "lastEventId": before_cursor, "limit": 50 }),
    )
    .await;
    let evs = replay["result"]["events"].as_array().unwrap();
    assert!(
        evs.iter()
            .any(|e| e["method"] == EVENT_THREAD_EVENT && e["payload"]["event"]["kind"] == "status_changed"),
        "expected replayable thread.event status_changed after rename, got: {replay}"
    );
}
