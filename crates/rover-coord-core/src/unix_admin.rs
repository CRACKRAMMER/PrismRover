//! Local-only VPS administration over a `0600` Unix Domain Socket (`/run/prover-coord.sock`).
//! Zero standalone public HTML admin UI is ever exposed.

use crate::server::CoordServer;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminCommand {
    pub action: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_sub: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub role: String,
    #[serde(default)]
    pub ttl_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminResponse {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub error: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[cfg(unix)]
pub async fn start_unix_admin(
    socket_path: &str,
    server: Arc<CoordServer>,
) -> std::io::Result<tokio::task::JoinHandle<()>> {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    let path = Path::new(socket_path);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
    }
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));

    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let srv = server.clone();
            tokio::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                if let Ok(Some(line)) = lines.next_line().await {
                    let resp = match serde_json::from_str::<AdminCommand>(&line) {
                        Ok(cmd) => dispatch_admin(&srv, cmd).await,
                        Err(_) => AdminResponse {
                            ok: false,
                            error: "invalid command json".into(),
                            data: None,
                        },
                    };
                    if let Ok(mut raw) = serde_json::to_vec(&resp) {
                        raw.push(b'\n');
                        let _ = writer.write_all(&raw).await;
                    }
                }
            });
        }
    });
    Ok(handle)
}

#[cfg(unix)]
pub async fn send_unix_admin_command(
    socket_path: &str,
    cmd: &AdminCommand,
) -> std::io::Result<AdminResponse> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    let mut stream = UnixStream::connect(socket_path).await?;
    let mut raw = serde_json::to_vec(cmd).map_err(std::io::Error::other)?;
    raw.push(b'\n');
    stream.write_all(&raw).await?;

    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader.read_line(&mut line).await?;
    if line.trim().is_empty() {
        return Err(std::io::Error::other(
            "empty response from prover-coord unix socket",
        ));
    }
    serde_json::from_str(line.trim()).map_err(std::io::Error::other)
}

#[cfg(not(unix))]
pub async fn send_unix_admin_command(
    _socket_path: &str,
    _cmd: &AdminCommand,
) -> std::io::Result<AdminResponse> {
    Err(std::io::Error::other(
        "unix domain sockets are only supported on Unix hosts",
    ))
}

async fn dispatch_admin(srv: &CoordServer, cmd: AdminCommand) -> AdminResponse {
    match cmd.action.trim() {
        "status" => AdminResponse {
            ok: true,
            error: String::new(),
            data: serde_json::to_value(srv.status()).ok(),
        },
        "device.list" => match srv.store.list_devices(cmd.owner_sub.trim()) {
            Ok(devs) => AdminResponse {
                ok: true,
                error: String::new(),
                data: serde_json::to_value(srv.decorate_online(devs)).ok(),
            },
            Err(e) => AdminResponse {
                ok: false,
                error: e.to_string(),
                data: None,
            },
        },
        "device.revoke" => {
            let id = cmd.device_id.trim();
            if id.is_empty() {
                return AdminResponse {
                    ok: false,
                    error: "deviceId is required".into(),
                    data: None,
                };
            }
            match srv.revoke_and_disconnect(id, "") {
                Ok(true) => AdminResponse {
                    ok: true,
                    error: String::new(),
                    data: Some(json!({ "revoked": true, "deviceId": id })),
                },
                Ok(false) => AdminResponse {
                    ok: false,
                    error: "device not found".into(),
                    data: None,
                },
                Err(e) => AdminResponse {
                    ok: false,
                    error: e.to_string(),
                    data: None,
                },
            }
        }
        "token.create" => {
            let owner = cmd.owner_sub.trim();
            if owner.is_empty() {
                return AdminResponse {
                    ok: false,
                    error: "ownerSub is required".into(),
                    data: None,
                };
            }
            match srv
                .store
                .create_pairing_token(owner, &cmd.role, cmd.ttl_seconds)
            {
                Ok(tok) => AdminResponse {
                    ok: true,
                    error: String::new(),
                    data: serde_json::to_value(tok).ok(),
                },
                Err(e) => AdminResponse {
                    ok: false,
                    error: e.to_string(),
                    data: None,
                },
            }
        }
        "reload" => match srv.reload_config() {
            Ok(summary) => AdminResponse {
                ok: true,
                error: String::new(),
                data: Some(summary),
            },
            Err(e) => AdminResponse {
                ok: false,
                error: e,
                data: None,
            },
        },
        other => AdminResponse {
            ok: false,
            error: format!("unknown action \"{other}\""),
            data: None,
        },
    }
}
