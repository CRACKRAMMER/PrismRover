//! Seamless live upgrade waiter (`--desktop-upgrade-from <instanceId>`),
//! matching Go `daemon/upgrade.go` so Go `proverd` -> Rust `proverd` handoff
//! preserves running PTYs, in-progress turns, SQLite DB, and API profiles.

use futures_util::{SinkExt, StreamExt};
use rover_crypto::atomic;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::path::Path;
use std::time::Duration;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    handshake::client::Request,
    http::header::{HeaderValue, AUTHORIZATION},
    Message,
};

#[derive(Clone, Serialize, Deserialize)]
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
    let raw = atomic::read_runtime(&data_dir.join("daemon.json"))?;
    serde_json::from_str(&raw).map_err(|_| std::io::ErrorKind::InvalidData.into())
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
    current
        .parse::<u64>()
        .map(|prev| next > prev)
        .unwrap_or(false)
}

// Validate the descriptor again at the connection boundary. In particular,
// an upgrader must never place its long-lived owner credential in the URI.
fn upgrade_request(old: &RuntimeInfo) -> Result<Request, String> {
    let invalid = || "expected authenticated local desktop".to_owned();
    let addr: SocketAddr = old.listen_addr.parse().map_err(|_| invalid())?;
    if !addr.ip().is_loopback()
        || addr.port() == 0
        || old.local_ws_url != format!("ws://{addr}/ws")
        || old.auth_disabled
        || old.auth_token.trim().is_empty()
        || !old.direct_only
        || !old.desktop_managed
    {
        return Err(invalid());
    }
    let mut req = old
        .local_ws_url
        .as_str()
        .into_client_request()
        .map_err(|_| invalid())?;
    let mut credential =
        HeaderValue::from_str(&format!("Bearer {}", old.auth_token)).map_err(|_| invalid())?;
    credential.set_sensitive(true);
    req.headers_mut().insert(AUTHORIZATION, credential);
    Ok(req)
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
    upgrade_request(&old)?;

    let lock_path = data_dir.join("upgrade.lock");
    let lock_file =
        atomic::open_private_lock(&lock_path).map_err(|e| format!("open upgrade.lock: {e}"))?;
    if lock_file.try_lock().is_err() {
        return Ok(false);
    }

    let mut quiet = 0u32;
    loop {
        let current = match read_runtime_info(data_dir) {
            Ok(rt) => rt,
            Err(_) => return Ok(false),
        };
        if current.instance_id != old_instance
            || current.pid != old.pid
            || current.node_id != old.node_id
            || current.local_ws_url != old.local_ws_url
            || current.auth_token != old.auth_token
            || current.auth_disabled
            || !current.desktop_managed
            || !current.direct_only
            || current.desktop_build != old.desktop_build
        {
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

fn can_check_legacy_waiters(list: &Value) -> bool {
    list.get("threads")
        .and_then(Value::as_array)
        .is_some_and(|threads| {
            threads.iter().all(|thread| {
                matches!(
                    thread.get("status").and_then(Value::as_str),
                    Some("idle" | "error" | "quota_exhausted" | "blocked")
                )
            })
        })
}

async fn check_upgrade_once(
    old: &RuntimeInfo,
    request_quit: bool,
) -> Result<(bool, bool), CheckError> {
    let request = upgrade_request(old).map_err(|_| CheckError::InstanceChanged)?;
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(request),
    )
    .await
    .map_err(|_| CheckError::Transient)?
    .map_err(|_| CheckError::Transient)?;

    let status = rpc_call(&mut ws, 1, "engine.status", json!({})).await?;
    let managed = status
        .get("managed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let inst = status.get("instance").and_then(Value::as_str).unwrap_or("");
    let bld = status.get("build").and_then(Value::as_str).unwrap_or("");
    if !managed || inst != old.instance_id || bld != old.desktop_build {
        return Err(CheckError::InstanceChanged);
    }
    let busy = status.get("busy").and_then(Value::as_bool).unwrap_or(true);
    let remote = status
        .get("remote")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if busy || remote {
        return Ok((false, false));
    }

    // "blocked" can also mean quota/budget exhaustion. Only live waiters
    // would be lost. Pre-counter builds need the two authoritative lists.
    match status.get("pendingDecisions") {
        Some(value) if value.as_u64() != Some(0) => return Ok((false, false)),
        Some(_) => {}
        None => {
            let threads = rpc_call(&mut ws, 2, "thread.list", json!({})).await?;
            if !can_check_legacy_waiters(&threads) {
                return Ok((false, false));
            }
            for (id, method, key) in [
                (3, "permission.list", "permissions"),
                (5, "question.list", "questions"),
            ] {
                let pending = rpc_call(&mut ws, id, method, json!({"status":"pending"})).await?;
                if !pending
                    .get(key)
                    .and_then(Value::as_array)
                    .is_some_and(Vec::is_empty)
                {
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
            let accepted = res
                .get("accepted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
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
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    tokio::time::timeout_at(deadline, ws.send(Message::Text(req.into())))
        .await
        .map_err(|_| CheckError::Transient)?
        .map_err(|_| CheckError::Transient)?;
    while tokio::time::Instant::now() < deadline {
        let msg = tokio::time::timeout_at(deadline, ws.next())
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
        let f = atomic::open_private_lock(&lock_path)
            .map_err(|e| format!("check desktop engine lock: {e}"))?;
        if f.try_lock().is_ok() {
            return Ok(true);
        }
        drop(f);
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("desktop did not release data directory".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn upgrade_handshake_uses_only_an_authorization_header() {
        use tokio_tungstenite::{accept_hdr_async, tungstenite::handshake::server::Request};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let old: RuntimeInfo = serde_json::from_value(json!({
            "desktopBuild": "1", "desktopManaged": true, "instanceId": "old",
            "nodeId": "node", "nodeName": "test", "pid": 10, "startedAt": "now",
            "listenAddr":addr.to_string(), "directOnly":true,
            "localHttpUrl":format!("http://{addr}"), "localWsUrl":format!("ws://{addr}/ws"),
            "authToken": "fake-upgrade"
        }))
        .unwrap();
        let req = upgrade_request(&old).unwrap();
        assert!(req.headers()[AUTHORIZATION].is_sensitive());
        let mut invalid = old.clone();
        invalid.local_ws_url.push_str("?other=1");
        assert!(upgrade_request(&invalid).is_err());
        invalid = old.clone();
        invalid.auth_token.push('\r');
        assert!(upgrade_request(&invalid).is_err());
        invalid = old.clone();
        invalid.listen_addr = "127.0.0.1:0".into();
        invalid.local_ws_url = "ws://127.0.0.1:0/ws".into();
        assert!(upgrade_request(&invalid).is_err());
        let server = async {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = accept_hdr_async(stream, |req: &Request, res| {
                assert_eq!(req.uri().path_and_query().unwrap(), "/ws");
                assert_eq!(req.headers()["authorization"], "Bearer fake-upgrade");
                Ok(res)
            })
            .await
            .unwrap();
            let _ = ws.next().await.unwrap().unwrap();
            ws.send(Message::Text(
                json!({"id":1,"result":{
                    "instance":"old", "build":"1", "managed":true, "busy":true, "remote":false,
                }})
                .to_string()
                .into(),
            ))
            .await
            .unwrap();
        };
        let ((), status) = tokio::time::timeout(Duration::from_secs(8), async {
            tokio::join!(server, check_upgrade_once(&old, true))
        })
        .await
        .unwrap();
        assert!(matches!(status, Ok((false, false))));
    }

    #[test]
    fn legacy_blocked_requires_live_waiter_checks_and_unknown_activity_fails_closed() {
        for response in [
            json!({}),
            json!({"threads":[{}]}),
            json!({"threads":[{"status":"working"}]}),
            json!({"threads":[{"status":"unknown"}]}),
        ] {
            assert!(!can_check_legacy_waiters(&response));
        }
        assert!(can_check_legacy_waiters(
            &json!({"threads":[{"status":"blocked"},{"status":"idle"}]})
        ));
    }
}
