//! Credential-bearing local callbacks never follow a redirect or a non-loopback runtime file.
use crate::McpHostBridge;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    future::Future,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    pin::Pin,
    time::Duration,
};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Message},
    Connector,
};

pub struct DaemonEndpoint {
    pub ws_url: String,
    token: String,
    pin: Option<String>,
}

pub fn resolve_daemon(data_dir: &str) -> Result<DaemonEndpoint, String> {
    let base = if data_dir.is_empty() {
        rover_git::default_data_dir("prism-rover")?
    } else {
        PathBuf::from(data_dir)
    };
    let path = base.join("daemon.json");
    let raw = rover_crypto::atomic::read_runtime(&path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "proverd not running"
        } else {
            "unreadable or unsafe runtime metadata"
        }
    })?;
    parse_endpoint(&serde_json::from_str(&raw).map_err(|_| "invalid runtime metadata")?)
}

fn parse_endpoint(info: &Value) -> Result<DaemonEndpoint, String> {
    let raw = info["localWsUrl"]
        .as_str()
        .ok_or("missing local daemon URL")?;
    let (scheme, host) = raw.split_once("://").ok_or("invalid local daemon URL")?;
    let mut addr: SocketAddr = host
        .strip_suffix("/ws")
        .and_then(|s| s.parse().ok())
        .ok_or("expected numeric local daemon address")?;
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() {
            IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
        } else {
            IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)
        });
    }
    if addr.port() == 0 || !addr.ip().is_loopback() {
        return Err("CLI callbacks require loopback".into());
    }
    let pin = match scheme {
        "ws" => None,
        "wss" => {
            let fp = info["dtlsFingerprint"]
                .as_str()
                .ok_or("no certificate pin")?;
            rover_crypto::build_pinned_tls_config(fp)?;
            Some(fp.to_owned())
        }
        _ => return Err("unsupported daemon transport".into()),
    };
    let token = info["authToken"].as_str().unwrap_or_default().to_owned();
    if token.is_empty() && info["authDisabled"] != true {
        return Err("daemon credential unavailable".into());
    }
    Ok(DaemonEndpoint {
        ws_url: format!("{scheme}://{addr}/ws"),
        token,
        pin,
    })
}

pub async fn daemon_rpc(ep: &DaemonEndpoint, method: &str, params: Value) -> Result<Value, String> {
    daemon_rpc_timeout(ep, method, params, Duration::from_secs(30)).await
}

pub async fn daemon_rpc_timeout(
    ep: &DaemonEndpoint,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let mut req = ep
        .ws_url
        .as_str()
        .into_client_request()
        .map_err(|_| "invalid loopback address")?;
    if !ep.token.is_empty() {
        let mut value = tokio_tungstenite::tungstenite::http::HeaderValue::from_str(&format!(
            "Bearer {}",
            ep.token
        ))
        .map_err(|_| "invalid daemon credential")?;
        value.set_sensitive(true);
        req.headers_mut().insert("authorization", value);
    }
    let connector = ep
        .pin
        .as_deref()
        .map(rover_crypto::build_pinned_tls_config)
        .transpose()?
        .map(Connector::Rustls);
    tokio::time::timeout(timeout, async move {
        let (mut ws, _) = tokio::time::timeout(
            Duration::from_secs(5),
            tokio_tungstenite::connect_async_tls_with_config(req, None, true, connector),
        )
        .await
        .map_err(|_| "host connection timeout")?
        .map_err(|_| "local host connection or certificate validation failed")?;
        let payload = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}).to_string();
        ws.send(Message::Text(payload.into()))
            .await
            .map_err(|_| "send failed")?;
        while let Some(Ok(msg)) = ws.next().await {
            if let Message::Text(txt) = msg {
                let Ok(v) = serde_json::from_str::<Value>(&txt) else {
                    continue;
                };
                if v["id"] != 1 {
                    continue;
                }
                if let Some(err) = v.get("error") {
                    return Err(err["message"]
                        .as_str()
                        .unwrap_or("request denied")
                        .to_string());
                }
                return v
                    .get("result")
                    .cloned()
                    .ok_or_else(|| "missing reply".to_string());
            }
        }
        Err("daemon disconnected".into())
    })
    .await
    .map_err(|_| "host reply timed out")?
}

/// Only the daemon can resolve this attempt into a tool list or execute it.
/// The callback never constructs a native service or accepts a root from the model.
pub async fn extension_rpc(
    ep: &DaemonEndpoint,
    call: Option<(&str, Value)>,
) -> Result<Value, String> {
    let attempt = std::env::var("PRISM_ROVER_TURN")
        .ok()
        .filter(|s| !s.is_empty())
        .ok_or("missing agent attempt")?;
    let mut fields = json!({
        "threadId":std::env::var("PRISM_ROVER_THREAD_ID").map_err(|_|"missing thread")?,
        "worktreeId":std::env::var("PRISM_ROVER_WORKTREE_ID").map_err(|_|"missing workspace")?,
        "attempt":attempt,
    });
    let (method, timeout) = if let Some((name, args)) = call {
        fields["tool"] = json!(name);
        fields["args"] = args;
        (rover_protocol::METHOD_EXTENSION_AGENT, 680)
    } else {
        (rover_protocol::METHOD_EXTENSION_TOOLS, 6)
    };
    daemon_rpc_timeout(ep, method, fields, Duration::from_secs(timeout)).await
}

pub struct RoleBridge;
impl McpHostBridge for RoleBridge {
    fn built_in_tools(&self) -> Vec<Value> {
        vec![]
    }
    fn extra_tools<'a>(&'a self) -> Pin<Box<dyn Future<Output = Vec<Value>> + Send + 'a>> {
        Box::pin(async {
            let Ok(ep) = resolve_daemon("") else {
                return vec![];
            };
            extension_rpc(&ep, None)
                .await
                .ok()
                .and_then(|t| t.as_array().cloned())
                .unwrap_or_default()
        })
    }
    fn call_tool<'a>(
        &'a self,
        name: &'a str,
        args: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
        Box::pin(async move { extension_rpc(&resolve_daemon("")?, Some((name, args))).await })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_numeric_loopback_and_pinned_tls_can_receive_credentials() {
        let endpoint = |url: &str| parse_endpoint(&json!({"localWsUrl":url,"authToken":"fixture"}));
        for url in [
            "ws://example.invalid:80/ws",
            "ws://127.0.0.1:12/ws?other=1",
            "ws://user@127.0.0.1:12/ws",
            "wss://127.0.0.1:12/ws",
            "ws://10.0.0.1:29/ws",
            "ws://localhost:1234/ws",
        ] {
            assert!(endpoint(url).is_err());
        }
        assert_eq!(
            endpoint("ws://0.0.0.0:22/ws").unwrap().ws_url,
            "ws://127.0.0.1:22/ws"
        );
        assert_eq!(
            endpoint("ws://[::1]:22/ws").unwrap().ws_url,
            "ws://[::1]:22/ws"
        );
    }
}
