//! No service or project path can be supplied to these local-only requests.
use rover_agent::AgentManager;
use rover_net::RpcServer;
use rover_platform::PlatformError;
use rover_protocol::RpcError;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

// Async RPC dispatch can reorder a quick abort relative to a slow start. Keep
// bounded tombstones per connection. Never cancel another window's operation.
type Key = (String, String);
enum Operation {
    Active(oneshot::Sender<()>),
    Finished(Instant),
}
#[derive(Default)]
struct Calls(Mutex<HashMap<Key, Operation>>);
struct Running<'a>(&'a Calls, Key);
impl Drop for Running<'_> {
    fn drop(&mut self) {
        let mut calls = self.0 .0.lock().expect("extension requests");
        calls.insert(self.1.clone(), Operation::Finished(Instant::now()));
    }
}
impl Calls {
    fn edit<R>(
        &self,
        conn: &str,
        id: &str,
        f: impl FnOnce(&mut HashMap<Key, Operation>, Key) -> Result<R, RpcError>,
    ) -> Result<R, RpcError> {
        if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(RpcError::invalid_params("invalid extension request ID"));
        }
        let mut slots = self.0.lock().expect("extension requests");
        slots.retain(
            |_, op| !matches!(op,Operation::Finished(at) if at.elapsed()>Duration::from_secs(60)),
        );
        let key = (conn.to_owned(), id.to_owned());
        if slots.len() >= 2048 && !slots.contains_key(&key) {
            return Err(RpcError::internal("too many pending extension requests"));
        }
        f(&mut slots, key)
    }
    fn start(
        &self,
        conn: &str,
        id: &str,
    ) -> Result<(Running<'_>, oneshot::Receiver<()>), RpcError> {
        self.edit(conn, id, |slots, key| {
            if slots.contains_key(&key) {
                return Err(RpcError::invalid_params(
                    "extension request cancelled or already handled",
                ));
            }
            let (send, recv) = oneshot::channel();
            slots.insert(key.clone(), Operation::Active(send));
            Ok((Running(self, key), recv))
        })
    }
    fn cancel(&self, conn: &str, id: &str) -> Result<Value, RpcError> {
        self.edit(conn, id, |slots, key| {
            if let Some(Operation::Active(send)) =
                slots.insert(key, Operation::Finished(Instant::now()))
            {
                let _ = send.send(());
            }
            // This is an acknowledgement, never a promise to roll back an effect.
            Ok(serde_json::json!({"acknowledged":true}))
        })
    }
}

fn error(e: PlatformError) -> RpcError {
    match e {
        PlatformError::Invalid(m) => RpcError::invalid_params(m),
        PlatformError::Unauthorized(m) => RpcError::permission_denied(m),
        PlatformError::ToolUnavailable => RpcError::not_found("extension unavailable"),
        PlatformError::Timeout => {
            RpcError::internal("extension timeout: verify the result before retrying")
        }
        _ => RpcError::internal("extension failed: check the document revision and service status"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    worktree_id: String,
    #[serde(default)]
    thread_id: String,
    #[serde(default)]
    tool: String,
    args: Option<Value>,
    request_id: Option<String>,
    #[serde(default)]
    attempt: String,
    #[serde(default)]
    action: String,
}
fn decode(raw: Value) -> Result<Input, RpcError> {
    serde_json::from_value(raw).map_err(|_| RpcError::invalid_params("invalid extension request"))
}
pub fn register(server: &Arc<RpcServer>, agent: &Arc<AgentManager>) {
    {
        let agent = agent.clone();
        server.register_method("extension.access", move |_, raw| {
            let agent = agent.clone();
            async move {
                let p = decode(raw)?;
                agent
                    .extension_access(&p.thread_id, &p.worktree_id, &p.tool, &p.action)
                    .map_err(error)
            }
        });
    }
    {
        let agent = agent.clone();
        server.register_method("extension.tools", move |_, raw| {
            let agent = agent.clone();
            async move {
                let p = decode(raw)?;
                agent
                    .extension_tools(&p.thread_id, &p.worktree_id, &p.attempt)
                    .map(Value::Array)
                    .map_err(error)
            }
        });
    }
    {
        let agent = agent.clone();
        server.register_method("extension.preview", move |_, raw| {
            let agent = agent.clone();
            async move {
                let permission = raw["permissionId"].as_str().unwrap_or_default();
                let thread = raw["threadId"].as_str().unwrap_or_default();
                agent.extension_preview(permission, thread).map_err(error)
            }
        });
    }
    {
        let agent = agent.clone();
        server.register_method("extension.agent", move |_, raw| {
            let agent = agent.clone();
            async move {
                let p = decode(raw)?;
                agent
                    .extension_agent(
                        &p.thread_id,
                        &p.worktree_id,
                        &p.attempt,
                        &p.tool,
                        p.args.unwrap_or_default(),
                    )
                    .await
                    .map_err(error)
            }
        });
    }
    {
        let agent = agent.clone();
        let calls = Arc::new(Calls::default());
        let abort = calls.clone();
        server.register_method("extension.cancel", move |ctx, raw| {
            let calls = abort.clone();
            async move { calls.cancel(&ctx.conn.id, raw["requestId"].as_str().unwrap_or_default()) }
        });
        server.register_method("extension.call", move |ctx, raw| {
            let agent = agent.clone();
            let calls = calls.clone();
            async move {
                let p = decode(raw)?;
                let operation=agent.extension_ui(&p.thread_id,&p.worktree_id,&p.tool,p.args.unwrap_or_default());
                let Some(id)=p.request_id else {return operation.await.map_err(error)};
                let (_guard, stop)=calls.start(&ctx.conn.id,&id)?;
                tokio::select!{
                    biased;
                    _ = stop=> Err(RpcError::internal("extension request cancelled; check the current revision")),
                    result = operation => result.map_err(error),
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn abort_order_and_owner_are_bound() {
        let c = Calls::default();
        let id = "ab".repeat(16);
        assert!(c.cancel("a", "short").is_err());
        c.cancel("a", &id).unwrap();
        assert!(c.start("a", &id).is_err());
        let (_guard, mut wait) = c.start("b", &id).unwrap();
        assert!(c.start("b", &id).is_err());
        c.cancel("a", &id).unwrap();
        assert!(matches!(
            wait.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        c.cancel("b", &id).unwrap();
        wait.await.unwrap();
        drop(_guard);
        assert!(c.start("b", &id).is_err());
    }
}
