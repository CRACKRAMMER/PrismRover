//! Dual-generation `rover-engine` bridge (`core.register` / `core.reply` /
//! `core.retire`, `automation.run`, 15-minute thread automation grant, and
//! browser Design Mode / Console / Visual Snapshot operations).

use crate::access::ClientConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Mutex};

const AUTOMATION_GRANT_LIFETIME: Duration = Duration::from_secs(15 * 60);

/// Async approval hook bridging `browser_use` write ops & on-demand `computer_use`
/// directly into PrismRover's unified thread permission dock (`BottomInteractionDock`).
/// Args: `(thread_id, action_kind, title, command, description) -> (allowed, reason)`.
pub type AutomationApprovalHook = Arc<
    dyn Fn(String, String, String, String, String) -> Pin<Box<dyn Future<Output = (bool, String)> + Send>>
        + Send
        + Sync,
>;

pub fn is_browser_read_only_op(op: &str) -> bool {
    matches!(
        op,
        "inspect" | "assert" | "console_logs" | "visual_snapshot" | "list_tabs"
    )
}

pub fn is_loopback_browser_url(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    let without_scheme = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .unwrap_or(&lower);
    let host = without_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    let host_no_port = if host.starts_with('[') {
        host.split(']').next().unwrap_or(host).trim_start_matches('[')
    } else {
        host.split(':').next().unwrap_or(host)
    };
    matches!(host_no_port, "localhost" | "127.0.0.1" | "::1" | "0.0.0.0")
        || host_no_port.ends_with(".localhost")
}

#[derive(Clone, Default)]
struct Generation {
    conn: Option<Arc<ClientConn>>,
    build: u64,
}

#[derive(Debug, Clone, Serialize)]
struct PendingApprovalView {
    id: u64,
    action: Value,
}

struct PendingApproval {
    id: u64,
    action: Value,
    decision_tx: oneshot::Sender<bool>,
}

#[derive(Debug, Deserialize)]
pub struct CoreReplyPayload {
    pub id: u64,
    #[serde(default)]
    pub result: Map<String, Value>,
    #[serde(default)]
    pub error: String,
}

#[derive(Default)]
struct BridgeState {
    current: Generation,
    backup: Generation,
    next: Generation,
    owner: Option<Arc<ClientConn>>,
    agent_owned: bool,
    kind: String,
    mode: String,
    isolated_session: bool,
    allow_session_clicks: bool,
    thread: String,
    paused: bool,
    sensitive: bool,
    expires: Option<Instant>,
    updates: u64,
    pending: Option<PendingApproval>,
    seq: u64,
    grant: u64,
    requests: u64,
    reply_tx: Option<oneshot::Sender<CoreReplyPayload>>,
    fault: String,
}

impl BridgeState {
    fn promote(&mut self) {
        if self.next.conn.is_none() || self.owner.is_some() || self.reply_tx.is_some() {
            return;
        }
        if let Some(ref b) = self.backup.conn {
            let _ = b.send_raw(json!({"method": "core.retire"}).to_string());
        }
        self.backup = std::mem::take(&mut self.current);
        self.current = std::mem::take(&mut self.next);
        self.fault.clear();
    }

    fn reject_pending(&mut self) {
        if let Some(p) = self.pending.take() {
            let _ = p.decision_tx.send(false);
        }
    }

    fn revoke(&mut self) {
        self.grant += 1;
        self.thread.clear();
        self.expires = None;
        self.reject_pending();
    }

    fn expire_grant(&mut self) {
        if let Some(exp) = self.expires {
            if Instant::now() >= exp {
                self.revoke();
            }
        }
    }

    fn has_active_session(&self) -> bool {
        self.owner.is_some() || self.agent_owned
    }

    fn clear_session(&mut self) {
        self.reject_pending();
        self.owner = None;
        self.agent_owned = false;
        self.kind.clear();
        self.mode.clear();
        self.isolated_session = false;
        self.allow_session_clicks = false;
        self.thread.clear();
        self.paused = false;
        self.sensitive = false;
        self.expires = None;
        self.promote();
    }
}

#[derive(Default)]
pub struct EngineBridge {
    serial: Mutex<()>,
    state: Mutex<BridgeState>,
    computer_use_enabled: AtomicBool,
    approval_hook: RwLock<Option<AutomationApprovalHook>>,
}

impl EngineBridge {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn set_computer_use_enabled(&self, enabled: bool) {
        self.computer_use_enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn computer_use_enabled(&self) -> bool {
        self.computer_use_enabled.load(Ordering::Relaxed)
    }

    pub fn set_approval_hook(&self, hook: AutomationApprovalHook) {
        *self.approval_hook.write().expect("approval_hook lock") = Some(hook);
    }

    pub async fn busy(&self) -> bool {
        let st = self.state.lock().await;
        st.has_active_session() || st.reply_tx.is_some()
    }

    pub async fn status(&self) -> Value {
        let st = self.state.lock().await;
        json!({
            "build": st.current.build,
            "standby": st.backup.build,
            "waiting": st.next.build,
            "error": st.fault,
            "active": st.kind,
            "paused": st.paused,
        })
    }

    /// Registers a newly connected `rover-engine` generation (local connections only).
    pub async fn register_generation(
        self: &Arc<Self>,
        conn: Arc<ClientConn>,
        build: u64,
    ) -> Result<bool, String> {
        if !conn.local {
            return Err("local desktop only".into());
        }
        {
            let mut st = self.state.lock().await;
            let same_conn = |g: &Generation| {
                g.conn
                    .as_ref()
                    .map(|c| c.id == conn.id)
                    .unwrap_or(false)
            };
            if build <= st.current.build
                || build <= st.next.build
                || same_conn(&st.current)
                || same_conn(&st.backup)
                || same_conn(&st.next)
            {
                return Ok(false);
            }
            if let Some(ref prev_next) = st.next.conn {
                let _ = prev_next.send_raw(json!({"method": "core.retire"}).to_string());
            }
            st.next = Generation {
                conn: Some(conn.clone()),
                build,
            };
            st.promote();
        }

        let this = self.clone();
        let conn_id = conn.id.clone();
        let mut closed = conn.closed_signal();
        tokio::spawn(async move {
            while !*closed.borrow() {
                if closed.changed().await.is_err() {
                    break;
                }
            }
            let mut st = this.state.lock().await;
            if st.current.conn.as_ref().map(|c| c.id == conn_id).unwrap_or(false) {
                st.current = std::mem::take(&mut st.backup);
                st.fault = "Engine disconnected".to_string();
                st.clear_session();
            } else if st.next.conn.as_ref().map(|c| c.id == conn_id).unwrap_or(false) {
                st.next = Generation::default();
            } else if st.backup.conn.as_ref().map(|c| c.id == conn_id).unwrap_or(false) {
                st.backup = Generation::default();
            }
        });
        Ok(true)
    }

    pub async fn is_current_engine(&self, conn: &Arc<ClientConn>) -> bool {
        let st = self.state.lock().await;
        st.current
            .conn
            .as_ref()
            .map(|c| c.id == conn.id)
            .unwrap_or(false)
    }

    pub async fn owner_conn(&self) -> Option<Arc<ClientConn>> {
        self.state.lock().await.owner.clone()
    }

    pub async fn handle_reply(
        &self,
        conn: &Arc<ClientConn>,
        payload: CoreReplyPayload,
    ) -> bool {
        let mut st = self.state.lock().await;
        let is_cur = st
            .current
            .conn
            .as_ref()
            .map(|c| c.id == conn.id)
            .unwrap_or(false);
        if !is_cur || st.reply_tx.is_none() {
            return false;
        }
        if payload.id == st.seq {
            if let Some(tx) = st.reply_tx.take() {
                let _ = tx.send(payload);
            }
        }
        true
    }

    async fn invoke_locked(&self, action: Value) -> Result<Map<String, Value>, String> {
        let (conn, seq, rx) = {
            let mut st = self.state.lock().await;
            let Some(c) = st.current.conn.clone() else {
                return Err("Rust engine offline".into());
            };
            st.seq += 1;
            let seq = st.seq;
            let frame = json!({
                "method": "core.request",
                "params": { "id": seq, "action": action },
            })
            .to_string();
            if !c.send_raw(frame) {
                return Err("engine busy".into());
            }
            let (tx, rx) = oneshot::channel();
            st.reply_tx = Some(tx);
            (c, seq, rx)
        };

        let mut closed = conn.closed_signal();
        let outcome = tokio::select! {
            res = rx => match res {
                Ok(p) if !p.error.is_empty() => Err(p.error),
                Ok(p) => Ok(p.result),
                Err(_) => Err("engine disconnected".into()),
            },
            _ = async {
                while !*closed.borrow() {
                    if closed.changed().await.is_err() { break; }
                }
            } => Err("engine disconnected".into()),
            _ = tokio::time::sleep(Duration::from_secs(25)) => {
                conn.close();
                Err(format!("engine timed out (seq {seq})"))
            }
        };

        let mut st = self.state.lock().await;
        st.reply_tx = None;
        st.promote();
        outcome
    }

    /// Executes an `automation.run` operation.
    /// - Local desktop owns full access (Browser Use v2, Isolated Virtual Display, and host Background A11y).
    /// - Remote paired `control` clients (e.g. Android / remote workstation) may drive headless Browser Use v2
    ///   and Isolated Virtual Display sessions, but cannot enumerate or control host desktop windows.
    pub async fn run_automation(
        &self,
        conn: Arc<ClientConn>,
        action: Value,
    ) -> Result<Value, String> {
        if !conn.local && !conn.can_control() {
            return Err("control permission required".into());
        }
        let op = action
            .get("op")
            .and_then(Value::as_str)
            .ok_or_else(|| "invalid operation".to_string())?
            .to_string();

        if !conn.local {
            if matches!(op.as_str(), "windows" | "login") {
                return Err("host desktop enumeration is local desktop only".into());
            }
            if op == "start" && action.get("kind").and_then(Value::as_str) == Some("computer") {
                let dmode = action
                    .get("desktopMode")
                    .or_else(|| action.get("mode"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let has_cmd = action
                    .get("command")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                if dmode != "isolated" && dmode != "virtual" && !has_cmd {
                    return Err("remote clients may only launch isolated virtual display apps".into());
                }
            }
        }

        let _serial = self.serial.lock().await;
        {
            let mut st = self.state.lock().await;
            if let Some(ref owner) = st.owner {
                if owner.id != conn.id {
                    return Err("another client owns this session".into());
                }
            }
            st.expire_grant();

            match op.as_str() {
                "windows" | "capabilities" | "login" => {
                    drop(st);
                    let out = self.invoke_locked(action).await?;
                    return Ok(Value::Object(out));
                }
                "status" => {
                    let remaining = st
                        .expires
                        .map(|e| e.saturating_duration_since(Instant::now()).as_secs())
                        .unwrap_or(0);
                    let pending_view = st.pending.as_ref().map(|p| PendingApprovalView {
                        id: p.id,
                        action: p.action.clone(),
                    });
                    return Ok(json!({
                        "active": st.has_active_session(),
                        "pending": pending_view,
                        "paused": st.paused,
                        "sensitive": st.sensitive,
                        "revision": st.updates,
                        "authorized": st.has_active_session() && (!st.thread.is_empty() || st.allow_session_clicks),
                        "remainingSec": remaining,
                        "kind": st.kind,
                        "mode": st.mode,
                        "isolated": st.isolated_session,
                        "allowSessionClicks": st.allow_session_clicks,
                        "allowAgentControl": st.allow_session_clicks,
                        "computerUseEnabled": self.computer_use_enabled(),
                    }));
                }
                "set_agent_control" => {
                    if !st.has_active_session() {
                        return Err("no active session".into());
                    }
                    let enabled = action
                        .get("enabled")
                        .or_else(|| action.get("allowSessionClicks"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    st.allow_session_clicks = enabled;
                    if enabled {
                        if let Some(tid) = action.get("threadId").and_then(Value::as_str) {
                            if !tid.trim().is_empty() {
                                st.thread = tid.trim().to_string();
                            }
                        }
                        st.expires = None;
                    }
                    st.updates += 1;
                    return Ok(json!({
                        "active": true,
                        "kind": st.kind,
                        "allowSessionClicks": st.allow_session_clicks,
                        "allowAgentControl": st.allow_session_clicks,
                        "revision": st.updates,
                    }));
                }
                "start" => {
                    let kind = action
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    if st.has_active_session() {
                        // Allow the same UI client to cleanly navigate an already-running browser tab,
                        // or replace an agent-owned session without throwing an error.
                        if st.kind == "browser" && kind == "browser" {
                            if st.owner.is_none() {
                                st.owner = Some(conn.clone());
                            }
                            if let Some(url) = action.get("url").and_then(Value::as_str) {
                                let nav = json!({ "op": "navigate", "url": url });
                                drop(st);
                                let out = self.invoke_locked(nav).await?;
                                let mut st = self.state.lock().await;
                                st.sensitive = out.get("sensitive").and_then(Value::as_bool) == Some(true);
                                if st.sensitive {
                                    st.paused = true;
                                    st.reject_pending();
                                }
                                st.updates += 1;
                                return Ok(Value::Object(out));
                            }
                        }
                        return Err("stop current session first".into());
                    }
                    let mode = action
                        .get("desktopMode")
                        .or_else(|| action.get("mode"))
                        .and_then(Value::as_str)
                        .unwrap_or(if kind == "browser" { "dev" } else { "background" })
                        .to_string();
                    let isolated = (kind == "browser" && mode == "dev")
                        || (kind == "computer"
                            && (mode == "isolated"
                                || mode == "virtual"
                                || action
                                    .get("command")
                                    .and_then(Value::as_str)
                                    .is_some_and(|s| !s.trim().is_empty())));
                    st.kind = kind;
                    st.mode = mode;
                    st.isolated_session = isolated;
                    st.allow_session_clicks = action
                        .get("allowSessionClicks")
                        .or_else(|| action.get("enabled"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    st.owner = Some(conn.clone());
                    st.agent_owned = false;
                    st.thread = action
                        .get("threadId")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    drop(st);
                    let out = match self.invoke_locked(action).await {
                        Ok(o) => o,
                        Err(e) => {
                            self.state.lock().await.clear_session();
                            return Err(e);
                        }
                    };
                    let mut st = self.state.lock().await;
                    st.sensitive = out.get("sensitive").and_then(Value::as_bool) == Some(true);
                    st.paused = st.sensitive;
                    if !st.thread.is_empty() && st.kind == "computer" {
                        st.expires = Some(Instant::now() + AUTOMATION_GRANT_LIFETIME);
                    }
                    st.grant += 1;
                    return Ok(Value::Object(out));
                }
                "revoke" | "stop" | "pause" | "resume" | "approve" | "deny"
                | "inspect" | "fill" | "click" | "hover" | "move" | "press_key" | "select"
                | "scroll" | "navigate" | "back" | "forward" | "reload" | "set_viewport"
                | "wait_for" | "assert" | "design_pick" | "console_logs" | "visual_snapshot"
                | "new_tab" | "list_tabs" | "switch_tab" | "close_tab" | "stream_start"
                | "stream_stop" => {
                    if !st.has_active_session() {
                        if op == "stop" {
                            return Ok(json!({"stopped": true}));
                        }
                        return Err("no active session".into());
                    }
                    // Allow local/control UI to seamlessly attach to an agent-started session.
                    if st.owner.is_none() && st.agent_owned {
                        st.owner = Some(conn.clone());
                    }
                }
                _ => return Err("unknown operation".into()),
            }

            if op == "approve" || op == "deny" {
                let req_id = action.get("id").and_then(Value::as_u64).unwrap_or(0);
                if st.pending.as_ref().map(|p| p.id) != Some(req_id) {
                    return Err("approval expired".into());
                }
                if let Some(p) = st.pending.take() {
                    let _ = p.decision_tx.send(op == "approve");
                }
                return Ok(json!({"ok": true}));
            }
            if op == "revoke" {
                st.revoke();
                return Ok(json!({"revoked": true}));
            }
            if op == "stop" || op == "pause" {
                st.grant += 1;
                st.paused = true;
                st.reject_pending();
            }
            if matches!(
                op.as_str(),
                "fill" | "click" | "press_key" | "select" | "scroll" | "navigate"
            ) {
                st.grant += 1;
                st.reject_pending();
            }
        }

        let out = self.invoke_locked(action).await?;
        let mut st = self.state.lock().await;
        if op != "pause" {
            st.sensitive = out.get("sensitive").and_then(Value::as_bool) == Some(true);
        }
        if op == "resume" {
            st.paused = false;
        }
        if op == "stop" {
            st.clear_session();
        } else if st.sensitive {
            st.paused = true;
            st.reject_pending();
        }
        Ok(Value::Object(out))
    }

    /// Invoked by an Agent tool (`browser_use` / `computer_use` / `desktop_use`) during a turn.
    ///
    /// Security model:
    /// - Built-in right-pane Browser **read-only** ops (`inspect`, `visual_snapshot`, `console_logs`,
    ///   `assert`, `list_tabs`) are allowed immediately for any thread whenever a browser tab is open
    ///   and not paused/sensitive.
    /// - Built-in Browser **interactive/write** ops (`click`, `fill`, `navigate`, etc.) require either
    ///   the browser toolbar's "Allow Agent Control" toggle OR an explicit approval in the thread's
    ///   `BottomInteractionDock`.
    /// - `computer_use` is disabled by default until enabled in Settings → Permissions & Capabilities,
    ///   and always routes through `BottomInteractionDock` (one-time / session approval), starting an
    ///   isolated/virtual desktop session on demand upon approval.
    pub async fn run_agent_tool(
        &self,
        thread_id: &str,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let is_browser = tool == "browser_use";
        let is_computer = matches!(tool, "computer_use" | "desktop_use");
        if !is_browser && !is_computer {
            return Err("unsupported automation tool".into());
        }
        if is_computer && !self.computer_use_enabled() {
            return Err(
                "Computer Use is disabled. Enable it in Settings → Permissions & Capabilities first."
                    .into(),
            );
        }

        let valid_op = matches!(
            op.as_str(),
            "inspect"
                | "assert"
                | "console_logs"
                | "visual_snapshot"
                | "design_pick"
                | "wait_for"
                | "hover"
                | "move"
                | "list_tabs"
                | "click"
                | "fill"
                | "press_key"
                | "select"
                | "scroll"
                | "navigate"
                | "back"
                | "forward"
                | "reload"
                | "set_viewport"
                | "new_tab"
                | "switch_tab"
                | "close_tab"
        );
        if !valid_op {
            return Err("unsupported tool operation".into());
        }

        let read_only = is_browser && is_browser_read_only_op(&op);
        let (needs_approval, needs_autostart, grant_id, legacy_rx) = {
            let mut st = self.state.lock().await;
            st.expire_grant();
            let active = st.has_active_session();
            let matches_kind = (is_browser && st.kind == "browser")
                || (is_computer && st.kind == "computer");

            if is_browser {
                if !active || !matches_kind {
                    if op == "navigate"
                        && args
                            .get("url")
                            .and_then(Value::as_str)
                            .is_some_and(|u| !u.trim().is_empty())
                    {
                        // Navigating when no browser is open yet requires user approval, then auto-starts.
                        (true, true, st.grant, None)
                    } else {
                        return Err(
                            "No page is currently open in the built-in Browser tab. Ask the user to open a URL in the Browser tab, or call browser_use with op=\"navigate\" and a url."
                                .into(),
                        );
                    }
                } else if st.paused || st.sensitive {
                    return Err(
                        "The built-in Browser is paused for privacy or currently on a sensitive input field."
                            .into(),
                    );
                } else if read_only || st.allow_session_clicks {
                    (false, false, st.grant, None)
                } else {
                    let hook_present = self
                        .approval_hook
                        .read()
                        .expect("approval_hook lock")
                        .is_some();
                    if hook_present && !thread_id.is_empty() {
                        (true, false, st.grant, None)
                    } else {
                        if st.pending.is_some() {
                            return Err("another browser approval is already pending".into());
                        }
                        st.requests += 1;
                        let req_id = st.requests;
                        let (tx, rx) = oneshot::channel();
                        st.pending = Some(PendingApproval {
                            id: req_id,
                            action: args.clone(),
                            decision_tx: tx,
                        });
                        (false, false, st.grant, Some(rx))
                    }
                }
            } else {
                // Computer Use: always approval-gated through the thread's unified approval dock.
                if active && matches_kind && (st.paused || st.sensitive) {
                    return Err("Computer Use session is paused or on a sensitive field.".into());
                }
                if active && !matches_kind {
                    return Err(
                        "Another automation session (browser) is currently active; close it before starting Computer Use."
                            .into(),
                    );
                }
                let hook_present = self
                    .approval_hook
                    .read()
                    .expect("approval_hook lock")
                    .is_some();
                if !hook_present || thread_id.is_empty() {
                    return Err(
                        "Computer Use requires an active thread approval dock on the host.".into(),
                    );
                }
                (true, !active, st.grant, None)
            }
        };

        if needs_approval {
            let hook = self
                .approval_hook
                .read()
                .expect("approval_hook lock")
                .clone();
            let Some(hook) = hook else {
                return Err("approval dock unavailable".into());
            };
            let action_kind = if is_browser {
                "browser_write".to_string()
            } else {
                "computer_use".to_string()
            };
            let target_summary = args
                .get("url")
                .or_else(|| args.get("selector"))
                .or_else(|| args.get("target"))
                .or_else(|| args.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .take(80)
                .collect::<String>();
            let title = if is_browser {
                if target_summary.is_empty() {
                    format!("Browser · {op}")
                } else {
                    format!("Browser · {op} ({target_summary})")
                }
            } else if target_summary.is_empty() {
                format!("Computer Use · {op}")
            } else {
                format!("Computer Use · {op} ({target_summary})")
            };
            let desc = serde_json::to_string(&args).unwrap_or_default();
            let (allowed, why) =
                hook(thread_id.to_string(), action_kind, title, op.clone(), desc).await;
            if !allowed {
                return Err(if why.is_empty() {
                    "action denied by user".into()
                } else {
                    format!("action denied: {why}")
                });
            }
        } else if let Some(rx) = legacy_rx {
            let approved = tokio::time::timeout(Duration::from_secs(90), rx)
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(false);
            let mut st = self.state.lock().await;
            if !approved {
                st.pending = None;
                return Err("action not approved".into());
            }
        }

        let _serial = self.serial.lock().await;
        if needs_autostart {
            let start_action = if is_browser {
                let raw_url = args.get("url").and_then(Value::as_str).unwrap_or("https://example.com");
                let mode = if is_loopback_browser_url(raw_url) {
                    "dev"
                } else {
                    "standalone"
                };
                json!({
                    "op": "start",
                    "kind": "browser",
                    "mode": mode,
                    "url": raw_url,
                    "profile": "ephemeral",
                    "width": 1280,
                    "height": 800,
                })
            } else {
                let desktop_mode = args
                    .get("desktopMode")
                    .or_else(|| args.get("mode"))
                    .and_then(Value::as_str)
                    .unwrap_or("isolated");
                json!({
                    "op": "start",
                    "kind": "computer",
                    "mode": desktop_mode,
                    "desktopMode": desktop_mode,
                    "target": args.get("target").cloned().unwrap_or(Value::Null),
                    "command": args.get("command").cloned().unwrap_or(Value::Null),
                })
            };
            let start_out = self.invoke_locked(start_action).await?;
            let mut st = self.state.lock().await;
            st.kind = if is_browser { "browser" } else { "computer" }.to_string();
            st.mode = if is_browser {
                let raw_url = args.get("url").and_then(Value::as_str).unwrap_or("");
                if is_loopback_browser_url(raw_url) { "dev" } else { "standalone" }
            } else {
                "isolated"
            }
            .to_string();
            st.isolated_session = st.mode == "dev" || st.mode == "isolated";
            st.agent_owned = true;
            st.thread = thread_id.to_string();
            st.sensitive = start_out.get("sensitive").and_then(Value::as_bool) == Some(true);
            st.paused = st.sensitive;
            st.updates += 1;
            if is_browser && op == "navigate" {
                let mut out = start_out;
                out.remove("audit");
                out.remove("logs");
                out.remove("image");
                out.remove("imageBase64");
                return serde_json::to_string(&out).map_err(|e| e.to_string());
            }
        } else {
            let mut st = self.state.lock().await;
            st.expire_grant();
            let matches_kind = (is_browser && st.kind == "browser")
                || (is_computer && st.kind == "computer");
            if st.grant != grant_id || !st.has_active_session() || !matches_kind || st.paused {
                return Err("access revoked".into());
            }
        }

        let mut out = self.invoke_locked(args).await?;
        let mut st = self.state.lock().await;
        st.updates += 1;
        st.expire_grant();
        if out.get("sensitive").and_then(Value::as_bool) == Some(true) {
            st.sensitive = true;
            st.reject_pending();
            st.paused = true;
            return Err("sensitive input, paused".into());
        }
        out.remove("audit");
        if op == "visual_snapshot" {
            out.remove("logs");
            if out
                .get("imageBase64")
                .and_then(Value::as_str)
                .is_some_and(|s| s.len() > 280_000)
            {
                out.remove("imageBase64");
                out.insert("imageOmitted".into(), json!("screenshot exceeded 280KB agent budget"));
            }
            out.remove("image");
        } else if op == "console_logs" {
            out.remove("image");
        } else {
            out.remove("logs");
            out.remove("image");
            out.remove("imageBase64");
        }
        let encoded = serde_json::to_string(&out).map_err(|e| e.to_string())?;
        let limit = if op == "visual_snapshot" { 320_000 } else { 64_000 };
        if encoded.len() > limit {
            return Err("snapshot too large".into());
        }
        Ok(encoded)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_browser_read_only_ops_and_loopback_urls() {
        assert!(is_browser_read_only_op("inspect"));
        assert!(is_browser_read_only_op("visual_snapshot"));
        assert!(is_browser_read_only_op("console_logs"));
        assert!(is_browser_read_only_op("list_tabs"));
        assert!(!is_browser_read_only_op("click"));
        assert!(!is_browser_read_only_op("fill"));
        assert!(!is_browser_read_only_op("navigate"));

        assert!(is_loopback_browser_url("http://127.0.0.1:3000/app"));
        assert!(is_loopback_browser_url("http://localhost:5173"));
        assert!(is_loopback_browser_url("http://[::1]:8080"));
        assert!(!is_loopback_browser_url("https://github.com/"));
        assert!(!is_loopback_browser_url("https://www.google.com/"));
    }

    #[tokio::test]
    async fn computer_use_disabled_by_default_and_browser_reports_clear_idle_message() {
        let bridge = EngineBridge::new();
        assert!(!bridge.computer_use_enabled());

        let cu_err = bridge
            .run_agent_tool("th_1", "computer_use", json!({ "op": "inspect" }))
            .await
            .unwrap_err();
        assert!(cu_err.contains("Computer Use is disabled"));

        let br_err = bridge
            .run_agent_tool("th_1", "browser_use", json!({ "op": "inspect" }))
            .await
            .unwrap_err();
        assert!(br_err.contains("No page is currently open"));
    }
}
