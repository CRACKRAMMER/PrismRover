//! Seamless live upgrade waiter (`--desktop-upgrade-from <instanceId>`),
//! matching Go `daemon/upgrade.go` so Go `proverd` -> Rust `proverd` handoff
//! preserves running PTYs, in-progress turns, SQLite DB, and API profiles.

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{File, OpenOptions};
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub desktop_build: String,
    #[serde(default)]
    pub desktop_managed: bool,
    pub instance_id: String,
    pub node_id: String,
    pub node_name: String,
    pub pid: u32,
    pub listen_addr: String,
    pub local_http_url: String,
    pub local_ws_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub dtls_fingerprint: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub advertised_endpoints: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub coord_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub coord_device_id: String,
    #[serde(default)]
    pub direct_only: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub auth_token: String,
    #[serde(default)]
    pub auth_disabled: bool,
    pub started_at: String,
}

pub fn read_runtime_info(data_dir: &Path) -> std::io::Result<RuntimeInfo> {
    let raw = std::fs::read_to_string(data_dir.join("daemon.json"))?;
    serde_json::from_str(&raw).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

pub fn newer_desktop_build(candidate: &str, current: &str) -> bool {
    let Ok(next) = candidate.parse::<u64>() else {
        return false;
    };
    if next == 0 {
        return false;
    }
    if current.is_empty() {
        return true;
    }
    current.parse::<u64>().map(|prev| next > prev).unwrap_or(false)
}

/// Waits for an older desktop-managed `proverd` instance to become idle, asks it
/// to quit cleanly, and waits until `daemon.json` and `engine.lock` are released.
/// Returns `Ok(true)` if ready to take over, `Ok(false)` if no-op (e.g. same build).
pub async fn wait_for_upgrade(
    data_dir: &Path,
    node_id: &str,
    desktop_managed: bool,
    desktop_build: &str,
    old_instance: &str,
) -> Result<bool, String> {
    if !desktop_managed || old_instance.is_empty() || desktop_build.is_empty() {
        return Ok(false);
    }
    let old = read_runtime_info(data_dir).map_err(|e| format!("read daemon.json: {e}"))?;
    if !old.desktop_managed
        || old.instance_id != old_instance
        || old.node_id != node_id
        || !newer_desktop_build(desktop_build, &old.desktop_build)
    {
        return Ok(false);
    }
    let addr: SocketAddr = old
        .listen_addr
        .parse()
        .map_err(|_| "expected authenticated local desktop".to_string())?;
    if !addr.ip().is_loopback()
        || old.local_ws_url != format!("ws://{}/ws", old.listen_addr)
        || old.auth_disabled
        || old.auth_token.is_empty()
        || !old.direct_only
    {
        return Err("expected authenticated local desktop".into());
    }

    let lock_path = data_dir.join("upgrade.lock");
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("open upgrade.lock: {e}"))?;
    if lock_file.try_lock().is_err() {
        return Ok(false);
    }

    let mut quiet = 0u32;
    loop {
        let current = match read_runtime_info(data_dir) {
            Ok(rt) => rt,
            Err(_) => return Ok(false),
        };
        if current.instance_id != old_instance || current.pid != old.pid {
            return Ok(false);
        }
        match check_upgrade_once(&old, quiet >= 2).await {
            Ok((idle, accepted)) => {
                if accepted {
                    for _ in 0..100 {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        match read_runtime_info(data_dir) {
                            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                                return wait_for_engine_lock_release(data_dir).await;
                            }
                            Ok(rt) if rt.instance_id == old_instance => continue,
                            _ => return Ok(false),
                        }
                    }
                    quiet = 0;
                } else if idle {
                    quiet += 1;
                } else {
                    quiet = 0;
                }
            }
            Err(CheckError::InstanceChanged) => return Ok(false),
            Err(CheckError::Transient) => quiet = 0,
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

enum CheckError {
    InstanceChanged,
    Transient,
}

async fn check_upgrade_once(old: &RuntimeInfo, request_quit: bool) -> Result<(bool, bool), CheckError> {
    let url = format!("{}?token={}", old.local_ws_url, old.auth_token);
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(&url),
    )
    .await
    .map_err(|_| CheckError::Transient)?
    .map_err(|_| CheckError::Transient)?;

    let status = rpc_call(&mut ws, 1, "engine.status", json!({})).await?;
    let managed = status.get("managed").and_then(Value::as_bool).unwrap_or(false);
    let inst = status.get("instance").and_then(Value::as_str).unwrap_or("");
    let bld = status.get("build").and_then(Value::as_str).unwrap_or("");
    if !managed || inst != old.instance_id || bld != old.desktop_build {
        return Err(CheckError::InstanceChanged);
    }
    let busy = status.get("busy").and_then(Value::as_bool).unwrap_or(true);
    let remote = status.get("remote").and_then(Value::as_bool).unwrap_or(false);
    if busy || remote {
        return Ok((false, false));
    }

    let threads_res = rpc_call(&mut ws, 2, "thread.list", json!({})).await?;
    if let Some(threads) = threads_res.get("threads").and_then(Value::as_array) {
        let mut pty_exited: Option<std::collections::HashMap<String, bool>> = None;
        for th in threads {
            let st = th.get("status").and_then(Value::as_str).unwrap_or("");
            if st == "working" || st == "blocked" {
                return Ok((false, false));
            }
            let vm = th.get("viewMode").and_then(Value::as_str).unwrap_or("");
            let sid = th.get("ptySessionId").and_then(Value::as_str).unwrap_or("");
            if vm == "raw_cli" && !sid.is_empty() {
                if pty_exited.is_none() {
                    let ptys = rpc_call(&mut ws, 3, "pty.list", json!({})).await?;
                    let mut map = std::collections::HashMap::new();
                    if let Some(arr) = ptys.get("sessions").and_then(Value::as_array) {
                        for s in arr {
                            if let Some(id) = s.get("id").and_then(Value::as_str) {
                                let exited = s.get("status").and_then(Value::as_str) == Some("exited");
                                map.insert(id.to_string(), exited);
                            }
                        }
                    }
                    pty_exited = Some(map);
                }
                if !pty_exited.as_ref().and_then(|m| m.get(sid)).copied().unwrap_or(false) {
                    return Ok((false, false));
                }
            }
        }
    }

    if !request_quit {
        return Ok((true, false));
    }

    match rpc_call(
        &mut ws,
        4,
        "engine.quit",
        json!({ "instance": old.instance_id, "force": false, "upgrade": true }),
    )
    .await
    {
        Ok(res) => {
            let accepted = res.get("accepted").and_then(Value::as_bool).unwrap_or(false);
            Ok((true, accepted))
        }
        Err(_) => Ok((false, false)),
    }
}

async fn rpc_call(
    ws: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    id: u64,
    method: &str,
    params: Value,
) -> Result<Value, CheckError> {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    })
    .to_string();
    ws.send(Message::Text(req.into()))
        .await
        .map_err(|_| CheckError::Transient)?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < deadline {
        let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
            .await
            .map_err(|_| CheckError::Transient)?;
        let Some(Ok(Message::Text(txt))) = msg else {
            return Err(CheckError::Transient);
        };
        let Ok(val) = serde_json::from_str::<Value>(&txt) else {
            continue;
        };
        if val.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if val.get("error").is_some() {
            return Err(CheckError::Transient);
        }
        return Ok(val.get("result").cloned().unwrap_or(Value::Null));
    }
    Err(CheckError::Transient)
}

async fn wait_for_engine_lock_release(data_dir: &Path) -> Result<bool, String> {
    let lock_path = data_dir.join("engine.lock");
    for _ in 0..100 {
        if let Ok(f) = File::options().read(true).write(true).open(&lock_path) {
            if f.try_lock().is_ok() {
                return Ok(true);
            }
        } else {
            return Ok(true);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("desktop did not release data directory".into())
}
