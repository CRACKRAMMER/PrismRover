//! Async event-driven CDP Browser Use v2 engine:
//! - Dual network mode: `dev` (all loopback ports + HTTPS localhost + static GET)
//!   and `standalone` (independent web control over public HTTP/HTTPS with SSRF guard).
//! - Persistent named isolated profiles (`~/.local/share/prism-rover/browser-profiles/<name>`)
//!   or `ephemeral` temporary profiles.
//! - True CDP `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` / `Input.insertText`
//!   + visual independent virtual cursor overlay (never touches host physical mouse).
//! - Private human preview with fail-closed live page checks before sharing.

use crate::field;
use rover_crypto::atomic;
use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    net::IpAddr,
    path::{Path, PathBuf},
    process::{Command, Stdio},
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
    v4.octets()[0] == 0
        || v4.octets()[0] >= 240
        || (v4.octets()[0] == 198 && matches!(v4.octets()[1],18|19))
        || v4.is_loopback()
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
            if let Some(mapped) = v6.to_ipv4() {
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
/// or if resolution fails. This check is separate from Chromium socket resolution.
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
        Ok(Ok(addrs)) => reject_resolution(addrs.map(|socket|socket.ip())),
        _ => true,
    }
}

fn reject_resolution(mut addrs: impl Iterator<Item=IpAddr>) -> bool {
    addrs.next().is_none_or(is_blocked_ip) || addrs.any(is_blocked_ip)
}

fn private_url(raw:&str)->bool{
    let Ok(u)=Url::parse(raw) else {return true;};
    if !matches!(u.scheme(),"http"|"https") || !u.username().is_empty() || u.password().is_some() {
        return true;
    }
    let secret=|key:&str|matches!(key.to_ascii_lowercase().as_str(),
      "access_token"|"refresh_token"|"id_token"|"api_key"|"apikey"|"access_key"|"authorization"|
      "client_secret"|"password"|"passwd"|"token"|"x-amz-signature"|"code"|"session_token");
    u.query_pairs().any(|(k,v)|secret(&k)||crate::sensitive_secret_value(&v))
        || u.fragment().is_some_and(|fragment|url::form_urlencoded::parse(fragment.as_bytes())
            .any(|(k,v)|secret(&k)||crate::sensitive_secret_value(&v)))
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
    if !matches!(u.scheme(), "http" | "https") || !u.username().is_empty() || u.password().is_some() {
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
            u.scheme()=="https"
                && !is_blocked_ssrf_host(host)
                && method.eq_ignore_ascii_case("GET")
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
    Persistent { path: PathBuf, lock: fs::File },
}

impl Drop for ProfileBacking {
    fn drop(&mut self) {
        if let Self::Persistent { lock, .. } = self {
            // Release a stopped browser's lease even while another command
            // briefly holds a copy of the descriptor between fork and exec.
            let _ = lock.unlock();
        }
    }
}

impl ProfileBacking {
    fn path(&self) -> &Path {
        match self {
            ProfileBacking::Ephemeral(d) => d.path(),
            ProfileBacking::Persistent { path, .. } => path,
        }
    }
}

struct BrowserProcess {
    #[cfg(not(windows))]
    child: std::process::Child,
    #[cfg(windows)]
    child: rover_platform::process::ProcessTree,
    backing: ProfileBacking,
}

#[cfg(not(windows))]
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

fn profile_data_dir() -> Option<PathBuf> {
    let absolute = |key| env::var_os(key).map(PathBuf::from).filter(|p| p.is_absolute());
    absolute("XDG_DATA_HOME")
        .or_else(|| absolute("HOME").map(|h| h.join(".local/share")))
        .or_else(|| absolute("LOCALAPPDATA"))
}

fn profiles_root(data: &Path, create: bool) -> Result<PathBuf> {
    ensure!(data.is_absolute(), "missing browser profile location");
    let mut path = data.to_path_buf();
    for part in ["", "prism-rover", "browser-profiles"] {
        if !part.is_empty() {
            path.push(part);
        }
        if create {
            atomic::prepare_private_dir(&path)
        } else {
            atomic::check_private_dir(&path)
        }
        .context("unsafe browser profile directory")?;
    }
    Ok(path)
}

// Never silently strip characters or truncate an identifier to the name
// of a different account. Keep the same set of names on all platforms.
fn valid_profile(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 40
        || !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    !matches!(lower.as_str(), "ephemeral" | "con" | "nul" | "prn" | "aux")
        && !(lower.len() == 4 && (lower.starts_with("com") || lower.starts_with("lpt"))
            && lower.as_bytes()[3].is_ascii_digit())
}

fn private_profile(path: &Path) -> Result<()> {
    atomic::check_private_dir(path).context("unsafe browser profile directory")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        ensure!(path.symlink_metadata()?.permissions().mode() & 0o077 == 0, "browser profile must be owner-only");
    }
    Ok(())
}

pub fn list_profiles() -> Vec<String> {
    let mut out = vec!["ephemeral".to_string(), "default".to_string()];
    let Some(root) = profile_data_dir().and_then(|path| profiles_root(&path, false).ok()) else {
        return out;
    };
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if valid_profile(name) && name != "default" && private_profile(&entry.path()).is_ok() {
                    out.push(name.to_owned());
                }
            }
        }
        out[2..].sort_unstable();
    }
    out
}

fn persistent_profile(data: &Path, name: &str) -> Result<ProfileBacking> {
    ensure!(valid_profile(name), "invalid browser profile name");
    let root = profiles_root(data, true)?;
    let path = root.join(name);
    atomic::prepare_private_dir(&path).context("unsafe browser profile directory")?;
    private_profile(&path)?;
    // On a case-insensitive filesystem the OS may have resolved an alias.
    ensure!(
        fs::read_dir(&root)?.any(|e| e.is_ok_and(|e| e.file_name() == name)),
        "browser profile spelling must match an existing profile"
    );
    let lock = atomic::open_private_lock(&path.join(".rover-profile.lock"))
        .context("unsafe browser profile lock")?;
    lock.try_lock().context("browser profile is already in use")?;
    Ok(ProfileBacking::Persistent { path, lock })
}

fn resolve_profile_backing(name: &str) -> Result<ProfileBacking> {
    if name.is_empty() || name.eq_ignore_ascii_case("ephemeral") {
        let mut builder = tempfile::Builder::new();
        builder.prefix("prism-browser-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        return Ok(ProfileBacking::Ephemeral(builder.tempdir()?));
    }
    let data = profile_data_dir().context("missing browser profile location")?;
    persistent_profile(&data, name)
}

fn reset_endpoint(backing: &ProfileBacking) -> Result<()> {
    let path = backing.path().join("DevToolsActivePort");
    if atomic::private_entry_exists(&path)? {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn devtools_endpoint(backing: &ProfileBacking) -> Result<Option<(u16, String)>> {
    let path = backing.path().join("DevToolsActivePort");
    let raw = match atomic::read_private(&path, 512) {
        Ok(data) => data,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).context("unsafe Chromium endpoint record"),
    };
    let mut lines = raw.lines();
    // A polling reader can observe the file before Chromium finishes writing it.
    let (Some(port), Some(ws)) = (lines.next(), lines.next()) else {
        return Ok(None);
    };
    let port = port.parse::<u16>().context("invalid Chromium port")?;
    let id = ws.strip_prefix("/devtools/browser/").context("invalid Chromium endpoint")?;
    ensure!(port != 0 && lines.next().is_none() && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'), "invalid Chromium endpoint");
    Ok((!id.is_empty()).then(|| (port, ws.to_owned())))
}

#[derive(Default)]
struct SharedCdpState {
    logs: Vec<String>,
    network_errors: Vec<Value>,
    pending: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    current_url: String,
}

pub struct Browser {
    _proc: BrowserProcess,
    tx: mpsc::Sender<String>,
    writer_abort: tokio::task::AbortHandle,
    shared: Arc<Mutex<SharedCdpState>>,
    reader_task: tokio::task::JoinHandle<()>,
    session_bg: Arc<Mutex<Option<String>>>,
    session: Option<String>,
    tabs: HashMap<String, String>,
    tab_order: Vec<String>,
    active_tab: String,
    streaming: bool,
    screencast_quality: i64,
    next_id: u64,
    mode: BrowserMode,
    profile_name: String,
    allowed_origins: Vec<String>,
    viewport_w: i64,
    viewport_h: i64,
    device_scale_factor: f64,
    cursor_x: f64,
    cursor_y: f64,
    cursor_overlay_visible: bool,
    current_url: String,
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self
            .tx
            .try_send(r#"{"id":0,"method":"Browser.close"}"#.to_string());
        self.writer_abort.abort();
        self.reader_task.abort();
    }
}

fn check_startup(status: Option<std::process::ExitStatus>, elapsed: Duration) -> Result<()> {
    // An early exit is not a timeout. Report only its status, never the
    // browser's stderr, command line, profile path or debugging endpoint.
    if let Some(status) = status {
        bail!("Chromium exited before opening its debugging endpoint ({status}). Check the selected browser and its sandbox support.");
    }
    ensure!(elapsed < Duration::from_secs(10), "Chromium did not start within 10s");
    Ok(())
}

impl Browser {
    pub async fn open(
        raw_url: &str,
        mode: BrowserMode,
        profile_name: &str,
        allowed_origins: Vec<String>,
        viewport: (i64, i64),
        device_scale_factor: f64,
        event_tx: Option<tokio::sync::watch::Sender<Value>>,
    ) -> Result<Self> {
        let url = validate_nav_url_resolved(raw_url, mode, &allowed_origins).await?;
        let backing = resolve_profile_backing(profile_name)?;
        // Remove any stale DevToolsActivePort from a previous persistent-profile crash
        // so we never dial an obsolete port before the newly spawned Chromium writes its own.
        reset_endpoint(&backing).context("cannot clear stale browser profile endpoint")?;
        let vw = viewport.0.clamp(320, 2560);
        let vh = viewport.1.clamp(320, 1600);
        let dpr = normalize_dpr(device_scale_factor);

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
        let mut user_data = std::ffi::OsString::from("--user-data-dir=");
        user_data.push(backing.path());
        cmd.arg(format!("--window-size={vw},{vh}"))
            .arg(user_data)
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        crate::owned_group(&mut cmd);
        #[cfg(not(windows))]
        let child = cmd.spawn().context("spawn Chromium")?;
        #[cfg(windows)]
        let child = rover_platform::process::ProcessTree::spawn(cmd.into()).context("spawn Chromium")?;
        let mut proc = BrowserProcess { child, backing };
        let start = Instant::now();
        let (port, ws_path) = loop {
            #[cfg(not(windows))]
            let leader = &mut proc.child;
            #[cfg(windows)]
            let leader = proc.child.leader()?;
            check_startup(leader.try_wait()?, start.elapsed())?;
            if let Some(endpoint) = devtools_endpoint(&proc.backing)? {
                break endpoint;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };

        let (ws_stream, _) = tokio::time::timeout(
            Duration::from_secs(5),
            connect_async(format!("ws://127.0.0.1:{port}{ws_path}")),
        ).await.context("Chromium connection timed out")?.context("connect to Chromium CDP")?;
        let (mut ws_sink, mut ws_rx) = ws_stream.split();
        let (tx, mut out_rx) = mpsc::channel::<String>(256);
        let resolver = Arc::new(tokio::sync::Semaphore::new(48));
        let shared = Arc::new(Mutex::new(SharedCdpState::default()));

        let tx_bg = tx.clone();
        let shared_bg = shared.clone();
        let allowed_bg = allowed_origins.clone();
        let session_bg: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let session_reader = session_bg.clone();
        let dns_cache: Arc<Mutex<HashMap<String, (bool, Instant)>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let bg_id_counter = Arc::new(AtomicU64::new(1 << 30));

        let writer_handle = tokio::spawn(async move {
            while let Some(frame) = out_rx.recv().await {
                if ws_sink.send(Message::Text(frame.into())).await.is_err() {
                    break;
                }
            }
        });

        let writer_abort=writer_handle.abort_handle();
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
                // Keep recording and rendering scoped to the foreground tab.
                // Background tabs still need request interception and frame ACKs.
                let foreground = session_reader.lock().await;
                let active_sid = ev_session.or_else(|| foreground.clone());
                let is_foreground = active_sid == *foreground;
                let send_bg = |method: &str, params: Value, target_sid: Option<String>| {
                    let id = bg_id_counter.fetch_add(1, Ordering::Relaxed);
                    let mut frame = json!({"id": id, "method": method, "params": params});
                    if let Some(s) = target_sid {
                        frame["sessionId"] = json!(s);
                    }
                    let _ = tx_bg.try_send(frame.to_string());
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
                        } else if let Ok(parsed) = Url::parse(req_url) {
                            let origin = parsed.origin().ascii_serialization();
                            let allowed_origin = allowed_bg
                                .iter()
                                .any(|o| o.eq_ignore_ascii_case(&origin));
                            if matches!(parsed.scheme(), "http" | "https") && !allowed_origin
                              && !(mode == BrowserMode::Dev && parsed.host_str().is_some_and(is_loopback_host)) {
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
                                        let Ok(permit) = resolver.clone().try_acquire_owned() else {
                                            send_bg("Fetch.failRequest",json!({"requestId":req_id, "errorReason":"BlockedByClient"}),active_sid);
                                            continue;
                                        };
                                        let tx_task = tx_bg.clone();
                                        let cache_task = dns_cache.clone();
                                        let id_ctr = bg_id_counter.clone();
                                        let sid_task = active_sid.clone();
                                        tokio::spawn(async move {
                                            let _permit=permit;
                                            let blocked = tokio::select!{
                                                _=tx_task.closed()=>return,
                                                b=is_blocked_resolved_host(&host,port)=>b
                                            };
                                            let mut cache=cache_task.lock().await;
                                            if cache.len() >= 512 {
                                                cache.retain(|_,(_,ts)|ts.elapsed()<Duration::from_secs(60));
                                            }
                                            if cache.len() < 512 { cache.insert(key,(blocked,Instant::now())); }
                                            drop(cache);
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
                                            let _ = tx_task.try_send(frame.to_string());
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
                    }
                    Some("Page.screencastFrame") if !is_foreground => {
                        if let Some(id) = p.get("sessionId").and_then(Value::as_i64) {
                            send_bg("Page.screencastFrameAck", json!({"sessionId":id}), active_sid);
                        }
                    }
                    _ if !is_foreground => continue,
                    Some("Page.frameNavigated") => {
                        if p["frame"]["parentId"].is_null() {
                            if let Some(u) = p["frame"]["url"].as_str().filter(|s| !s.is_empty()) {
                                let mut state = shared_bg.lock().await;
                                state.current_url = u.to_string();
                                state.logs.clear();
                                state.network_errors.clear();
                            }
                        }
                    }
                    Some("Page.navigatedWithinDocument") => {
                        if let Some(u) = p["url"].as_str().filter(|s| !s.is_empty()) {
                            shared_bg.lock().await.current_url = u.to_string();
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
                            if last_stream_frame.elapsed() >= Duration::from_millis(50) {
                                last_stream_frame = Instant::now();
                                if let Some(data) = p.get("data").and_then(Value::as_str) {
                                    let live_url = shared_bg.lock().await.current_url.clone();
                                    let mut payload = json!({
                                        "kind": "browser",
                                        "format": "jpeg",
                                        "image": data,
                                        "width": p["metadata"]["deviceWidth"],
                                        "height": p["metadata"]["deviceHeight"],
                                        "timestamp": p["metadata"]["timestamp"],
                                    });
                                    if !live_url.is_empty() {
                                        payload["url"] = json!(live_url);
                                    }
                                    let _ = ev_tx.send(json!({
                                        "event": "automation.frame",
                                        "payload": payload,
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
                        if status >= 400 && !private_url(rurl) && !crate::sensitive_secret_value(rurl) {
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
            shared_bg.lock().await.pending.clear();
            writer_handle.abort();
        });

        shared.lock().await.current_url = url.as_str().to_string();
        let mut b = Self {
            _proc: proc,
            tx,
            shared,
            reader_task,
            writer_abort,
            session_bg,
            session: None,
            tabs: HashMap::new(),
            tab_order: Vec::new(),
            active_tab: String::new(),
            streaming: false,
            screencast_quality: 88,
            next_id: 0,
            mode,
            profile_name: if profile_name.is_empty() || profile_name.eq_ignore_ascii_case("ephemeral") {
                "ephemeral".to_string()
            } else {
                profile_name.to_string()
            },
            allowed_origins,
            viewport_w: vw,
            viewport_h: vh,
            device_scale_factor: dpr,
            cursor_x: (vw as f64) / 2.0,
            cursor_y: (vh as f64) / 2.0,
            cursor_overlay_visible: false,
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
        {
            let mut state=self.shared.lock().await;
            state.pending.retain(|_,waiter| !waiter.is_closed());
            state.pending.insert(id, tx);
            if self.tx.try_send(msg.to_string()).is_err() {
                state.pending.remove(&id);
                bail!("browser CDP unavailable or busy");
            }
        }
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

    async fn select_target(&mut self, sid: String) {
        let mut foreground = self.session_bg.lock().await;
        *foreground = Some(sid.clone());
        self.session = Some(sid);
        let mut state = self.shared.lock().await;
        state.logs.clear();
        state.network_errors.clear();
        state.current_url.clear();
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
        self.select_target(sid.clone()).await;

        for method in ["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"] {
            self.call(method, json!({})).await?;
        }
        self.call(
            "Fetch.enable",
            json!({"patterns": [{"urlPattern": "*", "requestStage": "Request"}]}),
        )
        .await?;
        self.apply_viewport_metrics().await?;
        self.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source": "window.open=()=>null"}),
        )
        .await?;
        Ok(sid)
    }

    async fn apply_viewport_metrics(&mut self) -> Result<()> {
        // Keep `mobile: false` even in narrow right split panes (<=480px) so desktop sites
        // without a viewport meta tag (e.g. Baidu) never shrink into a blurred 980px layout.
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": self.viewport_w,
                "height": self.viewport_h,
                "deviceScaleFactor": self.device_scale_factor,
                "mobile": false
            }),
        )
        .await?;
        Ok(())
    }

    fn screencast_params(&self) -> Value {
        let (max_w, max_h) =
            screencast_dimensions(self.viewport_w, self.viewport_h, self.device_scale_factor);
        json!({
            "format": "jpeg",
            "quality": self.screencast_quality,
            "maxWidth": max_w,
            "maxHeight": max_h,
            "everyNthFrame": 1
        })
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

    async fn move_and_render_cursor(
        &mut self,
        x: f64,
        y: f64,
        clicked: bool,
        show_overlay: bool,
    ) -> Result<()> {
        self.cursor_x = x.clamp(1.0, (self.viewport_w - 1).max(1) as f64);
        self.cursor_y = y.clamp(1.0, (self.viewport_h - 1).max(1) as f64);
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
        if show_overlay {
            self.cursor_overlay_visible = true;
            let _ = self
                .evaluate(&json!({
                    "op": "__cursor_overlay",
                    "x": self.cursor_x,
                    "y": self.cursor_y,
                    "clicked": clicked
                }))
                .await;
        } else if self.cursor_overlay_visible {
            self.cursor_overlay_visible = false;
            let _ = self.evaluate(&json!({ "op": "__cursor_hide" })).await;
        }
        Ok(())
    }

    async fn dispatch_real_click(
        &mut self,
        x: f64,
        y: f64,
        button: &str,
        count: i32,
        show_overlay: bool,
    ) -> Result<()> {
        self.move_and_render_cursor(x, y, true, show_overlay).await?;
        let btn = match button {
            "right" => "right",
            "middle" => "middle",
            _ => "left",
        };
        for c in 1..=count.clamp(1, 3) {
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

    async fn dispatch_mouse_phase(&mut self, a: &Value) -> Result<()> {
        let phase = a.get("phase").and_then(Value::as_str).unwrap_or("move");
        let (x, y) = self.resolve_xy(a).unwrap_or((self.cursor_x, self.cursor_y));
        self.cursor_x = x.clamp(1.0, (self.viewport_w - 1).max(1) as f64);
        self.cursor_y = y.clamp(1.0, (self.viewport_h - 1).max(1) as f64);
        if self.cursor_overlay_visible && phase == "down" {
            self.cursor_overlay_visible = false;
            let _ = self.evaluate(&json!({ "op": "__cursor_hide" })).await;
        }
        let btn = match a.get("button").and_then(Value::as_str).unwrap_or("none") {
            "left" => "left",
            "right" => "right",
            "middle" => "middle",
            _ => "none",
        };
        let buttons = a.get("buttons").and_then(Value::as_i64).unwrap_or_else(|| {
            if phase == "down" {
                match btn {
                    "left" => 1,
                    "right" => 2,
                    "middle" => 4,
                    _ => 0,
                }
            } else {
                0
            }
        });
        let modifiers = a.get("modifiers").and_then(Value::as_i64).unwrap_or(0);
        let click_count = a.get("clickCount").and_then(Value::as_i64).unwrap_or(1).clamp(1, 3);
        let ev_type = match phase {
            "down" => "mousePressed",
            "up" => "mouseReleased",
            _ => "mouseMoved",
        };
        self.call(
            "Input.dispatchMouseEvent",
            json!({
                "type": ev_type,
                "x": self.cursor_x,
                "y": self.cursor_y,
                "button": if ev_type == "mouseMoved" { "none" } else { btn },
                "buttons": buttons,
                "modifiers": modifiers,
                "clickCount": if ev_type == "mouseMoved" { 0 } else { click_count },
            }),
        )
        .await?;
        Ok(())
    }

    async fn dispatch_key_combo(&mut self, combo: &str) -> Result<()> {
        let parsed = parse_key_combo(combo)?;
        let mut down = json!({
            "type": "rawKeyDown",
            "key": parsed.key,
            "modifiers": parsed.modifiers,
            "windowsVirtualKeyCode": parsed.vk,
            "nativeVirtualKeyCode": parsed.vk
        });
        if !parsed.code.is_empty() {
            down["code"] = json!(parsed.code);
        }
        if let Some(cmd) = parsed.edit_command {
            down["commands"] = json!([cmd]);
        }
        self.call("Input.dispatchKeyEvent", down).await?;
        if let Some(ref txt) = parsed.char_text {
            self.call(
                "Input.dispatchKeyEvent",
                json!({
                    "type": "char",
                    "text": txt,
                    "unmodifiedText": txt,
                    "modifiers": parsed.modifiers,
                }),
            )
            .await?;
        }
        let mut up = json!({
            "type": "keyUp",
            "key": parsed.key,
            "modifiers": parsed.modifiers,
            "windowsVirtualKeyCode": parsed.vk,
            "nativeVirtualKeyCode": parsed.vk
        });
        if !parsed.code.is_empty() {
            up["code"] = json!(parsed.code);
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
        let agent = a.get("guardAgent") == Some(&Value::Bool(true));
        if agent && op != "start" && !self.page_available().await {
            return Ok(json!({"sensitive": true}));
        }
        let mut out = self.perform_action(op, a).await?;
        if agent {
            // Navigation or script execution may have changed the page between
            // approval, screenshot capture, and delivery of the result.
            if out["sensitive"] == true || out["loading"] == true || !self.page_available().await {
                return Ok(json!({"sensitive": true}));
            }
            out["guarded"] = json!(true);
        }
        Ok(out)
    }

    async fn page_available(&mut self) -> bool {
        self.evaluate(&json!({"op":"privacy_check"}))
            .await
            .is_ok_and(|v| v["sensitive"] == false && v["url"].as_str().is_some_and(|u| !private_url(u)))
    }

    async fn perform_action(&mut self, op: &str, a: &Value) -> Result<Value> {
        match op {
            "privacy_check" => {
                let mut result = self.evaluate(a).await?;
                if result["sensitive"] != false || result["url"].as_str().is_none_or(private_url) {
                    return Ok(json!({"sensitive":true}));
                }
                result["privacyVerified"] = json!(true);
                return Ok(result);
            }
            "page_find" => {
                let text = field(a, "text")?;
                ensure!(text.chars().count() <= 256, "query too long");
                let matched = self.evaluate(a).await?;
                if matched["sensitive"] != false {
                    return Ok(json!({"sensitive":true, "passed":false}));
                }
                let mut result = self.finalize_snapshot().await?;
                result["passed"] = json!(matched["passed"] == true);
                return Ok(result);
            }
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
                    let params = self.screencast_params();
                    let _ = self.call("Page.startScreencast", params).await;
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
                self.select_target(sid).await;
                let _ = self
                    .call_browser("Target.activateTarget", json!({"targetId": tid}))
                    .await;
                let _ = self.apply_viewport_metrics().await;
                if was_streaming {
                    let params = self.screencast_params();
                    let _ = self.call("Page.startScreencast", params).await;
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
                    self.select_target(next_sid).await;
                    let _ = self
                        .call_browser("Target.activateTarget", json!({"targetId": next_tid}))
                        .await;
                    let _ = self.apply_viewport_metrics().await;
                    if was_streaming {
                        let params = self.screencast_params();
                        let _ = self.call("Page.startScreencast", params).await;
                    }
                }
            }
            "stream_start" => {
                self.screencast_quality = a
                    .get("quality")
                    .and_then(Value::as_i64)
                    .unwrap_or(88)
                    .clamp(40, 95);
                let params = self.screencast_params();
                self.call("Page.startScreencast", params).await?;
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
                let vh = a.get("height").and_then(Value::as_i64).unwrap_or(800).clamp(320, 1600);
                if let Some(dpr) = a.get("deviceScaleFactor").and_then(Value::as_f64) {
                    self.device_scale_factor = normalize_dpr(dpr);
                }
                self.viewport_w = vw;
                self.viewport_h = vh;
                self.apply_viewport_metrics().await?;
                if self.streaming {
                    let _ = self.call("Page.stopScreencast", json!({})).await;
                    let params = self.screencast_params();
                    let _ = self.call("Page.startScreencast", params).await;
                }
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
                if check["sensitive"] != false {
                    return Ok(json!({"sensitive":true}));
                }
                let mut shot = self
                    .call(
                        "Page.captureScreenshot",
                        json!({"format": "jpeg", "quality": 76, "captureBeyondViewport": false}),
                    )
                    .await?;
                // Re-encode at lower quality if dense media pages (e.g. YouTube) exceed the agent image budget.
                if shot["data"].as_str().is_some_and(|s| s.len() > 420_000) {
                    if let Ok(compact) = self
                        .call(
                            "Page.captureScreenshot",
                            json!({"format": "jpeg", "quality": 52, "captureBeyondViewport": false}),
                        )
                        .await
                    {
                        shot = compact;
                    }
                }
                let st = self.shared.lock().await;
                return Ok(json!({
                    "url": check["url"].as_str().unwrap_or(&self.current_url),
                    "title": check["title"],
                    "imageBase64": shot["data"],
                    "format": "jpeg",
                    "viewport": { "width": self.viewport_w, "height": self.viewport_h },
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
            "hover" | "move" => {
                let fast = a.get("fast").and_then(Value::as_bool).unwrap_or(false);
                let (x, y) = if let Some(xy) = self.resolve_xy(a) {
                    xy
                } else {
                    let resolved = self
                        .evaluate(&json!({
                            "op": "resolve_target",
                            "target": a.get("target"),
                            "selector": a.get("selector"),
                        }))
                        .await?;
                    (
                        resolved["cx"].as_f64().unwrap_or(self.cursor_x),
                        resolved["cy"].as_f64().unwrap_or(self.cursor_y),
                    )
                };
                self.move_and_render_cursor(x, y, false, !fast).await?;
                if fast {
                    return Ok(self.fast_input_ack());
                }
            }
            "mouse" => {
                self.dispatch_mouse_phase(a).await?;
                if a.get("fast").and_then(Value::as_bool).unwrap_or(true) {
                    return Ok(self.fast_input_ack());
                }
            }
            "click" => {
                let fast = a.get("fast").and_then(Value::as_bool).unwrap_or(false);
                let button = a.get("button").and_then(Value::as_str).unwrap_or("left");
                let count = a.get("clickCount").and_then(Value::as_i64).unwrap_or(1) as i32;
                let (x, y) = if let Some(xy) = self.resolve_xy(a) {
                    xy
                } else {
                    let resolved = self
                        .evaluate(&json!({
                            "op": "resolve_target",
                            "target": a.get("target"),
                            "selector": a.get("selector"),
                        }))
                        .await?;
                    (
                        resolved["cx"].as_f64().unwrap_or(self.cursor_x),
                        resolved["cy"].as_f64().unwrap_or(self.cursor_y),
                    )
                };
                self.dispatch_real_click(x, y, button, count, !fast).await?;
                if fast {
                    return Ok(self.fast_input_ack());
                }
            }
            "fill" => {
                let txt = field(a, "text")?;
                let has_target = a
                    .get("target")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let has_selector = a
                    .get("selector")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                let mut resolved_id: Option<String> = None;
                let mut resolved_sel: Option<String> = None;
                if has_target || has_selector {
                    let resolved = self
                        .evaluate(&json!({
                            "op": "resolve_target",
                            "target": a.get("target"),
                            "selector": a.get("selector"),
                            "preferFill": true,
                        }))
                        .await?;
                    resolved_id = resolved["id"].as_str().map(ToOwned::to_owned);
                    resolved_sel = resolved["selector"].as_str().map(ToOwned::to_owned);
                    let cx = resolved["cx"].as_f64().unwrap_or(self.cursor_x);
                    let cy = resolved["cy"].as_f64().unwrap_or(self.cursor_y);
                    self.dispatch_real_click(cx, cy, "left", 1, true).await?;
                    let _ = self
                        .evaluate(&json!({
                            "op": "clear_target",
                            "target": resolved_id.as_deref().or_else(|| a.get("target").and_then(Value::as_str)),
                            "selector": a.get("selector"),
                        }))
                        .await;
                } else if let Some((x, y)) = self.resolve_xy(a) {
                    self.dispatch_real_click(x, y, "left", 1, true).await?;
                }
                self.call("Input.insertText", json!({"text": txt})).await?;
                if resolved_id.is_some() || has_selector {
                    let verified = self
                        .evaluate(&json!({
                            "op": "verify_fill",
                            "target": resolved_id.as_deref().or_else(|| a.get("target").and_then(Value::as_str)),
                            "selector": a.get("selector").and_then(Value::as_str).or(resolved_sel.as_deref()),
                            "text": txt,
                        }))
                        .await;
                    if let Ok(v) = verified {
                        let mut out = self.finalize_snapshot().await?;
                        out["filled"] = json!({
                            "target": v["id"],
                            "selector": v["selector"],
                            "value": v["value"],
                            "fallbackApplied": v["fallbackApplied"],
                        });
                        return Ok(out);
                    }
                }
            }
            "insert_text" => {
                let fast = a.get("fast").and_then(Value::as_bool).unwrap_or(false);
                let txt = a["text"].as_str().filter(|t| !t.is_empty() && t.len()<=65_536)
                    .context("text input must be between 1 byte and 64 KiB")?;
                self.call("Input.insertText", json!({"text": txt})).await?;
                if fast {
                    return Ok(self.fast_input_ack());
                }
            }
            "select" => {
                self.evaluate(&json!({
                    "op": "select_option",
                    "target": a.get("target"),
                    "selector": a.get("selector"),
                    "text": a.get("text"),
                }))
                .await?;
            }
            "press_key" => {
                let fast = a.get("fast").and_then(Value::as_bool).unwrap_or(false);
                let combo = a
                    .get("key")
                    .or_else(|| a.get("text"))
                    .and_then(Value::as_str)
                    .context("key combo required")?;
                self.dispatch_key_combo(combo).await?;
                if fast {
                    return Ok(self.fast_input_ack());
                }
            }
            "scroll" => {
                let fast = a.get("fast").and_then(Value::as_bool).unwrap_or(false);
                let (x, y) = self.resolve_xy(a).unwrap_or((self.cursor_x, self.cursor_y));
                let delta_y = a
                    .get("deltaY")
                    .and_then(Value::as_f64)
                    .unwrap_or_else(|| if a["text"] == "up" { -500.0 } else { 500.0 });
                let delta_x = a.get("deltaX").and_then(Value::as_f64).unwrap_or(0.0);
                self.move_and_render_cursor(x, y, false, !fast).await?;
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
                if fast {
                    return Ok(self.fast_input_ack());
                }
            }
            _ => {}
        }

        self.finalize_snapshot().await
    }

    fn fast_input_ack(&self) -> Value {
        json!({
            "ok": true,
            "fast": true,
            "viewport": { "width": self.viewport_w, "height": self.viewport_h },
            "cursor": { "x": self.cursor_x, "y": self.cursor_y },
            "streaming": self.streaming,
        })
    }

    async fn finalize_snapshot(&mut self) -> Result<Value> {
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
            self.shared.lock().await.current_url = u.to_string();
        }
        let mut shot = self
            .call(
                "Page.captureScreenshot",
                json!({"format": "jpeg", "quality": 90, "captureBeyondViewport": false}),
            )
            .await?;
        if shot["data"].as_str().is_some_and(|s| s.len() > 900_000) {
            if let Ok(compact) = self
                .call(
                    "Page.captureScreenshot",
                    json!({"format": "jpeg", "quality": 74, "captureBeyondViewport": false}),
                )
                .await
            {
                shot = compact;
            }
        }
        let tabs = self.list_tabs_vec().await.unwrap_or_default();
        let st = self.shared.lock().await;
        out["image"] = shot["data"].clone();
        out["logs"] = json!(st.logs);
        out["networkErrors"] = json!(st.network_errors);
        out["viewport"] = json!({ "width": self.viewport_w, "height": self.viewport_h });
        out["deviceScaleFactor"] = json!(self.device_scale_factor);
        out["cursor"] = json!({ "x": self.cursor_x, "y": self.cursor_y });
        out["mode"] = json!(self.mode.as_str());
        out["profile"] = json!(self.profile_name);
        out["tabs"] = json!(tabs);
        out["activeTabId"] = json!(self.active_tab);
        out["streaming"] = json!(self.streaming);
        Ok(out)
    }
}

fn normalize_dpr(dpr: f64) -> f64 {
    if !dpr.is_finite() || dpr < 1.0 {
        1.0
    } else {
        (dpr.clamp(1.0, 2.0) * 100.0).round() / 100.0
    }
}

fn screencast_dimensions(viewport_w: i64, viewport_h: i64, dpr: f64) -> (i64, i64) {
    let scale = normalize_dpr(dpr);
    let max_w = ((viewport_w as f64) * scale).round() as i64;
    let max_h = ((viewport_h as f64) * scale).round() as i64;
    (max_w.clamp(320, 2048), max_h.clamp(320, 1600))
}

struct ParsedKeyCombo {
    key: String,
    code: String,
    vk: i32,
    modifiers: i32,
    char_text: Option<String>,
    edit_command: Option<&'static str>,
}

fn parse_key_combo(combo: &str) -> Result<ParsedKeyCombo> {
    ensure!(!combo.is_empty(), "key combo required");

    let (mod_tokens, raw_main): (Vec<&str>, &str) = if combo == " " || combo == "+" {
        (Vec::new(), combo)
    } else if let Some(prefix) = combo.strip_suffix("++") {
        (
            prefix
                .split('+')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect(),
            "+",
        )
    } else {
        let parts: Vec<&str> = combo.split('+').collect();
        let last = parts.last().copied().unwrap_or("");
        let main = if last == " " { " " } else { last.trim() };
        let mods = parts[..parts.len().saturating_sub(1)]
            .iter()
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .collect();
        (mods, main)
    };

    ensure!(!raw_main.is_empty(), "key combo required");

    let mut modifiers = 0i32;
    for p in mod_tokens {
        match p.to_ascii_lowercase().as_str() {
            "alt" => modifiers |= 1,
            "ctrl" | "control" => modifiers |= 2,
            "meta" | "cmd" | "super" => modifiers |= 4,
            "shift" => modifiers |= 8,
            _ => {}
        }
    }

    let (key, code, vk): (String, String, i32) = match raw_main.to_ascii_lowercase().as_str() {
        "enter" | "return" => ("Enter".into(), "Enter".into(), 13),
        "escape" | "esc" => ("Escape".into(), "Escape".into(), 27),
        "tab" => ("Tab".into(), "Tab".into(), 9),
        "backspace" => ("Backspace".into(), "Backspace".into(), 8),
        "delete" => ("Delete".into(), "Delete".into(), 46),
        "insert" => ("Insert".into(), "Insert".into(), 45),
        "space" | " " => (" ".into(), "Space".into(), 32),
        "arrowup" | "up" => ("ArrowUp".into(), "ArrowUp".into(), 38),
        "arrowdown" | "down" => ("ArrowDown".into(), "ArrowDown".into(), 40),
        "arrowleft" | "left" => ("ArrowLeft".into(), "ArrowLeft".into(), 37),
        "arrowright" | "right" => ("ArrowRight".into(), "ArrowRight".into(), 39),
        "home" => ("Home".into(), "Home".into(), 36),
        "end" => ("End".into(), "End".into(), 35),
        "pageup" => ("PageUp".into(), "PageUp".into(), 33),
        "pagedown" => ("PageDown".into(), "PageDown".into(), 34),
        "f1" => ("F1".into(), "F1".into(), 112),
        "f2" => ("F2".into(), "F2".into(), 113),
        "f3" => ("F3".into(), "F3".into(), 114),
        "f4" => ("F4".into(), "F4".into(), 115),
        "f5" => ("F5".into(), "F5".into(), 116),
        "f6" => ("F6".into(), "F6".into(), 117),
        "f7" => ("F7".into(), "F7".into(), 118),
        "f8" => ("F8".into(), "F8".into(), 119),
        "f9" => ("F9".into(), "F9".into(), 120),
        "f10" => ("F10".into(), "F10".into(), 121),
        "f11" => ("F11".into(), "F11".into(), 122),
        "f12" => ("F12".into(), "F12".into(), 123),
        _ => {
            if raw_main.chars().count() == 1 {
                let ch = raw_main.chars().next().unwrap_or(' ');
                let key_code = if ch.is_ascii_alphabetic() {
                    format!("Key{}", ch.to_ascii_uppercase())
                } else if ch.is_ascii_digit() {
                    format!("Digit{ch}")
                } else {
                    String::new()
                };
                (raw_main.to_string(), key_code, ch.to_ascii_uppercase() as i32)
            } else {
                (raw_main.to_string(), raw_main.to_string(), 0)
            }
        }
    };

    let has_ctrl_or_meta = (modifiers & (2 | 4)) != 0;
    let edit_command = if has_ctrl_or_meta {
        match key.to_ascii_lowercase().as_str() {
            "a" => Some("selectAll"),
            "c" => Some("copy"),
            "x" => Some("cut"),
            "v" => Some("paste"),
            "z" if (modifiers & 8) != 0 => Some("redo"),
            "z" => Some("undo"),
            "y" => Some("redo"),
            _ => None,
        }
    } else {
        None
    };

    let char_text = if (modifiers & (1 | 2 | 4)) == 0 && key.chars().count() == 1 {
        Some(key.clone())
    } else {
        None
    };

    Ok(ParsedKeyCombo {
        key,
        code,
        vk,
        modifiers,
        char_text,
        edit_command,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chromium_exiting_before_cdp_is_not_a_slow_start() {
        assert!(check_startup(None, Duration::from_millis(9999)).is_ok());
        let timeout = check_startup(None, Duration::from_secs(10)).unwrap_err();
        assert!(timeout.to_string().contains("10s"));
        // Even a successful launcher exit cannot provide a usable browser.
        let early = check_startup(Some(std::process::ExitStatus::default()), Duration::ZERO)
            .unwrap_err().to_string();
        assert!(early.contains("exited before"));
        assert!(!early.contains("10s"));
    }

    #[test]
    fn profiles_use_exact_portable_names_and_lock_before_cleanup() {
        let data = tempfile::tempdir().unwrap();
        for bad in ["", "EPHEMERAL", "default.", "../default", " x", "CON", "lpt2", "a:b", &"x".repeat(41)] {
            assert!(persistent_profile(data.path(), bad).is_err(), "{bad}");
        }
        assert!(!data.path().join("prism-rover").exists());
        let first = persistent_profile(data.path(), "work_1-test").unwrap();
        let endpoint = first.path().join("DevToolsActivePort");
        fs::write(&endpoint, "9222\n/devtools/browser/ab-cd").unwrap();
        assert!(persistent_profile(data.path(), "work_1-test").is_err());
        assert_eq!(devtools_endpoint(&first).unwrap(), Some((9222, "/devtools/browser/ab-cd".into())));
        let second = persistent_profile(data.path(), "work_2").unwrap();
        assert!(devtools_endpoint(&second).unwrap().is_none());
        // Reproduce the duplicate descriptor temporarily held by a
        // concurrently starting child before exec closes inherited fds.
        #[cfg(unix)]
        let _pending_exec = match &first {
            ProfileBacking::Persistent { lock, .. } => lock.try_clone().unwrap(),
            _ => unreachable!(),
        };
        drop(first);
        let next = persistent_profile(data.path(), "work_1-test").unwrap();
        reset_endpoint(&next).unwrap();
        assert!(!endpoint.exists());
    }

    #[test]
    fn devtools_discovery_handles_incomplete_and_invalid_records() {
        let backing = resolve_profile_backing("ephemeral").unwrap();
        let file = backing.path().join("DevToolsActivePort");
        fs::write(&file, "9111\n").unwrap();
        assert!(devtools_endpoint(&backing).unwrap().is_none());
        for bad in ["0\n/devtools/browser/123", "9000\n@other", "9000\n/devtools/browser/../", "9000\n/devtools/browser/123\nthird", &"a".repeat(513)] {
            fs::write(&file, bad).unwrap();
            assert!(devtools_endpoint(&backing).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn browser_profiles_never_follow_links_or_chmod_existing_directories() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let data = tempfile::tempdir().unwrap();
        let foreign = tempfile::tempdir().unwrap();
        let root = data.path().join("prism-rover");
        symlink(foreign.path(), &root).unwrap();
        assert!(persistent_profile(data.path(), "first").is_err());
        assert!(!foreign.path().join("browser-profiles").exists());
        fs::remove_file(&root).unwrap();
        let root = profiles_root(data.path(), true).unwrap();
        symlink(foreign.path(), root.join("linked")).unwrap();
        assert!(persistent_profile(data.path(), "linked").is_err());
        let public = root.join("public");
        fs::create_dir(&public).unwrap();
        fs::set_permissions(&public, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(persistent_profile(data.path(), "public").is_err());
        assert_eq!(public.metadata().unwrap().permissions().mode() & 0o777, 0o755);
        let backing = persistent_profile(data.path(), "second").unwrap();
        let path = backing.path();
        let endpoint = path.join("DevToolsActivePort");
        let target = foreign.path().join("record");
        fs::write(&target, "untouched").unwrap();
        symlink(&target, &endpoint).unwrap();
        assert!(reset_endpoint(&backing).is_err());
        assert!(devtools_endpoint(&backing).is_err());
        assert!(endpoint.is_symlink());
        assert_eq!(fs::read_to_string(&target).unwrap(), "untouched");
    }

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
    fn preview_checks_credentials_and_static_asset_boundaries() {
        for url in ["https://example.invalid/#access_token=value","http://localhost/?%74oken=sample","https://example.invalid/?client_secret=priv","https://example.invalid/?code=unused"]{
            assert!(private_url(url));
        }
        assert!(!private_url("http://localhost:3000/task-list?topic=design"));
        for url in ["https://169.254.169.254/avatar", "http://outside.invalid/pic", "https://0.0.0.2/a", "https://admin@localhost/pic"]{
            assert!(!should_allow_subresource(url,"Image","GET",BrowserMode::Dev,&[]));
        }
        assert!(should_allow_subresource("https://cdn.invalid/fonts","Font","GET",BrowserMode::Dev,&[]));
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
        // Deterministic resolution outcomes, including mixed address sets.
        assert!(reject_resolution(std::iter::empty()));
        assert!(reject_resolution(["93.184.216.34".parse().unwrap(),"127.0.0.1".parse().unwrap()].into_iter()));
        assert!(!reject_resolution(["93.184.216.34".parse().unwrap()].into_iter()));
        // Dev mode still allows localhost.
        assert!(
            validate_nav_url_resolved("http://127.0.0.1:5173/", BrowserMode::Dev, &[])
                .await
                .is_ok()
        );
    }

    #[test]
    fn parses_space_plus_navigation_and_modifier_key_combos() {
        let sp = parse_key_combo(" ").unwrap();
        assert_eq!(sp.key, " ");
        assert_eq!(sp.code, "Space");
        assert_eq!(sp.vk, 32);
        assert_eq!(sp.char_text.as_deref(), Some(" "));

        let plus = parse_key_combo("+").unwrap();
        assert_eq!(plus.key, "+");
        assert_eq!(plus.char_text.as_deref(), Some("+"));

        let ctrl_plus = parse_key_combo("Ctrl++").unwrap();
        assert_eq!(ctrl_plus.key, "+");
        assert_eq!(ctrl_plus.modifiers, 2);
        assert!(ctrl_plus.char_text.is_none());

        let ctrl_a = parse_key_combo("Ctrl+a").unwrap();
        assert_eq!(ctrl_a.key, "a");
        assert_eq!(ctrl_a.code, "KeyA");
        assert_eq!(ctrl_a.modifiers, 2);
        assert_eq!(ctrl_a.edit_command, Some("selectAll"));

        let shift_tab = parse_key_combo("Shift+Tab").unwrap();
        assert_eq!(shift_tab.key, "Tab");
        assert_eq!(shift_tab.modifiers, 8);
        assert_eq!(shift_tab.vk, 9);

        let pgdn = parse_key_combo("PageDown").unwrap();
        assert_eq!(pgdn.key, "PageDown");
        assert_eq!(pgdn.vk, 34);

        assert!(parse_key_combo("").is_err());
    }

    #[test]
    fn hidpi_screencast_dimensions_scale_and_clamp_safely() {
        assert_eq!(normalize_dpr(0.5), 1.0);
        assert_eq!(normalize_dpr(1.5), 1.5);
        assert_eq!(normalize_dpr(3.0), 2.0);
        assert_eq!(screencast_dimensions(600, 750, 2.0), (1200, 1500));
        assert_eq!(screencast_dimensions(1600, 1000, 2.0), (2048, 1600));
    }
}
