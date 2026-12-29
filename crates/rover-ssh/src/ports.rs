//! Port forwarding registry, Axum `/preview/<id>/` & `/proxy/<id>/` reverse proxy,
//! and Dev Server Auto Port Discovery (OS socket scan + terminal URL regex capture).

use axum::body::Body;
use axum::extract::{ConnectInfo, OriginalUri, Path as AxumPath, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_protocol::{DiscoveredPort, PortForward};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;
use tokio::io::{copy_bidirectional, AsyncRead, AsyncWrite};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

pub const PROXY_PATH_PREFIX: &str = "/proxy/";
pub const PREVIEW_PATH_PREFIX: &str = "/preview/";
const PREVIEW_TICKET_TTL_SECS: i64 = 3600;
const MAX_FORWARDS: usize = 64;

/// Dropping a registry entry shuts down both the listener and its existing sockets.
/// A JoinSet bounds memory and aborts pending connects on all exit paths.
pub(crate) fn start_tunnel<T, F, Fut>(listener: TcpListener, connect: F) -> watch::Sender<bool>
where
    T: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: Fn() -> Fut + Send + 'static,
    Fut: Future<Output = Option<T>> + Send + 'static,
{
    let (stop, mut stopping) = watch::channel(false);
    tokio::spawn(async move {
        let mut active = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                biased;
                _ = stopping.changed() => break,
                _ = active.join_next(), if !active.is_empty() => (),
                accepted = listener.accept(), if active.len() < 32 => {
                    let Ok((mut client, _)) = accepted else { break };
                    let pending = connect();
                    active.spawn(async move {
                        if let Ok(Some(mut server)) = tokio::time::timeout(Duration::from_secs(10),pending).await {
                            let _ = copy_bidirectional(&mut client, &mut server).await;
                        }
                    });
                }
            }
        }
        active.shutdown().await;
    });
    stop
}

pub type BearerAuthVerifier = Arc<dyn Fn(&str) -> bool + Send + Sync>;

static DEV_URL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"https?://(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})(/[^\s\x1b]*)?")
        .expect("static dev url regex")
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
                .no_proxy()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(30))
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

    /// Validates that a local port forward only targets loopback addresses (prevents SSRF).
    fn validate_local_forward_target(
        remote_host: &str,
        remote_port: u16,
    ) -> Result<String, String> {
        if remote_port == 0 {
            return Err("remotePort must be a valid port in 1..=65535".to_string());
        }
        let host = match remote_host.trim().to_ascii_lowercase().as_str() {
            "" | "localhost" => "127.0.0.1".parse().ok(),
            "[::1]" => "::1".parse().ok(),
            other => other.parse::<std::net::IpAddr>().ok(),
        };
        host.filter(|ip| ip.is_loopback())
            .map(|ip| ip.to_string())
            .ok_or_else(|| "local port forwards are restricted to loopback hosts".to_owned())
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
        let host = Self::validate_local_forward_target(remote_host, remote_port)?;
        let id = format!("pf_{}", rand_hex(6));

        let (bound_port, stop_tx) = if local_port == 0 || local_port == remote_port {
            (remote_port, None)
        } else {
            let listener = TcpListener::bind(("127.0.0.1", local_port))
                .await
                .map_err(|e| format!("bind local port {local_port}: {e}"))?;
            let actual = listener.local_addr().map_err(|e| e.to_string())?.port();
            let address = SocketAddr::new(host.parse().map_err(|_| "invalid host")?, remote_port);
            let tx = start_tunnel(listener, move || async move {
                TcpStream::connect(address).await.ok()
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
            share_with_devices: false,
            status: "active".to_string(),
            created_at: Utc::now().to_rfc3339(),
        };

        self.register_external_forward(meta.clone(), stop_tx)?;
        Ok(meta)
    }

    pub fn register_external_forward(
        &self,
        meta: PortForward,
        stop_tx: Option<watch::Sender<bool>>,
    ) -> Result<(), String> {
        let mut guard = self
            .forwards
            .write()
            .map_err(|_| "forward registry unavailable")?;
        guard.retain(|_, f| f.stop_tx.as_ref().is_none_or(|s| !s.is_closed()));
        if guard.len() >= MAX_FORWARDS {
            return Err("too many active previews".to_owned());
        }
        if guard.contains_key(&meta.id) {
            return Err("preview id collision".to_owned());
        }
        guard.insert(meta.id.clone(), ActiveForward { meta, stop_tx });
        Ok(())
    }

    /// Only a direct host-local service can be opted into peer tunnelling.
    /// An SSH listener or a bound alias is never a valid shared destination.
    pub fn share_with_devices(&self, id: &str) -> Result<PortForward, String> {
        let mut guard = self
            .forwards
            .write()
            .map_err(|_| "forward registry unavailable")?;
        let entry = guard.get(id).ok_or("preview not found")?;
        if entry.meta.target_id != "local"
            || entry.stop_tx.is_some()
            || guard
                .values()
                .any(|f| f.stop_tx.is_some() && f.meta.local_port == entry.meta.local_port)
        {
            return Err("only direct local services can be shared".to_owned());
        }
        let entry = guard.get_mut(id).ok_or("preview not found")?;
        entry.meta.share_with_devices = true;
        Ok(entry.meta.clone())
    }

    pub fn list(&self, worktree_id: &str) -> Vec<PortForward> {
        let guard = self.forwards.read().expect("forwards lock poisoned");
        let mut out: Vec<PortForward> = guard
            .values()
            .filter(|f| f.stop_tx.as_ref().is_none_or(|tx| !tx.is_closed()))
            .map(|f| f.meta.clone())
            .filter(|m| worktree_id.is_empty() || m.worktree_id == worktree_id)
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    /// Resolves ONLY explicitly registered `pf_*` port forwards.
    /// Security red line: never resolves arbitrary unregistered localhost port numbers.
    pub fn resolve_target(&self, id: &str) -> Option<String> {
        self.resolve(id, false)
    }

    pub fn resolve_paired(&self, id: &str) -> Option<String> {
        self.resolve(id, true)
    }

    fn resolve(&self, id: &str, paired: bool) -> Option<String> {
        if !id.starts_with("pf_") {
            return None;
        }
        let guard = self.forwards.read().ok()?;
        let f = guard.get(id)?;
        if f.stop_tx.as_ref().is_some_and(|tx| tx.is_closed())
            || (paired
                && (!f.meta.share_with_devices
                    || f.meta.target_id != "local"
                    || guard.values().any(|other| {
                        other.stop_tx.is_some() && other.meta.local_port == f.meta.local_port
                    })))
        {
            return None;
        }
        let host = if f.meta.target_id == "local" && f.stop_tx.is_none() {
            f.meta
                .remote_host
                .parse::<std::net::IpAddr>()
                .ok()
                .filter(|ip| ip.is_loopback())?
        } else {
            std::net::Ipv4Addr::LOCALHOST.into()
        };
        Some(SocketAddr::new(host, u16::try_from(f.meta.local_port).ok()?).to_string())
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

    pub fn has_listeners(&self) -> bool {
        self.forwards.read().map_or(true, |entries| {
            entries.values().any(|f| f.stop_tx.as_ref().is_some_and(|tx| !tx.is_closed()))
        })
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

    /// Scoped tickets are mandatory, except for authenticated loopback owner requests.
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
            return (StatusCode::NOT_FOUND, "port forward not found").into_response();
        };

        let (pt_param, cleaned_query) = strip_preview_ticket_param(raw_query);
        let set_cookie_ticket = pt_param.filter(|pt| self.verify_preview_ticket(id, pt));
        let from_cookie = extract_preview_cookie(&headers, id)
            .is_some_and(|v| self.verify_preview_ticket(id, &v));
        let owner = is_local
            && bearer_auth
                .zip(extract_bearer_token(&headers))
                .is_some_and(|(verify, token)| verify(&token));
        if !owner && !from_cookie && set_cookie_ticket.is_none() {
            return (StatusCode::UNAUTHORIZED, "preview authentication required").into_response();
        }
        if !matches!(method, Method::GET | Method::HEAD) && !owner {
            return (StatusCode::METHOD_NOT_ALLOWED, "read-only preview").into_response();
        }
        // Build the request from the original URI, never the decoded wildcard.
        // In particular, an encoded question mark cannot smuggle a query parameter.
        let mut url = format!("http://{target}/{subpath}");
        if !cleaned_query.is_empty() {
            url.push('?');
            url.push_str(&cleaned_query);
        }

        let body_bytes = match tokio::time::timeout(
            Duration::from_secs(15),
            axum::body::to_bytes(body, 16 * 1024 * 1024),
        )
        .await
        {
            Ok(Ok(b)) => b,
            Ok(Err(_)) => return (StatusCode::PAYLOAD_TOO_LARGE, "body too large").into_response(),
            Err(_) => return StatusCode::REQUEST_TIMEOUT.into_response(),
        };
        let mut req = self.client.request(method, &url).body(body_bytes);
        for (k, v) in &headers {
            if matches!(
                k.as_str(),
                "accept" | "accept-language" | "content-type" | "range" | "if-range"
            ) {
                req = req.header(k, v);
            }
        }
        let Ok(mut resp) = req.send().await else {
            return (StatusCode::BAD_GATEWAY, "upstream unavailable").into_response();
        };
        const MAX_RESPONSE: usize = 16 * 1024 * 1024;
        if resp
            .content_length()
            .is_some_and(|len| len > MAX_RESPONSE as u64)
        {
            return (StatusCode::BAD_GATEWAY, "upstream response too large").into_response();
        }
        // The legacy proxy shares the daemon's origin. It is a passive document
        // viewer. Interactive previews use the isolated browser/direct frame.
        let mut builder = Response::builder().status(resp.status())
            .header("cache-control","no-store")
            .header("content-security-policy","sandbox; default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'")
            .header("referrer-policy","no-referrer")
            .header("x-content-type-options","nosniff");
        for (k, v) in resp.headers() {
            if matches!(
                k.as_str(),
                "content-type" | "content-range" | "accept-ranges" | "content-encoding"
            ) {
                builder = builder.header(k, v);
            }
        }
        let mut bytes = Vec::new();
        loop {
            match resp.chunk().await {
                Ok(None) => break,
                Ok(Some(data)) if data.len() <= MAX_RESPONSE - bytes.len() => {
                    bytes.extend_from_slice(&data)
                }
                _ => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        "invalid or oversized upstream response",
                    )
                        .into_response()
                }
            }
        }
        if self.resolve_target(id).as_ref() != Some(&target) {
            return StatusCode::GONE.into_response();
        }
        if let Some(ticket) = set_cookie_ticket {
            let cookie_hdr = format!(
                "prover_pt_{id}={ticket}; HttpOnly; SameSite=Strict; Secure; Path={prefix}{id}/; Max-Age={PREVIEW_TICKET_TTL_SECS}"
            );
            if let Ok(hv) = HeaderValue::from_str(&cookie_hdr) {
                builder = builder.header(axum::http::header::SET_COOKIE, hv);
            }
        }
        builder
            .body(Body::from(bytes))
            .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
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
    AxumPath((id, _)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PREVIEW_PATH_PREFIX,
            &id,
            uri.path().splitn(4, '/').nth(3).unwrap_or_default(),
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
    AxumPath((id, _)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    st.mgr
        .forward_http(
            PROXY_PATH_PREFIX,
            &id,
            uri.path().splitn(4, '/').nth(3).unwrap_or_default(),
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
        if let Some((key, value)) = url::form_urlencoded::parse(pair.as_bytes()).next() {
            if key.eq_ignore_ascii_case("pt") {
                ticket.get_or_insert_with(|| value.into_owned());
                continue;
            }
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
                for item in
                    parse_lsof_listen_output(&String::from_utf8_lossy(&out.stdout), &excluded)
                {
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
                for item in
                    parse_netstat_windows_output(&String::from_utf8_lossy(&out.stdout), &excluded)
                {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn local_forward_rejects_non_loopback_hosts_and_zero_port() {
        let pm = PortForwardManager::new();
        for bad_host in ["169.254.169.254", "10.0.0.1", "example.com", "0.0.0.0"] {
            let err = pm
                .create_local_forward("wt_1", bad_host, 80, 0, "ssrf", false)
                .await
                .expect_err("non-loopback host must be rejected");
            assert!(
                err.contains("loopback"),
                "unexpected err for {bad_host}: {err}"
            );
        }
        assert!(pm
            .create_local_forward("wt_1", "127.0.0.1", 0, 0, "zero", false)
            .await
            .is_err());

        for ok_host in ["", "127.0.0.1", "localhost", "::1", "[::1]"] {
            let pf = pm
                .create_local_forward("wt_1", ok_host, 5173, 0, "ok", false)
                .await
                .expect("loopback host should succeed");
            assert_eq!(pf.remote_port, 5173);
        }
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use tokio::{io::AsyncReadExt, time::timeout};

    #[tokio::test]
    async fn active_tcp_sockets_are_closed_on_stop_and_on_registry_drop() {
        for stop in [true, false] {
            let upstream = TcpListener::bind("127.0.0.1:0").await.expect("upstream");
            let addr = upstream.local_addr().expect("address");
            let forward = TcpListener::bind("127.0.0.1:0").await.expect("listener");
            let dest = forward.local_addr().expect("endpoint");
            let tx = start_tunnel(forward, move || async move {
                TcpStream::connect(addr).await.ok()
            });
            let mut client = TcpStream::connect(dest).await.expect("accept");
            let (mut remote, _) = timeout(Duration::from_secs(2), upstream.accept())
                .await
                .expect("timeout")
                .expect("server");
            if stop {
                tx.send(true).expect("signal");
            }
            drop(tx);
            for socket in [&mut client, &mut remote] {
                assert_eq!(
                    timeout(Duration::from_secs(2), socket.read(&mut [0; 1]))
                        .await
                        .expect("close")
                        .expect("EOF"),
                    0
                );
            }
        }
    }

    #[tokio::test]
    async fn preview_never_forwards_bearers_cookies_or_tickets_and_rejects_ambient_loopback() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.expect("upstream");
        let port = upstream.local_addr().expect("address").port();
        let app = Router::new().fallback(any(
            |headers: HeaderMap, OriginalUri(uri): OriginalUri| async move {
                let mut response = format!("{uri} {headers:?}").into_response();
                response
                    .headers_mut()
                    .insert("set-cookie", HeaderValue::from_static("upstream=bad"));
                response
                    .headers_mut()
                    .insert("location", HeaderValue::from_static("/other"));
                response
            },
        ));
        let task = tokio::spawn(async move {
            let _ = axum::serve(upstream, app).await;
        });
        let ports = PortForwardManager::new();
        let pf = ports
            .create_local_forward("wt", "127.0.0.1", port, 0, "", false)
            .await
            .expect("preview");
        let ticket = ports.issue_preview_ticket(&pf.id, 60);
        let mut headers = HeaderMap::new();
        for name in [
            "authorization",
            "proxy-authorization",
            "cookie",
            "referer",
            "x-api-key",
        ] {
            headers.insert(name, HeaderValue::from_static("Bearer SENSITIVE"));
        }
        let request = |query, local, verify, method| {
            ports.forward_http(
                PREVIEW_PATH_PREFIX,
                &pf.id,
                "preview",
                query,
                local,
                verify,
                method,
                headers.clone(),
                Body::empty(),
            )
        };
        let verify: BearerAuthVerifier = Arc::new(|token| token == "SENSITIVE");
        assert_eq!(request(None, true, None, Method::GET).await.status(), 401);
        assert_eq!(
            request(None, false, Some(&verify), Method::GET)
                .await
                .status(),
            401
        );
        assert_eq!(
            request(None, true, Some(&verify), Method::GET)
                .await
                .status(),
            200
        );
        let query = format!("pt={ticket}&x=3&pt=SENSITIVE&%70t=SENSITIVE&PT=SENSITIVE&a=1%2B3");
        assert_eq!(
            request(Some(&query), false, None, Method::POST)
                .await
                .status(),
            405
        );
        let response = request(Some(&query), false, None, Method::GET).await;
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
        assert!(response.headers().get("location").is_none());
        assert_eq!(response.headers().get_all("set-cookie").iter().count(), 1);
        let text = String::from_utf8(
            axum::body::to_bytes(response.into_body(), 4096)
                .await
                .expect("short response")
                .to_vec(),
        )
        .expect("text");
        assert!(text.starts_with("/preview?x=3&a=1%2B3 "));
        assert!(!text.contains("SENSITIVE") && !text.contains(&ticket));
        task.abort();
    }
}
