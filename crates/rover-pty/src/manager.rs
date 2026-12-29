//! Persistent cross-platform PTY session manager with multi-client attach,
//! coalesced fan-out, resize, and `CustomPty` (SSH) bridging.

use crate::ring_buffer::{RingBuffer, DEFAULT_RING_BUFFER_BYTES};
use chrono::Utc;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use rand::RngCore;
use rover_protocol::PtySession;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use thiserror::Error;
use tokio::sync::{mpsc, watch, Notify};

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("pty: session not found: {0}")]
    NotFound(String),
    #[error("pty: session already exited: {0}")]
    Exited(String),
    #[error("pty: {0}")]
    Io(String),
}

pub type PtyResult<T> = Result<T, PtyError>;

#[derive(Debug, Clone)]
pub struct OutputChunk {
    pub session_id: String,
    pub data: Vec<u8>,
    pub seq: u64,
    pub dropped_bytes: u64,
}

#[derive(Debug, Clone)]
pub struct ExitEvent {
    pub session_id: String,
    pub exit_code: i32,
    pub signal: String,
    pub exited_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct CreateOptions {
    pub internal: bool,
    pub id: String,
    pub worktree_id: String,
    pub target_id: String,
    pub title: String,
    pub shell: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    pub cols: u16,
    pub rows: u16,
}

type DirectoryReservation = Arc<dyn Fn(&str) -> PtyResult<Box<dyn Send>> + Send + Sync>;

/// A shell can already be live when opening its writer or allocating the
/// reader thread fails. Keep ownership until the reaper actually starts.
struct StartingChild(Option<Box<dyn portable_pty::Child + Send + Sync>>);

impl StartingChild {
    fn take(&mut self)->Box<dyn portable_pty::Child+Send+Sync>{
        self.0.take().expect("reader takes ownership once")
    }
}
impl Drop for StartingChild {
    fn drop(&mut self){
        if let Some(mut child)=self.0.take(){
            let _=child.kill();
            let _=child.wait();
        }
    }
}

#[derive(Clone, Default)]
pub struct PtyCallbacks {
    pub reserve_directory: Option<DirectoryReservation>,
    pub on_create: Option<Arc<dyn Fn(PtySession) + Send + Sync>>,
    pub on_exit: Option<Arc<dyn Fn(PtySession, ExitEvent) + Send + Sync>>,
}

/// External PTY backend (e.g., an SSH RemotePTY) that plugs into `PtyManager`'s
/// 8 MiB ring buffer and multi-client attach/replay pipeline.
pub trait CustomPty: Send + Sync + 'static {
    fn take_reader(&self) -> PtyResult<Box<dyn Read + Send>>;
    fn write_input(&self, data: &[u8]) -> PtyResult<()>;
    fn resize(&self, cols: u16, rows: u16) -> PtyResult<()>;
    fn kill(&self) -> PtyResult<()>;
    fn wait_exit(&self) -> (i32, String);
}

enum PtyBackend {
    Local {
        master: Mutex<Box<dyn MasterPty + Send>>,
        writer: Mutex<Box<dyn Write + Send>>,
        killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    },
    Custom(Arc<dyn CustomPty>),
}

impl PtyBackend {
    fn write_input(&self, data: &[u8]) -> PtyResult<()> {
        match self {
            PtyBackend::Local { writer, .. } => {
                let mut w = writer.lock().map_err(|_| PtyError::Io("writer poisoned".into()))?;
                w.write_all(data).map_err(|e| PtyError::Io(e.to_string()))?;
                w.flush().map_err(|e| PtyError::Io(e.to_string()))?;
                Ok(())
            }
            PtyBackend::Custom(c) => c.write_input(data),
        }
    }

    fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        match self {
            PtyBackend::Local { master, .. } => {
                let m = master.lock().map_err(|_| PtyError::Io("master poisoned".into()))?;
                m.resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| PtyError::Io(e.to_string()))
            }
            PtyBackend::Custom(c) => c.resize(cols, rows),
        }
    }

    fn kill(&self) -> PtyResult<()> {
        match self {
            PtyBackend::Local { killer, .. } => {
                let mut k = killer.lock().map_err(|_| PtyError::Io("killer poisoned".into()))?;
                k.kill().map_err(|e| PtyError::Io(e.to_string()))
            }
            PtyBackend::Custom(c) => c.kill(),
        }
    }
}

struct SessionState {
    internal: bool,
    user_input: bool,
    meta: PtySession,
    subscribers: HashMap<String, watch::Sender<bool>>,
    closed: bool,
}

pub struct PtySessionHandle {
    id: String,
    ring: Arc<RingBuffer>,
    notify: Arc<Notify>,
    state: RwLock<SessionState>,
    backend: Mutex<Option<Arc<PtyBackend>>>,
    done_tx: watch::Sender<bool>,
    done_rx: watch::Receiver<bool>,
}

impl PtySessionHandle {
    pub fn id(&self) -> &str {
        &self.id
    }

    fn live_backend(&self) -> PtyResult<Arc<PtyBackend>> {
        self.backend
            .lock()
            .expect("pty backend poisoned")
            .clone()
            .ok_or_else(|| PtyError::Exited(self.id.clone()))
    }

    pub fn metadata(&self) -> PtySession {
        let st = self.state.read().expect("pty session state lock poisoned");
        let mut m = st.meta.clone();
        m.internal_mirror = st.internal && !st.user_input;
        m.attached_clients = st.subscribers.len() as i32;
        m.buffer_bytes = self.ring.len() as i32;
        m
    }

    pub fn snapshot(&self) -> (Vec<u8>, u64, u64) {
        self.ring.snapshot()
    }

    pub fn read_since(&self, since_seq: u64) -> (Vec<u8>, u64, u64) {
        self.ring.read_since(since_seq)
    }

    pub fn write_input(&self, data: &[u8]) -> PtyResult<()> {
        {
            let mut st = self.state.write().expect("pty session state lock poisoned");
            if st.closed {
                return Err(PtyError::Exited(self.id.clone()));
            }
            st.user_input = true;
        }
        self.live_backend()?.write_input(data)
    }

    pub fn resize(&self, cols: u16, rows: u16) -> PtyResult<()> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        {
            let mut st = self.state.write().expect("pty session state lock poisoned");
            if st.closed {
                return Err(PtyError::Exited(self.id.clone()));
            }
            st.meta.cols = cols as i32;
            st.meta.rows = rows as i32;
        }
        self.live_backend()?.resize(cols, rows)
    }

    pub fn kill(&self) -> PtyResult<()> {
        self.live_backend()?.kill()
    }

    pub async fn wait_done(&self) {
        let mut rx = self.done_rx.clone();
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    /// Attaches a client starting at `since_seq` (0 = full retained history).
    /// Returns `(initial_bytes, initial_seq, initial_dropped, live_rx, client_id)`.
    pub fn attach(
        self: &Arc<Self>,
        client_id: Option<String>,
        since_seq: u64,
    ) -> (Vec<u8>, u64, u64, mpsc::Receiver<OutputChunk>, String) {
        let cid = client_id.unwrap_or_else(|| format!("sub_{}", rand_hex(6)));
        let mut state = self.state.write().expect("pty session state lock poisoned");
        let (initial_data, start_seq, initial_dropped) = if since_seq == 0 {
            self.ring.snapshot()
        } else {
            self.ring.read_since(since_seq)
        };

        let (stop_tx, mut stop_rx) = watch::channel(false);
        let (chunk_tx, chunk_rx) = mpsc::channel::<OutputChunk>(64);
        if !state.closed {
            if let Some(prev) = state.subscribers.insert(cid.clone(), stop_tx) {
                let _ = prev.send(true);
            }
            drop(state);
            let session_id = self.id.clone();
            let ring = self.ring.clone();
            let notify = self.notify.clone();
            let mut done_rx = self.done_rx.clone();
            tokio::spawn(async move {
                let mut cursor = start_seq;
                loop {
                    // Observe completion before draining, and register before reading.
                    let notified = notify.notified();
                    let finished = *done_rx.borrow_and_update();
                    if *stop_rx.borrow() {
                        break;
                    }
                    loop {
                        let (data, end_seq, dropped) = ring.read_since_limited(cursor, 32 * 1024);
                        if data.is_empty() {
                            break;
                        }
                        let chunk = OutputChunk {
                            session_id: session_id.clone(),
                            data,
                            seq: end_seq,
                            dropped_bytes: dropped,
                        };
                        if chunk_tx.send(chunk).await.is_err() {
                            return;
                        }
                        cursor = end_seq;
                    }
                    if finished || *stop_rx.borrow() {
                        break;
                    }
                    tokio::select! {
                        _ = notified => {}
                        _ = done_rx.changed() => {}
                        _ = stop_rx.changed() => {
                            if *stop_rx.borrow() {
                                break;
                            }
                        }
                    }
                }
            });
        }

        (initial_data, start_seq, initial_dropped, chunk_rx, cid)
    }

    pub fn detach(&self, client_id: &str) -> bool {
        let mut st = self.state.write().expect("pty session state lock poisoned");
        if let Some(stop_tx) = st.subscribers.remove(client_id) {
            let _ = stop_tx.send(true);
            return true;
        }
        false
    }

    fn finish(&self, exit_code: i32, signal: String) -> (PtySession, ExitEvent) {
        let exited_at = now_utc();
        let meta = {
            let mut st = self.state.write().expect("pty session state lock poisoned");
            st.closed = true;
            st.meta.status = "exited".to_string();
            st.meta.exit_code = Some(exit_code);
            st.meta.exited_at = exited_at.clone();
            let mut m = st.meta.clone();
            m.attached_clients = 0;
            m.buffer_bytes = self.ring.len() as i32;
            m
        };
        self.backend.lock().expect("pty backend poisoned").take();
        let _ = self.done_tx.send(true);
        self.state
            .write()
            .expect("pty state poisoned")
            .subscribers
            .clear();
        self.notify.notify_waiters();
        let ev = ExitEvent {
            session_id: self.id.clone(),
            exit_code,
            signal,
            exited_at,
        };
        (meta, ev)
    }
}

pub struct PtyManager {
    sessions: Arc<SessionMap>,
    buffer_bytes: usize,
    default_shell: String,
    callbacks: PtyCallbacks,
}

impl PtyManager {
    pub fn new(buffer_bytes: usize, default_shell: String, callbacks: PtyCallbacks) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            buffer_bytes: if buffer_bytes == 0 {
                DEFAULT_RING_BUFFER_BYTES
            } else {
                buffer_bytes
            },
            default_shell,
            callbacks,
        }
    }

    pub fn create(&self, opts: CreateOptions) -> PtyResult<Arc<PtySessionHandle>> {
        let shell = if !opts.shell.is_empty() {
            opts.shell.clone()
        } else if !self.default_shell.is_empty() {
            self.default_shell.clone()
        } else {
            resolve_default_shell()
        };
        let cols = if opts.cols == 0 { 120 } else { opts.cols };
        let rows = if opts.rows == 0 { 36 } else { opts.rows };
        let cwd = if opts.cwd.is_empty() {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .to_string_lossy()
                .into_owned()
        } else {
            opts.cwd.clone()
        };
        let id = if opts.id.is_empty() {
            format!("pty_{}", rand_hex(8))
        } else {
            opts.id.clone()
        };
        let target_id = if opts.target_id.is_empty() {
            "local".to_string()
        } else {
            opts.target_id.clone()
        };
        let title = if opts.title.is_empty() {
            shell.clone()
        } else {
            opts.title.clone()
        };

        let directory=self.callbacks.reserve_directory.as_ref().map(|reserve|reserve(&cwd)).transpose()?;
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Io(format!("allocate pty: {e}")))?;

        let mut cmd = CommandBuilder::new(&shell);
        for arg in &opts.args {
            cmd.arg(arg);
        }
        cmd.cwd(&cwd);
        if std::env::var_os("TERM").is_none() {
            cmd.env("TERM", "xterm-256color");
        }
        cmd.env("COLORTERM", "truecolor");
        cmd.env("PRISM_ROVER_PTY", "1");
        cmd.env("PRISM_ROVER_PTY_ID", &id);
        for (k, v) in &opts.env {
            cmd.env(k, v);
        }

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| PtyError::Io(format!("spawn pty {shell:?}: {e}")))?;
        let pid = child.process_id().unwrap_or(0) as i32;
        let killer = child.clone_killer();
        let mut pending=StartingChild(Some(child));
        drop(pair.slave);

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| PtyError::Io(format!("clone pty reader: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| PtyError::Io(format!("take pty writer: {e}")))?;

        let meta = PtySession {
            internal_mirror: opts.internal,
            id: id.clone(),
            worktree_id: opts.worktree_id,
            target_id,
            title,
            shell,
            cwd,
            cols: cols as i32,
            rows: rows as i32,
            pid,
            status: "running".to_string(),
            exit_code: None,
            attached_clients: 0,
            buffer_bytes: 0,
            created_at: now_utc(),
            exited_at: String::new(),
        };

        let (done_tx, done_rx) = watch::channel(false);
        let handle = Arc::new(PtySessionHandle {
            id: id.clone(),
            ring: Arc::new(RingBuffer::new(self.buffer_bytes)),
            notify: Arc::new(Notify::new()),
            state: RwLock::new(SessionState {
                internal: opts.internal,
                user_input: false,
                meta: meta.clone(),
                subscribers: HashMap::new(),
                closed: false,
            }),
            backend: Mutex::new(Some(Arc::new(PtyBackend::Local {
                master: Mutex::new(pair.master),
                writer: Mutex::new(writer),
                killer: Mutex::new(killer),
            }))),
            done_tx,
            done_rx,
        });

        self.sessions
            .write()
            .expect("pty manager lock poisoned")
            .insert(id.clone(), handle.clone());

        if let Some(cb) = &self.callbacks.on_create {
            cb(meta);
        }

        let sessions = Arc::downgrade(&self.sessions);
        let on_exit = self.callbacks.on_exit.clone();
        let h_clone = handle.clone();
        std::thread::Builder::new()
            .name(format!("pty-read-{id}"))
            .spawn(move || {
                let mut child=pending.take();
                pump_reader(reader, &h_clone.ring, &h_clone.notify);
                let (code, sig) = match child.wait() {
                    Ok(status) => (
                        status.exit_code() as i32,
                        status.signal().map(str::to_string).unwrap_or_default(),
                    ),
                    Err(_) => (-1, String::new()),
                };
                drop(directory);
                let (final_meta, ev) = h_clone.finish(code, sig);
                if let Some(map) = sessions.upgrade() {
                    trim_exited(&map);
                }
                if let Some(cb) = on_exit {
                    cb(final_meta, ev);
                }
            })
            .map_err(|e| {
                self.close_failed_launch(&handle);
                PtyError::Io(format!("spawn pty reader thread: {e}"))
            })?;

        Ok(handle)
    }

    pub fn create_custom(
        &self,
        opts: CreateOptions,
        custom: Arc<dyn CustomPty>,
    ) -> PtyResult<Arc<PtySessionHandle>> {
        let cols = if opts.cols == 0 { 120 } else { opts.cols };
        let rows = if opts.rows == 0 { 36 } else { opts.rows };
        let id = if opts.id.is_empty() {
            format!("pty_{}", rand_hex(8))
        } else {
            opts.id.clone()
        };
        let reader = custom.take_reader().inspect_err(|_| {
            let _ = custom.kill();
        })?;
        let meta = PtySession {
            internal_mirror: opts.internal,
            id: id.clone(),
            worktree_id: opts.worktree_id,
            target_id: if opts.target_id.is_empty() {
                "ssh".to_string()
            } else {
                opts.target_id
            },
            title: if opts.title.is_empty() {
                "ssh".to_string()
            } else {
                opts.title
            },
            shell: if opts.shell.is_empty() {
                "ssh".to_string()
            } else {
                opts.shell
            },
            cwd: opts.cwd,
            cols: cols as i32,
            rows: rows as i32,
            pid: 0,
            status: "running".to_string(),
            exit_code: None,
            attached_clients: 0,
            buffer_bytes: 0,
            created_at: now_utc(),
            exited_at: String::new(),
        };

        let (done_tx, done_rx) = watch::channel(false);
        let handle = Arc::new(PtySessionHandle {
            id: id.clone(),
            ring: Arc::new(RingBuffer::new(self.buffer_bytes)),
            notify: Arc::new(Notify::new()),
            state: RwLock::new(SessionState {
                internal: opts.internal,
                user_input: false,
                meta: meta.clone(),
                subscribers: HashMap::new(),
                closed: false,
            }),
            backend: Mutex::new(Some(Arc::new(PtyBackend::Custom(custom.clone())))),
            done_tx,
            done_rx,
        });

        self.sessions
            .write()
            .expect("pty manager lock poisoned")
            .insert(id.clone(), handle.clone());

        if let Some(cb) = &self.callbacks.on_create {
            cb(meta);
        }

        let sessions = Arc::downgrade(&self.sessions);
        let on_exit = self.callbacks.on_exit.clone();
        let h_clone = handle.clone();
        std::thread::Builder::new()
            .name(format!("pty-custom-{id}"))
            .spawn(move || {
                pump_reader(reader, &h_clone.ring, &h_clone.notify);
                let (code, sig) = custom.wait_exit();
                let (final_meta, ev) = h_clone.finish(code, sig);
                if let Some(map) = sessions.upgrade() {
                    trim_exited(&map);
                }
                if let Some(cb) = on_exit {
                    cb(final_meta, ev);
                }
            })
            .map_err(|e| {
                let _=handle.kill();
                self.close_failed_launch(&handle);
                PtyError::Io(format!("spawn custom pty thread: {e}"))
            })?;

        Ok(handle)
    }

    fn close_failed_launch(&self,handle:&PtySessionHandle){
        let (meta,event)=handle.finish(-1,"reader unavailable".to_owned());
        self.sessions.write().expect("pty manager lock poisoned").remove(handle.id());
        if let Some(cb)=&self.callbacks.on_exit {cb(meta,event);}
    }

    pub fn get(&self, id: &str) -> PtyResult<Arc<PtySessionHandle>> {
        self.sessions
            .read()
            .expect("pty manager lock poisoned")
            .get(id)
            .cloned()
            .ok_or_else(|| PtyError::NotFound(id.to_string()))
    }

    pub fn list(&self, worktree_id: &str) -> Vec<PtySession> {
        let guard = self.sessions.read().expect("pty manager lock poisoned");
        let mut out: Vec<PtySession> = guard
            .values()
            .map(|h| h.metadata())
            .filter(|m| worktree_id.is_empty() || m.worktree_id == worktree_id)
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn active_count(&self) -> i32 {
        self.sessions
            .read()
            .expect("pty manager lock poisoned")
            .values()
            .filter(|h| h.metadata().status == "running")
            .count() as i32
    }

    pub fn write_input(&self, id: &str, data: &[u8]) -> PtyResult<()> {
        self.get(id)?.write_input(data)
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> PtyResult<()> {
        self.get(id)?.resize(cols, rows)
    }

    pub fn kill(&self, id: &str) -> PtyResult<()> {
        let h = self.get(id)?;
        h.kill()
    }

    pub fn close_all(&self) {
        let handles: Vec<Arc<PtySessionHandle>> = self
            .sessions
            .read()
            .expect("pty manager lock poisoned")
            .values()
            .cloned()
            .collect();
        for h in handles {
            let _ = h.kill();
        }
    }
}

type SessionMap = RwLock<HashMap<String, Arc<PtySessionHandle>>>;
fn trim_exited(map: &SessionMap) {
    const RETAIN: usize = 16;
    let mut sessions = map.write().expect("pty manager lock poisoned");
    if sessions.len() <= RETAIN {
        return;
    }
    let mut retired: Vec<_> = sessions
        .iter()
        .filter_map(|(id, session)| {
            let state = session.state.read().ok()?;
            state
                .closed
                .then(|| (state.meta.exited_at.clone(), id.clone()))
        })
        .collect();
    retired.sort_unstable();
    let count = retired.len().saturating_sub(RETAIN);
    for (_, id) in retired.into_iter().take(count) {
        sessions.remove(&id);
    }
}

fn pump_reader(mut reader: Box<dyn Read + Send>, ring: &RingBuffer, notify: &Notify) {
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                ring.write(&buf[..n]);
                notify.notify_waiters();
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn resolve_default_shell() -> String {
    #[cfg(windows)]
    {
        for candidate in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
            if let Ok(path) = which_in_path(candidate) {
                return path;
            }
        }
        "cmd.exe".to_string()
    }
    #[cfg(not(windows))]
    {
        if let Ok(sh) = std::env::var("SHELL") {
            if !sh.trim().is_empty() && std::path::Path::new(&sh).exists() {
                return sh;
            }
        }
        for candidate in ["/bin/bash", "/bin/zsh", "/bin/sh"] {
            if std::path::Path::new(candidate).exists() {
                return candidate.to_string();
            }
        }
        "/bin/sh".to_string()
    }
}

#[cfg(windows)]
fn which_in_path(bin: &str) -> Result<String, ()> {
    let path_var = std::env::var_os("PATH").ok_or(())?;
    for dir in std::env::split_paths(&path_var) {
        let cand = dir.join(bin);
        if cand.is_file() {
            return Ok(cand.to_string_lossy().into_owned());
        }
    }
    Err(())
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn now_utc() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)
}

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn drains_final_bytes_and_bounds_retired_sessions() {
        let manager = PtyManager::new(4096, "/bin/sh".into(), PtyCallbacks::default());
        for _ in 0..24 {
            let session = manager
                .create(CreateOptions {
                    shell: "/bin/sh".into(),
                    args: vec!["-c".into(), "printf tail".into()],
                    ..Default::default()
                })
                .unwrap();
            let (mut bytes, _, _, mut rx, _) = session.attach(None, 0);
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Some(chunk) = rx.recv().await {
                    bytes.extend(chunk.data);
                }
            })
            .await
            .unwrap();
            assert_eq!(bytes, b"tail");
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while manager.list("").len() > 16 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(manager.active_count(), 0);
    }

    #[tokio::test]
    async fn live_pty_streams_replays_resizes_and_exits_cleanly() {
        let mgr = PtyManager::new(64 * 1024, "/bin/sh".to_string(), PtyCallbacks::default());
        let sess = mgr
            .create(CreateOptions {
                shell: "/bin/sh".into(),
                args: vec!["-c".into(), "echo PROVER_HELLO; read line; echo GOT:$line".into()],
                cols: 100,
                rows: 30,
                ..Default::default()
            })
            .unwrap();

        let (init_bytes, mut seq, _, mut rx, cid) = sess.attach(None, 0);
        let mut collected = String::from_utf8_lossy(&init_bytes).into_owned();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while !collected.contains("PROVER_HELLO") && tokio::time::Instant::now() < deadline {
            if let Ok(Some(chunk)) =
                tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                seq = chunk.seq;
                collected.push_str(&String::from_utf8_lossy(&chunk.data));
            }
        }
        assert!(
            collected.contains("PROVER_HELLO"),
            "expected PROVER_HELLO in {collected:?}"
        );

        // Resize works while running.
        mgr.resize(sess.id(), 140, 44).unwrap();
        assert_eq!(sess.metadata().cols, 140);
        assert_eq!(sess.metadata().rows, 44);

        // Input echoes back and exits.
        mgr.write_input(sess.id(), b"RUST_V2\n").unwrap();
        while !collected.contains("GOT:RUST_V2") && tokio::time::Instant::now() < deadline {
            if let Ok(Some(chunk)) =
                tokio::time::timeout(Duration::from_millis(500), rx.recv()).await
            {
                seq = chunk.seq;
                collected.push_str(&String::from_utf8_lossy(&chunk.data));
            }
        }
        assert!(
            collected.contains("GOT:RUST_V2"),
            "expected GOT:RUST_V2 in {collected:?}"
        );
        assert!(seq > 0);

        // Late-attaching second client replays complete history from ring buffer.
        let (replay, _, dropped, _, _) = sess.attach(None, 0);
        assert_eq!(dropped, 0);
        let replay_str = String::from_utf8_lossy(&replay);
        assert!(replay_str.contains("PROVER_HELLO"));
        assert!(replay_str.contains("GOT:RUST_V2"));

        sess.detach(&cid);
        tokio::time::timeout(Duration::from_secs(5), sess.wait_done())
            .await
            .unwrap();
        assert_eq!(sess.metadata().status, "exited");
        assert_eq!(sess.metadata().exit_code, Some(0));
    }
}
