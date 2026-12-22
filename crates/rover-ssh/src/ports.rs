//! Port forwarding registry, Axum `/preview/<id>/` & `/proxy/<id>/` reverse proxy,
//! and Dev Server Auto Port Discovery (OS socket scan + terminal URL regex capture).

use axum::body::Body;
use axum::extract::{ConnectInfo, OriginalUri, Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_protocol::{DiscoveredPort, PortForward};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock, RwLock};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

pub const PROXY_PATH_PREFIX: &str = "/proxy/";
pub const PREVIEW_PATH_PREFIX: &str = "/preview/";
const PREVIEW_TICKET_TTL_SECS: i64 = 3600;
pub type BearerAuthVerifier = Arc<dyn Fn(&str) -> bool + Send + Sync>;

static DEV_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"https?://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(/[^\s\x1b]*)?")
        .unwrap()
});

struct ActiveForward {
    meta: PortForward,
    stop_tx: Option<watch::Sender<bool>>,
}

pub struct PortForwardManager {
    forwards: RwLock<HashMap<String, ActiveForward>>,
    client: reqwest::Client,
    ticket_secret: [u8; 32],
}

impl Default for PortForwardManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PortForwardManager {
    pub fn new() -> Self {
        let mut secret = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut secret);
        Self {
            forwards: RwLock::new(HashMap::new()),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("reqwest client"),
            ticket_secret: secret,
        }
    }

    /// Issues a short-lived HMAC-SHA256 preview ticket scoped strictly to forward `id`.
    pub fn issue_preview_ticket(&self, id: &str, ttl_secs: i64) -> String {
        let ttl = ttl_secs.clamp(60, 86_400);
        let exp = Utc::now().timestamp() + ttl;
        let mac = hmac_sha256(&self.ticket_secret, format!("{id}|{exp}").as_bytes());
        format!("{exp}.{}", hex::encode(mac))
    }

    /// Verifies a scoped HMAC-SHA256 preview ticket for forward `id` in constant time.
    pub fn verify_preview_ticket(&self, id: &str, ticket: &str) -> bool {
        let Some((exp_str, sig_hex)) = ticket.trim().split_once('.') else {
            return false;
        };
        let Ok(exp) = exp_str.parse::<i64>() else {
            return false;
        };
        if Utc::now().timestamp() > exp {
            return false;
        }
        let Ok(got) = hex::decode(sig_hex) else {
            return false;
        };
        let expected = hmac_sha256(&self.ticket_secret, format!("{id}|{exp}").as_bytes());
        constant_time_eq(&got, &expected)
    }

    fn decorate_proxy_url(&self, mut meta: PortForward) -> PortForward {
        let ticket = self.issue_preview_ticket(&meta.id, PREVIEW_TICKET_TTL_SECS);
        meta.proxy_url = format!("{PREVIEW_PATH_PREFIX}{}/?pt={ticket}", meta.id);
        meta
    }

    /// Registers a local loopback TCP forward or direct preview entry.
    pub async fn create_local_forward(
        &self,
        worktree_id: &str,
        remote_host: &str,
        remote_port: u16,
        local_port: u16,
        label: &str,
        auto_detected: bool,
    ) -> Result<PortForward, String> {
        let host = if remote_host.trim().is_empty() {
            "127.0.0.1".to_string()
        } else {
            remote_host.trim().to_string()
        };
        let id = format!("pf_{}", rand_hex(6));

        let (bound_port, stop_tx) = if local_port == 0 || local_port == remote_port {
            (remote_port, None)
        } else {
            let listener = TcpListener::bind(("127.0.0.1", local_port))
                .await
                .map_err(|e| format!("bind local port {local_port}: {e}"))?;
            let actual = listener
                .local_addr()
                .map_err(|e| e.to_string())?
                .port();
            let (tx, mut rx) = watch::channel(false);
            let upstream = format!("{host}:{remote_port}");
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = rx.changed() => {
                            if *rx.borrow() { break; }
                        }
                        accepted = listener.accept() => {
                            let Ok((mut inbound, _)) = accepted else { break };
                            let up = upstream.clone();
                            tokio::spawn(async move {
                                if let Ok(mut outbound) = TcpStream::connect(&up).await {
                                    let _ = copy_bidirectional(&mut inbound, &mut outbound).await;
                                }
                            });
                        }
                    }
                }
            });
            (actual, Some(tx))
        };

        let meta = PortForward {
            id: id.clone(),
            target_id: "local".to_string(),
            worktree_id: worktree_id.to_string(),
            remote_host: host,
            remote_port: remote_port as i32,
            local_port: bound_port as i32,
            proxy_url: format!("{PREVIEW_PATH_PREFIX}{id}/"),
            label: if label.is_empty() {
                format!("Port {remote_port}")
            } else {
                label.to_string()
            },
            auto_detected,
            status: "active".to_string(),
            created_at: Utc::now().to_rfc3339(),
        };

        self.forwards
            .write()
            .expect("forwards lock poisoned")
            .insert(
                id,
                ActiveForward {
                    meta: meta.clone(),
                    stop_tx,
                },
            );
        Ok(self.decorate_proxy_url(meta))
    }

    pub fn register_external_forward(
        &self,
        meta: PortForward,
        stop_tx: Option<watch::Sender<bool>>,
    ) {
        self.forwards
            .write()
            .expect("forwards lock poisoned")
            .insert(meta.id.clone(), ActiveForward { meta, stop_tx });
    }

    pub fn list(&self, worktree_id: &str) -> Vec<PortForward> {
        let guard = self.forwards.read().expect("forwards lock poisoned");
        let mut out: Vec<PortForward> = guard
            .values()
            .map(|f| self.decorate_proxy_url(f.meta.clone()))
            .filter(|m| worktree_id.is_empty() || m.worktree_id == worktree_id)
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    /// Resolves ONLY explicitly registered `pf_*` port forwards.
    /// Security red line: never resolves arbitrary unregistered localhost port numbers.
    pub fn resolve_target(&self, id: &str) -> Option<String> {
        if !id.starts_with("pf_") {
            return None;
        }
        let guard = self.forwards.read().expect("forwards lock poisoned");
        guard
            .get(id)
            .map(|f| format!("127.0.0.1:{}", f.meta.local_port))
    }

    pub fn remove(&self, id: &str) -> bool {
        let mut guard = self.forwards.write().expect("forwards lock poisoned");
        if let Some(mut f) = guard.remove(id) {
            if let Some(tx) = f.stop_tx.take() {
                let _ = tx.send(true);
            }
            return true;
        }
        false
    }

    pub fn close_all(&self) {
        let mut guard = self.forwards.write().expect("forwards lock poisoned");
        for (_, mut f) in guard.drain() {
            if let Some(tx) = f.stop_tx.take() {
                let _ = tx.send(true);
            }
        }
    }

    /// Builds an Axum router serving `/preview/{id}` and `/preview/{id}/{*rest}` (and `/proxy/...`).
    pub fn router(self: Arc<Self>) -> Router {
        self.router_with_auth(None)
    }

    /// Builds an Axum router enforcing scoped HMAC ticket/cookie or Bearer auth for non-loopback requests.
    pub fn router_with_auth(self: Arc<Self>, bearer_auth: Option<BearerAuthVerifier>) -> Router {
        let state = PreviewRouterState {
            mgr: self,
            bearer_auth,
        };
        Router::new()
            .route("/preview/{id}", any(handle_preview_root))
            .route("/preview/{id}/{*rest}", any(handle_preview_sub))
            .route("/proxy/{id}", any(handle_proxy_root))
            .route("/proxy/{id}/{*rest}", any(handle_proxy_sub))
            .with_state(state)
    }

    #[allow(clippy::too_many_arguments)]
    async fn forward_http(
        &self,
        prefix: &str,
        id: &str,
        subpath: &str,
        raw_query: Option<&str>,
        is_local: bool,
        bearer_auth: Option<&BearerAuthVerifier>,
        method: Method,
        headers: HeaderMap,
        body: Body,
    ) -> Response {
        let Some(target) = self.resolve_target(id) else {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(Body::from("port forward not found"))
                .unwrap();
        };

        let (pt_param, cleaned_query) = strip_preview_ticket_param(raw_query);
        let mut set_cookie_ticket: Option<String> = None;

        if !is_local {
            let mut authorized = false;
            if let Some(ref pt) = pt_param {
                if self.verify_preview_ticket(id, pt) {
                    authorized = true;
                    set_cookie_ticket = Some(pt.clone());
                }
            }
            if !authorized {
                if let Some(cookie_val) = extract_preview_cookie(&headers, id) {
                    if self.verify_preview_ticket(id, &cookie_val) {
                        authorized = true;
                    }
                }
            }
            if !authorized {
                if let (Some(verifier), Some(bearer)) = (bearer_auth, extract_bearer_token(&headers)) {
                    if verifier(&bearer) {
                        authorized = true;
                    }
                }
            }
            if !authorized {
                return Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .body(Body::from("preview authentication required"))
                    .unwrap();
            }
        } else if let Some(ref pt) = pt_param {
            if self.verify_preview_ticket(id, pt) {
                set_cookie_ticket = Some(pt.clone());
            }
        }

        let mut url = format!("http://{target}/{subpath}");
        if !cleaned_query.is_empty() {
            url.push('?');
            url.push_str(&cleaned_query);
        }

        let body_bytes = match axum::body::to_bytes(body, 16 * 1024 * 1024).await {
            Ok(b) => b,
            Err(_) => {
                return Response::builder()
                    .status(StatusCode::PAYLOAD_TOO_LARGE)
                    .body(Body::from("body too large"))
                    .unwrap();
            }
        };
        let mut req = self.client.request(method, &url).body(body_bytes);
        for (k, v) in &headers {
            let name = k.as_str();
            if name.eq_ignore_ascii_case("host")
                || name.eq_ignore_ascii_case("connection")
                || name.eq_ignore_ascii_case("content-length")
                || name.eq_ignore_ascii_case("authorization")
            {
                continue;
            }
            req = req.header(k, v);
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let resp_headers = resp.headers().clone();
                let bytes = resp.bytes().await.unwrap_or_default();
                let mut builder = Response::builder().status(status);
                for (k, v) in &resp_headers {
                    if k.as_str().eq_ignore_ascii_case("transfer-encoding") {
                        continue;
                    }
                    builder = builder.header(k, v);
                }
                if let Some(ticket) = set_cookie_ticket {
                    let cookie_hdr = format!(
                        "prover_pt_{id}={ticket}; HttpOnly; SameSite=Lax; Path={prefix}{id}/; Max-Age={PREVIEW_TICKET_TTL_SECS}"
                    );
                    if let Ok(hv) = HeaderValue::from_str(&cookie_hdr) {
                        builder = builder.header(axum::http::header::SET_COOKIE, hv);
                    }
                }
                builder.body(Body::from(bytes)).unwrap()
            }
            Err(e) => Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::from(format!("upstream unavailable: {e}")))
                .unwrap(),
        }
    }
}

#[derive(Clone)]
struct PreviewRouterState {
    mgr: Arc<PortForwardManager>,
    bearer_auth: Option<BearerAuthVerifier>,
}

fn is_loopback_peer(connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>) -> bool {
    connect_info
        .map(|axum::Extension(ConnectInfo(addr))| addr.ip().is_loopback())
        .unwrap_or(false)
}

async fn handle_preview_root(
    State(st): State<PreviewRouterState>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    OriginalUri(uri): OriginalUri,
    AxumPath(id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PREVIEW_PATH_PREFIX,
            &id,
            "",
            uri.query(),
            is_loopback_peer(connect_info),
            st.bearer_auth.as_ref(),
            method,
            headers,
            body,
        )
        .await
}

async fn handle_preview_sub(
    State(st): State<PreviewRouterState>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    OriginalUri(uri): OriginalUri,
    AxumPath((id, rest)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PREVIEW_PATH_PREFIX,
            &id,
            &rest,
            uri.query(),
            is_loopback_peer(connect_info),
            st.bearer_auth.as_ref(),
            method,
            headers,
            body,
        )
        .await
}

async fn handle_proxy_root(
    State(st): State<PreviewRouterState>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    OriginalUri(uri): OriginalUri,
    AxumPath(id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PROXY_PATH_PREFIX,
            &id,
            "",
            uri.query(),
            is_loopback_peer(connect_info),
            st.bearer_auth.as_ref(),
            method,
            headers,
            body,
        )
        .await
}

async fn handle_proxy_sub(
    State(st): State<PreviewRouterState>,
    connect_info: Option<axum::Extension<ConnectInfo<SocketAddr>>>,
    OriginalUri(uri): OriginalUri,
    AxumPath((id, rest)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PROXY_PATH_PREFIX,
            &id,
            &rest,
            uri.query(),
            is_loopback_peer(connect_info),
            st.bearer_auth.as_ref(),
            method,
            headers,
            body,
        )
        .await
}

fn strip_preview_ticket_param(raw_query: Option<&str>) -> (Option<String>, String) {
    let Some(q) = raw_query.filter(|s| !s.is_empty()) else {
        return (None, String::new());
    };
    let mut ticket = None;
    let mut kept = Vec::new();
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "pt" && ticket.is_none() {
                ticket = Some(v.to_string());
                continue;
            }
        } else if pair == "pt" {
            continue;
        }
        kept.push(pair);
    }
    (ticket, kept.join("&"))
}

fn extract_preview_cookie(headers: &HeaderMap, id: &str) -> Option<String> {
    let wanted = format!("prover_pt_{id}=");
    for val in headers.get_all(axum::http::header::COOKIE) {
        let Ok(raw) = val.to_str() else { continue };
        for part in raw.split(';') {
            let trimmed = part.trim();
            if let Some(v) = trimmed.strip_prefix(&wanted) {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

fn extract_bearer_token(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .trim();
    raw.strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        let h = Sha256::digest(key);
        k[..32].copy_from_slice(&h);
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(data);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let out = outer.finalize();
    let mut res = [0u8; 32];
    res.copy_from_slice(&out);
    res
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Scans terminal output for local dev-server URLs (`http://localhost:5173`, etc.).
pub fn detect_urls_in_output(text: &str, worktree_id: &str) -> Vec<DiscoveredPort> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for cap in DEV_URL_RE.captures_iter(text) {
        let Ok(port) = cap[2].parse::<i32>() else {
            continue;
        };
        if port <= 0 || port > 65535 || !seen.insert(port) {
            continue;
        }
        let host = cap[1].to_string();
        let url = cap[0].to_string();
        out.push(DiscoveredPort {
            port,
            host,
            pid: 0,
            process_name: "terminal".to_string(),
            worktree_id: worktree_id.to_string(),
            url,
        });
    }
    out
}

/// Discovers active TCP listening dev-server ports on the host without invasive probing.
/// - Linux: parses `/proc/net/tcp` and `/proc/net/tcp6`
/// - macOS: parses `lsof -nP -iTCP -sTCP:LISTEN`
/// - Windows: parses `netstat -ano -p TCP`
pub fn discover_listening_ports(exclude_ports: &[i32]) -> Vec<DiscoveredPort> {
    let excluded: HashSet<i32> = exclude_ports.iter().copied().collect();
    let mut found: BTreeMap<i32, DiscoveredPort> = BTreeMap::new();

    #[cfg(target_os = "linux")]
    {
        for (proc_path, is_v6) in [("/proc/net/tcp", false), ("/proc/net/tcp6", true)] {
            if let Ok(raw) = std::fs::read_to_string(proc_path) {
                for line in raw.lines().skip(1) {
                    let cols: Vec<&str> = line.split_whitespace().collect();
                    if cols.len() < 4 || cols[3] != "0A" {
                        // 0A = TCP_LISTEN
                        continue;
                    }
                    let Some((_addr_hex, port_hex)) = cols[1].split_once(':') else {
                        continue;
                    };
                    let Ok(port) = u16::from_str_radix(port_hex, 16) else {
                        continue;
                    };
                    let p = port as i32;
                    if p < 1024 || excluded.contains(&p) {
                        continue;
                    }
                    found.entry(p).or_insert_with(|| DiscoveredPort {
                        port: p,
                        host: if is_v6 {
                            "::1".to_string()
                        } else {
                            "127.0.0.1".to_string()
                        },
                        pid: 0,
                        process_name: "tcp-listener".to_string(),
                        worktree_id: String::new(),
                        url: format!("http://127.0.0.1:{p}"),
                    });
                }
            }
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("lsof")
            .args(["-nP", "-iTCP", "-sTCP:LISTEN"])
            .output()
        {
            if out.status.success() {
                for item in parse_lsof_listen_output(
                    &String::from_utf8_lossy(&out.stdout),
                    &excluded,
                ) {
                    found.entry(item.port).or_insert(item);
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(out) = std::process::Command::new("netstat")
            .args(["-ano", "-p", "TCP"])
            .output()
        {
            if out.status.success() {
                for item in parse_netstat_windows_output(
                    &String::from_utf8_lossy(&out.stdout),
                    &excluded,
                ) {
                    found.entry(item.port).or_insert(item);
                }
            }
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    let _ = excluded;

    found.into_values().collect()
}

/// Parses `lsof -nP -iTCP -sTCP:LISTEN` output (macOS/BSD/Linux).
pub fn parse_lsof_listen_output(raw: &str, excluded: &HashSet<i32>) -> Vec<DiscoveredPort> {
    let mut by_port: BTreeMap<i32, DiscoveredPort> = BTreeMap::new();
    for line in raw.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 9 {
            continue;
        }
        let proc_name = cols[0].to_string();
        let pid = cols[1].parse::<i32>().unwrap_or(0);
        // Find the token containing host:port (usually col 8, before "(LISTEN)").
        let endpoint = cols
            .iter()
            .rev()
            .find(|c| c.contains(':') && !c.starts_with('('))
            .copied()
            .unwrap_or("");
        let Some((host_raw, port_str)) = endpoint.rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        let p = port as i32;
        if p < 1024 || excluded.contains(&p) {
            continue;
        }
        let host = if host_raw == "*" || host_raw == "0.0.0.0" {
            "127.0.0.1".to_string()
        } else {
            host_raw.trim_matches(|c| c == '[' || c == ']').to_string()
        };
        by_port.entry(p).or_insert_with(|| DiscoveredPort {
            port: p,
            host,
            pid,
            process_name: proc_name,
            worktree_id: String::new(),
            url: format!("http://127.0.0.1:{p}"),
        });
    }
    by_port.into_values().collect()
}

/// Parses `netstat -ano -p TCP` output on Windows.
pub fn parse_netstat_windows_output(raw: &str, excluded: &HashSet<i32>) -> Vec<DiscoveredPort> {
    let mut by_port: BTreeMap<i32, DiscoveredPort> = BTreeMap::new();
    for line in raw.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        if !cols[0].eq_ignore_ascii_case("TCP") || !cols[3].eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let Some((host_raw, port_str)) = cols[1].rsplit_once(':') else {
            continue;
        };
        let Ok(port) = port_str.parse::<u16>() else {
            continue;
        };
        let p = port as i32;
        if p < 1024 || excluded.contains(&p) {
            continue;
        }
        let pid = cols[4].parse::<i32>().unwrap_or(0);
        let host = if host_raw == "0.0.0.0" || host_raw == "[::]" {
            "127.0.0.1".to_string()
        } else {
            host_raw.trim_matches(|c| c == '[' || c == ']').to_string()
        };
        by_port.entry(p).or_insert_with(|| DiscoveredPort {
            port: p,
            host,
            pid,
            process_name: format!("pid-{pid}"),
            worktree_id: String::new(),
            url: format!("http://127.0.0.1:{p}"),
        });
    }
    by_port.into_values().collect()
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}
