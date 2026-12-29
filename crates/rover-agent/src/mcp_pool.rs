//! Shared MCP Process Pool (inspired by Orca's `shared-mcp-processes`).
//!
//! Multiple parallel Worktree threads and Multi-Agent Racing runs share a single
//! long-lived MCP stdio process when the registered server, scope, command, args, cwd and explicit environment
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
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use rover_git::shell::ProcessTree;
use tokio::sync::{oneshot, Mutex, RwLock};

pub const FAILED_START_COOLDOWN_MS: u64 = 10_000;
const RPC_TIMEOUT_SECS: u64 = 30;
pub(crate) const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_PENDING: usize = 128;
const INHERITED: &[&str] = &[
    "PATH", "HOME", "USER", "USERPROFILE", "LOGNAME", "TEMP", "TMP", "TMPDIR", "LANG",
    "LC_ALL", "LC_CTYPE", "TZ", "SystemRoot", "WINDIR", "PATHEXT", "COMSPEC", "APPDATA",
    "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
];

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

const STRIPPED_ENV_PREFIXES: &[&str] = &["PRISM_ROVER_", "APPIMAGE_"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerLaunchSpec {
    // Internal registration identity, not an inherited environment variable.
    #[serde(skip)]
    pub(crate) registration: String,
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
    let key = key.to_ascii_uppercase();
    if key.is_empty() || key.contains(['=', '\0']) || STRIPPED_ENV_EXACT.contains(&key.as_str()) {
        return true;
    }
    STRIPPED_ENV_PREFIXES
        .iter()
        .any(|prefix| key.starts_with(prefix))
}

/// Deterministic fingerprint: `the registered server, scope, command, args, cwd and explicit environment.
pub fn mcp_spec_fingerprint(spec: &McpServerLaunchSpec) -> String {
    // Length-delimited JSON avoids collisions across command/argv/env boundaries.
    let canonical = json!([spec.registration, spec.name, spec.command.trim(), spec.args,
        sanitize_mcp_env(&spec.env), spec.cwd.as_deref().unwrap_or_default().trim()]);
    hex::encode(Sha256::digest(canonical.to_string()))
}

fn display_command(spec: &McpServerLaunchSpec) -> String {
    std::path::Path::new(spec.command.trim()).file_name()
        .and_then(|f| f.to_str()).unwrap_or("MCP").to_string()
}

struct PendingMap {
    waiters: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    closed_reason: Option<String>,
}

impl PendingMap {
    fn close(&mut self, message: &str) {
        self.closed_reason = Some(message.into());
        for (_, tx) in self.waiters.drain() {
            let _ = tx.send(Err(message.into()));
        }
    }
}

struct InFlight<'a> {
    process: &'a LiveMcpProcess,
    id: u64,
    writing: bool,
}

impl Drop for InFlight<'_> {
    fn drop(&mut self) {
        let mut pending = self.process.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.waiters.remove(&self.id);
        if self.writing {
            // Cancellation might interrupt write_all in the middle of a frame.
            // No subsequent RPC may reuse that byte stream.
            pending.close("interrupted MCP frame");
        }
        self.process.active_requests.fetch_sub(1, Ordering::AcqRel);
    }
}

struct LiveMcpProcess {
    fingerprint: String,
    spec: McpServerLaunchSpec,
    pid: Option<u32>,
    stdin: Mutex<ChildStdin>,
    child: Mutex<ProcessTree>,
    pending: Arc<StdMutex<PendingMap>>,
    reader: tokio::task::AbortHandle,
    next_id: AtomicU64,
    total_requests: AtomicU64,
    active_requests: AtomicU64,
    started_at: DateTime<Utc>,
    last_used: Mutex<(Instant, DateTime<Utc>)>,
}

impl Drop for LiveMcpProcess {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl LiveMcpProcess {
    async fn spawn(fingerprint: String, spec: McpServerLaunchSpec) -> Result<Arc<Self>, String> {
        rover_platform::adapter_guard::check_command(&spec.command, &spec.args)?;
        let mut cmd = Command::new(spec.command.trim());
        cmd.args(&spec.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            // Never relay arbitrary server stderr to clients or logs.
            .stderr(Stdio::null());
        if let Some(cwd) = spec.cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            cmd.current_dir(cwd);
        }
        cmd.env_clear();
        for &key in INHERITED {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        cmd.envs(sanitize_mcp_env(&spec.env));

        let mut child = ProcessTree::spawn(cmd).map_err(|e| format!("MCP launch failed: {}", e.kind()))?;
        let handle = child.child_mut().map_err(|_| "MCP child unavailable")?;
        let pid = handle.id();
        let stdin = handle.stdin().take().ok_or("MCP stdin unavailable")?;
        let stdout = handle.stdout().take().ok_or("MCP stdout unavailable")?;
        let pending = Arc::new(StdMutex::new(PendingMap {
            waiters: HashMap::new(),
            closed_reason: None,
        }));
        let pending_reader = pending.clone();
        let reader = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout);
            let mut line = Vec::new();
            let reason = loop {
                line.clear();
                let n = (&mut lines).take((MAX_FRAME_BYTES + 1) as u64)
                    .read_until(b'\n', &mut line).await;
                match n {
                    Ok(0) | Err(_) => break "shared MCP process exited",
                    Ok(len) if len > MAX_FRAME_BYTES => break "MCP response too large",
                    _ if !line.ends_with(b"\n") => break "truncated MCP response",
                    _ => {}
                }
                if line.iter().all(u8::is_ascii_whitespace) { continue; }
                let Ok(mut val) = serde_json::from_slice::<Value>(&line) else {
                    break "malformed MCP response";
                };
                if val.get("method").is_some() { continue; }
                let Some(id) = val["id"].as_u64() else { continue; };
                let tx = pending_reader.lock().unwrap_or_else(|e| e.into_inner()).waiters.remove(&id);
                if let Some(tx) = tx {
                    let result = if val["jsonrpc"] != "2.0" {
                        Err("invalid MCP protocol version".into())
                    } else if let Some(err) = val.get("error").filter(|v| !v.is_null()) {
                        Err(format!("MCP error {}", err["code"].as_i64().unwrap_or(-32603)))
                    } else if val.get("result").is_none() {
                        Err("missing MCP result".into())
                    } else {
                        Ok(val["result"].take())
                    };
                    let _ = tx.send(result);
                }
            };
            pending_reader.lock().unwrap_or_else(|e| e.into_inner()).close(reason);
        }).abort_handle();

        let now = Utc::now();
        let proc = Arc::new(Self {
            fingerprint,
            spec,
            pid,
            stdin: Mutex::new(stdin),
            child: Mutex::new(child),
            pending,
            reader,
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
        let init = init_res.map_err(|err| format!("MCP initialize failed: {err}"))?;
        if init["protocolVersion"].as_str().is_none_or(str::is_empty) || !init["capabilities"].is_object() {
            return Err("invalid MCP initialize response".into());
        }
        tokio::time::timeout(Duration::from_secs(5), proc.notify("notifications/initialized", json!({})))
            .await.map_err(|_| "MCP handshake timed out")??;
        Ok(proc)
    }

    async fn is_alive(&self) -> bool {
        if self.pending.lock().unwrap_or_else(|e| e.into_inner()).closed_reason.is_some() {
            return false;
        }
        self.child.lock().await.child_mut().is_ok_and(|child| matches!(child.try_wait(), Ok(None)))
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
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(reason) = &pending.closed_reason { return Err(reason.clone()); }
            if pending.waiters.len() >= MAX_PENDING { return Err("MCP server busy".into()); }
            pending.waiters.insert(id, tx);
            self.active_requests.fetch_add(1, Ordering::AcqRel);
        }
        let mut request = InFlight { process: self, id, writing: false };
        self.total_requests.fetch_add(1, Ordering::Relaxed);
        *self.last_used.lock().await = (Instant::now(), Utc::now());

        let frame = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
        let mut line = serde_json::to_vec(&frame).map_err(|_| "invalid MCP request")?;
        line.push(b'\n');
        if line.len() > MAX_FRAME_BYTES { return Err("MCP request too large".into()); }
        // Bound both waiting for the writer and waiting for a response.
        tokio::time::timeout(timeout, async {
            {
                let mut stdin = self.stdin.lock().await;
                if self.pending.lock().unwrap_or_else(|e| e.into_inner()).closed_reason.is_some() {
                    return Err("MCP channel closed".into());
                }
                request.writing = true;
                stdin.write_all(&line).await.map_err(|_| "MCP channel write failed")?;
                stdin.flush().await.map_err(|_| "MCP channel flush failed")?;
                request.writing = false;
            }
            rx.await.map_err(|_| "MCP response channel closed")?
        }).await.map_err(|_| format!("MCP RPC {method} timed out"))?
    }

    async fn kill(&self) {
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).close("MCP process stopped");
        self.reader.abort();
        self.child.lock().await.kill_and_wait().await;
    }

    async fn status(&self) -> McpPoolEntryStatus {
        let (_, last_used_at) = *self.last_used.lock().await;
        let last_error = self.pending.lock().unwrap_or_else(|e| e.into_inner())
            .closed_reason.clone().unwrap_or_default();
        let state = if self.is_alive().await {
            "running"
        } else {
            "stopped"
        };
        McpPoolEntryStatus {
            fingerprint: self.fingerprint.clone(),
            name: self.spec.name.clone(),
            command: display_command(&self.spec),
            args: Vec::new(),
            state: state.to_string(),
            pid: self.pid,
            total_requests: self.total_requests.load(Ordering::Relaxed),
            active_requests: self.active_requests.load(Ordering::Relaxed),
            started_at: self.started_at.to_rfc3339(),
            last_used_at: last_used_at.to_rfc3339(),
            cooldown_remaining_ms: 0,
            last_error,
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
    spawn_locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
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
        guard.retain(|_, v| v.strong_count() > 0);
        if let Some(lock) = guard.get(fp).and_then(Weak::upgrade) { return lock; }
        let lock = Arc::new(Mutex::new(()));
        guard.insert(fp.to_string(), Arc::downgrade(&lock));
        lock
    }

    /// Acquires an existing live MCP process for `spec` or spawns one, enforcing
    /// the 10-second failed-start circuit breaker.
    async fn acquire(&self, spec: &McpServerLaunchSpec) -> Result<Arc<LiveMcpProcess>, String> {
        if spec.command.trim().is_empty() {
            return Err("MCP server command is required".into());
        }
        let fp = mcp_spec_fingerprint(spec);
        let existing = self.processes.read().await.get(&fp).cloned();
        if let Some(existing) = existing {
            if existing.is_alive().await {
                return Ok(existing);
            }
        }

        let per_key_lock = self.lock_for(&fp).await;
        let _spawn_guard = per_key_lock.lock().await;

        // Re-check after acquiring spawn lock.
        let existing = self.processes.read().await.get(&fp).cloned();
        if let Some(existing) = existing {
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
                command: display_command(&b.spec),
                args: Vec::new(),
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
        let lock = self.lock_for(fingerprint).await;
        let _guard = lock.lock().await;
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
            let lock = self.lock_for(&fp).await;
            let _guard = lock.lock().await;
            let (last, _) = *proc.last_used.lock().await;
            if now.saturating_duration_since(last) < max_idle { continue; }
            {
                let mut processes = self.processes.write().await;
                // Only the snapshot and the pool may own this process.
                if Arc::strong_count(&proc) != 2
                    || !processes.get(&fp).is_some_and(|p| Arc::ptr_eq(p, &proc))
                    || proc.active_requests.load(Ordering::Acquire) != 0 { continue; }
                processes.remove(&fp);
            }
            proc.kill().await;
            evicted += 1;
        }
        self.breakers.lock().await.retain(|_, b| b.failed_until > now);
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
            registration: String::new(),
            name: "demo".into(),
            command: "node".into(),
            args: vec!["server.js".into()],
            env: env_a,
            cwd: None,
        };
        let b = McpServerLaunchSpec {
            registration: String::new(),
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
    async fn pending_calls_are_cancel_safe_and_a_dead_channel_can_be_replaced() {
        let spec = McpServerLaunchSpec {
            registration: "repo-a:v1".into(),
            name: "test".into(),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), r#"
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  if [ -z "$id" ]; then continue; fi
  case "$line" in
    *'"method":"hang"'*) continue ;;
    *'"method":"exit"'*) exit 1 ;;
    *'"method":"fail"'*) printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"test-sensitive-argument"}}\n' "$id" ;;
    *) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{}}}\n' "$id" ;;
  esac
done
"#.into()],
            env: BTreeMap::new(),
            cwd: None,
        };
        let pool = SharedMcpPool::new();
        let proc = pool.acquire(&spec).await.unwrap();
        let fast = Duration::from_millis(50);
        let normal = Duration::from_secs(3);
        let call = |method: &'static str, timeout| proc.rpc_call(method, json!({}), timeout);
        let timeout = call("hang", fast).await.unwrap_err();
        assert!(timeout.contains("timed out"));
        assert!(tokio::time::timeout(fast, call("hang", normal)).await.is_err());
        assert!(proc.pending.lock().unwrap().waiters.is_empty());
        assert_eq!(proc.status().await.active_requests, 0);
        assert_eq!(pool.evict_idle(Duration::ZERO).await, 0, "borrowed process");
        let err = call("fail", normal).await.unwrap_err();
        assert_eq!(err, "MCP error -32000");
        assert!(!serde_json::to_string(&pool.status().await).unwrap().contains("test-sensitive"));
        assert!(call("exit", normal).await.is_err());
        let replacement = tokio::time::timeout(normal, pool.acquire(&spec))
            .await.expect("replacement must not wait on its own read lock").unwrap();
        assert_ne!(proc.pid, replacement.pid);
        assert!(!proc.is_alive().await);
        assert!(replacement.is_alive().await);
        let mut other = spec.clone();
        other.registration = "repo-b:v1".into();
        assert_ne!(mcp_spec_fingerprint(&other), mcp_spec_fingerprint(&spec));
        drop(replacement);
        assert_eq!(pool.evict_idle(Duration::ZERO).await, 1);
        assert!(pool.status().await.entries.is_empty());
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
            registration: String::new(),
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
            registration: String::new(),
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
