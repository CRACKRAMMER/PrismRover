//! Dual-generation `rover-engine` bridge (`core.register` / `core.reply` /
//! `core.retire`, `automation.run`, 15-minute thread automation grant, and
//! browser Design Mode / Console / Visual Snapshot operations).

use crate::access::ClientConn;
use serde::Deserialize;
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
    dyn Fn(
            String,
            String,
            String,
            String,
            String,
        ) -> Pin<Box<dyn Future<Output = (bool, String)> + Send>>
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
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.host_str().is_some_and(|h| {
            matches!(h, "localhost" | "127.0.0.1" | "[::1]") || h.ends_with(".localhost")
        })
}

type SubjectLookup = Arc<dyn Fn(&str) -> Option<(String, String)> + Send + Sync>;

struct PageReference {
    id: String,
    thread: String,
    subject: String,
    snapshot: BrowserContextSnapshot,
    expires: Instant,
}

fn active(conn: &ClientConn) -> bool {
    !conn.is_closed() && conn.can_control()
}

#[derive(Clone, Default)]
struct Generation {
    conn: Option<Arc<ClientConn>>,
    build: u64,
}

#[derive(Debug, Deserialize)]
pub struct CoreReplyPayload {
    pub id: u64,
    #[serde(default)]
    pub result: Map<String, Value>,
    #[serde(default)]
    pub error: String,
}

/// Snapshot of the live built-in right-pane browser session exposed to agents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BrowserContextSnapshot {
    pub url: String,
    pub title: String,
    pub text_excerpt: String,
    pub mode: String,
    pub allow_agent_control: bool,
    pub paused: bool,
    pub sensitive: bool,
}

#[derive(Default)]
struct BridgeState {
    current: Generation,
    backup: Generation,
    next: Generation,
    owner: Option<Arc<ClientConn>>,
    // A detached view must neither destroy nor unlock a running engine.
    device: Option<String>,
    session_id: String,
    view_id: String,
    worktree: String,
    subject: String,
    reference: Option<PageReference>,
    kind: String,
    mode: String,
    current_url: String,
    current_title: String,
    current_text_excerpt: String,
    isolated_session: bool,
    allow_session_clicks: bool,
    thread: String,
    paused: bool,
    sensitive: bool,
    expires: Option<Instant>,
    updates: u64,
    seq: u64,
    grant: u64,
    reply_tx: Option<oneshot::Sender<CoreReplyPayload>>,
    fault: String,
}

impl BridgeState {
    fn promote(&mut self) {
        if self.next.conn.is_none() || self.has_active_session() || self.reply_tx.is_some() {
            return;
        }
        if let Some(ref b) = self.backup.conn {
            let _ = b.send_raw(json!({"method": "core.retire"}).to_string());
        }
        self.backup = std::mem::take(&mut self.current);
        self.current = std::mem::take(&mut self.next);
        self.fault.clear();
    }

    fn revoke(&mut self) {
        self.grant += 1;
        self.allow_session_clicks = false;
        self.thread.clear();
        self.subject.clear();
        self.reference = None;
        self.expires = None;
        self.updates += 1;
    }

    fn drop_closed_view(&mut self) {
        if self.owner.as_ref().is_some_and(|c| !active(c)) {
            self.owner = None;
            self.view_id.clear();
            self.revoke();
        }
    }

    fn begin(&mut self, kind: &str, mode: &str, worktree: String) {
        self.revoke();
        self.kind = kind.to_string();
        self.mode = mode.to_string();
        self.worktree = worktree;
        self.session_id = format!("aut_{:032x}", rand::random::<u128>());
        self.paused = false;
        self.sensitive = false;
        self.current_text_excerpt.clear();
        self.current_title.clear();
        self.current_url.clear();
    }

    fn authorize(&mut self, thread_id: &str, subject: String, write: bool) {
        self.revoke();
        self.thread = thread_id.into();
        self.subject = subject;
        self.allow_session_clicks = write;
        self.expires = Some(Instant::now() + AUTOMATION_GRANT_LIFETIME);
    }

    fn mark_sensitive(&mut self, out: &Map<String, Value>) {
        if let Some(val) = out.get("sensitive").and_then(Value::as_bool) {
            self.sensitive = val;
        }
        if self.sensitive {
            self.current_text_excerpt.clear();
            self.revoke();
            if self.kind != "browser" {
                self.paused = true;
            }
        }
    }

    fn can_reopen(&self, conn: &ClientConn) -> bool {
        (conn.local && conn.paired_id().is_empty())
            || (self.device.as_deref() == Some(conn.paired_id())
                && !conn.paired_id().is_empty()
                && (self.kind == "browser" || self.isolated_session))
    }

    fn expire_grant(&mut self) {
        if let Some(exp) = self.expires {
            if Instant::now() >= exp {
                self.revoke();
            }
        }
    }

    fn has_active_session(&self) -> bool {
        !self.kind.is_empty()
    }

    fn clear_session(&mut self) {
        self.revoke();
        self.owner = None;
        self.device = None;
        self.session_id.clear();
        self.view_id.clear();
        self.worktree.clear();
        self.kind.clear();
        self.mode.clear();
        self.current_url.clear();
        self.current_title.clear();
        self.current_text_excerpt.clear();
        self.isolated_session = false;
        self.allow_session_clicks = false;
        self.thread.clear();
        self.paused = false;
        self.sensitive = false;
        self.expires = None;
        self.promote();
    }

    fn update_browser_metadata(&mut self, out: &Map<String, Value>) {
        if self.kind != "browser" {
            return;
        }
        if let Some(u) = out
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let url: String = u.chars().take(500).collect();
            if url != self.current_url {
                self.current_text_excerpt.clear();
                self.current_title.clear();
                self.current_url = url;
            }
        }
        if let Some(t) = out.get("title").and_then(Value::as_str).map(str::trim) {
            if !t.is_empty() {
                self.current_title = t.chars().take(200).collect();
            }
        }
        let is_sensitive = out.get("sensitive").and_then(Value::as_bool) == Some(true);
        if is_sensitive || self.paused || self.sensitive {
            self.current_text_excerpt.clear();
        } else if let Some(txt) = out.get("text").and_then(Value::as_str) {
            let compact = txt
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .collect::<Vec<_>>()
                .join("\n");
            self.current_text_excerpt = compact.chars().take(1200).collect();
        }
    }

    fn browser_snapshot(&self) -> Option<BrowserContextSnapshot> {
        if !self.has_active_session() || self.kind != "browser" {
            return None;
        }
        Some(BrowserContextSnapshot {
            url: self.current_url.clone(),
            title: self.current_title.clone(),
            text_excerpt: if self.paused || self.sensitive {
                String::new()
            } else {
                self.current_text_excerpt.clone()
            },
            mode: self.mode.clone(),
            allow_agent_control: self.allow_session_clicks,
            paused: self.paused,
            sensitive: self.sensitive,
        })
    }
}

#[derive(Default)]
pub struct EngineBridge {
    serial: Mutex<()>,
    state: Mutex<BridgeState>,
    computer_use_enabled: AtomicBool,
    approval_hook: RwLock<Option<AutomationApprovalHook>>,
    subject_lookup: RwLock<Option<SubjectLookup>>,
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

    pub fn set_subject_lookup(&self, lookup: SubjectLookup) {
        *self
            .subject_lookup
            .write()
            .expect("automation subject lock") = Some(lookup);
    }

    fn subject(&self, thread: &str) -> Result<(String, String), String> {
        if thread.is_empty() {
            return Err("select an active session first".into());
        }
        self.subject_lookup
            .read()
            .map_err(|_| "session registry unavailable")?
            .as_ref()
            .and_then(|lookup| lookup(thread))
            .ok_or_else(|| "target session unavailable".into())
    }

    /// The composer can use only the frozen preview explicitly selected
    /// by the owner for this recipient. Never read whichever tab is active.
    pub fn resolve_reference(&self, thread: &str, id: &str) -> Option<BrowserContextSnapshot> {
        let mut st = self.state.try_lock().ok()?;
        st.drop_closed_view();
        let grant = st.reference.as_ref()?;
        if id.is_empty()
            || grant.id != id
            || grant.thread != thread
            || st.paused
            || st.sensitive
            || Instant::now() >= grant.expires
            || self.subject(thread).ok()?.1 != grant.subject
        {
            return None;
        }
        Some(grant.snapshot.clone())
    }

    pub async fn busy(&self) -> bool {
        let st = self.state.lock().await;
        st.has_active_session() || st.reply_tx.is_some()
    }

    /// Force-stops any active automation session (used by `engine.quit(force=true)` and daemon shutdown).
    pub async fn force_stop(&self) {
        let _guard = self.serial.lock().await;
        let has_active = {
            let mut st = self.state.lock().await;
            let active = st.has_active_session();
            st.revoke();
            st.paused = true;
            active
        };
        if has_active {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                self.invoke_locked(json!({ "op": "stop" })),
            )
            .await;
        }
        let mut st = self.state.lock().await;
        st.clear_session();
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
            let same_conn =
                |g: &Generation| g.conn.as_ref().map(|c| c.id == conn.id).unwrap_or(false);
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
            if st
                .current
                .conn
                .as_ref()
                .map(|c| c.id == conn_id)
                .unwrap_or(false)
            {
                st.current = std::mem::take(&mut st.backup);
                st.fault = "Engine disconnected".to_string();
                st.clear_session();
                st.reply_tx = None;
                st.promote();
            } else if st
                .next
                .conn
                .as_ref()
                .map(|c| c.id == conn_id)
                .unwrap_or(false)
            {
                st.next = Generation::default();
            } else if st
                .backup
                .conn
                .as_ref()
                .map(|c| c.id == conn_id)
                .unwrap_or(false)
            {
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

    pub async fn frame_target(&self) -> Option<(Arc<ClientConn>, String, String, String)> {
        let mut st = self.state.lock().await;
        st.drop_closed_view();
        if st.paused || st.sensitive || st.view_id.is_empty() {
            return None;
        }
        Some((
            st.owner.clone()?,
            st.kind.clone(),
            st.session_id.clone(),
            st.view_id.clone(),
        ))
    }

    pub fn disconnect(self: &Arc<Self>, id: String) {
        let this = self.clone();
        tokio::spawn(async move {
            let session = {
                let mut st = this.state.lock().await;
                if st.owner.as_ref().is_none_or(|owner| owner.id != id) {
                    return;
                }
                st.owner = None;
                st.view_id.clear();
                st.revoke();
                if st.kind != "browser" {
                    return;
                }
                st.session_id.clone()
            };
            let _guard = this.serial.lock().await;
            let st = this.state.lock().await;
            if st.session_id == session && st.owner.is_none() {
                drop(st);
                let _ = this.invoke_locked(json!({"op":"stream_stop"})).await;
            }
        });
    }

    pub async fn handle_reply(&self, conn: &Arc<ClientConn>, payload: CoreReplyPayload) -> bool {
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

    /// Called under the engine serial lock. An older or disconnected engine
    /// cannot attest page privacy, so it cannot release a reference or act
    /// on an agent command regardless of cached metadata.
    async fn require_live_page(&self, quote: bool) -> Result<(), String> {
        let proof = self.invoke_locked(json!({"op":"privacy_check","quote":quote})).await;
        let mut state = self.state.lock().await;
        if let Ok(proof) = proof {
            if proof.get("privacyVerified") == Some(&Value::Bool(true))
                && proof.get("sensitive") == Some(&Value::Bool(false))
                && (!quote || ["text","title","url"].iter().all(|k| proof.get(*k).is_some_and(Value::is_string))) {
                state.sensitive = false;
                if quote {
                    state.current_title.clear();
                    state.current_text_excerpt.clear();
                    state.update_browser_metadata(&proof);
                }
                return Ok(());
            }
        }
        state.sensitive = true;
        state.current_text_excerpt.clear();
        state.revoke();
        Err("sensitive or unverified page, sharing stopped".into())
    }

    /// Serializes foreground input. A browser view has its own lease and may
    /// disconnect without stopping the engine or granting another device access.
    pub async fn run_automation(
        &self,
        conn: Arc<ClientConn>,
        action: Value,
    ) -> Result<Value, String> {
        let op = action
            .get("op")
            .and_then(Value::as_str)
            .ok_or("invalid operation")?;
        let local = conn.local && conn.paired_id().is_empty();
        let _serial = self.serial.lock().await;
        if !active(&conn) {
            return Err("control permission required".into());
        }
        let mut st = self.state.lock().await;
        st.drop_closed_view();
        st.expire_grant();
        let kind = action.get("kind").and_then(Value::as_str).unwrap_or("");
        let tid = action.get("threadId").and_then(Value::as_str).unwrap_or("");
        let view = action
            .get("viewId")
            .and_then(Value::as_str)
            .unwrap_or("legacy");
        let session = action
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let workspace = action
            .get("worktreeId")
            .and_then(Value::as_str)
            .unwrap_or("");
        if view.is_empty() || view.len() > 128 || workspace.len() > 256 {
            return Err("invalid view identity".into());
        }
        if op == "capabilities" || op == "windows" || op == "login" {
            if !local && op != "capabilities" {
                return Err("host desktop enumeration is local desktop only".into());
            }
            drop(st);
            let mut out = self.invoke_locked(action).await?;
            if !local {
                out.remove("browserProfiles");
                if let Some(desktop) = out.get_mut("desktop").and_then(Value::as_object_mut) {
                    desktop.insert("backgroundA11y".into(), json!(false));
                    desktop.insert("foregroundTakeover".into(), json!(false));
                }
            }
            return Ok(Value::Object(out));
        }
        if st.has_active_session() {
            if !st.can_reopen(&conn) {
                return Err("automation session is private to another device".into());
            }
            if !session.is_empty() && session != st.session_id {
                return Err("automation session changed".into());
            }
            if st.owner.as_ref().is_some_and(|owner| owner.id != conn.id) {
                return Err("another client owns this session".into());
            }
        }
        if op == "status" {
            let granted = !st.thread.is_empty()
                && self
                    .subject(&st.thread)
                    .is_ok_and(|(w, sub)| w == st.worktree && sub == st.subject);
            if !granted && !st.thread.is_empty() {
                st.revoke();
            }
            return Ok(json!({
                "active":st.has_active_session(),"sessionId":st.session_id,"kind":st.kind,
                "attached":st.owner.is_some() && st.view_id==view,
                "workspaceMatches":workspace==st.worktree,
                "mode":st.mode,"paused":st.paused,"sensitive":st.sensitive,
                "revision":st.updates,"isolated":st.isolated_session,
                "authorized":granted,"sharedWithCurrent":granted && tid==st.thread,
                "remainingSec":st.expires.map(|exp|exp.saturating_duration_since(Instant::now()).as_secs()).unwrap_or_default(),
                "allowSessionClicks":granted&&st.allow_session_clicks,
                "allowAgentControl":granted&&st.allow_session_clicks,
                "computerUseEnabled":self.computer_use_enabled()
            }));
        }
        if op == "start" {
            if st.has_active_session() {
                return Err("resume the active session or stop it first".into());
            }
            let mode = action
                .get("desktopMode")
                .or_else(|| action.get("mode"))
                .and_then(Value::as_str)
                .unwrap_or(if kind == "browser" {
                    "dev"
                } else {
                    "background"
                });
            if !matches!(kind, "browser" | "computer") {
                return Err("unsupported target".into());
            }
            if !local {
                if kind == "computer"
                    && (!cfg!(target_os = "linux")
                        || !matches!(mode, "isolated" | "virtual")
                        || action.get("target").is_some())
                {
                    return Err("only isolated virtual displays are available remotely".into());
                }
                if kind == "browser"
                    && (action.get("allowedOrigins").is_some()
                        || action.get("profile").is_some_and(|p| p != "ephemeral"))
                {
                    return Err(
                        "remote browsers require an ephemeral profile and default origin rules"
                            .into(),
                    );
                }
            }
            // An optional session ID defines where to return the view. Only an
            // explicit sharing action may give an agent access to this page.
            let init_worktree = if tid.is_empty() {
                workspace.into()
            } else {
                let (wt, _) = self.subject(tid)?;
                if !workspace.is_empty() && workspace != wt {
                    return Err("session workspace changed".into());
                }
                wt
            };
            st.begin(kind, mode, init_worktree);
            st.owner = Some(conn.clone());
            st.view_id = view.into();
            st.device = Some(conn.paired_id().into());
            let sid = st.session_id.clone();
            drop(st);
            let result = self.invoke_locked(action.clone()).await;
            let mut st = self.state.lock().await;
            if st.session_id != sid {
                return Err("automation session changed".into());
            }
            let mut out = match result {
                Ok(o) => o,
                Err(err) => {
                    st.clear_session();
                    return Err(err);
                }
            };
            st.isolated_session = if kind == "browser" {
                mode == "dev"
            } else {
                out.get("isolated") == Some(&Value::Bool(true))
            };
            if !local && kind == "computer" && !st.isolated_session {
                drop(st);
                let _ = self.invoke_locked(json!({"op":"stop"})).await;
                self.state.lock().await.clear_session();
                return Err("isolated display not confirmed by host".into());
            }
            st.update_browser_metadata(&out);
            st.mark_sensitive(&out);
            if !active(&conn) {
                st.drop_closed_view();
                return Err("control revoked".into());
            }
            out.insert("sessionId".into(), json!(sid));
            return Ok(Value::Object(out));
        }
        if !st.has_active_session() {
            return if matches!(op, "stop" | "detach_view") {
                Ok(json!({"stopped":true}))
            } else {
                Err("no active session".into())
            };
        }
        if op == "attach_view" {
            if session.is_empty() {
                return Err("active session ID required".into());
            }
            if workspace != st.worktree {
                if action.get("transfer") != Some(&Value::Bool(true)) {
                    return Err("confirm switching browser workspace".into());
                }
                st.revoke();
                st.worktree = workspace.to_string();
            }
            st.owner = Some(conn.clone());
            st.device = Some(conn.paired_id().into());
            st.view_id = view.into();
            return Ok(
                json!({"active":true,"attached":true,"sessionId":st.session_id,"paused":st.paused}),
            );
        }
        if st.kind == "computer" && st.owner.is_none() && local && session == st.session_id {
            st.owner = Some(conn.clone());
            st.view_id = view.into();
        }
        if st.owner.is_none()
            || st.view_id != view
            || (view != "legacy" && session != st.session_id)
        {
            return Err("reconnect the current view".into());
        }
        let sid = st.session_id.clone();
        let export = st.kind == "browser" && matches!(op, "design_pick"|"console_logs");
        let release = export || op == "capture_reference" ||
            (op == "set_agent_control" && action.get("enabled") == Some(&Value::Bool(true)));
        if release {
            if st.kind != "browser" || st.paused {
                return Err("page is private or paused".into());
            }
            let grant = st.grant;
            drop(st);
            self.require_live_page(op == "capture_reference").await?;
            st = self.state.lock().await;
            if !active(&conn) || st.session_id != sid || st.view_id != view ||
                st.grant != grant || st.owner.as_ref().is_none_or(|c| c.id != conn.id) {
                return Err("page or view changed".into());
            }
        }
        match op {
            "detach_view" => {
                st.view_id.clear();
                st.owner = None;
                st.revoke();
                let browser = st.kind == "browser";
                drop(st);
                if browser {
                    let _ = self.invoke_locked(json!({"op":"stream_stop"})).await;
                }
                return Ok(json!({"attached":false,"sessionId":sid}));
            }
            "set_agent_control" | "revoke" => {
                let enabled = op != "revoke" && action.get("enabled") == Some(&Value::Bool(true));
                if enabled {
                    if st.kind != "browser" || st.paused || st.sensitive {
                        return Err("page is private or paused".into());
                    }
                    let (wt, sub) = self.subject(tid)?;
                    if wt != st.worktree {
                        return Err("different workspace".into());
                    }
                    st.authorize(tid, sub, action.get("readOnly") != Some(&Value::Bool(true)));
                } else {
                    st.revoke();
                }
                return Ok(
                    json!({"active":true,"authorized":enabled,"sharedWithCurrent":enabled,"revision":st.updates,
                     "allowSessionClicks":st.allow_session_clicks,"allowAgentControl":st.allow_session_clicks}),
                );
            }
            "capture_reference" => {
                if st.kind != "browser" || st.paused || st.sensitive {
                    return Err("page is private or paused".into());
                }
                let (wt, sub) = self.subject(tid)?;
                if wt != st.worktree {
                    return Err("different workspace".into());
                }
                let snap = st.browser_snapshot().ok_or("no page")?;
                let id = format!("page_{:032x}", rand::random::<u128>());
                let result = json!({"sourceId":id,"url":snap.url,"title":snap.title,"text":snap.text_excerpt});
                st.reference = Some(PageReference {
                    id,
                    thread: tid.into(),
                    subject: sub,
                    snapshot: snap,
                    expires: Instant::now() + AUTOMATION_GRANT_LIFETIME,
                });
                return Ok(result);
            }
            "stop" | "pause" => {
                st.paused = true;
                st.revoke();
            }
            "resume" => {}
            _ if st.paused => return Err("automation is paused".into()),
            "inspect" | "fill" | "click" | "mouse" | "hover" | "move" | "press_key"
            | "insert_text" | "select" | "scroll" | "navigate" | "back" | "forward" | "reload"
            | "set_viewport" | "wait_for" | "assert" | "design_pick" | "console_logs" | "page_find"
            | "visual_snapshot" | "new_tab" | "list_tabs" | "switch_tab" | "close_tab"
            | "stream_start" | "stream_stop" => {
                if !matches!(
                    op,
                    "inspect"
                        | "console_logs"
                        | "list_tabs"
                        | "page_find"
                        | "stream_start"
                        | "stream_stop"
                        | "visual_snapshot"
                        | "assert"
                        | "wait_for"
                        | "hover"
                        | "move"
                        | "design_pick"
                        | "set_viewport"
                ) {
                    st.grant += 1;
                }
                if matches!(
                    op,
                    "new_tab"
                        | "navigate"
                        | "switch_tab"
                        | "close_tab"
                        | "forward"
                        | "back"
                        | "reload"
                ) {
                    st.revoke();
                }
            }
            _ => return Err("unsupported operation".into()),
        }
        drop(st);
        let mut verified=action.clone();
        if export {
            verified["guardAgent"]=json!(true);
        }
        let out = self.invoke_locked(verified).await?;
        let mut st = self.state.lock().await;
        if export && (out.get("guarded") != Some(&Value::Bool(true)) || out.get("sensitive")==Some(&Value::Bool(true))) {
            st.revoke();
            return Err("page unavailable for export".into());
        }
        if st.session_id != sid {
            return Err("session changed".into());
        }
        if op == "stop" {
            st.clear_session();
        } else {
            if op == "resume" {
                st.paused = false;
            }
            if out.get("fast") != Some(&Value::Bool(true)) {
                st.update_browser_metadata(&out);
            }
            st.mark_sensitive(&out);
        }
        if !active(&conn) {
            st.drop_closed_view();
            return Err("control revoked".into());
        }
        Ok(Value::Object(out))
    }

    /// Browser access is opt-in for a single recipient. Computer Use and
    /// interactive actions on a read-only share require a single-use decision.
    pub async fn run_agent_tool(
        &self,
        thread_id: &str,
        tool: &str,
        args: Value,
    ) -> Result<String, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .ok_or("missing automation action")?;
        let is_browser = matches!(tool, "browser_read" | "browser_use");
        if !is_browser && !matches!(tool, "computer_use" | "desktop_use") {
            return Err("unsupported automation tool".into());
        }
        let read = is_browser && is_browser_read_only_op(op);
        if tool == "browser_read" && !read {
            return Err("browser_read only supports read-only ops".into());
        }
        if !is_browser && !self.computer_use_enabled() {
            return Err("Computer Use is disabled. Enable it in settings first.".into());
        }
        if !matches!(
            op,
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
        ) {
            return Err("unsupported tool operation".into());
        }
        let kind = if is_browser { "browser" } else { "computer" };
        let (needs_approval, start, grant, wt, subject) = {
            let mut st = self.state.lock().await;
            st.drop_closed_view();
            st.expire_grant();
            let start = !st.has_active_session();
            if start
                && is_browser
                && (op != "navigate"
                    || args
                        .get("url")
                        .and_then(Value::as_str)
                        .is_none_or(|u| u.trim().is_empty()))
            {
                return Err("No page is currently open in the built-in Browser. Ask the user to share a page.".into());
            }
            let (wt, sub) = self.subject(thread_id)?;
            if !start
                && (st.kind != kind
                    || st.paused
                    || st.sensitive
                    || st.thread != thread_id
                    || st.subject != sub
                    || st.worktree != wt
                    || st.expires.is_none())
            {
                return Err("No active share for this session. Ask the user to share the browser from its toolbar.".into());
            }
            let approval = start || !is_browser || (!read && !st.allow_session_clicks);
            (approval, start, st.grant, wt, sub)
        };
        if needs_approval {
            let hook = self
                .approval_hook
                .read()
                .map_err(|_| "approval unavailable")?
                .clone()
                .ok_or("approval dock unavailable")?;
            let action_kind = if is_browser {
                "browser_use"
            } else {
                "computer_use"
            };
            let label = if is_browser {
                "Browser"
            } else {
                "Computer Use"
            };
            let detail = serde_json::to_string(&args).map_err(|_| "invalid automation action")?;
            if detail.len() > 16 * 1024 {
                return Err("automation action too large to review".into());
            }
            let (allowed, why) = hook(
                thread_id.into(),
                action_kind.into(),
                format!("{label} · {op}"),
                op.into(),
                detail,
            )
            .await;
            if !allowed {
                return Err(format!("action denied: {why}"));
            }
        }
        // Never hold the engine queue during a human decision. Recheck the
        // session, destination and generation before any side effect.
        let _serial = self.serial.lock().await;
        self.check_grant(thread_id, &subject, grant, start, is_browser)
            .await?;
        if !start && is_browser {
            self.require_live_page(false).await?;
            self.check_grant(thread_id, &subject, grant, false, true).await?;
        }
        let mut expected = grant;
        if start {
            let (mode, action) = if is_browser {
                let url = args
                    .get("url")
                    .and_then(Value::as_str)
                    .ok_or("URL required")?;
                let mode = if is_loopback_browser_url(url) {
                    "dev"
                } else {
                    "standalone"
                };
                (
                    mode,
                    json!({"op":"start","kind":"browser","guardAgent":true,"mode":mode,"profile":"ephemeral","url":url,"width":1280,"height":800}),
                )
            } else {
                let mode = args
                    .get("desktopMode")
                    .or_else(|| args.get("mode"))
                    .and_then(Value::as_str)
                    .unwrap_or("isolated");
                if !matches!(mode, "background" | "virtual" | "isolated") {
                    return Err("invalid desktop mode".into());
                }
                (
                    mode,
                    json!({"op":"start","kind":"computer","mode":mode,"desktopMode":mode,
                            "target":args.get("target"),"command":args.get("command"),"args":args.get("args"),"cwd":args.get("cwd")}),
                )
            };
            let mut st = self.state.lock().await;
            if grant != st.grant || st.has_active_session() {
                return Err("session changed".into());
            }
            st.begin(kind, mode, wt);
            st.authorize(thread_id, subject.clone(), false);
            expected = st.grant;
            let sid = st.session_id.clone();
            drop(st);
            let result = self.invoke_locked(action).await;
            let mut st = self.state.lock().await;
            if sid != st.session_id {
                return Err("session changed".into());
            }
            let out = match result {
                Ok(o) => o,
                Err(e) => {
                    st.clear_session();
                    return Err(e);
                }
            };
            st.isolated_session = if is_browser {
                mode == "dev"
            } else {
                out.get("isolated") == Some(&Value::Bool(true))
            };
            st.mark_sensitive(&out);
            if st.sensitive || (is_browser && out.get("guarded") != Some(&Value::Bool(true))) {
                st.revoke();
                return Err("sensitive input, paused".into());
            }
            st.update_browser_metadata(&out);
            drop(st);
            self.check_grant(thread_id, &subject, expected, false, is_browser)
                .await?;
            if is_browser {
                return agent_result(op, out);
            }
        }
        let mut action = args.clone();
        if is_browser {
            action["guardAgent"] = json!(true);
            action["fast"] = json!(false);
        }
        let out = self.invoke_locked(action).await?;
        let mut st = self.state.lock().await;
        st.updates += 1;
        st.mark_sensitive(&out);
        if st.sensitive || (is_browser && out.get("guarded") != Some(&Value::Bool(true))) {
            st.revoke();
            return Err("sensitive input, paused".into());
        }
        st.update_browser_metadata(&out);
        drop(st);
        self.check_grant(thread_id, &subject, expected, false, is_browser)
            .await?;
        agent_result(op, out)
    }

    async fn check_grant(
        &self,
        thread: &str,
        subject: &str,
        grant: u64,
        start: bool,
        browser: bool,
    ) -> Result<(), String> {
        let mut st = self.state.lock().await;
        st.drop_closed_view();
        st.expire_grant();
        if st.grant != grant
            || st.has_active_session() == start
            || (!start
                && (st.thread != thread || st.subject != subject || st.paused || st.sensitive))
            || (!browser && !self.computer_use_enabled())
            || self.subject(thread)?.1 != subject
        {
            return Err("access revoked".into());
        }
        Ok(())
    }
}

fn agent_result(op: &str, mut out: Map<String, Value>) -> Result<String, String> {
    out.remove("audit");
    out.remove("guarded");
    // An explicit share covers only the foreground page. CDP snapshots can
    // contain titles and URLs of unrelated background tabs.
    if op == "list_tabs" {
        let current = out.get("activeTabId").and_then(Value::as_str).map(str::to_owned);
        if let Some(tabs) = out.get_mut("tabs").and_then(Value::as_array_mut) {
            tabs.retain(|tab| current.as_ref().is_some_and(|id| tab["active"] == true && tab["id"] == *id));
        }
    } else {
        out.remove("tabs");
        out.remove("activeTabId");
    }
    out.remove("profile");
    out.remove("screenshotBase64");
    if op != "console_logs" {
        out.remove("consoleLogs");
    }
    if op != "visual_snapshot" {
        out.remove("imageBase64");
    }
    if op == "visual_snapshot" {
        out.remove("logs");
        out.remove("networkErrors");
        if out
            .get("imageBase64")
            .and_then(Value::as_str)
            .is_some_and(|s| s.len() > 560_000)
        {
            out.remove("imageBase64");
            out.insert(
                "imageOmitted".into(),
                json!("screenshot exceeded 560KB agent budget"),
            );
        }
        out.remove("image");
    } else if op == "console_logs" {
        out.remove("image");
    } else {
        out.remove("logs");
        if let Some(errs) = out.remove("networkErrors") {
            if let Some(arr) = errs.as_array() {
                out.insert("networkErrorCount".into(), json!(arr.len()));
            }
        }
        out.remove("image");
        out.remove("imageBase64");
    }
    let limit = if op == "visual_snapshot" {
        600_000
    } else {
        64_000
    };
    compact_agent_browser_payload(&mut out, limit);
    let encoded = serde_json::to_string(&out).map_err(|e| e.to_string())?;
    if encoded.len() > limit {
        return Err("snapshot too large".into());
    }
    Ok(encoded)
}

/// Gracefully compacts a browser snapshot payload so dense real-world sites
/// (e.g. Google/GitHub/YouTube with 200+ interactive controls) never fail
/// `browser_read`/`browser_use` with `"snapshot too large"`.
fn compact_agent_browser_payload(out: &mut Map<String, Value>, limit: usize) {
    let fits = |m: &Map<String, Value>| {
        serde_json::to_string(m)
            .map(|s| s.len() <= limit)
            .unwrap_or(false)
    };
    if fits(out) {
        return;
    }
    let mut truncated = false;
    // Prioritize fillable inputs and primary buttons ahead of long link lists before trimming.
    if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
        items.sort_by_key(|item| {
            let is_fill = item.get("fill").and_then(Value::as_bool) == Some(true);
            if is_fill {
                return 0u8;
            }
            let role = item.get("role").and_then(Value::as_str).unwrap_or_default();
            let tag = item.get("tag").and_then(Value::as_str).unwrap_or_default();
            if matches!(role, "textbox" | "searchbox" | "combobox" | "button")
                || matches!(tag, "textarea" | "input" | "select" | "button")
            {
                1u8
            } else {
                2u8
            }
        });
    }
    for max_items in [100usize, 50, 25, 10] {
        if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
            if items.len() > max_items {
                let total = items.len();
                items.truncate(max_items);
                out.insert("totalItems".into(), json!(total));
                truncated = true;
            }
        }
        if fits(out) {
            if truncated {
                out.insert("truncated".into(), json!(true));
            }
            return;
        }
    }
    if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
        for item in items.iter_mut() {
            if let Some(obj) = item.as_object_mut() {
                obj.remove("rect");
            }
        }
        truncated = true;
    }
    for max_text in [4000usize, 2000, 800] {
        if let Some(txt) = out.get("text").and_then(Value::as_str) {
            if txt.chars().count() > max_text {
                let trimmed: String = txt.chars().take(max_text).collect();
                out.insert("text".into(), Value::String(trimmed));
                truncated = true;
            }
        }
        if fits(out) {
            if truncated {
                out.insert("truncated".into(), json!(true));
            }
            return;
        }
    }
    if let Some(items) = out.get_mut("items").and_then(Value::as_array_mut) {
        items.clear();
        truncated = true;
    }
    if truncated {
        out.insert("truncated".into(), json!(true));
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
        assert!(bridge.resolve_reference("other", "ref").is_none());
    }

    #[test]
    fn tracks_and_clears_browser_context_metadata() {
        let mut st = BridgeState::default();
        assert!(st.browser_snapshot().is_none());

        st.kind = "browser".to_string();
        st.mode = "standalone".to_string();
        st.allow_session_clicks = true;
        let mut out = Map::new();
        out.insert("url".into(), json!("https://www.youtube.com/"));
        out.insert("title".into(), json!("YouTube"));
        out.insert("text".into(), json!("Home\nSubscriptions\nSearch videos"));
        st.update_browser_metadata(&out);

        let snap = st.browser_snapshot().expect("active browser snapshot");
        assert_eq!(snap.url, "https://www.youtube.com/");
        assert_eq!(snap.title, "YouTube");
        assert!(snap.text_excerpt.contains("Search videos"));
        assert_eq!(snap.mode, "standalone");
        assert!(snap.allow_agent_control);
        assert!(!snap.paused);

        st.paused = true;
        let paused_snap = st
            .browser_snapshot()
            .expect("browser remains active when paused");
        assert!(paused_snap.text_excerpt.is_empty());
        st.paused = false;

        st.revoke();
        let revoked_snap = st
            .browser_snapshot()
            .expect("browser remains active after revoke");
        assert!(!revoked_snap.allow_agent_control);

        st.clear_session();
        assert!(st.browser_snapshot().is_none());
    }

    #[tokio::test]
    async fn browser_read_rejects_write_ops_fail_closed() {
        let bridge = EngineBridge::new();
        let err = bridge
            .run_agent_tool(
                "th_1",
                "browser_read",
                json!({ "op": "click", "target": "ref_1" }),
            )
            .await
            .unwrap_err();
        assert!(err.contains("browser_read only supports read-only ops"));
    }

    #[test]
    fn compacts_dense_browser_snapshot_instead_of_failing_size_limit() {
        let mut out = Map::new();
        out.insert("url".into(), json!("https://www.google.com/"));
        out.insert("title".into(), json!("Google"));
        let items: Vec<Value> = (0..260)
            .map(|i| {
                json!({
                    "id": format!("ref_{i}"),
                    "label": format!("Interactive control button item #{i} with descriptive accessible label text"),
                    "role": "button",
                    "fill": false,
                    "redacted": false,
                    "rect": [0.123456, 0.234567, 0.345678, 0.045678],
                    "cx": 120,
                    "cy": 240,
                })
            })
            .collect();
        out.insert("items".into(), Value::Array(items));
        out.insert("text".into(), json!("Google Search ".repeat(1200)));

        assert!(serde_json::to_string(&out).unwrap().len() > 64_000);
        compact_agent_browser_payload(&mut out, 64_000);
        let encoded = serde_json::to_string(&out).unwrap();
        assert!(encoded.len() <= 64_000, "compacted len={}", encoded.len());
        assert_eq!(out.get("truncated"), Some(&json!(true)));
        assert_eq!(out.get("url"), Some(&json!("https://www.google.com/")));
    }

    #[test]
    fn compaction_preserves_fillable_inputs_ahead_of_link_lists() {
        let mut out = Map::new();
        out.insert("url".into(), json!("https://www.baidu.com/"));
        let mut items: Vec<Value> = (0..220)
            .map(|i| {
                json!({
                    "id": format!("ref_{i}"),
                    "label": format!("Trending hot search link headline item #{i} with long description text"),
                    "tag": "a",
                    "role": "link",
                    "fill": false,
                    "redacted": false,
                    "rect": [0.1, 0.2, 0.3, 0.04],
                })
            })
            .collect();
        items.push(json!({
            "id": "ref_search",
            "label": "Search",
            "tag": "textarea",
            "role": "textarea",
            "selector": "#chat-textarea",
            "fill": true,
            "redacted": false,
        }));
        out.insert("items".into(), Value::Array(items));
        out.insert("text".into(), json!("Hot search ".repeat(1200)));

        compact_agent_browser_payload(&mut out, 20_000);
        let kept = out
            .get("items")
            .and_then(Value::as_array)
            .expect("kept items");
        assert!(
            kept.iter()
                .any(|i| i.get("id") == Some(&json!("ref_search"))),
            "fillable search textarea must survive compaction ahead of links"
        );
    }
}

#[cfg(test)]
#[path = "engine_bridge_tests.rs"]
mod session_tests;
