//! Paired readers can fetch a device-scoped copy. Never dispatch an extension,
//! fetch a board, enumerate devices or expose data through the event stream.
use rover_net::RpcServer;
use rover_protocol::RpcError;
use std::sync::Arc;

fn denied() -> RpcError {
    RpcError::permission_denied("Chart preview unavailable. Refresh or request a new snapshot.")
}
pub fn register(server: &Arc<RpcServer>) {
    server.register_method("chart.share", |ctx, raw| async move {
        if !ctx.conn.local || !ctx.conn.paired_id().is_empty() || !ctx.conn.can_control() {
            return Err(denied());
        }
        let cmd = serde_json::from_value(raw).map_err(|_| denied())?;
        let (view, peer) = ctx.server.store.manage_charts(cmd).map_err(|_| denied())?;
        if let Some(id) = peer {
            ctx.server.notify_charts_changed(&id);
        }
        Ok(view)
    });
    server.register_method("chart.snapshots", |ctx, raw| async move {
        let id = ctx.conn.paired_id();
        if id.is_empty() || !ctx.conn.is_active_access() {
            return Err(denied());
        }
        let epoch = ctx.server.auth_epoch();
        let cmd = serde_json::from_value(raw).map_err(|_| denied())?;
        let view = ctx
            .server
            .store
            .chart_snapshots(id, cmd)
            .map_err(|_| denied())?;
        if !ctx.conn.is_active_access() || epoch != ctx.server.auth_epoch() {
            return Err(denied());
        }
        Ok(view)
    });
}
