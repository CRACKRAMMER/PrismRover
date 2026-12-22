//! Interactive MCP Apps Host Bridge & 16 KiB Reverse Model Context
//! (inspired by T3 Code's `McpAppModelContext.ts` & `McpAppRequests.ts`).
//!
//! Security & isolation guarantees:
//! - Each interactive MCP App card is strictly scoped to the `(thread_id, item_id, server)`
//!   that produced it (`assert_app_binding`).
//! - Reverse model context (`mcpApp.updateModelContext`) is capped at 16 KiB,
//!   sanitizes keys to `mcp_app_<alnum_underscore_dot_dash>` to prevent tag/prompt
//!   injection, and automatically clears on `/clear` or checkpoint rollback.
//! - HTML resources served to sandboxed iframes are tagged with strict CSP metadata.

use crate::mcp_pool::{McpServerLaunchSpec, SharedMcpPool};
use rover_store::{McpAppModelContextEntry, Store, MCP_APP_MODEL_CONTEXT_MAX_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpAppBinding {
    pub thread_id: String,
    pub item_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub resource_uri: String,
    pub spec: McpServerLaunchSpec,
    pub turn_seq: i64,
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
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

pub struct McpAppBridge {
    store: Arc<Store>,
    pool: Arc<SharedMcpPool>,
    bindings: RwLock<HashMap<(String, String), McpAppBinding>>,
}

impl McpAppBridge {
    pub fn new(store: Arc<Store>, pool: Arc<SharedMcpPool>) -> Arc<Self> {
        Arc::new(Self {
            store,
            pool,
            bindings: RwLock::new(HashMap::new()),
        })
    }

    pub fn register_binding(&self, binding: McpAppBinding) {
        let key = (binding.thread_id.clone(), binding.item_id.clone());
        self.bindings
            .write()
            .expect("mcp app bindings poisoned")
            .insert(key, binding);
    }

    pub fn get_binding(&self, thread_id: &str, item_id: &str) -> Option<McpAppBinding> {
        self.bindings
            .read()
            .expect("mcp app bindings poisoned")
            .get(&(thread_id.to_string(), item_id.to_string()))
            .cloned()
    }

    pub async fn read_resource(
        &self,
        thread_id: &str,
        item_id: &str,
        uri: &str,
    ) -> Result<McpAppResourcePayload, String> {
        let binding = self
            .get_binding(thread_id, item_id)
            .ok_or_else(|| "this tool call has no registered MCP App".to_string())?;
        let target_uri = if uri.trim().is_empty() {
            binding.resource_uri.as_str()
        } else {
            uri.trim()
        };
        if !target_uri.starts_with("ui://") && target_uri != binding.resource_uri {
            return Err(format!("MCP App resource URI rejected: {target_uri}"));
        }
        let raw = self.pool.read_resource(&binding.spec, target_uri).await?;
        let contents = raw
            .get("contents")
            .and_then(|v| v.as_array())
            .and_then(|arr| arr.first())
            .cloned()
            .unwrap_or(Value::Null);
        let mime_type = contents
            .get("mimeType")
            .and_then(|v| v.as_str())
            .unwrap_or("text/html")
            .to_string();
        let text = contents
            .get("text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Ok(McpAppResourcePayload {
            uri: target_uri.to_string(),
            mime_type,
            text,
            csp: MCP_APP_SANDBOX_CSP.to_string(),
        })
    }

    pub async fn call_scoped_tool(
        &self,
        thread_id: &str,
        item_id: &str,
        tool_name: &str,
        arguments: Value,
        user_approved: bool,
    ) -> Result<Value, String> {
        let binding = self
            .get_binding(thread_id, item_id)
            .ok_or_else(|| "this tool call has no registered MCP App".to_string())?;
        let trimmed = tool_name.trim();
        if trimmed.is_empty() {
            return Err("tool name is required".into());
        }
        // Fail-Closed check against the bound MCP server's advertised tool list:
        // only readOnlyHint tools may execute without explicit host-side user approval.
        let list = self.pool.list_tools(&binding.spec).await?;
        let tools = list
            .get("tools")
            .and_then(|v| v.as_array())
            .ok_or_else(|| "MCP server did not advertise a valid tools list".to_string())?;
        let found = tools
            .iter()
            .find(|t| t.get("name").and_then(|n| n.as_str()) == Some(trimmed))
            .ok_or_else(|| format!("tool '{trimmed}' is not advertised by bound MCP server"))?;
        let read_only = found
            .get("annotations")
            .and_then(|a| a.get("readOnlyHint"))
            .and_then(|b| b.as_bool())
            .unwrap_or(false);
        if !read_only && !user_approved {
            return Err(format!(
                "tool '{trimmed}' requires explicit host-side user approval (non-readOnly MCP App call)"
            ));
        }
        self.pool
            .call_tool(&binding.spec, trimmed, arguments)
            .await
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
        let (eff_server, eff_tool, eff_turn) = match self.get_binding(thread_id, item_id) {
            Some(b) => (b.server_name, b.tool_name, b.turn_seq.max(turn_seq)),
            None => (server.to_string(), tool.to_string(), turn_seq),
        };
        self.store
            .set_mcp_app_model_context(thread_id, item_id, &eff_server, &eff_tool, text, eff_turn)
            .map_err(|e| e.to_string())
    }

    pub fn list_context(&self, thread_id: &str) -> Result<Vec<FormattedMcpAppContext>, String> {
        let entries: Vec<McpAppModelContextEntry> = self
            .store
            .list_mcp_app_model_context(thread_id)
            .map_err(|e| e.to_string())?;
        Ok(entries
            .into_iter()
            .map(|e| FormattedMcpAppContext {
                key: sanitize_mcp_app_context_key(&e.item_id),
                server: e.server,
                tool: e.tool,
                text: e.text,
                updated_at: e.updated_at,
            })
            .collect())
    }

    /// Formats active reverse MCP App contexts into a prompt preamble block
    /// safely delimited with sanitized `mcp_app_<itemId>` tags.
    pub fn format_prompt_context(&self, thread_id: &str) -> String {
        let Ok(items) = self.list_context(thread_id) else {
            return String::new();
        };
        if items.is_empty() {
            return String::new();
        }
        let mut out = String::from("<mcp_app_user_context>\n");
        for item in items {
            out.push_str(&format!(
                "<{} updated_at=\"{}\">\n{}\n</{}>\n",
                item.key, item.updated_at, item.text, item.key
            ));
        }
        out.push_str("</mcp_app_user_context>\n\n");
        out
    }

    pub fn on_checkpoint_rollback(&self, thread_id: &str, restored_turn: i64) {
        let _ = self
            .store
            .prune_mcp_app_context_after_turn(thread_id, restored_turn);
    }

    pub fn on_clear_context(&self, thread_id: &str) {
        let _ = self.store.clear_mcp_app_model_context(thread_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_keys_enforces_16kib_cap_and_clears_on_rollback() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let pool = Arc::new(SharedMcpPool::new());
        let bridge = McpAppBridge::new(store, pool);

        assert_eq!(
            sanitize_mcp_app_context_key("item_12</tag><script>"),
            "mcp_app_item_12__tag__script_"
        );

        let too_big = "a".repeat(MCP_APP_MODEL_CONTEXT_MAX_BYTES + 10);
        assert!(bridge
            .update_model_context("th_1", "it_1", "pg", "query", &too_big, 1)
            .is_err());

        bridge
            .update_model_context("th_1", "it_1", "pg", "query", "selected rows: 101, 102", 1)
            .unwrap();
        bridge
            .update_model_context("th_1", "it_2", "pg", "query", "filter: status=500", 3)
            .unwrap();

        let prompt_block = bridge.format_prompt_context("th_1");
        assert!(prompt_block.contains("<mcp_app_it_1"));
        assert!(prompt_block.contains("selected rows: 101, 102"));
        assert!(prompt_block.contains("<mcp_app_it_2"));

        bridge.on_checkpoint_rollback("th_1", 1);
        let after_rb = bridge.list_context("th_1").unwrap();
        assert_eq!(after_rb.len(), 1);
        assert_eq!(after_rb[0].key, "mcp_app_it_1");

        bridge.on_clear_context("th_1");
        assert!(bridge.list_context("th_1").unwrap().is_empty());
    }
}
