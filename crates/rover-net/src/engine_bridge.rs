//! Dual-generation `rover-engine` bridge (`core.register` / `core.reply` /
//! `core.retire`, `automation.run`, 15-minute thread automation grant, and
//! browser Design Mode / Console / Visual Snapshot operations).

use crate::access::ClientConn;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Mutex};

const AUTOMATION_GRANT_LIFETIME: Duration = Duration::from_secs(15 * 60);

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

    fn clear_session(&mut self) {
        self.reject_pending();
        self.owner = None;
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
}

impl EngineBridge {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub async fn busy(&self) -> bool {
        let st = self.state.lock().await;
        st.owner.is_some() || st.reply_tx.is_some()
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
                "start" => {
                    if st.owner.is_some() {
                        return Err("stop current session first".into());
                    }
                    let kind = action
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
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
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    st.owner = Some(conn.clone());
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
                    if !st.thread.is_empty() {
                        st.expires = Some(Instant::now() + AUTOMATION_GRANT_LIFETIME);
                    }
                    st.grant += 1;
                    return Ok(Value::Object(out));
                }
                "status" | "revoke" | "stop" | "pause" | "resume" | "approve" | "deny"
                | "inspect" | "fill" | "click" | "hover" | "move" | "press_key" | "select"
                | "scroll" | "navigate" | "back" | "forward" | "reload" | "set_viewport"
                | "wait_for" | "assert" | "design_pick" | "console_logs" | "visual_snapshot"
                | "new_tab" | "list_tabs" | "switch_tab" | "close_tab" | "stream_start"
                | "stream_stop" => {
                    if st.owner.is_none() {
                        if op == "stop" {
                            return Ok(json!({"stopped": true}));
                        }
                        return Err("no active session".into());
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
            if op == "status" {
                let remaining = st
                    .expires
                    .map(|e| e.saturating_duration_since(Instant::now()).as_secs())
                    .unwrap_or(0);
                let pending_view = st.pending.as_ref().map(|p| PendingApprovalView {
                    id: p.id,
                    action: p.action.clone(),
                });
                return Ok(json!({
                    "pending": pending_view,
                    "paused": st.paused,
                    "sensitive": st.sensitive,
                    "revision": st.updates,
                    "authorized": !st.thread.is_empty(),
                    "remainingSec": remaining,
                    "kind": st.kind,
                    "mode": st.mode,
                    "isolated": st.isolated_session,
                    "allowSessionClicks": st.allow_session_clicks,
                }));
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

    /// Invoked by an authorized Agent tool (`browser_use` / `computer_use` / `desktop_use`) during a turn.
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
        let (owner_id, grant_id, approval_rx) = {
            let mut st = self.state.lock().await;
            st.expire_grant();
            let tool_matches = (st.kind == "browser" && tool == "browser_use")
                || (st.kind == "computer"
                    && matches!(tool, "computer_use" | "desktop_use"));
            if st.owner.is_none()
                || thread_id.is_empty()
                || st.thread != thread_id
                || !tool_matches
                || st.paused
                || st.pending.is_some()
            {
                return Err("open Automation and grant this thread access on the host".into());
            }
            let owner_id = st.owner.as_ref().unwrap().id.clone();
            let grant_id = st.grant;
            let rx = match op.as_str() {
                "inspect" | "assert" | "console_logs" | "visual_snapshot" | "design_pick"
                | "wait_for" | "hover" | "move" | "list_tabs" => None,
                "click" | "scroll" | "set_viewport" | "back" | "forward" | "reload"
                | "switch_tab"
                    if st.allow_session_clicks && st.isolated_session =>
                {
                    None
                }
                "click" | "fill" | "press_key" | "select" | "scroll" | "navigate" | "back"
                | "forward" | "reload" | "set_viewport" | "new_tab" | "switch_tab"
                | "close_tab" => {
                    st.requests += 1;
                    let req_id = st.requests;
                    let (tx, rx) = oneshot::channel();
                    st.pending = Some(PendingApproval {
                        id: req_id,
                        action: args.clone(),
                        decision_tx: tx,
                    });
                    Some(rx)
                }
                _ => return Err("unsupported tool operation".into()),
            };
            (owner_id, grant_id, rx)
        };

        if let Some(rx) = approval_rx {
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
        {
            let mut st = self.state.lock().await;
            st.expire_grant();
            if st.grant != grant_id
                || st.owner.as_ref().map(|c| c.id.as_str()) != Some(owner_id.as_str())
                || st.paused
                || st.thread != thread_id
            {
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
