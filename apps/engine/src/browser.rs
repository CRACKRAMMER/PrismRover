//! Async event-driven CDP Browser Use v2 engine:
//! - Dual network mode: `dev` (all loopback ports + HTTPS localhost + static GET)
//!   and `standalone` (independent web control over public HTTP/HTTPS with SSRF guard).
//! - Persistent named isolated profiles (`~/.local/share/prism-rover/browser-profiles/<name>`)
//!   or `ephemeral` temporary profiles.
//! - True CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText`
//!   + visual independent virtual cursor overlay (never touches host physical mouse).
//! - Field-level sensitive credential redaction (no whole-page blackouts on `iframe` or `token`).

use crate::field;
use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    net::IpAddr,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use url::Url;

fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn binary() -> Option<PathBuf> {
    if let Some(path) = env::var_os("PRISM_ROVER_BROWSER") {
        return Some(PathBuf::from(path)).filter(|p| executable(p));
    }
    #[cfg(windows)]
    let names = ["chrome.exe", "msedge.exe", "chromium.exe"];
    #[cfg(not(windows))]
    let names = [
        "chromium",
        "google-chrome",
        "chromium-browser",
        "google-chrome-stable",
        "microsoft-edge",
    ];
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    #[cfg(windows)]
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(root) = env::var_os(key).map(PathBuf::from) {
            dirs.extend(
                [
                    "Google/Chrome/Application",
                    "Microsoft/Edge/Application",
                    "Chromium/Application",
                ]
                .map(|p| root.join(p)),
            );
        }
    }
    #[cfg(target_os = "linux")]
    dirs.extend(["/usr/bin", "/usr/local/bin", "/snap/bin"].map(PathBuf::from));
    #[cfg(target_os = "macos")]
    {
        let locations = std::iter::once(PathBuf::from("/Applications"))
            .chain(env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications")));
        for root in locations {
            for name in ["Google Chrome", "Microsoft Edge", "Chromium"] {
                let app = root.join(format!("{name}.app/Contents/MacOS/{name}"));
                if executable(&app) {
                    return Some(app);
                }
            }
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    }
    for dir in dirs {
        for name in names {
            let path = dir.join(name);
            if executable(&path) {
                return Some(path);
            }
        }
    }
    let cache = PathBuf::from(env::var_os("HOME")?).join(".cache/ms-playwright");
    fs::read_dir(cache)
        .ok()?
        .flatten()
        .map(|d| d.path().join("chrome-linux64/chrome"))
        .filter(|p| executable(p))
        .max()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserMode {
    /// Local dev server mode: allows all loopback ports (HTTP & HTTPS) + read-only static assets + explicit allowedOrigins.
    Dev,
    /// Independent web control mode: allows public HTTP/HTTPS websites while blocking SSRF/metadata/file/chrome schemes.
    Standalone,
}

impl BrowserMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            BrowserMode::Dev => "dev",
            BrowserMode::Standalone => "standalone",
        }
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

fn is_blocked_ipv4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 64)
}

/// Checks whether a parsed IP address is a private, loopback, link-local, CGNAT, or metadata address.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ipv4(mapped);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Checks whether an IP or hostname is a cloud metadata or private SSRF target blocked in `Standalone` mode.
fn is_blocked_ssrf_host(host: &str) -> bool {
    let clean = host
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean == "localhost"
        || clean.ends_with(".localhost")
        || clean == "localhost.localdomain"
        || clean == "metadata.google.internal"
        || clean == "metadata"
        || clean.ends_with(".internal")
        || clean.ends_with(".local")
    {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    false
}

/// Resolves DNS records (A + AAAA) for `host` and blocks if ANY resolved address is private/loopback/metadata
/// or if DNS resolution fails/times out (Fail-Closed SSRF & DNS-rebinding defense).
pub async fn is_blocked_resolved_host(host: &str, port: u16) -> bool {
    if is_blocked_ssrf_host(host) {
        return true;
    }
    let clean = host
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean.parse::<IpAddr>().is_ok() {
        // Already validated by `is_blocked_ssrf_host` above.
        return false;
    }
    let lookup = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::net::lookup_host((clean.as_str(), port)),
    )
    .await;
    match lookup {
        Ok(Ok(addrs)) => {
            let mut count = 0usize;
            for addr in addrs {
                count += 1;
                if is_blocked_ip(addr.ip()) {
                    return true;
                }
            }
            count == 0
        }
        _ => true,
    }
}

/// Async navigation guard combining syntactic URL validation with live DNS resolution SSRF checks.
pub async fn validate_nav_url_resolved(
    raw: &str,
    mode: BrowserMode,
    allowed_origins: &[String],
) -> Result<Url> {
    let u = validate_nav_url(raw, mode, allowed_origins)?;
    let origin = u.origin().ascii_serialization();
    if mode == BrowserMode::Standalone
        && !allowed_origins.iter().any(|o| o.eq_ignore_ascii_case(&origin))
    {
        let host = u.host_str().context("URL missing host")?;
        let port = u.port_or_known_default().unwrap_or(443);
        ensure!(
            !is_blocked_resolved_host(host, port).await,
            "Standalone Web mode blocked DNS/SSRF private or unresolved host ({host})"
        );
    }
    Ok(u)
}

/// Validates a navigation URL for the requested `BrowserMode` and `allowed_origins`.
pub fn validate_nav_url(raw: &str, mode: BrowserMode, allowed_origins: &[String]) -> Result<Url> {
    let u = Url::parse(raw).context("invalid URL")?;
    ensure!(
        matches!(u.scheme(), "http" | "https"),
        "Only http:// and https:// URLs are allowed"
    );
    ensure!(
        u.username().is_empty() && u.password().is_none(),
        "Credentials in URL are not allowed"
    );
    let host = u.host_str().context("URL missing host")?;
    let origin = u.origin().ascii_serialization();
    if allowed_origins.iter().any(|o| o.eq_ignore_ascii_case(&origin)) {
        return Ok(u);
    }
    match mode {
        BrowserMode::Dev => {
            ensure!(
                is_loopback_host(host) && u.port_or_known_default().is_some_and(|p| p > 0),
                "Dev mode allows localhost/127.0.0.1/[::1] URLs (switch to Standalone Web mode for external sites)"
            );
            Ok(u)
        }
        BrowserMode::Standalone => {
            ensure!(
                !is_blocked_ssrf_host(host),
                "Standalone Web mode blocks private/loopback/metadata SSRF hosts ({host})"
            );
            Ok(u)
        }
    }
}

fn should_allow_subresource(
    url_str: &str,
    resource_type: &str,
    method: &str,
    mode: BrowserMode,
    allowed_origins: &[String],
) -> bool {
    if url_str.starts_with("data:") || url_str.starts_with("blob:") {
        return true;
    }
    let Ok(u) = Url::parse(url_str) else {
        return false;
    };
    if !matches!(u.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = u.host_str() else {
        return false;
    };
    let origin = u.origin().ascii_serialization();
    if allowed_origins.iter().any(|o| o.eq_ignore_ascii_case(&origin)) {
        return true;
    }
    match mode {
        BrowserMode::Dev => {
            if is_loopback_host(host) {
                return true;
            }
            // Allow read-only static assets (fonts/images/styles) even in Dev mode so UI renders accurately.
            method.eq_ignore_ascii_case("GET")
                && matches!(
                    resource_type,
                    "Font" | "Image" | "Stylesheet" | "Media" | "Manifest"
                )
        }
        BrowserMode::Standalone => !is_blocked_ssrf_host(host),
    }
}

enum ProfileBacking {
    Ephemeral(tempfile::TempDir),
    Persistent(PathBuf),
}

impl ProfileBacking {
    fn path(&self) -> &Path {
        match self {
            ProfileBacking::Ephemeral(d) => d.path(),
            ProfileBacking::Persistent(p) => p.as_path(),
        }
    }
}

struct BrowserProcess {
    child: Child,
    backing: ProfileBacking,
}

impl Drop for BrowserProcess {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            let pid = self.child.id();
            if pid > 1 {
                unsafe {
                    let _ = kill(-(pid as i32), 9);
                }
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn profiles_root() -> PathBuf {
    env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
        .or_else(|| env::var_os("LOCALAPPDATA").map(PathBuf::from))
        .unwrap_or_else(env::temp_dir)
        .join("prism-rover")
        .join("browser-profiles")
}

pub fn list_profiles() -> Vec<String> {
    let mut out = vec!["ephemeral".to_string(), "default".to_string()];
    if let Ok(rd) = fs::read_dir(profiles_root()) {
        for entry in rd.flatten() {
            if entry.path().is_dir() {
                if let Some(name) = entry.file_name().to_str() {
                    if !out.iter().any(|existing| existing == name) {
                        out.push(name.to_string());
                    }
                }
            }
        }
    }
    out
}

fn resolve_profile_backing(profile_name: &str) -> Result<ProfileBacking> {
    let clean = profile_name.trim();
    if clean.is_empty() || clean.eq_ignore_ascii_case("ephemeral") {
        return Ok(ProfileBacking::Ephemeral(tempfile::tempdir()?));
    }
    let safe: String = clean
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(40)
        .collect();
    ensure!(!safe.is_empty(), "invalid browser profile name");
    let base = profiles_root().join(safe);
    fs::create_dir_all(&base)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&base, fs::Permissions::from_mode(0o700));
    }
    Ok(ProfileBacking::Persistent(base))
}

#[derive(Default)]
struct SharedCdpState {
    logs: Vec<String>,
    network_errors: Vec<Value>,
    pending: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
}

pub struct Browser {
    _proc: BrowserProcess,
    tx: mpsc::UnboundedSender<String>,
    shared: Arc<Mutex<SharedCdpState>>,
    reader_task: tokio::task::JoinHandle<()>,
    session_bg: Arc<Mutex<Option<String>>>,
    session: Option<String>,
    tabs: HashMap<String, String>,
    tab_order: Vec<String>,
    active_tab: String,
    streaming: bool,
    next_id: u64,
    mode: BrowserMode,
    profile_name: String,
    allowed_origins: Vec<String>,
    viewport_w: i64,
    viewport_h: i64,
    cursor_x: f64,
    cursor_y: f64,
    current_url: String,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self
            .tx
            .send(r#"{"id":0,"method":"Browser.close"}"#.to_string());
        self.reader_task.abort();
    }
}

impl Browser {
    pub async fn open(
        raw_url: &str,
        mode: BrowserMode,
        profile_name: &str,
        allowed_origins: Vec<String>,
        viewport: (i64, i64),
        event_tx: Option<tokio::sync::watch::Sender<Value>>,
    ) -> Result<Self> {
        let url = validate_nav_url_resolved(raw_url, mode, &allowed_origins).await?;
        let backing = resolve_profile_backing(profile_name)?;
        // Remove any stale DevToolsActivePort from a previous persistent-profile crash
        // so we never dial an obsolete port before the newly spawned Chromium writes its own.
        let _ = fs::remove_file(backing.path().join("DevToolsActivePort"));
        let vw = viewport.0.clamp(320, 2560);
        let vh = viewport.1.clamp(480, 1600);

        let mut cmd = Command::new(binary().context("Install Chromium/Chrome or set PRISM_ROVER_BROWSER")?);
        cmd.args([
            "--headless=new",
            "--no-first-run",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-extensions",
            "--disable-component-update",
            "--no-default-browser-check",
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
            "--disable-dev-shm-usage",
        ]);
        if mode == BrowserMode::Dev {
            cmd.arg("--ignore-certificate-errors");
        }
        cmd.arg(format!("--window-size={vw},{vh}"))
            .arg(format!("--user-data-dir={}", backing.path().display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }

        let child = cmd.spawn().context("spawn Chromium")?;
        let mut proc = BrowserProcess { child, backing };
        let start = Instant::now();
        let (port, ws_path) = loop {
            if let Ok(raw) = fs::read_to_string(proc.backing.path().join("DevToolsActivePort")) {
                let mut lines = raw.lines();
                if let (Some(p), Some(path)) = (lines.next(), lines.next()) {
                    if let Ok(port_num) = p.trim().parse::<u16>() {
                        break (port_num, path.trim().to_owned());
                    }
                }
            }
            ensure!(
                proc.child.try_wait()?.is_none() && start.elapsed().as_secs() < 10,
                "Chromium did not start within 10s"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        };

        let (ws_stream, _) = connect_async(format!("ws://127.0.0.1:{port}{ws_path}"))
            .await
            .context("connect to Chromium CDP")?;
        let (mut ws_sink, mut ws_rx) = ws_stream.split();
        let (tx, mut out_rx) = mpsc::unbounded_channel::<String>();
        let shared = Arc::new(Mutex::new(SharedCdpState::default()));

        let tx_bg = tx.clone();
        let shared_bg = shared.clone();
        let allowed_bg = allowed_origins.clone();
        let session_bg: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let session_reader = session_bg.clone();
        let dns_cache: Arc<Mutex<HashMap<String, (bool, Instant)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let bg_id_counter = Arc::new(AtomicU64::new(900_000));

        let writer_handle = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if ws_sink.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });

        let reader_task = tokio::spawn(async move {
            let mut last_stream_frame = Instant::now() - Duration::from_secs(1);
            while let Some(Ok(msg)) = ws_rx.next().await {
                let Message::Text(txt) = msg else { continue };
                let Ok(mut m) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if let Some(id) = m.get("id").and_then(Value::as_u64) {
                    let tx_waiter = shared_bg.lock().await.pending.remove(&id);
                    if let Some(ch) = tx_waiter {
                        if let Some(err) = m.get("error").filter(|v| !v.is_null()) {
                            let _ = ch.send(Err(err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("CDP error")
                                .to_string()));
                        } else {
                            let _ = ch.send(Ok(m["result"].take()));
                        }
                    }
                    continue;
                }
                let ev_session = m
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let p = &m["params"];
                let active_sid = match ev_session {
                    Some(s) => Some(s),
                    None => session_reader.lock().await.clone(),
                };
                let send_bg = |method: &str, params: Value, target_sid: Option<String>| {
                    let id = bg_id_counter.fetch_add(1, Ordering::Relaxed);
                    let mut frame = json!({"id": id, "method": method, "params": params});
                    if let Some(s) = target_sid {
                        frame["sessionId"] = json!(s);
                    }
                    let _ = tx_bg.send(frame.to_string());
                };
                let mut log_line: Option<String> = None;
                match m["method"].as_str() {
                    Some("Fetch.requestPaused") => {
                        let req_url = p["request"]["url"].as_str().unwrap_or_default();
                        let req_method = p["request"]["method"].as_str().unwrap_or("GET");
                        let rtype = p["resourceType"].as_str().unwrap_or("Other");
                        let req_id = p["requestId"].clone();
                        if !should_allow_subresource(req_url, rtype, req_method, mode, &allowed_bg) {
                            send_bg(
                                "Fetch.failRequest",
                                json!({"requestId": req_id, "errorReason": "BlockedByClient"}),
                                active_sid,
                            );
                        } else if mode == BrowserMode::Standalone {
                            if let Ok(parsed) = Url::parse(req_url) {
                                let origin = parsed.origin().ascii_serialization();
                                let allowed_origin = allowed_bg
                                    .iter()
                                    .any(|o| o.eq_ignore_ascii_case(&origin));
                                if matches!(parsed.scheme(), "http" | "https") && !allowed_origin {
                                    let host = parsed.host_str().unwrap_or_default().to_string();
                                    let port = parsed.port_or_known_default().unwrap_or(443);
                                    let key = format!("{host}:{port}");
                                    let cached = {
                                        let guard = dns_cache.lock().await;
                                        guard.get(&key).and_then(|(blocked, ts)| {
                                            (ts.elapsed() < Duration::from_secs(60))
                                                .then_some(*blocked)
                                        })
                                    };
                                    match cached {
                                        Some(true) => send_bg(
                                            "Fetch.failRequest",
                                            json!({"requestId": req_id, "errorReason": "BlockedByClient"}),
                                            active_sid,
                                        ),
                                        Some(false) => send_bg(
                                            "Fetch.continueRequest",
                                            json!({"requestId": req_id}),
                                            active_sid,
                                        ),
                                        None => {
                                            let tx_task = tx_bg.clone();
                                            let cache_task = dns_cache.clone();
                                            let id_ctr = bg_id_counter.clone();
                                            let sid_task = active_sid.clone();
                                            tokio::spawn(async move {
                                                let blocked =
                                                    is_blocked_resolved_host(&host, port).await;
                                                cache_task
                                                    .lock()
                                                    .await
                                                    .insert(key, (blocked, Instant::now()));
                                                let id = id_ctr.fetch_add(1, Ordering::Relaxed);
                                                let mut frame = if blocked {
                                                    json!({
                                                        "id": id,
                                                        "method": "Fetch.failRequest",
                                                        "params": {
                                                            "requestId": req_id,
                                                            "errorReason": "BlockedByClient"
                                                        }
                                                    })
                                                } else {
                                                    json!({
                                                        "id": id,
                                                        "method": "Fetch.continueRequest",
                                                        "params": {"requestId": req_id}
                                                    })
                                                };
                                                if let Some(s) = sid_task {
                                                    frame["sessionId"] = json!(s);
                                                }
                                                let _ = tx_task.send(frame.to_string());
                                            });
                                        }
                                    }
                                } else {
                                    send_bg(
                                        "Fetch.continueRequest",
                                        json!({"requestId": req_id}),
                                        active_sid,
                                    );
                                }
                            } else {
                                send_bg(
                                    "Fetch.continueRequest",
                                    json!({"requestId": req_id}),
                                    active_sid,
                                );
                            }
                        } else {
                            send_bg(
                                "Fetch.continueRequest",
                                json!({"requestId": req_id}),
                                active_sid,
                            );
                        }
                    }
                    Some("Page.screencastFrame") => {
                        if let Some(frame_sid) = p.get("sessionId").and_then(Value::as_i64) {
                            send_bg(
                                "Page.screencastFrameAck",
                                json!({"sessionId": frame_sid}),
                                active_sid,
                            );
                        }
                        if let Some(ref ev_tx) = event_tx {
                            if last_stream_frame.elapsed() >= Duration::from_millis(65) {
                                last_stream_frame = Instant::now();
                                if let Some(data) = p.get("data").and_then(Value::as_str) {
                                    let _ = ev_tx.send(json!({
                                        "event": "automation.frame",
                                        "payload": {
                                            "kind": "browser",
                                            "format": "jpeg",
                                            "image": data,
                                            "width": p["metadata"]["deviceWidth"],
                                            "height": p["metadata"]["deviceHeight"],
                                            "timestamp": p["metadata"]["timestamp"],
                                        }
                                    }));
                                }
                            }
                        }
                    }
                    Some("Runtime.exceptionThrown") => {
                        if let Some(d) = p["exceptionDetails"]["exception"]["description"]
                            .as_str()
                            .or_else(|| p["exceptionDetails"]["text"].as_str())
                        {
                            log_line = Some(format!("[exception] {d}"));
                        }
                    }
                    Some("Runtime.consoleAPICalled")
                        if matches!(p["type"].as_str(), Some("error" | "warning")) =>
                    {
                        let level = p["type"].as_str().unwrap_or("error");
                        let joined = p["args"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|a| {
                                        a.get("value")
                                            .and_then(Value::as_str)
                                            .or_else(|| a.get("description").and_then(Value::as_str))
                                    })
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                            .unwrap_or_default();
                        if !joined.is_empty() {
                            log_line = Some(format!("[{level}] {joined}"));
                        }
                    }
                    Some("Log.entryAdded") if p["entry"]["level"] == "error" => {
                        if let Some(t) = p["entry"]["text"].as_str() {
                            log_line = Some(format!("[log] {t}"));
                        }
                    }
                    Some("Network.responseReceived") => {
                        let status = p["response"]["status"].as_u64().unwrap_or(200);
                        let rurl = p["response"]["url"].as_str().unwrap_or_default();
                        if status >= 400 && !crate::sensitive_secret_value(rurl) {
                            let mut st = shared_bg.lock().await;
                            if st.network_errors.len() >= 40 {
                                st.network_errors.remove(0);
                            }
                            st.network_errors.push(json!({
                                "kind": "http_error",
                                "status": status,
                                "statusText": p["response"]["statusText"].as_str().unwrap_or_default(),
                                "url": rurl.chars().take(300).collect::<String>(),
                                "mimeType": p["response"]["mimeType"].as_str().unwrap_or_default(),
                            }));
                        }
                    }
                    Some("Network.loadingFailed") => {
                        let err_text = p["errorText"].as_str().unwrap_or("request failed");
                        if err_text != "net::ERR_BLOCKED_BY_CLIENT"
                            && !crate::sensitive_secret_value(err_text)
                        {
                            let mut st = shared_bg.lock().await;
                            if st.network_errors.len() >= 40 {
                                st.network_errors.remove(0);
                            }
                            st.network_errors.push(json!({
                                "kind": "network_failed",
                                "errorText": err_text.chars().take(300).collect::<String>(),
                                "requestId": p["requestId"].as_str().unwrap_or_default(),
                            }));
                        }
                    }
                    Some("Page.javascriptDialogOpening") => {
                        send_bg(
                            "Page.handleJavaScriptDialog",
                            json!({"accept": false}),
                            active_sid,
                        );
                        log_line = Some("JavaScript dialog dismissed".to_string());
                    }
                    _ => {}
                }
                if let Some(s) = log_line.filter(|s| !crate::sensitive_secret_value(s)) {
                    let mut st = shared_bg.lock().await;
                    if st.logs.len() >= 50 {
                        st.logs.remove(0);
                    }
                    st.logs.push(s.chars().take(400).collect());
                }
            }
            writer_handle.abort();
        });

        let mut b = Self {
            _proc: proc,
            tx,
            shared,
            reader_task,
            session_bg,
            session: None,
            tabs: HashMap::new(),
            tab_order: Vec::new(),
            active_tab: String::new(),
            streaming: false,
            next_id: 0,
            mode,
            profile_name: if profile_name.is_empty() {
                "ephemeral".to_string()
            } else {
                profile_name.to_string()
            },
            allowed_origins,
            viewport_w: vw,
            viewport_h: vh,
            cursor_x: (vw as f64) / 2.0,
            cursor_y: (vh as f64) / 2.0,
            current_url: url.as_str().to_string(),
        };

        b.call_browser("Browser.setDownloadBehavior", json!({"behavior": "deny"}))
            .await?;
        let info = b.call_browser("Target.getTargets", json!({})).await?;
        let target_id = info["targetInfos"]
            .as_array()
            .and_then(|a| a.iter().find(|t| t["type"] == "page"))
            .and_then(|t| t["targetId"].as_str())
            .map(ToOwned::to_owned)
            .context("no browser page target")?;
        b.attach_and_init_tab(&target_id).await?;
        let nav = b
            .call("Page.navigate", json!({"url": url.as_str()}))
            .await?;
        ensure!(
            nav["errorText"].is_null(),
            "Cannot open URL: {}",
            nav["errorText"].as_str().unwrap_or("navigation error")
        );
        Ok(b)
    }

    async fn call_raw(&mut self, method: &str, params: Value, session: Option<&str>) -> Result<Value> {
        self.next_id += 1;
        let id = self.next_id;
        let mut msg = json!({"id": id, "method": method, "params": params});
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        let (tx, rx) = oneshot::channel();
        self.shared.lock().await.pending.insert(id, tx);
        self.tx
            .send(msg.to_string())
            .map_err(|_| anyhow::anyhow!("browser CDP channel closed"))?;
        match tokio::time::timeout(Duration::from_secs(12), rx).await {
            Ok(Ok(Ok(val))) => Ok(val),
            Ok(Ok(Err(e))) => bail!("Chromium rejected {method}: {e}"),
            Ok(Err(_)) => bail!("Chromium disconnected during {method}"),
            Err(_) => {
                self.shared.lock().await.pending.remove(&id);
                bail!("CDP call {method} timed out after 12s");
            }
        }
    }

    async fn call_browser(&mut self, method: &str, params: Value) -> Result<Value> {
        self.call_raw(method, params, None).await
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let sid = self.session.clone();
        self.call_raw(method, params, sid.as_deref()).await
    }

    async fn attach_and_init_tab(&mut self, target_id: &str) -> Result<String> {
        let attached = self
            .call_browser(
                "Target.attachToTarget",
                json!({"targetId": target_id, "flatten": true}),
            )
            .await?;
        let sid = field(&attached, "sessionId")?.to_owned();
        self.tabs.insert(target_id.to_string(), sid.clone());
        if !self.tab_order.iter().any(|t| t == target_id) {
            self.tab_order.push(target_id.to_string());
        }
        self.active_tab = target_id.to_string();
        self.session = Some(sid.clone());
        *self.session_bg.lock().await = Some(sid.clone());

        for method in ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"] {
            self.call(method, json!({})).await?;
        }
        self.call(
            "Fetch.enable",
            json!({"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}),
        )
        .await?;
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": self.viewport_w,
                "height": self.viewport_h,
                "deviceScaleFactor": 1,
                "mobile": self.viewport_w <= 480
            }),
        )
        .await?;
        self.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source": "window.open=()=>null"}),
        )
        .await?;
        Ok(sid)
    }

    async fn list_tabs_vec(&mut self) -> Result<Vec<Value>> {
        let info = self.call_browser("Target.getTargets", json!({})).await?;
        let mut by_id: HashMap<String, (String, String)> = HashMap::new();
        if let Some(arr) = info["targetInfos"].as_array() {
            for t in arr {
                if t["type"] == "page" {
                    if let Some(id) = t["targetId"].as_str() {
                        let title = t["title"].as_str().unwrap_or("").to_string();
                        let url = t["url"].as_str().unwrap_or("").to_string();
                        by_id.insert(id.to_string(), (title, url));
                    }
                }
            }
        }
        // Keep tracked tab order while dropping closed tabs.
        self.tab_order.retain(|id| by_id.contains_key(id));
        self.tabs.retain(|id, _| by_id.contains_key(id));
        let mut out = Vec::new();
        for id in &self.tab_order {
            if let Some((title, url)) = by_id.get(id) {
                out.push(json!({
                    "id": id,
                    "title": title,
                    "url": url,
                    "active": *id == self.active_tab,
                }));
            }
        }
        Ok(out)
    }

    pub async fn stop_screencast(&mut self) {
        if self.streaming {
            let _ = self.call("Page.stopScreencast", json!({})).await;
            self.streaming = false;
        }
    }

    async fn evaluate(&mut self, a: &Value) -> Result<Value> {
        let frame = self.call("Page.getFrameTree", json!({})).await?;
        let world = self
            .call(
                "Page.createIsolatedWorld",
                json!({
                    "frameId": frame["frameTree"]["frame"]["id"],
                    "worldName": "prism-preview"
                }),
            )
            .await?;
        let cfg = json!({ "mode": self.mode.as_str() });
        let expression = format!(
            "({})({},{})",
            include_str!("preview.js").trim_end().trim_end_matches(';'),
            a,
            cfg
        );
        let res = self
            .call(
                "Runtime.evaluate",
                json!({
                    "contextId": world["executionContextId"],
                    "expression": expression,
                    "returnByValue": true
                }),
            )
            .await?;
        let v = &res["result"]["value"];
        ensure!(v.is_object(), "Preview changed. Refresh and try again");
        if let Some(e) = v["error"].as_str() {
            bail!("{e}");
        }
        Ok(v.clone())
    }

    async fn move_and_render_cursor(&mut self, x: f64, y: f64, clicked: bool) -> Result<()> {
        self.cursor_x = x.clamp(1.0, (self.viewport_w - 1) as f64);
        self.cursor_y = y.clamp(1.0, (self.viewport_h - 1) as f64);
        self.call(
            "Input.dispatchMouseEvent",
            json!({
                "type": "mouseMoved",
                "x": self.cursor_x,
                "y": self.cursor_y,
                "button": "none",
                "clickCount": 0
            }),
        )
        .await?;
        let _ = self
            .evaluate(&json!({
                "op": "__cursor_overlay",
                "x": self.cursor_x,
                "y": self.cursor_y,
                "clicked": clicked
            }))
            .await;
        Ok(())
    }

    async fn dispatch_real_click(&mut self, x: f64, y: f64, button: &str, count: i32) -> Result<()> {
        self.move_and_render_cursor(x, y, true).await?;
        let btn = match button {
            "right" => "right",
            "middle" => "middle",
            _ => "left",
        };
        for c in 1..=count.clamp(1, 2) {
            self.call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mousePressed",
                    "x": self.cursor_x,
                    "y": self.cursor_y,
                    "button": btn,
                    "clickCount": c
                }),
            )
            .await?;
            self.call(
                "Input.dispatchMouseEvent",
                json!({
                    "type": "mouseReleased",
                    "x": self.cursor_x,
                    "y": self.cursor_y,
                    "button": btn,
                    "clickCount": c
                }),
            )
            .await?;
        }
        Ok(())
    }

    async fn dispatch_key_combo(&mut self, combo: &str) -> Result<()> {
        let parts: Vec<&str> = combo.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
        ensure!(!parts.is_empty(), "key combo required");
        let mut modifiers = 0i32;
        let main_key = parts[parts.len() - 1];
        for &p in &parts[..parts.len().saturating_sub(1)] {
            match p.to_ascii_lowercase().as_str() {
                "alt" => modifiers |= 1,
                "ctrl" | "control" => modifiers |= 2,
                "meta" | "cmd" | "super" => modifiers |= 4,
                "shift" => modifiers |= 8,
                _ => {}
            }
        }
        let (key, code, vk) = match main_key.to_ascii_lowercase().as_str() {
            "enter" | "return" => ("Enter", "Enter", 13),
            "escape" | "esc" => ("Escape", "Escape", 27),
            "tab" => ("Tab", "Tab", 9),
            "backspace" => ("Backspace", "Backspace", 8),
            "delete" => ("Delete", "Delete", 46),
            "space" | " " => (" ", "Space", 32),
            "arrowup" | "up" => ("ArrowUp", "ArrowUp", 38),
            "arrowdown" | "down" => ("ArrowDown", "ArrowDown", 40),
            "arrowleft" | "left" => ("ArrowLeft", "ArrowLeft", 37),
            "arrowright" | "right" => ("ArrowRight", "ArrowRight", 39),
            _ => {
                if main_key.len() == 1 {
                    let ch = main_key.chars().next().unwrap();
                    (main_key, "", (ch.to_ascii_uppercase() as i32))
                } else {
                    (main_key, main_key, 0)
                }
            }
        };
        let mut down = json!({
            "type": "rawKeyDown",
            "key": key,
            "modifiers": modifiers,
            "windowsVirtualKeyCode": vk,
            "nativeVirtualKeyCode": vk
        });
        if !code.is_empty() {
            down["code"] = json!(code);
        }
        self.call("Input.dispatchKeyEvent", down).await?;
        if modifiers == 0 && key.len() == 1 {
            self.call(
                "Input.dispatchKeyEvent",
                json!({"type": "char", "text": key, "unmodifiedText": key}),
            )
            .await?;
        }
        let mut up = json!({
            "type": "keyUp",
            "key": key,
            "modifiers": modifiers,
            "windowsVirtualKeyCode": vk,
            "nativeVirtualKeyCode": vk
        });
        if !code.is_empty() {
            up["code"] = json!(code);
        }
        self.call("Input.dispatchKeyEvent", up).await?;
        Ok(())
    }

    fn resolve_xy(&self, a: &Value) -> Option<(f64, f64)> {
        let x = a.get("x").and_then(Value::as_f64)?;
        let y = a.get("y").and_then(Value::as_f64)?;
        let normalized = (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y);
        let px = if normalized {
            x * (self.viewport_w as f64)
        } else {
            x
        };
        let py = if normalized {
            y * (self.viewport_h as f64)
        } else {
            y
        };
        Some((px, py))
    }

    pub async fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        match op {
            "list_tabs" => {
                let tabs = self.list_tabs_vec().await?;
                return Ok(json!({
                    "tabs": tabs,
                    "activeTabId": self.active_tab,
                    "streaming": self.streaming,
                }));
            }
            "new_tab" => {
                let raw_opt = a
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let target_url = if let Some(raw) = raw_opt {
                    validate_nav_url_resolved(raw, self.mode, &self.allowed_origins)
                        .await?
                        .to_string()
                } else {
                    "about:blank".to_string()
                };
                let was_streaming = self.streaming;
                if was_streaming {
                    let _ = self.call("Page.stopScreencast", json!({})).await;
                }
                let created = self
                    .call_browser("Target.createTarget", json!({"url": "about:blank"}))
                    .await?;
                let tid = field(&created, "targetId")?.to_owned();
                self.attach_and_init_tab(&tid).await?;
                let _ = self
                    .call_browser("Target.activateTarget", json!({"targetId": tid}))
                    .await;
                if target_url != "about:blank" {
                    let nav = self
                        .call("Page.navigate", json!({"url": target_url}))
                        .await?;
                    ensure!(nav["errorText"].is_null(), "Navigation failed");
                    self.current_url = target_url;
                } else {
                    self.current_url = "about:blank".to_string();
                }
                if was_streaming {
                    let _ = self
                        .call(
                            "Page.startScreencast",
                            json!({
                                "format": "jpeg",
                                "quality": 65,
                                "maxWidth": self.viewport_w,
                                "maxHeight": self.viewport_h,
                                "everyNthFrame": 1
                            }),
                        )
                        .await;
                }
            }
            "switch_tab" => {
                let tid = a
                    .get("tabId")
                    .or_else(|| a.get("target"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .context("tabId is required")?
                    .to_string();
                ensure!(
                    self.tabs.contains_key(&tid),
                    "unknown browser tab: {tid}"
                );
                let was_streaming = self.streaming;
                if was_streaming {
                    let _ = self.call("Page.stopScreencast", json!({})).await;
                }
                let sid = self.tabs.get(&tid).cloned().context("missing tab session")?;
                self.active_tab = tid.clone();
                self.session = Some(sid.clone());
                *self.session_bg.lock().await = Some(sid);
                let _ = self
                    .call_browser("Target.activateTarget", json!({"targetId": tid}))
                    .await;
                if was_streaming {
                    let _ = self
                        .call(
                            "Page.startScreencast",
                            json!({
                                "format": "jpeg",
                                "quality": 65,
                                "maxWidth": self.viewport_w,
                                "maxHeight": self.viewport_h,
                                "everyNthFrame": 1
                            }),
                        )
                        .await;
                }
            }
            "close_tab" => {
                let tid = a
                    .get("tabId")
                    .or_else(|| a.get("target"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| self.active_tab.clone());
                ensure!(
                    self.tab_order.len() > 1,
                    "cannot close the last remaining browser tab"
                );
                ensure!(self.tabs.contains_key(&tid), "unknown browser tab: {tid}");
                let closing_active = tid == self.active_tab;
                let was_streaming = self.streaming;
                if closing_active && was_streaming {
                    let _ = self.call("Page.stopScreencast", json!({})).await;
                }
                let _ = self
                    .call_browser("Target.closeTarget", json!({"targetId": tid}))
                    .await;
                self.tabs.remove(&tid);
                self.tab_order.retain(|id| id != &tid);
                if closing_active {
                    let next_tid = self
                        .tab_order
                        .last()
                        .cloned()
                        .context("no remaining browser tab")?;
                    let next_sid = self
                        .tabs
                        .get(&next_tid)
                        .cloned()
                        .context("missing tab session")?;
                    self.active_tab = next_tid.clone();
                    self.session = Some(next_sid.clone());
                    *self.session_bg.lock().await = Some(next_sid);
                    let _ = self
                        .call_browser("Target.activateTarget", json!({"targetId": next_tid}))
                        .await;
                    if was_streaming {
                        let _ = self
                            .call(
                                "Page.startScreencast",
                                json!({
                                    "format": "jpeg",
                                    "quality": 65,
                                    "maxWidth": self.viewport_w,
                                    "maxHeight": self.viewport_h,
                                    "everyNthFrame": 1
                                }),
                            )
                            .await;
                    }
                }
            }
            "stream_start" => {
                let quality = a
                    .get("quality")
                    .and_then(Value::as_i64)
                    .unwrap_or(65)
                    .clamp(30, 85);
                self.call(
                    "Page.startScreencast",
                    json!({
                        "format": "jpeg",
                        "quality": quality,
                        "maxWidth": self.viewport_w,
                        "maxHeight": self.viewport_h,
                        "everyNthFrame": 1
                    }),
                )
                .await?;
                self.streaming = true;
                let tabs = self.list_tabs_vec().await.unwrap_or_default();
                return Ok(json!({
                    "streaming": true,
                    "activeTabId": self.active_tab,
                    "tabs": tabs,
                }));
            }
            "stream_stop" => {
                self.stop_screencast().await;
                return Ok(json!({
                    "streaming": false,
                    "activeTabId": self.active_tab,
                }));
            }
            "console_logs" => {
                let st = self.shared.lock().await;
                return Ok(json!({
                    "consoleLogs": st.logs,
                    "networkErrors": st.network_errors,
                }));
            }
            "navigate" => {
                let raw = field(a, "url")?;
                let u = validate_nav_url_resolved(raw, self.mode, &self.allowed_origins).await?;
                let nav = self.call("Page.navigate", json!({"url": u.as_str()})).await?;
                ensure!(nav["errorText"].is_null(), "Navigation failed");
                self.current_url = u.as_str().to_string();
            }
            "reload" => {
                self.call("Page.reload", json!({})).await?;
            }
            "back" | "forward" => {
                let hist = self.call("Page.getNavigationHistory", json!({})).await?;
                let idx = hist["currentIndex"].as_i64().unwrap_or(0);
                let entries = hist["entries"].as_array().cloned().unwrap_or_default();
                let next_idx = if op == "back" { idx - 1 } else { idx + 1 };
                if next_idx >= 0 && (next_idx as usize) < entries.len() {
                    let eid = entries[next_idx as usize]["id"].as_i64().unwrap_or(0);
                    self.call("Page.navigateToHistoryEntry", json!({"entryId": eid}))
                        .await?;
                }
            }
            "set_viewport" => {
                let vw = a.get("width").and_then(Value::as_i64).unwrap_or(1280).clamp(320, 2560);
                let vh = a.get("height").and_then(Value::as_i64).unwrap_or(800).clamp(480, 1600);
                self.viewport_w = vw;
                self.viewport_h = vh;
                self.call(
                    "Emulation.setDeviceMetricsOverride",
                    json!({"width": vw, "height": vh, "deviceScaleFactor": 1, "mobile": vw <= 480}),
                )
                .await?;
            }
            "wait_for" => {
                let timeout_ms = a.get("timeoutMs").and_then(Value::as_u64).unwrap_or(5000).min(15_000);
                let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                let mut matched = false;
                while Instant::now() < deadline {
                    if let Ok(chk) = self
                        .evaluate(&json!({
                            "op": "wait_check",
                            "selector": a.get("selector"),
                            "text": a.get("text"),
                        }))
                        .await
                    {
                        if chk["matched"] == true {
                            matched = true;
                            break;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(120)).await;
                }
                ensure!(matched, "Timed out waiting for condition");
            }
            "visual_snapshot" => {
                let check = self.evaluate(&json!({"op": "inspect"})).await?;
                let shot = self
                    .call(
                        "Page.captureScreenshot",
                        json!({"format": "png", "captureBeyondViewport": false}),
                    )
                    .await?;
                let st = self.shared.lock().await;
                return Ok(json!({
                    "url": check["url"].as_str().unwrap_or(&self.current_url),
                    "title": check["title"],
                    "imageBase64": shot["data"],
                    "format": "png",
                    "cursor": { "x": self.cursor_x, "y": self.cursor_y },
                    "consoleLogs": st.logs,
                    "networkErrors": st.network_errors,
                }));
            }
            "design_pick" => {
                let v = self.evaluate(a).await?;
                let mut picked = v["picked"].clone();
                let bx = picked["boundingBox"]["x"].as_f64().unwrap_or(0.0);
                let by = picked["boundingBox"]["y"].as_f64().unwrap_or(0.0);
                let bw = picked["boundingBox"]["width"].as_f64().unwrap_or(320.0).max(1.0);
                let bh = picked["boundingBox"]["height"].as_f64().unwrap_or(180.0).max(1.0);
                let shot = self
                    .call(
                        "Page.captureScreenshot",
                        json!({
                            "format": "png",
                            "clip": { "x": bx, "y": by, "width": bw, "height": bh, "scale": 1 }
                        }),
                    )
                    .await?;
                let st = self.shared.lock().await;
                picked["screenshotBase64"] = shot["data"].clone();
                picked["width"] = json!(bw as i32);
                picked["height"] = json!(bh as i32);
                picked["consoleLogs"] = json!(st.logs);
                picked["networkErrors"] = json!(st.network_errors);
                return Ok(picked);
            }
            "hover" => {
                let (x, y) = if let Some(xy) = self.resolve_xy(a) {
                    xy
                } else {
                    let resolved = self
                        .evaluate(&json!({"op": "resolve_target", "target": a.get("target")}))
                        .await?;
                    (
                        resolved["cx"].as_f64().unwrap_or(self.cursor_x),
                        resolved["cy"].as_f64().unwrap_or(self.cursor_y),
                    )
                };
                self.move_and_render_cursor(x, y, false).await?;
            }
            "click" => {
                let button = a.get("button").and_then(Value::as_str).unwrap_or("left");
                let count = a.get("clickCount").and_then(Value::as_i64).unwrap_or(1) as i32;
                let (x, y) = if let Some(xy) = self.resolve_xy(a) {
                    xy
                } else {
                    let resolved = self
                        .evaluate(&json!({"op": "resolve_target", "target": a.get("target")}))
                        .await?;
                    (
                        resolved["cx"].as_f64().unwrap_or(self.cursor_x),
                        resolved["cy"].as_f64().unwrap_or(self.cursor_y),
                    )
                };
                self.dispatch_real_click(x, y, button, count).await?;
            }
            "fill" => {
                let txt = field(a, "text")?;
                if a.get("target").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
                    let resolved = self
                        .evaluate(&json!({"op": "resolve_target", "target": a.get("target")}))
                        .await?;
                    let cx = resolved["cx"].as_f64().unwrap_or(self.cursor_x);
                    let cy = resolved["cy"].as_f64().unwrap_or(self.cursor_y);
                    self.dispatch_real_click(cx, cy, "left", 1).await?;
                    let _ = self
                        .evaluate(&json!({"op": "clear_target", "target": a.get("target")}))
                        .await;
                } else if let Some((x, y)) = self.resolve_xy(a) {
                    self.dispatch_real_click(x, y, "left", 1).await?;
                }
                self.call("Input.insertText", json!({"text": txt})).await?;
            }
            "select" => {
                self.evaluate(&json!({
                    "op": "select_option",
                    "target": a.get("target"),
                    "text": a.get("text"),
                }))
                .await?;
            }
            "press_key" => {
                let combo = a
                    .get("key")
                    .or_else(|| a.get("text"))
                    .and_then(Value::as_str)
                    .context("key combo required")?;
                self.dispatch_key_combo(combo).await?;
            }
            "scroll" => {
                let (x, y) = self.resolve_xy(a).unwrap_or((self.cursor_x, self.cursor_y));
                let delta_y = a
                    .get("deltaY")
                    .and_then(Value::as_f64)
                    .unwrap_or_else(|| if a["text"] == "up" { -500.0 } else { 500.0 });
                let delta_x = a.get("deltaX").and_then(Value::as_f64).unwrap_or(0.0);
                self.move_and_render_cursor(x, y, false).await?;
                self.call(
                    "Input.dispatchMouseEvent",
                    json!({
                        "type": "mouseWheel",
                        "x": self.cursor_x,
                        "y": self.cursor_y,
                        "deltaX": delta_x,
                        "deltaY": delta_y
                    }),
                )
                .await?;
            }
            _ => {}
        }

        // Wait up to 8s for initial load / SPA settle (exits immediately once ready).
        // Never fail the session just because a slow third-party asset keeps readyState=loading.
        let mut out = json!(null);
        for _ in 0..80 {
            if let Ok(v) = self.evaluate(&json!({"op": "inspect"})).await {
                if v.is_object() {
                    out = v;
                    if out["loading"] != true {
                        break;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !out.is_object() {
            out = json!({
                "url": self.current_url,
                "title": "",
                "loading": true,
                "sensitive": false,
                "elements": [],
                "text": "",
            });
        }
        if let Some(u) = out["url"].as_str().filter(|s| !s.is_empty()) {
            self.current_url = u.to_string();
        }
        let shot = self
            .call(
                "Page.captureScreenshot",
                json!({"format": "jpeg", "quality": 70, "captureBeyondViewport": false}),
            )
            .await?;
        let tabs = self.list_tabs_vec().await.unwrap_or_default();
        let st = self.shared.lock().await;
        out["image"] = shot["data"].clone();
        out["logs"] = json!(st.logs);
        out["networkErrors"] = json!(st.network_errors);
        out["cursor"] = json!({ "x": self.cursor_x, "y": self.cursor_y });
        out["mode"] = json!(self.mode.as_str());
        out["profile"] = json!(self.profile_name);
        out["tabs"] = json!(tabs);
        out["activeTabId"] = json!(self.active_tab);
        out["streaming"] = json!(self.streaming);
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_must_be_an_absolute_executable_file() {
        assert!(!executable(Path::new("./chromium")));
        assert!(executable(&env::current_exe().unwrap()));
        let dir = tempfile::tempdir().unwrap();
        assert!(!executable(dir.path()));
        #[cfg(unix)]
        {
            let plain = dir.path().join("chromium");
            fs::write(&plain, b"plain").unwrap();
            assert!(!executable(&plain));
        }
    }

    #[test]
    fn dual_mode_url_and_ssrf_guard() {
        // Dev mode permits HTTP/HTTPS localhost on any port, rejects external hosts.
        assert!(validate_nav_url("http://localhost:5173/app", BrowserMode::Dev, &[]).is_ok());
        assert!(validate_nav_url("https://127.0.0.1:8443/api", BrowserMode::Dev, &[]).is_ok());
        assert!(validate_nav_url("https://example.com", BrowserMode::Dev, &[]).is_err());

        // Standalone mode permits public HTTPS sites, blocks file/chrome/metadata/private/IPv6-mapped SSRF!
        assert!(validate_nav_url("https://example.com/docs", BrowserMode::Standalone, &[]).is_ok());
        for bad in [
            "file:///etc/passwd",
            "chrome://settings",
            "http://169.254.169.254/latest/meta-data/",
            "http://127.0.0.1:7420/ws",
            "http://[::ffff:127.0.0.1]:7420/ws",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://app.localhost:3000",
            "http://nas.local/admin",
            "http://192.168.1.1/admin",
            "http://localhost:3000@example.org",
        ] {
            assert!(
                validate_nav_url(bad, BrowserMode::Standalone, &[]).is_err(),
                "expected {bad} to be rejected in Standalone mode"
            );
        }

        // Cross-port API calls allowed in Dev mode!
        assert!(should_allow_subresource(
            "http://127.0.0.1:8080/api/v1/users",
            "Fetch",
            "POST",
            BrowserMode::Dev,
            &[]
        ));
    }

    #[test]
    fn blocked_ip_covers_cgnat_private_loopback_and_ipv6_mapped() {
        assert!(is_blocked_ip("127.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("10.0.0.5".parse().unwrap()));
        assert!(is_blocked_ip("169.254.169.254".parse().unwrap()));
        assert!(is_blocked_ip("100.64.0.1".parse().unwrap()));
        assert!(is_blocked_ip("::1".parse().unwrap()));
        assert!(is_blocked_ip("fe80::1".parse().unwrap()));
        assert!(is_blocked_ip("fc00::1".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:169.254.169.254".parse().unwrap()));
        assert!(!is_blocked_ip("93.184.216.34".parse().unwrap()));
        assert!(!is_blocked_ip("2606:2800:220:1:248:1893:25c8:1946".parse().unwrap()));
    }

    #[tokio::test]
    async fn resolved_ssrf_blocks_loopback_dns_and_unresolved_hosts() {
        assert!(is_blocked_resolved_host("localhost", 80).await);
        assert!(
            validate_nav_url_resolved("http://127.0.0.1:7420/ws", BrowserMode::Standalone, &[])
                .await
                .is_err()
        );
        // Unresolvable invalid TLD fails closed in Standalone mode.
        assert!(
            validate_nav_url_resolved(
                "https://nonexistent.invalid.prismrover.test/",
                BrowserMode::Standalone,
                &[]
            )
            .await
            .is_err()
        );
        // Dev mode still allows localhost.
        assert!(
            validate_nav_url_resolved("http://127.0.0.1:5173/", BrowserMode::Dev, &[])
                .await
                .is_ok()
        );
    }
}
