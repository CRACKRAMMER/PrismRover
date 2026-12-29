//! Drafts have narrower access than the paired event stream. Only direct,
//! authenticated requests return bodies. Nothing here goes onto the event bus.
use rover_net::{RpcContext, RpcServer};
use rover_protocol::RpcError;
use rover_store::continuity::{Fetch, Share, Write};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::sync::Arc;

fn read<T: DeserializeOwned>(raw: Value) -> Result<T, RpcError> {
    serde_json::from_value(raw).map_err(|_| RpcError::invalid_params("invalid continuation"))
}
fn actor(ctx: &RpcContext) -> Result<Option<&str>, RpcError> {
    let id = ctx.conn.paired_id();
    if ctx.conn.local && id.is_empty() {
        return Ok(None);
    }
    if !id.is_empty() && ctx.conn.can_control() {
        return Ok(Some(id));
    }
    Err(denied())
}
fn denied() -> RpcError {
    RpcError::permission_denied("continuation unavailable, check access and refresh")
}
fn invalidate(ctx: &RpcContext, thread: &str, changed: Option<String>) {
    let mut peers = ctx
        .server
        .store
        .continuity_status(thread, None)
        .ok()
        .and_then(|s| s.devices)
        .unwrap_or_default();
    peers.extend(changed);
    ctx.server.notify_continuity(&peers);
}

pub fn register(server: &Arc<RpcServer>) {
    server.register_method("continuity.status", move |ctx, raw| async move {
        let thread = raw["threadId"].as_str().ok_or_else(denied)?;
        let view = ctx
            .server
            .store
            .continuity_status(thread, actor(&ctx)?)
            .map_err(|_| denied())?;
        Ok(json!(view))
    });
    server.register_method("continuity.share", move |ctx, raw| async move {
        if actor(&ctx)?.is_some() {
            return Err(denied());
        }
        let cmd: Share = read(raw)?;
        ctx.server
            .store
            .continuity_share(&cmd)
            .map_err(|_| denied())?;
        invalidate(&ctx, &cmd.access.thread_id, Some(cmd.device_id));
        Ok(json!({"ok":true}))
    });
    server.register_method("continuity.fetch", move |ctx, raw| async move {
        let cmd: Fetch = read(raw)?;
        let data = ctx
            .server
            .store
            .continuity_fetch(actor(&ctx)?, &cmd)
            .map_err(|_| denied())?;
        Ok(json!(data))
    });
    server.register_method("continuity.publish", move |ctx, raw| async move {
        let cmd: Write = read(raw)?;
        let receipt = ctx
            .server
            .store
            .continuity_write(actor(&ctx)?, &cmd)
            .map_err(|e| match e {
                rover_store::StoreError::Invalid(s) if s == "too many draft branches" => {
                    RpcError::invalid_params("withdraw an older version to free space")
                }
                _ => denied(),
            })?;
        if !receipt.replayed {
            invalidate(&ctx, &cmd.access.thread_id, None)
        }
        Ok(json!(receipt))
    });
    server.register_method("continuity.dismiss", move |ctx, raw| async move {
        let cmd: Fetch = read(raw)?;
        ctx.server
            .store
            .continuity_dismiss(actor(&ctx)?, &cmd)
            .map_err(|_| denied())?;
        invalidate(&ctx, &cmd.access.thread_id, None);
        Ok(json!({"ok":true}))
    });
}
