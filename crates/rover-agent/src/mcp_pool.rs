//! Shared MCP Process Pool (inspired by Orca's `shared-mcp-processes`).
//!
//! Multiple parallel Worktree threads and Multi-Agent Racing runs share a single
//! long-lived MCP stdio process whenever `sha256(command, args, sanitized_env)`
//! matches. Enforces:
//! - AppImage & session-private environment variable stripping before spawn
//! - 10-second failed-start circuit breaker (`FAILED_START_COOLDOWN_MS`)
//! - Multiplexed JSON-RPC 2.0 stdio transport with ID remapping & timeout
//! - Idle eviction and explicit restart/evict lifecycle hooks

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex, RwLock};

pub const FAILED_START_COOLDOWN_MS: u64 = 10_000;
const RPC_TIMEOUT_SECS: u64 = 30;
const MAX_STDERR_LINES: usize = 20;

/// Environment variables stripped before spawning any shared MCP server so
/// Electron/AppImage/session-scoped secrets never leak across threads.
const STRIPPED_ENV_EXACT: &[&str] = &[
    "APPIMAGE",
    "APPDIR",
    "ARGV0",
    "OWD",
    "CLAUDECODE",
    "PRISM_ROVER_AUTH_TOKEN",
    "PRISM_ROVER_THREAD_ID",
    "PRISM_ROVER_SESSION_ID",
    "PRISM_ROVER_WORKTREE_ID",
];

const STRIPPED_ENV_PREFIXES: &[&str] = &["PRISM_ROVER_SESSION_", "APPIMAGE_"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerLaunchSpec {
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPoolEntryStatus {
    pub fingerprint: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub state: String, // "running" | "circuit_open" | "stopped"
    pub pid: Option<u32>,
    pub total_requests: u64,
    pub active_requests: u64,
    pub started_at: String,
    pub last_used_at: String,
    pub cooldown_remaining_ms: u64,
    pub last_error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPoolSnapshot {
    pub entries: Vec<McpPoolEntryStatus>,
    pub failed_start_cooldown_ms: u64,
}

/// Filters out AppImage and session-scoped variables from an env map.
pub fn sanitize_mcp_env(extra: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in extra {
        if should_strip_env_key(k) {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    out
}

pub fn should_strip_env_key(key: &str) -> bool {
    if STRIPPED_ENV_EXACT.contains(&key) {
        return true;
    }
    STRIPPED_ENV_PREFIXES
        .iter()
        .any(|prefix| key.starts_with(prefix))
}

/// Deterministic fingerprint: `sha256(command, args, sanitized_env)`.
pub fn mcp_spec_fingerprint(spec: &McpServerLaunchSpec) -> String {
    let mut hasher = Sha256::new();
    hasher.update(spec.command.trim().as_bytes());
    hasher.update(b"\0args\0");
    for arg in &spec.args {
        hasher.update(arg.as_bytes());
        hasher.update(b"\0");
    }
    hasher.update(b"\0env\0");
    for (k, v) in sanitize_mcp_env(&spec.env) {
        hasher.update(k.as_bytes());
        hasher.update(b"=");
        hasher.update(v.as_bytes());
        hasher.update(b"\0");
    }
    if let Some(ref cwd) = spec.cwd {
        if !cwd.trim().is_empty() {
            hasher.update(b"\0cwd\0");
            hasher.update(cwd.trim().as_bytes());
        }
    }
    hex::encode(hasher.finalize())
}

struct PendingMap {
    waiters: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    closed_reason: Option<String>,
}

struct LiveMcpProcess {
    fingerprint: String,
    spec: McpServerLaunchSpec,
    pid: Option<u32>,
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    pending: Arc<Mutex<PendingMap>>,
    stderr_tail: Arc<Mutex<Vec<String>>>,
    next_id: AtomicU64,
    total_requests: AtomicU64,
    active_requests: AtomicU64,
    started_at: DateTime<Utc>,
    last_used: Mutex<(Instant, DateTime<Utc>)>,
}

impl LiveMcpProcess {
    async fn spawn(fingerprint: String, spec: McpServerLaunchSpec) -> Result<Arc<Self>, String> {
        let mut cmd = Command::new(spec.command.trim());
        cmd.args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if let Some(ref cwd) = spec.cwd {
            if !cwd.trim().is_empty() {
                cmd.current_dir(cwd.trim());
            }
        }
        // Build clean inherited environment without AppImage / session-private keys.
        cmd.env_clear();
        for (k, v) in std::env::vars() {
            if !should_strip_env_key(&k) {
                cmd.env(k, v);
            }
        }
        for (k, v) in sanitize_mcp_env(&spec.env) {
            cmd.env(k, v);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn shared MCP '{}': {e}", spec.name))?;
        let pid = child.id();
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("shared MCP '{}' missing stdin", spec.name))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("shared MCP '{}' missing stdout", spec.name))?;
        let stderr = child.stderr.take();

        let pending = Arc::new(Mutex::new(PendingMap {
            waiters: HashMap::new(),
            closed_reason: None,
        }));
        let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));

        if let Some(stderr_io) = stderr {
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr_io).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let mut guard = tail.lock().await;
                    if guard.len() >= MAX_STDERR_LINES {
                        guard.remove(0);
                    }
                    guard.push(line);
                }
            });
        }

        let pending_reader = pending.clone();
        let tail_reader = stderr_tail.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                let Some(id) = val.get("id").and_then(|v| v.as_u64()) else {
                    continue;
                };
                let tx = pending_reader.lock().await.waiters.remove(&id);
                if let Some(tx) = tx {
                    if let Some(err) = val.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("MCP JSON-RPC error");
                        let _ = tx.send(Err(msg.to_string()));
                    } else {
                        let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                    }
                }
            }
            let tail = tail_reader.lock().await.join(" | ");
            let reason = if tail.is_empty() {
                "shared MCP process exited".to_string()
            } else {
                format!("shared MCP process exited: {tail}")
            };
            let mut guard = pending_reader.lock().await;
            guard.closed_reason = Some(reason.clone());
            for (_, tx) in guard.waiters.drain() {
                let _ = tx.send(Err(reason.clone()));
            }
        });

        let now = Utc::now();
        let proc = Arc::new(Self {
            fingerprint,
            spec,
            pid,
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            pending,
            stderr_tail,
            next_id: AtomicU64::new(1),
            total_requests: AtomicU64::new(0),
            active_requests: AtomicU64::new(0),
            started_at: now,
            last_used: Mutex::new((Instant::now(), now)),
        });

        // Perform MCP `initialize` handshake + `notifications/initialized`.
        let init_res = proc
            .rpc_call(
                "initialize",
                json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": { "name": "prism-rover-shared-pool", "version": env!("CARGO_PKG_VERSION") }
                }),
                Duration::from_secs(10),
            )
            .await;
        if let Err(err) = init_res {
            proc.kill().await;
            return Err(format!("MCP initialize failed: {err}"));
        }
        let _ = proc
            .notify("notifications/initialized", json!({}))
            .await;

        Ok(proc)
    }

    async fn is_alive(&self) -> bool {
        if self.pending.lock().await.closed_reason.is_some() {
            return false;
        }
        let mut child = self.child.lock().await;
        matches!(child.try_wait(), Ok(None))
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let mut line = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
        line.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("write MCP notification: {e}"))?;
        stdin
            .flush()
            .await
            .map_err(|e| format!("flush MCP notification: {e}"))?;
        Ok(())
    }

    async fn rpc_call(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().await;
            if let Some(ref reason) = guard.closed_reason {
                return Err(reason.clone());
            }
            guard.waiters.insert(id, tx);
        }
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        self.active_requests.fetch_add(1, Ordering::Relaxed);
        *self.last_used.lock().await = (Instant::now(), Utc::now());

        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let write_result = async {
            let mut line = serde_json::to_string(&frame).map_err(|e| e.to_string())?;
            line.push('\n');
            let mut stdin = self.stdin.lock().await;
            stdin
                .write_all(line.as_bytes())
                .await
                .map_err(|e| format!("write MCP stdin: {e}"))?;
            stdin
                .flush()
                .await
                .map_err(|e| format!("flush MCP stdin: {e}"))?;
            Ok::<(), String>(())
        }
        .await;

        if let Err(e) = write_result {
            self.pending.lock().await.waiters.remove(&id);
            self.active_requests.fetch_sub(1, Ordering::Relaxed);
            return Err(e);
        }

        let res = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(inner)) => inner,
            Ok(Err(_)) => Err("shared MCP process closed response channel".to_string()),
            Err(_) => {
                self.pending.lock().await.waiters.remove(&id);
                Err(format!("shared MCP '{}' RPC '{method}' timed out", self.spec.name))
            }
        };
        self.active_requests.fetch_sub(1, Ordering::Relaxed);
        res
    }

    async fn kill(&self) {
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
        let _ = child.wait().await;
    }

    async fn status(&self) -> McpPoolEntryStatus {
        let (_, last_used_at) = *self.last_used.lock().await;
        let last_err = self
            .pending
            .lock()
            .await
            .closed_reason
            .clone()
            .unwrap_or_default();
        let state = if self.is_alive().await {
            "running"
        } else {
            "stopped"
        };
        McpPoolEntryStatus {
            fingerprint: self.fingerprint.clone(),
            name: self.spec.name.clone(),
            command: self.spec.command.clone(),
            args: self.spec.args.clone(),
            state: state.to_string(),
            pid: self.pid,
            total_requests: self.total_requests.load(Ordering::Relaxed),
            active_requests: self.active_requests.load(Ordering::Relaxed),
            started_at: self.started_at.to_rfc3339(),
            last_used_at: last_used_at.to_rfc3339(),
            cooldown_remaining_ms: 0,
            last_error: if last_err.is_empty() {
                self.stderr_tail
                    .lock()
                    .await
                    .last()
                    .cloned()
                    .unwrap_or_default()
            } else {
                last_err
            },
        }
    }
}

struct CircuitBreakerEntry {
    spec: McpServerLaunchSpec,
    failed_until: Instant,
    last_error: String,
    failed_at: DateTime<Utc>,
}

/// Host-wide shared MCP stdio process pool.
pub struct SharedMcpPool {
    processes: RwLock<HashMap<String, Arc<LiveMcpProcess>>>,
    breakers: Mutex<HashMap<String, CircuitBreakerEntry>>,
    spawn_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    cooldown: Duration,
}

impl Default for SharedMcpPool {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedMcpPool {
    pub fn new() -> Self {
        Self::with_cooldown(Duration::from_millis(FAILED_START_COOLDOWN_MS))
    }

    pub fn with_cooldown(cooldown: Duration) -> Self {
        Self {
            processes: RwLock::new(HashMap::new()),
            breakers: Mutex::new(HashMap::new()),
            spawn_locks: Mutex::new(HashMap::new()),
            cooldown,
        }
    }

    async fn lock_for(&self, fp: &str) -> Arc<Mutex<()>> {
        let mut guard = self.spawn_locks.lock().await;
        guard
            .entry(fp.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    /// Acquires an existing live MCP process for `spec` or spawns one, enforcing
    /// the 10-second failed-start circuit breaker.
    async fn acquire(&self, spec: &McpServerLaunchSpec) -> Result<Arc<LiveMcpProcess>, String> {
        if spec.command.trim().is_empty() {
            return Err("MCP server command is required".into());
        }
        let fp = mcp_spec_fingerprint(spec);
        if let Some(existing) = self.processes.read().await.get(&fp).cloned() {
            if existing.is_alive().await {
                return Ok(existing);
            }
        }

        let per_key_lock = self.lock_for(&fp).await;
        let _spawn_guard = per_key_lock.lock().await;

        // Re-check after acquiring spawn lock.
        if let Some(existing) = self.processes.read().await.get(&fp).cloned() {
            if existing.is_alive().await {
                return Ok(existing);
            }
            self.processes.write().await.remove(&fp);
            existing.kill().await;
        }

        // Check failed-start circuit breaker.
        {
            let mut breakers = self.breakers.lock().await;
            if let Some(entry) = breakers.get(&fp) {
                let now = Instant::now();
                if now < entry.failed_until {
                    let rem_ms = entry.failed_until.saturating_duration_since(now).as_millis();
                    return Err(format!(
                        "shared MCP '{}' circuit breaker open ({rem_ms}ms remaining): {}",
                        spec.name, entry.last_error
                    ));
                }
                breakers.remove(&fp);
            }
        }

        match LiveMcpProcess::spawn(fp.clone(), spec.clone()).await {
            Ok(proc) => {
                self.processes.write().await.insert(fp, proc.clone());
                Ok(proc)
            }
            Err(err) => {
                self.breakers.lock().await.insert(
                    fp,
                    CircuitBreakerEntry {
                        spec: spec.clone(),
                        failed_until: Instant::now() + self.cooldown,
                        last_error: err.clone(),
                        failed_at: Utc::now(),
                    },
                );
                Err(err)
            }
        }
    }

    pub async fn list_tools(&self, spec: &McpServerLaunchSpec) -> Result<Value, String> {
        let proc = self.acquire(spec).await?;
        proc.rpc_call("tools/list", json!({}), Duration::from_secs(RPC_TIMEOUT_SECS))
            .await
    }

    pub async fn call_tool(
        &self,
        spec: &McpServerLaunchSpec,
        tool_name: &str,
        arguments: Value,
    ) -> Result<Value, String> {
        let proc = self.acquire(spec).await?;
        proc.rpc_call(
            "tools/call",
            json!({ "name": tool_name, "arguments": arguments }),
            Duration::from_secs(RPC_TIMEOUT_SECS),
        )
        .await
    }

    pub async fn read_resource(
        &self,
        spec: &McpServerLaunchSpec,
        uri: &str,
    ) -> Result<Value, String> {
        let proc = self.acquire(spec).await?;
        proc.rpc_call(
            "resources/read",
            json!({ "uri": uri }),
            Duration::from_secs(RPC_TIMEOUT_SECS),
        )
        .await
    }

    pub async fn status(&self) -> McpPoolSnapshot {
        let mut entries = Vec::new();
        let procs: Vec<Arc<LiveMcpProcess>> =
            self.processes.read().await.values().cloned().collect();
        for p in procs {
            entries.push(p.status().await);
        }
        let now = Instant::now();
        let breakers = self.breakers.lock().await;
        for (fp, b) in breakers.iter() {
            let rem = b.failed_until.saturating_duration_since(now).as_millis() as u64;
            if rem == 0 {
                continue;
            }
            entries.push(McpPoolEntryStatus {
                fingerprint: fp.clone(),
                name: b.spec.name.clone(),
                command: b.spec.command.clone(),
                args: b.spec.args.clone(),
                state: "circuit_open".to_string(),
                pid: None,
                total_requests: 0,
                active_requests: 0,
                started_at: String::new(),
                last_used_at: b.failed_at.to_rfc3339(),
                cooldown_remaining_ms: rem,
                last_error: b.last_error.clone(),
            });
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.fingerprint.cmp(&b.fingerprint)));
        McpPoolSnapshot {
            entries,
            failed_start_cooldown_ms: self.cooldown.as_millis() as u64,
        }
    }

    /// Stops and removes a pooled MCP process (or clears its circuit breaker).
    pub async fn evict(&self, fingerprint: &str) -> bool {
        let removed_proc = self.processes.write().await.remove(fingerprint);
        let removed_breaker = self.breakers.lock().await.remove(fingerprint).is_some();
        if let Some(p) = removed_proc {
            p.kill().await;
            return true;
        }
        removed_breaker
    }

    /// Restarts an active pooled MCP process by fingerprint (preserving its launch spec).
    pub async fn restart(&self, fingerprint: &str) -> Result<McpPoolEntryStatus, String> {
        let spec = {
            let proc = self.processes.write().await.remove(fingerprint);
            let breaker = self.breakers.lock().await.remove(fingerprint);
            if let Some(p) = proc {
                let spec = p.spec.clone();
                p.kill().await;
                spec
            } else if let Some(b) = breaker {
                b.spec
            } else {
                return Err(format!("pooled MCP server not found: {fingerprint}"));
            }
        };
        let fresh = self.acquire(&spec).await?;
        Ok(fresh.status().await)
    }

    /// Evicts processes that have been idle longer than `max_idle` with zero active calls.
    pub async fn evict_idle(&self, max_idle: Duration) -> usize {
        let now = Instant::now();
        let candidates: Vec<(String, Arc<LiveMcpProcess>)> = self
            .processes
            .read()
            .await
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut evicted = 0usize;
        for (fp, proc) in candidates {
            let (last, _) = *proc.last_used.lock().await;
            let active = proc.active_requests.load(Ordering::Relaxed);
            if active == 0
                && now.saturating_duration_since(last) >= max_idle
                && self.evict(&fp).await
            {
                evicted += 1;
            }
        }
        evicted
    }

    pub async fn shutdown_all(&self) {
        let all: Vec<Arc<LiveMcpProcess>> = {
            let mut g = self.processes.write().await;
            g.drain().map(|(_, v)| v).collect()
        };
        for p in all {
            p.kill().await;
        }
        self.breakers.lock().await.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_strips_appimage_and_session_vars() {
        let mut env_a = BTreeMap::new();
        env_a.insert("APPIMAGE".into(), "/tmp/a.AppImage".into());
        env_a.insert("PRISM_ROVER_SESSION_TOKEN".into(), "secret-1".into());
        env_a.insert("MY_API_MODE".into(), "readonly".into());

        let mut env_b = BTreeMap::new();
        env_b.insert("APPDIR".into(), "/tmp/mount".into());
        env_b.insert("PRISM_ROVER_SESSION_TOKEN".into(), "secret-2".into());
        env_b.insert("MY_API_MODE".into(), "readonly".into());

        let a = McpServerLaunchSpec {
            name: "demo".into(),
            command: "node".into(),
            args: vec!["server.js".into()],
            env: env_a,
            cwd: None,
        };
        let b = McpServerLaunchSpec {
            name: "demo".into(),
            command: "node".into(),
            args: vec!["server.js".into()],
            env: env_b,
            cwd: None,
        };
        assert_eq!(mcp_spec_fingerprint(&a), mcp_spec_fingerprint(&b));
        let cleaned = sanitize_mcp_env(&a.env);
        assert!(!cleaned.contains_key("APPIMAGE"));
        assert!(!cleaned.contains_key("PRISM_ROVER_SESSION_TOKEN"));
        assert_eq!(cleaned.get("MY_API_MODE").map(String::as_str), Some("readonly"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shares_single_process_across_calls_strips_env_and_trips_circuit_breaker() {
        let script = r#"
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  if [ -z "$id" ]; then continue; fi
  if printf '%s\n' "$line" | grep -q '"method":"initialize"'; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{}}}\n' "$id"
  elif printf '%s\n' "$line" | grep -q '"method":"tools/call"'; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"pid":%s,"appimage":"%s"}}\n' "$id" "$$" "${APPIMAGE:-}"
  else
    printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[]}}\n' "$id"
  fi
done
"#;
        let mut env = BTreeMap::new();
        env.insert("APPIMAGE".into(), "/should/not/leak".into());
        let spec = McpServerLaunchSpec {
            name: "echo-mcp".into(),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            env,
            cwd: None,
        };

        let pool = SharedMcpPool::with_cooldown(Duration::from_secs(10));
        let r1 = pool.call_tool(&spec, "ping", json!({})).await.unwrap();
        let r2 = pool.call_tool(&spec, "ping", json!({})).await.unwrap();
        assert_eq!(r1["pid"], r2["pid"], "two callers must reuse the same MCP PID");
        assert_eq!(r1["appimage"], "", "APPIMAGE env var must be stripped");

        let snap = pool.status().await;
        assert_eq!(snap.entries.len(), 1);
        assert_eq!(snap.entries[0].state, "running");
        assert!(snap.entries[0].total_requests >= 3);

        // Failing server trips 10s circuit breaker.
        let bad = McpServerLaunchSpec {
            name: "broken-mcp".into(),
            command: "/bin/false".into(),
            args: vec![],
            env: BTreeMap::new(),
            cwd: None,
        };
        let err1 = pool.list_tools(&bad).await.unwrap_err();
        assert!(!err1.contains("circuit breaker open"));
        let err2 = pool.list_tools(&bad).await.unwrap_err();
        assert!(err2.contains("circuit breaker open"), "second failure must trip circuit breaker: {err2}");

        let fp = mcp_spec_fingerprint(&spec);
        let restarted = pool.restart(&fp).await.unwrap();
        assert_eq!(restarted.state, "running");
        assert_ne!(restarted.pid, r1["pid"].as_u64().map(|v| v as u32));

        pool.shutdown_all().await;
    }
}
