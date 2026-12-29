//! Port registration is a local owner action. A paired device can discover
//! only services which have been individually shared, never SSH tunnels.
use crate::rpc::DaemonHandles;
use rover_net::RpcServer;
use rover_protocol::{RpcError, EVENT_PORTS_CHANGED};
use serde_json::{json, Value};
use std::sync::Arc;

fn reserved_ports(server: &RpcServer) -> Vec<i32> {
    let opts = server.options_snapshot();
    let mut ports: Vec<i32> = opts
        .advertised_endpoints
        .iter()
        .filter_map(|url| {
            url::Url::parse(url)
                .ok()?
                .port_or_known_default()
                .map(i32::from)
        })
        .collect();
    if let Ok(listen) = opts.listen_addr.parse::<std::net::SocketAddr>() {
        ports.push(listen.port().into())
    }
    ports
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterPort {
    #[serde(default)]
    target_id: String,
    #[serde(default)]
    worktree_id: String,
    #[serde(default)]
    remote_host: String,
    remote_port: u16,
    #[serde(default)]
    local_port: u16,
    #[serde(default)]
    label: String,
    #[serde(default)]
    share_with_devices: bool,
}

/// An agent can add a private loopback preview, never a proxy, SSH tunnel
/// or a device grant. Reject unsupported fields rather than widening scope.
pub(crate) async fn preview(
    h: &DaemonHandles, server: &RpcServer, workspace: &str, args: &Value
) -> Result<String,String> {
    let port = args["port"].as_u64().and_then(|v|u16::try_from(v).ok())
        .filter(|p|*p!=0 && !reserved_ports(server).contains(&i32::from(*p)))
        .ok_or("invalid or reserved port")?;
    let label = args["label"].as_str().unwrap_or("Preview");
    if label.len() > 160 || label.chars().any(char::is_control)
        || args.as_object().is_none_or(|map|map.keys().any(|k| !matches!(k.as_str(),"port"|"label"))) {
        return Err("invalid preview options".into());
    }
    let pf = h.ports.create_local_forward(workspace,"127.0.0.1",port,0,label.trim(),false).await?;
    server.bus.publish_ephemeral(EVENT_PORTS_CHANGED,&json!({}));
    Ok(json!({"forward":pf}).to_string())
}

pub fn register(server: &Arc<RpcServer>, h: &Arc<DaemonHandles>) {
    {
        let h = h.clone();
        server.register_method("port.forward", move |ctx, raw| {
            let h = h.clone();
            async move {
                let req: RegisterPort = serde_json::from_value(raw)
                    .map_err(|_| RpcError::invalid_params("invalid port registration"))?;
                if req.remote_port == 0
                    || req.label.len() > 160
                    || req.label.chars().any(char::is_control)
                    || req.remote_host.len() > 253
                    || req.remote_host.chars().any(char::is_control)
                    || (!req.worktree_id.is_empty()
                        && h.git.get_worktree(&req.worktree_id).is_err())
                {
                    return Err(RpcError::invalid_params("invalid port or workspace"));
                }
                let local = req.target_id.is_empty()
                    || req.target_id == "local"
                    || req.target_id == ctx.server.options_snapshot().node_id;
                if req.share_with_devices
                    && (!local || req.local_port != 0 || req.worktree_id.is_empty())
                {
                    return Err(RpcError::invalid_params(
                        "select a direct service in this workspace",
                    ));
                }
                let mut pf = if local {
                    if reserved_ports(&ctx.server).contains(&i32::from(req.remote_port)) {
                        return Err(RpcError::invalid_params("reserved port"));
                    }
                    h.ports
                        .create_local_forward(
                            &req.worktree_id,
                            &req.remote_host,
                            req.remote_port,
                            req.local_port,
                            req.label.trim(),
                            false,
                        )
                        .await
                        .map_err(RpcError::invalid_params)?
                } else {
                    h.ssh
                        .forward_remote_port(
                            &req.target_id,
                            &req.worktree_id,
                            &req.remote_host,
                            req.remote_port,
                            req.local_port,
                            req.label.trim(),
                        )
                        .await
                        .map_err(|_| RpcError::internal("could not establish SSH tunnel"))?
                };
                if req.share_with_devices {
                    pf = h.ports.share_with_devices(&pf.id).map_err(|e| {
                        h.ports.remove(&pf.id);
                        RpcError::invalid_params(e)
                    })?;
                }
                ctx.server
                    .bus
                    .publish_ephemeral(EVENT_PORTS_CHANGED, &json!({}));
                Ok(json!({"forward":pf}))
            }
        });
    }
    {
        let ports = h.ports.clone();
        server.register_method("port.list", move |ctx, raw| {
            let ports = ports.clone();
            async move {
                let wid = raw
                    .get("worktreeId")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mut rows = ports.list(wid);
                let target = raw.get("targetId").and_then(Value::as_str);
                rows.retain(|p| {
                    (ctx.conn.local || ports.resolve_paired(&p.id).is_some())
                        && target.is_none_or(|t| t == p.target_id)
                });
                Ok(json!({"forwards":rows}))
            }
        });
    }
    {
        let ports = h.ports.clone();
        server.register_method("port.remove", move |ctx, raw| {
            let ports = ports.clone();
            async move {
                let removed = ports.remove(forward_id(&raw)?);
                if removed {
                    ctx.server
                        .bus
                        .publish_ephemeral(EVENT_PORTS_CHANGED, &json!({}));
                }
                Ok(json!({"removed":removed}))
            }
        });
    }
    {
        let ports = h.ports.clone();
        server.register_method("port.unforward", move |ctx, raw| {
            let ports = ports.clone();
            async move {
                let closed = ports.remove(forward_id(&raw)?);
                if closed {
                    ctx.server
                        .bus
                        .publish_ephemeral(EVENT_PORTS_CHANGED, &json!({}));
                }
                Ok(json!({"closed":closed}))
            }
        });
    }
    let permits = Arc::new(tokio::sync::Semaphore::new(1));
    server.register_method("port.discover", move |ctx, _| {
        let permits = permits.clone();
        async move {
            let permit = permits
                .try_acquire_owned()
                .map_err(|_| RpcError::internal("discovery already in progress"))?;
            let excluded = reserved_ports(&ctx.server);
            let mut ports = tokio::task::spawn_blocking(move || {
                let _permit = permit;
                rover_ssh::discover_listening_ports(&excluded)
            })
            .await
            .map_err(|_| RpcError::internal("port discovery failed"))?;
            ports.retain(|row| {
                row.host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
            });
            ports.truncate(256);
            Ok(json!({"ports":ports}))
        }
    });
}

fn forward_id(raw: &Value) -> Result<&str, RpcError> {
    raw.get("forwardId")
        .or_else(|| raw.get("id"))
        .and_then(Value::as_str)
        .filter(|id| id.starts_with("pf_"))
        .ok_or_else(|| RpcError::invalid_params("missing preview id"))
}
