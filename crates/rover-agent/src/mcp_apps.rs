//! Panel authority is issued only for a successful, host-dispatched tool.
//! A session may attach a reviewed selection, never an implicit prompt prefix.
//! These short-lived bindings intentionally contain no launch specs or secrets.

use crate::mcp_pool::SharedMcpPool;
use crate::mcp_registry::{FederatedMcpTool, McpRegistry};
use rover_protocol::Thread;
use rover_store::{Store, MCP_APP_MODEL_CONTEXT_MAX_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::{Arc, RwLock};

const MAX_PANELS: usize = 128;
const MAX_PANEL_SCHEMA_BYTES: usize = 256 * 1024;

pub struct McpAppBinding {
    thread_id: String,
    item_id: String,
    repo_id: String,
    worktree_id: String,
    server_id: String,
    revision: String,
    tool_name: String,
    resource_uri: String,
    tools: Vec<FederatedMcpTool>,
    turn_seq: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAppResourcePayload {
    pub uri: String,
    pub mime_type: String,
    pub text: String,
    pub csp: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormattedMcpAppContext {
    pub key: String,
    pub server: String,
    pub tool: String,
    pub text: String,
    pub updated_at: String,
}

/// Sanitizes an `item_id` into a safe `mcp_app_<id>` identifier matching T3 Code's
/// prompt-injection defense (`[^\w.-]` -> `_`).
pub fn sanitize_mcp_app_context_key(item_id: &str) -> String {
    let cleaned: String = item_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    format!("mcp_app_{cleaned}")
}

/// Strict sandbox CSP for embedded MCP App iframes (blocks arbitrary external network
/// exfiltration and top-level navigation).
pub const MCP_APP_SANDBOX_CSP: &str =
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

pub struct McpAppBridge {
    store: Arc<Store>,
    pool: Arc<SharedMcpPool>,
    registry: Arc<McpRegistry>,
    bindings: RwLock<VecDeque<Arc<McpAppBinding>>>,
}

impl McpAppBridge {
    pub fn new(
        store: Arc<Store>,
        pool: Arc<SharedMcpPool>,
        registry: Arc<McpRegistry>,
    ) -> Arc<Self> {
        Arc::new(Self {
            store,
            pool,
            registry,
            bindings: RwLock::default(),
        })
    }

    pub fn register_panel(
        &self,
        thread: &Thread,
        published: &FederatedMcpTool,
        manifest: &[FederatedMcpTool],
    ) -> Option<Value> {
        let uri = published.resource_uri.as_ref()?;
        if !published.model_visible || published.server_revision.is_empty() {
            return None;
        }
        self.registry
            .assert_panel_scope(
                &published.server_id,
                &thread.repo_id,
                &published.server_revision,
            )
            .ok()?;
        let mut budget = MAX_PANEL_SCHEMA_BYTES;
        let mut tools = Vec::new();
        for tool in manifest.iter().filter(|t| {
            t.app_visible
                && t.server_id == published.server_id
                && t.server_revision == published.server_revision
        }) {
            budget = budget.checked_sub(serde_json::to_vec(tool).ok()?.len())?;
            tools.push(tool.clone());
        }
        let id = format!("panel_{}", crate::manager::rand_hex(16));
        let event = json!({"itemId":id,"server":published.server_id,"tool":published.tool_name,"resourceUri":uri});
        let mut bindings = self.bindings.write().ok()?;
        if bindings.len() == MAX_PANELS {
            if let Some(old) = bindings.pop_front() {
                let _ = self.store.set_mcp_app_model_context(
                    &old.thread_id,
                    &old.item_id,
                    "",
                    "",
                    "",
                    0,
                );
            }
        }
        bindings.push_back(Arc::new(McpAppBinding {
            thread_id: thread.id.clone(),
            item_id: id,
            repo_id: thread.repo_id.clone(),
            worktree_id: thread.worktree_id.clone(),
            server_id: published.server_id.clone(),
            revision: published.server_revision.clone(),
            tool_name: published.tool_name.clone(),
            turn_seq: i64::from(thread.turn_count),
            resource_uri: uri.clone(),
            tools,
        }));
        Some(event)
    }

    fn get_binding(&self, thread_id: &str, item_id: &str) -> Result<Arc<McpAppBinding>, String> {
        let binding = self
            .bindings
            .read()
            .map_err(|_| "panel unavailable")?
            .iter()
            .find(|b| b.item_id == item_id && b.thread_id == thread_id)
            .cloned()
            .ok_or("Panel expired. Run the tool again to reopen it.")?;
        let th = self
            .store
            .get_thread(thread_id)
            .map_err(|_| "session no longer available")?;
        if !matches!(th.lifecycle.as_str(), "" | "active")
            || th.worktree_id != binding.worktree_id
            || th.repo_id != binding.repo_id
            || i64::from(th.turn_count) < binding.turn_seq
        {
            return Err("panel session changed".into());
        }
        self.registry.assert_panel_scope(
            &binding.server_id,
            &binding.repo_id,
            &binding.revision,
        )?;
        Ok(binding)
    }

    pub async fn read_resource(
        &self,
        thread_id: &str,
        item_id: &str,
        uri: &str,
    ) -> Result<McpAppResourcePayload, String> {
        let b = self.get_binding(thread_id, item_id)?;
        if !uri.is_empty() && b.resource_uri != uri {
            return Err("unbound MCP resource".into());
        }
        let raw = self
            .registry
            .read_panel(
                &self.pool,
                &b.server_id,
                &b.repo_id,
                &b.revision,
                &b.resource_uri,
            )
            .await?;
        self.get_binding(thread_id, item_id)?;
        let content = raw.pointer("/contents/0").ok_or("missing MCP panel")?;
        let mime = content["mimeType"].as_str().unwrap_or_default();
        let text = content["text"].as_str().ok_or("missing panel text")?;
        if content["uri"] != b.resource_uri
            || !matches!(mime, "text/html" | "text/html;profile=mcp-app")
            || text.is_empty()
            || text.len() > 1024 * 1024
        {
            return Err("invalid panel content, URI or MIME type".into());
        }
        Ok(McpAppResourcePayload {
            uri: b.resource_uri.clone(),
            mime_type: mime.into(),
            text: text.into(),
            csp: MCP_APP_SANDBOX_CSP.into(),
        })
    }

    /// Validate before raising a prompt. The registry revision, recipient and
    /// app-scoped schema are checked again immediately before execution.
    pub fn prepare_scoped_tool_call(
        &self,
        thread_id: &str,
        item_id: &str,
        name: &str,
        args: &Value,
    ) -> Result<FederatedMcpTool, String> {
        let b = self.get_binding(thread_id, item_id)?;
        let mut found = b.tools.iter().filter(|t| t.tool_name == name);
        let tool = found.next().ok_or("tool is not available to this app")?;
        if found.next().is_some() || !args.is_object() {
            return Err("ambiguous or invalid panel call".into());
        }
        let schema = rover_platform::schema::CompiledSchema::compile(&tool.input_schema)?;
        schema
            .validate(args)
            .map_err(|_| "invalid panel arguments")?;
        Ok(tool.clone())
    }

    pub async fn execute_approved_tool(
        &self,
        thread_id: &str,
        item_id: &str,
        name: &str,
        args: Value,
    ) -> Result<Value, String> {
        let tool = self.prepare_scoped_tool_call(thread_id, item_id, name, &args)?;
        let binding = self.get_binding(thread_id, item_id)?;
        self.registry
            .call_published_tool(&self.pool, &binding.repo_id, &tool, args)
            .await
    }

    pub fn format_approval_details(
        server_name: &str,
        tool_name: &str,
        arguments: &Value,
    ) -> (String, String) {
        let digest = hex::encode(Sha256::digest(arguments.to_string().as_bytes()));
        let n = arguments.as_object().map_or(0, |o| o.len());
        let command = format!("{server_name}:{tool_name} (args sha256:{})", &digest[..12]);
        let description=format!("Allow this MCP tool call once? {n} argument(s). The tool may access or change external data. Arguments SHA-256 {digest}");
        (command, description)
    }

    pub fn update_model_context(
        &self,
        thread_id: &str,
        item_id: &str,
        server: &str,
        tool: &str,
        text: &str,
        turn_seq: i64,
    ) -> Result<(), String> {
        if text.len() > MCP_APP_MODEL_CONTEXT_MAX_BYTES {
            return Err(format!(
                "MCP App context exceeds maximum {} bytes",
                MCP_APP_MODEL_CONTEXT_MAX_BYTES
            ));
        }
        let b = self.get_binding(thread_id, item_id)?;
        if (!server.is_empty() && server != b.server_id)
            || (!tool.is_empty() && tool != b.tool_name)
            || (turn_seq != 0 && turn_seq != b.turn_seq)
        {
            return Err("panel origin mismatch".into());
        }
        self.store
            .set_mcp_app_model_context(
                thread_id,
                item_id,
                &b.server_id,
                &b.tool_name,
                text,
                b.turn_seq,
            )
            .map_err(|e| e.to_string())
    }

    pub(crate) fn check_selection(&self, thread: &str, id: &str, text: &str) -> Result<(), String> {
        let binding = self.get_binding(thread, id)?;
        let valid = !text.trim().is_empty()
            && self
                .store
                .list_mcp_app_model_context(thread)
                .map_err(|e| e.to_string())?
                .iter()
                .any(|e| {
                    e.item_id == id
                        && e.text == text
                        && e.server == binding.server_id
                        && e.tool == binding.tool_name
                        && e.turn_seq == binding.turn_seq
                });
        if !valid {
            return Err("MCP selection changed, attach it again".into());
        }
        Ok(())
    }

    pub fn list_context(&self, thread_id: &str) -> Result<Vec<FormattedMcpAppContext>, String> {
        let entries = self
            .store
            .list_mcp_app_model_context(thread_id)
            .map_err(|e| e.to_string())?;
        Ok(entries
            .into_iter()
            .filter(|e| self.get_binding(thread_id, &e.item_id).is_ok())
            .map(|e| FormattedMcpAppContext {
                key: sanitize_mcp_app_context_key(&e.item_id),
                server: e.server,
                tool: e.tool,
                text: e.text,
                updated_at: e.updated_at,
            })
            .collect())
    }

    pub fn on_checkpoint_rollback(&self, thread_id: &str, restored_turn: i64) {
        if let Ok(mut items) = self.bindings.write() {
            items.retain(|b| b.thread_id != thread_id || b.turn_seq <= restored_turn);
        }
        let _ = self
            .store
            .prune_mcp_app_context_after_turn(thread_id, restored_turn);
    }

    pub fn on_clear_context(&self, thread_id: &str) {
        self.on_checkpoint_rollback(thread_id, -1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_keys_enforces_16kib_cap_and_clears_on_rollback() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let pool = Arc::new(SharedMcpPool::new());
        let tmp = tempfile::tempdir().unwrap();
        let registry = Arc::new(McpRegistry::open(tmp.path()));
        let srv = registry
            .upsert(crate::mcp_registry::UpsertManagedMcpServerInput {
                id: "pg".into(),
                name: "PG".into(),
                command: "unused".into(),
                transport: "stdio".into(),
                enabled: Some(true),
                ..Default::default()
            })
            .unwrap();
        let mut th = Thread {
            id: "th_1".into(),
            turn_count: 3,
            ..Default::default()
        };
        store.upsert_thread(th.clone()).unwrap();
        let bridge = McpAppBridge::new(store, pool, registry);
        let tool = FederatedMcpTool {
            namespaced_name: "mcp__pg__query".into(),
            server_id: "pg".into(),
            server_name: "PG".into(),
            tool_name: "query".into(),
            description: String::new(),
            input_schema: json!({"type":"object"}),
            read_only: true,
            server_revision: srv.updated_at,
            resource_uri: Some("ui://pg/demo".into()),
            app_visible: true,
            model_visible: true,
        };
        let run = |th: &Thread| {
            bridge
                .register_panel(th, &tool, std::slice::from_ref(&tool))
                .unwrap()["itemId"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        let second = run(&th);
        th.turn_count = 1;
        let first = run(&th);
        assert_eq!(
            sanitize_mcp_app_context_key("item_12</tag><script>"),
            "mcp_app_item_12__tag__script_"
        );

        let set =
            |id: &str, text: &str| bridge.update_model_context("th_1", id, "pg", "query", text, 0);
        assert!(set("unbound", "forged").is_err());
        assert!(set(&first, &"a".repeat(MCP_APP_MODEL_CONTEXT_MAX_BYTES + 1)).is_err());
        set(&first, "first").unwrap();
        set(&second, "second").unwrap();
        assert!(bridge.check_selection("th_1", &first, "changed").is_err());
        bridge.check_selection("th_1", &first, "first").unwrap();
        bridge.on_checkpoint_rollback("th_1", 1);
        assert!(set(&second, "stale").is_err());
        assert_eq!(bridge.list_context("th_1").unwrap().len(), 1);
        bridge.on_clear_context("th_1");
        assert!(bridge.list_context("th_1").unwrap().is_empty());
        assert!(set(&first, "stale").is_err());
    }
}
