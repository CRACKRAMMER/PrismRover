//! Port forwarding registry, Axum `/preview/<id>/` & `/proxy/<id>/` reverse proxy,
//! and Dev Server Auto Port Discovery (OS socket scan + terminal URL regex capture).

use axum::body::Body;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use chrono::Utc;
use rand::RngCore;
use regex::Regex;
use rover_protocol::{DiscoveredPort, PortForward};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, LazyLock, RwLock};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

pub const PROXY_PATH_PREFIX: &str = "/proxy/";
pub const PREVIEW_PATH_PREFIX: &str = "/preview/";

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
}

impl Default for PortForwardManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PortForwardManager {
    pub fn new() -> Self {
        Self {
            forwards: RwLock::new(HashMap::new()),
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("reqwest client"),
        }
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
        Ok(meta)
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
            .map(|f| f.meta.clone())
            .filter(|m| worktree_id.is_empty() || m.worktree_id == worktree_id)
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        out
    }

    pub fn resolve_target(&self, id_or_port: &str) -> Option<String> {
        let guard = self.forwards.read().expect("forwards lock poisoned");
        if let Some(f) = guard.get(id_or_port) {
            return Some(format!("127.0.0.1:{}", f.meta.local_port));
        }
        if let Ok(port) = id_or_port.parse::<u16>() {
            if port > 0 {
                return Some(format!("127.0.0.1:{port}"));
            }
        }
        None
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
        Router::new()
            .route("/preview/{id}", any(handle_preview_root))
            .route("/preview/{id}/{*rest}", any(handle_preview_sub))
            .route("/proxy/{id}", any(handle_preview_root))
            .route("/proxy/{id}/{*rest}", any(handle_preview_sub))
            .with_state(self)
    }

    async fn forward_http(
        &self,
        id: &str,
        subpath: &str,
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
        let url = format!("http://{target}/{subpath}");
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
                builder.body(Body::from(bytes)).unwrap()
            }
            Err(e) => Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::from(format!("upstream unavailable: {e}")))
                .unwrap(),
        }
    }
}

async fn handle_preview_root(
    State(mgr): State<Arc<PortForwardManager>>,
    AxumPath(id): AxumPath<String>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    mgr.forward_http(&id, "", method, headers, body).await
}

async fn handle_preview_sub(
    State(mgr): State<Arc<PortForwardManager>>,
    AxumPath((id, rest)): AxumPath<(String, String)>,
    method: Method,
    headers: HeaderMap,
    body: Body,
) -> Response {
    mgr.forward_http(&id, &rest, method, headers, body).await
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
/// On Linux parses `/proc/net/tcp` and `/proc/net/tcp6`; falls back cleanly elsewhere.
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

    #[cfg(not(target_os = "linux"))]
    let _ = excluded;

    found.into_values().collect()
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}
