//! Local-only VPS administration over a `0600` Unix Domain Socket (`/run/prism-rover/prover-coord.sock`).
//! Zero standalone public HTML admin UI is ever exposed.

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(unix)]
use {
    crate::server::CoordServer,
    rustix::process::geteuid,
    serde_json::json,
    std::{
        fs,
        io::{Error, ErrorKind, Result as IoResult},
        os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
        path::Path,
        sync::Arc,
        time::Duration,
    },
    tokio::{
        io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
        net::{UnixListener, UnixStream},
        time::timeout,
    },
};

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
const DEADLINE: Duration = Duration::from_secs(5);
#[cfg(unix)]
const REQUEST_LIMIT: usize = 16 * 1024;
#[cfg(unix)]
const RESPONSE_LIMIT: usize = 1024 * 1024;

#[cfg(unix)]
async fn read_frame(input: impl AsyncRead + Unpin, limit: usize) -> IoResult<Vec<u8>> {
    let mut line = Vec::new();
    BufReader::new(input.take((limit + 1) as u64))
        .read_until(b'\n', &mut line)
        .await?;
    if line.len() > limit || line.pop() != Some(b'\n') || line.is_empty() {
        return Err(Error::new(ErrorKind::InvalidData, "invalid admin frame"));
    }
    Ok(line)
}

#[cfg(unix)]
async fn bind_admin(path: &Path) -> IoResult<UnixListener> {
    let denied = || Error::new(ErrorKind::PermissionDenied, "unsafe admin socket path");
    let uid = geteuid().as_raw();
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    // Only configure newly created directories. The supplied directory may
    // already be shared with other services (for example /run).
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(parent)?;
    let meta = fs::symlink_metadata(parent)?;
    if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o022 != 0 {
        return Err(denied());
    }
    let dir = fs::File::open(parent)?;
    dir.try_lock()
        .map_err(|_| Error::new(ErrorKind::AddrInUse, "admin socket directory busy"))?;
    match fs::symlink_metadata(path) {
        Ok(old) => {
            if !old.file_type().is_socket() || old.uid() != uid || old.nlink() != 1 {
                return Err(denied());
            }
            // Never unlink a live endpoint, even if it is slow to accept.
            match timeout(Duration::from_millis(250), UnixStream::connect(path)).await {
                Ok(Err(e)) if e.kind() == ErrorKind::ConnectionRefused => {}
                _ => {
                    return Err(Error::new(
                        ErrorKind::AddrInUse,
                        "admin socket already active",
                    ))
                }
            }
            let now = fs::symlink_metadata(path)?;
            if (old.dev(), old.ino()) != (now.dev(), now.ino()) {
                return Err(denied());
            }
            fs::remove_file(path)?;
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let listener = UnixListener::bind(path)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

#[cfg(unix)]
pub async fn start_unix_admin(
    socket_path: &str,
    server: Arc<CoordServer>,
) -> std::io::Result<tokio::task::JoinHandle<()>> {
    let listener = bind_admin(Path::new(socket_path)).await?;
    let sessions = Arc::new(tokio::sync::Semaphore::new(16));
    Ok(tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let Ok(peer) = stream.peer_cred() else {
                continue;
            };
            if peer.uid() != geteuid().as_raw() && peer.uid() != 0 {
                continue;
            }
            let Ok(slot) = sessions.clone().try_acquire_owned() else {
                continue;
            };
            let srv = server.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let _ = timeout(DEADLINE, async {
                    let Ok(line) = read_frame(&mut stream, REQUEST_LIMIT).await else {
                        return;
                    };
                    let resp = match serde_json::from_slice::<AdminCommand>(&line) {
                        Ok(cmd) => dispatch_admin(&srv, cmd).await,
                        Err(_) => AdminResponse {
                            ok: false,
                            error: "invalid command json".into(),
                            data: None,
                        },
                    };
                    if let Ok(mut raw) = serde_json::to_vec(&resp) {
                        if raw.len() >= RESPONSE_LIMIT {
                            return;
                        }
                        raw.push(b'\n');
                        let _ = stream.write_all(&raw).await;
                    }
                })
                .await;
            });
        }
    }))
}

#[cfg(unix)]
pub async fn send_unix_admin_command(
    socket_path: &str,
    cmd: &AdminCommand,
) -> std::io::Result<AdminResponse> {
    timeout(DEADLINE, async {
        let meta = fs::symlink_metadata(socket_path)?;
        let uid = geteuid().as_raw();
        if !meta.file_type().is_socket()
            || (uid != 0 && meta.uid() != uid)
            || meta.mode() & 0o077 != 0
        {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "unsafe admin socket",
            ));
        }
        let mut stream = UnixStream::connect(socket_path).await?;
        if stream.peer_cred()?.uid() != meta.uid() {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                "unexpected admin owner",
            ));
        }
        let mut raw = serde_json::to_vec(cmd).map_err(Error::other)?;
        if raw.len() >= REQUEST_LIMIT {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                "admin request too large",
            ));
        }
        raw.push(b'\n');
        stream.write_all(&raw).await?;
        let response = read_frame(stream, RESPONSE_LIMIT).await?;
        serde_json::from_slice(&response).map_err(Error::other)
    })
    .await?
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

#[cfg(unix)]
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

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CoordServerConfig, CoordStore};
    use std::os::unix::fs::{symlink, PermissionsExt};
    #[tokio::test]
    async fn request_boundary_requires_complete_bounded_frames() {
        assert_eq!(read_frame(&b"abc\n"[..], 4).await.unwrap(), b"abc");
        for raw in ["", "\n", "abc", "abcd\n", "abcde"] {
            assert!(read_frame(raw.as_bytes(), 4).await.is_err());
        }
    }
    fn server() -> Arc<CoordServer> {
        CoordServer::new(
            CoordServerConfig::default(),
            CoordStore::open(":memory:").unwrap(),
            None,
        )
    }
    #[tokio::test]
    async fn never_replaces_an_existing_file_or_symlink() {
        let root = tempfile::tempdir().unwrap();
        let marker = root.path().join("keep");
        fs::write(&marker, "not a socket").unwrap();
        let link = root.path().join("symlink");
        symlink(&marker, &link).unwrap();
        for p in [&link, &marker] {
            assert!(start_unix_admin(p.to_str().unwrap(), server())
                .await
                .is_err());
            assert_eq!(fs::read(p).unwrap(), b"not a socket");
        }
    }
    #[tokio::test]
    async fn preserves_existing_parent_and_rejects_another_listener() {
        let root = tempfile::tempdir().unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o751)).unwrap();
        let path = root.path().join("admin.sock");
        let socket = path.to_str().unwrap();
        let task = start_unix_admin(socket, server()).await.unwrap();
        assert_eq!(
            fs::metadata(root.path()).unwrap().permissions().mode() & 0o777,
            0o751
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(start_unix_admin(socket, server()).await.is_err());
        task.abort();
        let _ = task.await;
        // Unix leaves a filesystem entry after a crash. A restart must recover.
        let next = start_unix_admin(socket, server()).await.unwrap();
        next.abort();
    }
    #[tokio::test]
    async fn rejects_an_insecure_parent() {
        let root = tempfile::tempdir().unwrap();
        fs::set_permissions(root.path(), fs::Permissions::from_mode(0o777)).unwrap();
        assert!(
            start_unix_admin(root.path().join("sock").to_str().unwrap(), server())
                .await
                .is_err()
        );
        assert_eq!(
            fs::metadata(root.path()).unwrap().permissions().mode() & 0o777,
            0o777
        );
    }
}
