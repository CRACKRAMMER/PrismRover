//! Workspace-isolated, SHA-256 verified extension service process pool
//! supporting Platform 1.4 `rpc1` and MCP (`2025-06-18`) over stdio.

use crate::{PlatformError, PlatformResult, Scope, Service};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);

struct RunningChild {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    seq: u64,
}

impl RunningChild {
    async fn stop(mut self) {
        drop(self.stdin);
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }

    async fn request(&mut self, method: &str, params: Value) -> PlatformResult<Value> {
        self.seq += 1;
        let expected_id = self.seq;
        let mut line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": expected_id,
            "method": method,
            "params": params,
        }))
        .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;

        let mut buf = String::new();
        loop {
            buf.clear();
            let n = self
                .stdout
                .read_line(&mut buf)
                .await
                .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
            if n == 0 {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            }
            let Ok(resp) = serde_json::from_str::<Value>(buf.trim()) else {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            };
            if resp.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            }
            let has_id = resp.get("id").and_then(Value::as_u64).unwrap_or(0);
            if has_id == 0 && resp.get("method").and_then(Value::as_str).is_some() {
                // Skip unsolicited notifications.
                continue;
            }
            if has_id != expected_id {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            }
            if let Some(err) = resp.get("error") {
                let msg = err
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("service error");
                return Err(PlatformError::ServiceError(msg.to_string()));
            }
            if let Some(result) = resp.get("result") {
                return Ok(result.clone());
            }
            return Err(PlatformError::ServiceTransport(
                "service disconnected or invalid response".to_string(),
            ));
        }
    }

    async fn notify(&mut self, method: &str) -> PlatformResult<()> {
        let mut line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": method,
        }))
        .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))
    }
}

struct WorkerSlot {
    running: Option<RunningChild>,
    idle_timer: Option<JoinHandle<()>>,
}

struct PoolState {
    closed: bool,
    workers: HashMap<String, Arc<Mutex<WorkerSlot>>>,
}

pub(crate) struct WorkerPool {
    product_id: String,
    data_dir: PathBuf,
    binary_dir: Option<PathBuf>,
    state: Mutex<PoolState>,
}

impl WorkerPool {
    pub fn new(product_id: String, data_dir: PathBuf, binary_dir: Option<PathBuf>) -> Self {
        Self {
            product_id,
            data_dir,
            binary_dir,
            state: Mutex::new(PoolState {
                closed: false,
                workers: HashMap::new(),
            }),
        }
    }

    pub async fn close(&self) {
        let workers: Vec<Arc<Mutex<WorkerSlot>>> = {
            let mut st = self.state.lock().await;
            st.closed = true;
            st.workers.drain().map(|(_, v)| v).collect()
        };
        for slot in workers {
            let mut guard = slot.lock().await;
            if let Some(timer) = guard.idle_timer.take() {
                timer.abort();
            }
            if let Some(child) = guard.running.take() {
                child.stop().await;
            }
        }
    }

    pub async fn invoke(
        &self,
        scope: &Scope,
        svc: &Service,
        method: &str,
        args: &Map<String, Value>,
        timeout: Duration,
    ) -> PlatformResult<Value> {
        let key_input = format!(
            "{}\0{}\0{}\0{}\0{}",
            svc.id, svc.protocol, svc.sha256, scope.workspace, scope.root
        );
        let key = hex::encode(Sha256::digest(key_input.as_bytes()));

        let slot = {
            let mut st = self.state.lock().await;
            if st.closed {
                return Err(PlatformError::Closed);
            }
            st.workers
                .entry(key.clone())
                .or_insert_with(|| {
                    Arc::new(Mutex::new(WorkerSlot {
                        running: None,
                        idle_timer: None,
                    }))
                })
                .clone()
        };

        let mut guard = slot.lock().await;
        if self.state.lock().await.closed {
            return Err(PlatformError::Closed);
        }
        if let Some(timer) = guard.idle_timer.take() {
            timer.abort();
        }

        let work_dir = self.data_dir.join("services").join(&key);
        let call_fut = async {
            let child = match guard.running.as_mut() {
                Some(c) => c,
                None => {
                    let spawned = self.spawn_verified(svc, scope, &work_dir).await?;
                    guard.running.insert(spawned)
                }
            };
            if svc.protocol == "mcp" {
                child
                    .request(
                        "tools/call",
                        json!({
                            "name": method,
                            "arguments": args,
                        }),
                    )
                    .await
            } else {
                child
                    .request(
                        method,
                        json!({
                            "args": args,
                            "context": scope.context,
                            "thread": scope.thread,
                        }),
                    )
                    .await
            }
        };

        let res = match tokio::time::timeout(timeout, call_fut).await {
            Ok(inner) => inner,
            Err(_) => {
                if let Some(child) = guard.running.take() {
                    child.stop().await;
                }
                return Err(PlatformError::Timeout);
            }
        };

        match &res {
            Err(PlatformError::ServiceTransport(_)) | Err(PlatformError::Invalid(_)) => {
                if let Some(child) = guard.running.take() {
                    child.stop().await;
                }
            }
            _ => {
                let slot_weak = Arc::downgrade(&slot);
                guard.idle_timer = Some(tokio::spawn(async move {
                    tokio::time::sleep(IDLE_TIMEOUT).await;
                    if let Some(strong) = slot_weak.upgrade() {
                        if let Ok(mut g) = strong.try_lock() {
                            if let Some(child) = g.running.take() {
                                child.stop().await;
                            }
                        }
                    }
                }));
            }
        }
        res
    }

    async fn spawn_verified(
        &self,
        svc: &Service,
        scope: &Scope,
        work_dir: &Path,
    ) -> PlatformResult<RunningChild> {
        let bin_dir = match &self.binary_dir {
            Some(dir) => dir.clone(),
            None => std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .ok_or_else(|| {
                    PlatformError::ServiceTransport("service binary unavailable".to_string())
                })?,
        };
        let bin_path = bin_dir.join(&svc.binary);
        let actual_hash = sha256_file(&bin_path)
            .map_err(|_| PlatformError::ServiceTransport("service binary unavailable".to_string()))?;
        if actual_hash != svc.sha256 {
            return Err(PlatformError::ServiceTransport(
                "service integrity check failed".to_string(),
            ));
        }

        std::fs::create_dir_all(work_dir)
            .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(work_dir, std::fs::Permissions::from_mode(0o700));
        }

        let mut cmd = Command::new(&bin_path);
        cmd.current_dir(work_dir)
            .env_clear()
            .env("HOME", work_dir)
            .env("LANG", "C.UTF-8")
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Ok(sysroot) = std::env::var("SYSTEMROOT") {
            cmd.env("SYSTEMROOT", sysroot);
        }

        let mut child = cmd
            .spawn()
            .map_err(|_| PlatformError::ServiceTransport("service failed to start".to_string()))?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| PlatformError::ServiceTransport("service stdin unavailable".into()))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| PlatformError::ServiceTransport("service stdout unavailable".into()))?;

        let mut running = RunningChild {
            child,
            stdin,
            stdout: BufReader::new(stdout),
            seq: 0,
        };

        if svc.protocol == "mcp" {
            let init = running
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {
                            "name": self.product_id,
                            "version": "1.0.0",
                        }
                    }),
                )
                .await;
            let ok = init
                .ok()
                .and_then(|v| {
                    v.get("protocolVersion")
                        .and_then(Value::as_str)
                        .map(|s| s == "2025-06-18")
                })
                .unwrap_or(false);
            if !ok {
                running.stop().await;
                return Err(PlatformError::ServiceTransport(
                    "unsupported MCP protocol".to_string(),
                ));
            }
            if let Err(err) = running.notify("notifications/initialized").await {
                running.stop().await;
                return Err(err);
            }
        } else {
            let init = running
                .request(
                    "initialize",
                    json!({
                        "version": 1,
                        "root": scope.root,
                        "dataDir": work_dir.to_string_lossy(),
                        "workspace": scope.workspace,
                    }),
                )
                .await;
            let ok = init
                .ok()
                .and_then(|v| v.get("version").and_then(Value::as_i64))
                .map(|v| v == 1)
                .unwrap_or(false);
            if !ok {
                running.stop().await;
                return Err(PlatformError::ServiceTransport(
                    "service protocol mismatch".to_string(),
                ));
            }
        }

        Ok(running)
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Features, Host, PlatformError, Product, Profile, Snapshot, Tool};

    #[tokio::test]
    async fn registry_schema_validation_and_bi_harness_isolation() {
        let params: Map<String, Value> = serde_json::from_value(json!({
            "type": "object",
            "required": ["name"],
            "properties": { "name": { "type": "string" } }
        }))
        .unwrap();
        let tool = Tool {
            id: "bi.query".into(),
            permission: "bi.data.read".into(),
            agent: true,
            service: "bi.engine".into(),
            method: "query".into(),
            risk: "read".into(),
            write: false,
            parameters: params,
            ..Default::default()
        };
        let analyst = Profile {
            id: "bi.analyst".into(),
            name: "BI Analyst".into(),
            read_only: true,
            tools: vec![tool.id.clone()],
            contexts: vec!["bi.selection".into()],
            ..Default::default()
        };

        // BI Harness product manifest: codingAgents=false, git=false, worktree=false, terminal=false,
        // while inheriting all Platform 1.4 + v2 orchestrator/telemetry/context capabilities!
        let bi_product = Product {
            product_id: "bi-harness".into(),
            name: "BI Harness".into(),
            default_role: "bi.analyst".into(),
            features: Features {
                coding_agents: false,
                git: false,
                worktree: false,
                remote_access: false,
                automation: true,
                terminal: false,
            },
            agents: vec![analyst.clone()],
            contexts: vec!["bi.selection".into()],
            ..Default::default()
        };

        assert!(!bi_product.allows("git.status"));
        assert!(!bi_product.allows("pty.create"));
        assert!(!bi_product.allows("worktree.create"));
        assert!(bi_product.allows("worktree.list"));
        assert!(!bi_product.allows("racing.start"));
        assert!(!bi_product.allows("engine.setRemote"));
        assert!(!bi_product.allows("agent.saveProvider"));
        // BI Harness inherits v2 context, telemetry, tasks, needs-you, and automation!
        assert!(bi_product.allows("context.compact"));
        assert!(bi_product.allows("telemetry.usage"));
        assert!(bi_product.allows("needsYou.list"));
        assert!(bi_product.allows("task.list"));
        assert!(bi_product.allows("automation.run"));

        // Frozen Snapshot boundary enforcement
        let snap = Snapshot {
            workspace_id: "w".into(),
            thread_id: "t".into(),
            values: HashMap::from([("bi.selection".into(), json!({"table": "revenue"}))]),
        };
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "t", "bi.analyst")
            .is_ok());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "wrong", "t", "bi.analyst")
            .is_err());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "wrong", "bi.analyst")
            .is_err());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "t", "other.role")
            .is_err());

        // Embedded PrismRover product loads cleanly and allows coding features.
        let pr = Product::embedded_prism_rover();
        assert_eq!(pr.product_id, "prism-rover");
        assert!(pr.allows("git.status"));
        assert!(pr.allows("worktree.create"));
        assert!(pr.allows("racing.start"));
        assert!(pr.allows("pty.create"));

        // Registry + post-approval re-validation
        let dir = tempfile::tempdir().unwrap();
        let host = Host::new(Product::default(), dir.path().to_path_buf()).unwrap();
        host.registry.register(tool.clone()).unwrap();
        assert!(host.registry.register(tool.clone()).is_err());
        assert_eq!(host.registry.list_for_profile(&analyst).len(), 1);

        let cached = host.registry.lookup(&tool.id).unwrap();
        let scope = Scope {
            workspace: "w".into(),
            thread: "t".into(),
            root: dir.path().to_string_lossy().into_owned(),
            context: None,
        };

        // Invalid argument type fails before authorization.
        let bad_args: Map<String, Value> =
            serde_json::from_value(json!({"name": 42})).unwrap();
        let err = host
            .execute(&scope, &cached, &bad_args, |_| async {
                Err(PlatformError::Unauthorized("should not run".into()))
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Invalid(_)));

        // Valid arguments reach authorization and return denied error.
        let ok_args: Map<String, Value> =
            serde_json::from_value(json!({"name": "q1"})).unwrap();
        let err = host
            .execute(&scope, &cached, &ok_args, |_| async {
                Err(PlatformError::Unauthorized("denied".into()))
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Unauthorized(_)));

        // Disabling tool mid-approval causes ToolUnavailable.
        let reg_ref = &host.registry;
        let err = host
            .execute(&scope, &cached, &ok_args, |_| async {
                reg_ref.enable(&tool.id, false);
                Ok(())
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::ToolUnavailable));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn verified_service_pool_isolation_crash_recovery_timeout_and_mcp() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fixture = bin_dir.join("fixture_svc");
        let script = r#"#!/usr/bin/env python3
import json, os, sys, time
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    m = req.get("method", "")
    if m == "crash":
        sys.exit(3)
    if m == "wait":
        time.sleep(10)
    if m == "notifications/initialized":
        continue
    resp = {"jsonrpc": "2.0", "id": req.get("id"), "result": {"version": 1, "protocolVersion": "2025-06-18", "pid": os.getpid(), "method": m}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#;
        std::fs::write(&fixture, script).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        let hash = sha256_file(&fixture).unwrap();

        let svc = Service {
            id: "demo.engine".into(),
            binary: "fixture_svc".into(),
            sha256: hash.clone(),
            protocol: "rpc1".into(),
        };
        let product = Product {
            product_id: "prism-rover".into(),
            services: vec![svc.clone()],
            ..Default::default()
        };
        let host = Host::new_with_binary_dir(
            product,
            dir.path().join("data"),
            Some(bin_dir.clone()),
        )
        .unwrap();

        let scope1 = Scope {
            workspace: "w1".into(),
            root: dir.path().to_string_lossy().into_owned(),
            thread: "t1".into(),
            context: None,
        };
        let scope2 = Scope {
            workspace: "w2".into(),
            root: dir.path().to_string_lossy().into_owned(),
            thread: "t2".into(),
            context: None,
        };
        let empty = Map::new();

        let r1 = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        let pid1 = r1["pid"].as_i64().unwrap();
        let r1_again = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(r1_again["pid"].as_i64().unwrap(), pid1);

        // Separate workspace gets isolated worker PID.
        let r2 = host
            .invoke_service(&scope2, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_ne!(r2["pid"].as_i64().unwrap(), pid1);

        // Crash recovers with a fresh PID on next call.
        assert!(host
            .invoke_service(&scope1, &svc, "crash", &empty, Duration::from_secs(5))
            .await
            .is_err());
        let r1_recovered = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_ne!(r1_recovered["pid"].as_i64().unwrap(), pid1);

        // Timeout terminates hung call cleanly.
        let err = host
            .invoke_service(&scope1, &svc, "wait", &empty, Duration::from_millis(80))
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Timeout));

        // MCP protocol handshake + tools/call succeeds.
        let mcp_svc = Service {
            protocol: "mcp".into(),
            ..svc.clone()
        };
        let mcp_res = host
            .invoke_service(&scope1, &mcp_svc, "action", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(mcp_res["method"], "tools/call");

        // Bad SHA-256 hash is rejected before exec.
        let bad_svc = Service {
            sha256: "0".repeat(64),
            ..svc.clone()
        };
        assert!(host
            .invoke_service(&scope2, &bad_svc, "ping", &empty, Duration::from_secs(5))
            .await
            .is_err());

        host.close().await;
        assert!(matches!(
            host.invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
                .await
                .unwrap_err(),
            PlatformError::Closed
        ));
    }
}
