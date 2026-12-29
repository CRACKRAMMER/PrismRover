//! Universal MCP Server Registry & Federated Tool Dispatcher for PrismRover.
//!
//! Stores non-secret server definitions in `<data_dir>/mcp_registry.json` (atomic
//! `replace`) and strictly isolates all write-only secrets in `<data_dir>/mcp_secrets.json`
//! (atomic `0600` `replace_private`). Public RPC views (`ManagedMcpServer`) NEVER expose
//! secret values—only sorted `secret_keys`.
//!
//! Supports both:
//! - `"stdio"` MCP servers executed via `SharedMcpPool`
//! - `"http"` JSON-RPC 2.0 MCP servers executed with `reqwest::redirect::Policy::none()`

mod persistence;

use crate::mcp_pool::{McpServerLaunchSpec, SharedMcpPool};
use chrono::Utc;
use futures_util::future::join_all;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE};
use rover_crypto::atomic;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

pub const MCP_REGISTRY_VERSION: u32 = 1;
pub const MCP_REGISTRY_FILE: &str = "mcp_registry.json";
pub const MCP_SECRETS_FILE: &str = "mcp_secrets.json";
pub const FEDERATED_TOOL_PREFIX: &str = "mcp__";

const TRANSPORT_STDIO: &str = "stdio";
const TRANSPORT_HTTP: &str = "http";
const SCOPE_GLOBAL: &str = "global";
const SCOPE_REPO: &str = "repo";

const TEST_TIMEOUT_SECS: u64 = 10;
const FEDERATED_LIST_TIMEOUT_SECS: u64 = 5;
const HTTP_CALL_TIMEOUT_SECS: u64 = 30;
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

static SECRET_REF_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$\{([A-Za-z0-9_-]+)\}").expect("static secret placeholder regex"));

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManagedMcpServer {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_keys: Vec<String>,
    pub enabled: bool,
    pub scope: String,
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub installed_by: String,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertManagedMcpServerInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub secret_env: BTreeMap<String, String>,
    #[serde(default)]
    pub remove_secret_keys: Vec<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub scope: String,
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub installed_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRegistryTestResult {
    pub ok: bool,
    pub tool_count: usize,
    pub tools: Vec<String>,
    pub latency_ms: u64,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FederatedMcpTool {
    pub namespaced_name: String,
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub description: String,
    pub input_schema: Value,
    pub read_only: bool,
    #[serde(skip)]
    pub(crate) server_revision: String,
    #[serde(skip)]
    pub(crate) resource_uri: Option<String>,
    #[serde(skip)]
    pub(crate) app_visible: bool,
    #[serde(skip)]
    pub model_visible: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct StoredMcpServer {
    id: String,
    name: String,
    #[serde(default)]
    description: String,
    transport: String,
    #[serde(default)]
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    #[serde(default)]
    url: String,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    enabled: bool,
    scope: String,
    #[serde(default)]
    repo_id: String,
    #[serde(default)]
    installed_by: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
}

impl StoredMcpServer {
    fn to_public(&self, secrets: Option<&BTreeMap<String, String>>) -> ManagedMcpServer {
        // Older hosts accepted credential-shaped keys in ordinary maps. Never
        // echo such values, or silently drop them on a subsequent form save.
        let mut secret_keys: Vec<String> = secrets
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        let mut env = self.env.clone();
        let mut headers = self.headers.clone();
        for key in private_fields(&env, &headers) {
            env.remove(&key);
            headers.remove(&key);
            secret_keys.push(key);
        }
        secret_keys.sort();
        secret_keys.dedup();
        ManagedMcpServer {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self.description.clone(),
            transport: self.transport.clone(),
            command: self.command.clone(),
            args: self.args.clone(),
            env,
            url: self.url.clone(),
            headers,
            secret_keys,
            enabled: self.enabled,
            scope: self.scope.clone(),
            repo_id: self.repo_id.clone(),
            installed_by: self.installed_by.clone(),
            created_at: self.created_at.clone(),
            updated_at: self.updated_at.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct McpRegistryFile {
    version: u32,
    #[serde(default)]
    bound_secrets: bool,
    servers: BTreeMap<String, StoredMcpServer>,
}

impl Default for McpRegistryFile {
    fn default() -> Self {
        Self {
            version: MCP_REGISTRY_VERSION,
            bound_secrets: false,
            servers: BTreeMap::new(),
        }
    }
}

#[derive(Default, PartialEq, Eq)]
struct RegistryState {
    blocked: bool,
    servers: BTreeMap<String, StoredMcpServer>,
    secrets: BTreeMap<String, BTreeMap<String, String>>,
}

/// Validates an MCP server ID: lowercase ASCII `[a-z0-9][a-z0-9_-]{0,47}` without `"__"`
/// (reserved as the namespace separator in `mcp__<server_id>__<tool_name>`).
pub fn validate_mcp_server_id(id: &str) -> Result<(), String> {
    if id.is_empty() || id.len() > 48 {
        return Err("MCP server id must be 1..=48 ASCII characters".into());
    }
    if id.contains("__") {
        return Err(format!(
            "MCP server id must not contain double underscore '__': {id:?}"
        ));
    }
    if id.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("MCP server id contains control characters".into());
    }
    let bytes = id.as_bytes();
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return Err(format!(
            "MCP server id must start with [a-z0-9]: {id:?}"
        ));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_')
    {
        return Err(format!(
            "MCP server id must match [a-z0-9][a-z0-9_-]{{0,47}}: {id:?}"
        ));
    }
    Ok(())
}

/// Parses a namespaced federated MCP tool name `mcp__<server_id>__<tool_name>`.
/// `tool_name` itself may contain single or multiple underscores.
pub fn parse_federated_tool_name(name: &str) -> Option<(String, String)> {
    let rest = name.strip_prefix(FEDERATED_TOOL_PREFIX)?;
    let (server_id, tool_name) = rest.split_once("__")?;
    if tool_name.is_empty() || validate_mcp_server_id(server_id).is_err() {
        return None;
    }
    Some((server_id.to_string(), tool_name.to_string()))
}

/// Host-local Managed MCP Server Registry with `0600` secret isolation.
pub struct McpRegistry {
    registry_path: PathBuf,
    secrets_path: PathBuf,
    state: RwLock<RegistryState>,
}

impl McpRegistry {
    pub fn open(data_dir: &Path) -> Self {
        let registry_path = data_dir.join(MCP_REGISTRY_FILE);
        let secrets_path = data_dir.join(MCP_SECRETS_FILE);

        let registry=Self {
            registry_path,
            secrets_path,
            state: RwLock::new(RegistryState::default()),
        };
        // Discovery and execution fail closed when either file cannot load.
        // The settings RPC returns the cause and can retry without a restart.
        let _ = registry.reload();
        registry
    }

    pub fn refresh(&self, repo_id: Option<&str>) -> Result<Vec<ManagedMcpServer>,String> {
        self.reload()?;
        Ok(self.list(repo_id))
    }

    pub fn registry_path(&self) -> &Path {
        &self.registry_path
    }

    pub fn secrets_path(&self) -> &Path {
        &self.secrets_path
    }

    pub fn parse_federated_tool_name(name: &str) -> Option<(String, String)> {
        parse_federated_tool_name(name)
    }

    /// Lists managed MCP servers with all secret values masked (exposing only `secret_keys`).
    /// When `repo_id` is `Some(non_empty)`, returns `"global"` servers plus `"repo"` servers
    /// matching that `repo_id`. When `repo_id` is `None` or empty, returns all servers.
    pub fn list(&self, repo_id: Option<&str>) -> Vec<ManagedMcpServer> {
        let filter_repo = repo_id.map(str::trim).filter(|s| !s.is_empty());
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard
            .servers
            .values()
            .filter(|srv| match filter_repo {
                None => true,
                Some(rid) => srv.scope == SCOPE_GLOBAL || (srv.scope == SCOPE_REPO && srv.repo_id == rid),
            })
            .map(|srv| srv.to_public(guard.secrets.get(&srv.id)))
            .collect()
    }

    /// Returns a single public server view (no secret values).
    pub fn get(&self, id: &str) -> Option<ManagedMcpServer> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        guard
            .servers
            .get(id)
            .map(|srv| srv.to_public(guard.secrets.get(&srv.id)))
    }

    /// Creates or updates a managed MCP server, validating transport & ID and persisting
    /// write-only secrets strictly to the `0600` secrets file.
    pub fn upsert(&self, input: UpsertManagedMcpServerInput) -> Result<ManagedMcpServer, String> {
        self.save_server(input, false, None)
    }

    /// Agents can install a new server, but must never inherit another
    /// registration's secret bindings by reusing its id.
    pub fn install_new(&self, input: UpsertManagedMcpServerInput) -> Result<ManagedMcpServer, String> {
        self.save_server(input, true, None)
    }

    pub fn update_at(&self, input: UpsertManagedMcpServerInput, revision: &str) -> Result<ManagedMcpServer, String> {
        self.save_server(input, false, Some(revision))
    }

    fn save_server(&self, input: UpsertManagedMcpServerInput, new_only: bool, expected: Option<&str>) -> Result<ManagedMcpServer, String> {
        let id = if input.id.trim().is_empty() {
            derive_server_id(&input.name)?
        } else {
            let trimmed = input.id.trim();
            validate_mcp_server_id(trimmed)?;
            trimmed.to_string()
        };

        let transport = match input.transport.trim().to_ascii_lowercase().as_str() {
            TRANSPORT_STDIO => TRANSPORT_STDIO.to_string(),
            TRANSPORT_HTTP => TRANSPORT_HTTP.to_string(),
            other => {
                return Err(format!(
                    "invalid MCP transport {other:?}; expected \"stdio\" or \"http\""
                ));
            }
        };

        let command = input.command.trim().to_string();
        let url = input.url.trim().to_string();
        if transport == TRANSPORT_STDIO {
            rover_platform::adapter_guard::check_command(&command, &input.args)?;
            if command.is_empty() {
                return Err("stdio MCP server requires a non-empty command".into());
            }
            if command.bytes().any(|b| b < 0x20 || b == 0x7f) {
                return Err("stdio MCP command contains control characters".into());
            }
        } else {
            validate_http_url(&url)?;
        }

        let scope = if input.scope.trim().is_empty() {
            SCOPE_GLOBAL.to_string()
        } else {
            match input.scope.trim() {
                SCOPE_GLOBAL => SCOPE_GLOBAL.to_string(),
                SCOPE_REPO => SCOPE_REPO.to_string(),
                other => {
                    return Err(format!(
                        "invalid MCP scope {other:?}; expected \"global\" or \"repo\""
                    ));
                }
            }
        };
        let repo_id = if scope == SCOPE_REPO {
            let rid = input.repo_id.trim().to_string();
            if rid.is_empty() {
                return Err("repoId is required for repo-scoped MCP server".into());
            }
            rid
        } else {
            String::new()
        };

        let name = if input.name.trim().is_empty() {
            id.clone()
        } else {
            input.name.trim().to_string()
        };

        let mut env = sanitize_kv_map(&input.env)?;
        let headers = sanitize_kv_map(&input.headers)?;
        let incoming_secrets = sanitize_kv_map(&input.secret_env)?;

        let mut guard = self.state.write().map_err(|_| persistence::LOCKED)?;
        if guard.blocked { return Err(persistence::LOCKED.into()); }
        let prev = guard.servers.get(&id).cloned();
        if expected.is_some_and(|rev| prev.as_ref().is_none_or(|srv| srv.updated_at != rev)) {
            return Err("MCP settings changed. Reopen the server before saving.".into());
        }
        if new_only && (prev.is_some() || guard.secrets.contains_key(&id)) {
            return Err("MCP server id already exists. Edit the registration in Settings.".into());
        }
        if let Some(saved) = &prev {
            if private_fields(&saved.env, &saved.headers).iter().any(|key| {
                !input.remove_secret_keys.contains(key) && incoming_secrets.get(key).is_none_or(String::is_empty)
            }) {
                return Err("MCP credentials in legacy settings must be re-entered as secrets or explicitly removed.".into());
            }
            let changed = saved.transport != transport || saved.scope != scope || saved.repo_id != repo_id
                || (transport == TRANSPORT_STDIO && (saved.command != command || saved.args != input.args))
                || (transport == TRANSPORT_HTTP && saved.url != url);
            if changed && guard.secrets.get(&id).is_some_and(|values| values.keys().any(|key| {
                !input.remove_secret_keys.contains(key) && incoming_secrets.get(key).is_none_or(|v| v.is_empty())
            })) {
                return Err("MCP endpoint, command or scope changed. Remove or re-enter stored secrets.".into());
            }
        }

        // Merge write-only secrets:
        // - remove_secret_keys explicitly deletes keys
        // - non-empty secret_env values overwrite/insert
        // - empty secret_env values preserve existing secrets
        let mut merged_secrets = guard.secrets.get(&id).cloned().unwrap_or_default();
        for rm_key in &input.remove_secret_keys {
            let k = rm_key.trim();
            if !k.is_empty() {
                merged_secrets.remove(k);
            }
        }
        for (k, v) in incoming_secrets {
            if !v.is_empty() {
                merged_secrets.insert(k, v);
            }
        }

        // Prevent any secret key from also being written into non-secret `env`.
        for secret_key in merged_secrets.keys() {
            env.remove(secret_key);
        }
        if !private_fields(&env, &headers).is_empty() {
            return Err("Store MCP credentials in write-only secrets, not in ordinary variables or headers.".into());
        }
        if transport == TRANSPORT_HTTP {
            let mut names = HashSet::new();
            for key in headers.keys().chain(merged_secrets.keys()) {
                if !names.insert(key.to_ascii_lowercase()) {
                    return Err("Duplicate HTTP header or secret names.".into());
                }
            }
            build_http_headers(&headers, &merged_secrets)?;
        }

        let now = Utc::now().to_rfc3339();
        let created_at = prev
            .as_ref()
            .map(|p| p.created_at.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| now.clone());
        let enabled = input
            .enabled
            .unwrap_or_else(|| prev.as_ref().map(|p| p.enabled).unwrap_or(true));
        let installed_by = if input.installed_by.trim().is_empty() {
            prev.as_ref()
                .map(|p| p.installed_by.clone())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "user".to_string())
        } else {
            input.installed_by.trim().to_string()
        };

        let stored = StoredMcpServer {
            id: id.clone(),
            name,
            description: input.description.trim().to_string(),
            transport: transport.clone(),
            command: if transport == TRANSPORT_STDIO {
                command
            } else {
                String::new()
            },
            args: if transport == TRANSPORT_STDIO {
                input.args
            } else {
                Vec::new()
            },
            env,
            url: if transport == TRANSPORT_HTTP {
                url
            } else {
                String::new()
            },
            headers: if transport == TRANSPORT_HTTP {
                headers
            } else {
                BTreeMap::new()
            },
            enabled,
            scope,
            repo_id,
            installed_by,
            created_at,
            updated_at: now,
        };

        let mut next_servers = guard.servers.clone();
        next_servers.insert(id.clone(), stored.clone());
        let mut next_secrets = guard.secrets.clone();
        if merged_secrets.is_empty() {
            next_secrets.remove(&id);
        } else {
            next_secrets.insert(id.clone(), merged_secrets);
        }

        self.persist(&guard, &next_servers, &next_secrets)?;

        let public = stored.to_public(next_secrets.get(&id));
        guard.servers = next_servers;
        guard.secrets = next_secrets;
        Ok(public)
    }

    /// Removes a server from both `mcp_registry.json` and `0600` `mcp_secrets.json`.
    pub fn delete(&self, id: &str) -> Result<bool, String> {
        self.delete_matching(id, None)
    }

    pub fn remove_visible(&self, server: &ManagedMcpServer, repo_id: &str) -> Result<bool, String> {
        self.delete_matching(&server.id, Some((Some(repo_id), &server.updated_at)))
    }

    pub fn delete_at(&self, id: &str, revision: &str) -> Result<bool, String> {
        self.delete_matching(id, Some((None,revision)))
    }

    fn delete_matching(&self, id: &str, expected: Option<(Option<&str>, &str)>) -> Result<bool, String> {
        let mut guard = self.state.write().map_err(|_| persistence::LOCKED)?;
        if guard.blocked { return Err(persistence::LOCKED.into()); }
        if let Some((repo, revision)) = expected {
            if !guard.servers.get(id).is_some_and(|s| s.updated_at == revision && repo.is_none_or(|rid| visible(s, rid))) {
                return Err("MCP server revision or scope changed".into());
            }
        }
        let existed_srv = guard.servers.contains_key(id);
        let existed_sec = guard.secrets.contains_key(id);
        if !existed_srv && !existed_sec {
            return Ok(false);
        }

        let mut next_servers = guard.servers.clone();
        next_servers.remove(id);
        let mut next_secrets = guard.secrets.clone();
        next_secrets.remove(id);

        self.persist(&guard, &next_servers, &next_secrets)?;

        guard.servers = next_servers;
        guard.secrets = next_secrets;
        Ok(true)
    }

    /// Builds a `McpServerLaunchSpec` for a `"stdio"` server, merging non-secret `env`
    /// with host-local `0600` secrets (secrets take precedence on key collision).
    pub fn launch_spec_for(&self, id: &str) -> Result<McpServerLaunchSpec, String> {
        let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
        let server = guard
            .servers
            .get(id)
            .ok_or_else(|| format!("MCP server not found: {id}"))?;
        if server.transport != TRANSPORT_STDIO {
            return Err(format!(
                "MCP server '{id}' uses '{}' transport, not 'stdio'",
                server.transport
            ));
        }
        Ok(build_launch_spec(server, guard.secrets.get(id)))
    }

    /// Tests connectivity to a managed MCP server (`stdio` via `SharedMcpPool::list_tools`,
    /// or `http` via JSON-RPC `tools/list` POST with 10s timeout and no redirects).
    pub async fn test_server(&self, pool: &SharedMcpPool, id: &str) -> McpRegistryTestResult {
        self.test_server_at(pool, id, None).await
    }

    pub async fn test_server_at(&self, pool: &SharedMcpPool, id: &str, expected: Option<&str>) -> McpRegistryTestResult {
        let start = Instant::now();
        let target = {
            let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
            guard
                .servers
                .get(id)
                .filter(|srv| expected.is_none_or(|rev| rev == srv.updated_at))
                .map(|srv| (srv.clone(), guard.secrets.get(id).cloned().unwrap_or_default()))
        };
        let Some((server, secrets)) = target else {
            return McpRegistryTestResult {
                ok: false,
                tool_count: 0,
                tools: Vec::new(),
                latency_ms: start.elapsed().as_millis() as u64,
                error: format!("MCP server not found or changed: {id}"),
            };
        };

        let timeout = Duration::from_secs(TEST_TIMEOUT_SECS);
        let res = match server.transport.as_str() {
            TRANSPORT_STDIO => {
                let spec = build_launch_spec(&server, Some(&secrets));
                match tokio::time::timeout(timeout, pool.list_tools(&spec)).await {
                    Ok(inner) => inner,
                    Err(_) => Err(format!(
                        "stdio MCP server '{id}' tools/list timed out after {TEST_TIMEOUT_SECS}s"
                    )),
                }
            }
            TRANSPORT_HTTP => {
                http_mcp_rpc(
                    &server.url,
                    &server.headers,
                    &secrets,
                    "tools/list",
                    json!({}),
                    timeout,
                )
                .await
            }
            other => Err(format!("unsupported MCP transport: {other}")),
        };

        let latency_ms = start.elapsed().as_millis() as u64;
        match res {
            Ok(val) => {
                let tools: Vec<String> = extract_tool_objects(&val)
                    .into_iter()
                    .filter_map(|t| {
                        t.get("name")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                    })
                    .collect();
                McpRegistryTestResult {
                    ok: true,
                    tool_count: tools.len(),
                    tools,
                    latency_ms,
                    error: String::new(),
                }
            }
            Err(error) => McpRegistryTestResult {
                ok: false,
                tool_count: 0,
                tools: Vec::new(),
                latency_ms,
                error,
            },
        }
    }

    /// Concurrently queries all enabled MCP servers matching scope with a 5s timeout per server,
    /// returning tools namespaced as `mcp__<server_id>__<tool_name>`.
    pub async fn list_federated_tools(
        &self,
        pool: &SharedMcpPool,
        repo_id: Option<&str>,
    ) -> Vec<FederatedMcpTool> {
        let active_repo = repo_id.map(str::trim).filter(|s| !s.is_empty());
        let targets: Vec<(StoredMcpServer, BTreeMap<String, String>)> = {
            let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
            guard
                .servers
                .values()
                .filter(|srv| {
                    if !srv.enabled {
                        return false;
                    }
                    if srv.scope == SCOPE_GLOBAL {
                        true
                    } else if srv.scope == SCOPE_REPO {
                        active_repo.is_some_and(|rid| rid == srv.repo_id)
                    } else {
                        false
                    }
                })
                .map(|srv| (srv.clone(), guard.secrets.get(&srv.id).cloned().unwrap_or_default()))
                .collect()
        };

        let timeout = Duration::from_secs(FEDERATED_LIST_TIMEOUT_SECS);
        let futures = targets.into_iter().map(|(server, secrets)| async move {
            let res = match server.transport.as_str() {
                TRANSPORT_STDIO => {
                    let spec = build_launch_spec(&server, Some(&secrets));
                    match tokio::time::timeout(timeout, pool.list_tools(&spec)).await {
                        Ok(inner) => inner,
                        Err(_) => Err("timed out".into()),
                    }
                }
                TRANSPORT_HTTP => {
                    http_mcp_rpc(
                        &server.url,
                        &server.headers,
                        &secrets,
                        "tools/list",
                        json!({}),
                        timeout,
                    )
                    .await
                }
                _ => Err("unsupported transport".into()),
            };

            let Ok(val) = res else {
                return Vec::new();
            };

            extract_tool_objects(&val)
                .into_iter()
                .filter_map(|tool| {
                    let tool_name = tool
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?
                        .to_string();
                    let description = tool
                        .get("description")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let input_schema = tool
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    let read_only = tool
                        .pointer("/annotations/readOnlyHint")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    // A panel's authority originates at tools/list. Never honor
                    // an iframe, model output or tools/call result as a manifest.
                    let ui = tool.pointer("/_meta/ui");
                    let visibility = ui.and_then(|v| v.get("visibility"));
                    let allows = |name: &str| visibility.is_none_or(|v| {
                        v.as_array().is_some_and(|a| a.iter().any(|x| x == name))
                    });
                    let resource_uri = ui.and_then(|v| v.get("resourceUri"))
                        .and_then(Value::as_str)
                        .filter(|uri| uri.starts_with("ui://") && uri.len() > 5 && uri.len() <= 1024
                            && !uri.contains(|c: char| c.is_whitespace() || c.is_control()))
                        .map(str::to_owned);
                    Some(FederatedMcpTool {
                        resource_uri,
                        model_visible: allows("model"),
                        app_visible: allows("app"),
                        namespaced_name: format!(
                            "{FEDERATED_TOOL_PREFIX}{}__{tool_name}",
                            server.id
                        ),
                        server_id: server.id.clone(),
                        server_name: server.name.clone(),
                        tool_name,
                        description,
                        input_schema,
                        read_only,
                        server_revision: server.updated_at.clone(),
                    })
                })
                .collect::<Vec<_>>()
        });

        let mut all: Vec<FederatedMcpTool> = join_all(futures).await.into_iter().flatten().collect();
        all.sort_by(|a, b| a.namespaced_name.cmp(&b.namespaced_name));
        all
    }

    /// Dispatches a federated MCP tool invocation to a managed server (`stdio` via
    /// `SharedMcpPool::call_tool` or `http` via JSON-RPC `tools/call` with no redirects).
    pub async fn call_published_tool(
        &self,
        pool: &SharedMcpPool,
        repo_id: &str,
        tool: &FederatedMcpTool,
        arguments: Value,
    ) -> Result<Value, String> {
        if tool.server_revision.is_empty() || !arguments.is_object() {
            return Err("invalid MCP invocation".into());
        }
        let schema = rover_platform::schema::CompiledSchema::compile(&tool.input_schema)?;
        schema.validate(&arguments).map_err(|_| "invalid MCP arguments")?;
        self.call_matching(pool, &tool.server_id, &tool.tool_name, arguments,
            Some((repo_id, &tool.server_revision))).await
    }

    #[cfg(all(test, unix))]
    async fn call_federated_tool(&self, pool: &SharedMcpPool, server_id: &str, tool_name: &str,
        arguments: Value) -> Result<Value, String> {
        self.call_matching(pool, server_id, tool_name, arguments, None).await
    }

    fn matching_snapshot(
        &self, server_id: &str, expected: Option<(&str, &str)>,
    ) -> Result<(StoredMcpServer, BTreeMap<String, String>), String> {
            let guard = self.state.read().unwrap_or_else(|e| e.into_inner());
            let srv = guard
                .servers
                .get(server_id)
                .cloned()
                .ok_or_else(|| format!("MCP server not found: {server_id}"))?;
            if let Some((repo, revision)) = expected {
                if !visible(&srv, repo) || srv.updated_at != revision {
                    return Err("MCP server revision or scope changed".into());
                }
            }
            if !srv.enabled {
                return Err(format!("MCP server '{server_id}' is disabled"));
            }
            let sec = guard.secrets.get(server_id).cloned().unwrap_or_default();
            Ok((srv, sec))
    }

    pub(crate) fn assert_panel_scope(&self, id: &str, repo: &str, revision: &str) -> Result<(), String> {
        let guard = self.state.read().map_err(|_| "MCP registry unavailable")?;
        if guard.servers.get(id).is_some_and(|s| s.enabled && visible(s, repo) && s.updated_at == revision) {
            Ok(())
        } else {
            Err("MCP panel expired after a registry change".into())
        }
    }

    pub(crate) async fn read_panel(
        &self, pool: &SharedMcpPool, server: &str, repo: &str, revision: &str, uri: &str,
    ) -> Result<Value, String> {
        let (server, secrets) = self.matching_snapshot(server, Some((repo, revision)))?;
        match server.transport.as_str() {
            TRANSPORT_STDIO => pool.read_resource(&build_launch_spec(&server, Some(&secrets)), uri).await,
            TRANSPORT_HTTP => http_mcp_rpc(
                &server.url, &server.headers, &secrets, "resources/read", json!({"uri":uri}),
                Duration::from_secs(HTTP_CALL_TIMEOUT_SECS),
            ).await,
            _ => Err("unsupported transport".into()),
        }
    }

    async fn call_matching(
        &self,
        pool: &SharedMcpPool,
        server_id: &str,
        tool_name: &str,
        arguments: Value,
        expected: Option<(&str, &str)>,
    ) -> Result<Value, String> {
        let clean_tool = tool_name.trim();
        if clean_tool.is_empty() {
            return Err("tool_name is required".into());
        }

        let (server, secrets) = self.matching_snapshot(server_id, expected)?;

        match server.transport.as_str() {
            TRANSPORT_STDIO => {
                let spec = build_launch_spec(&server, Some(&secrets));
                pool.call_tool(&spec, clean_tool, arguments).await
            }
            TRANSPORT_HTTP => {
                http_mcp_rpc(
                    &server.url,
                    &server.headers,
                    &secrets,
                    "tools/call",
                    json!({
                        "name": clean_tool,
                        "arguments": arguments,
                    }),
                    Duration::from_secs(HTTP_CALL_TIMEOUT_SECS),
                )
                .await
            }
            other => Err(format!("unsupported MCP transport: {other}")),
        }
    }

}

fn build_launch_spec(
    server: &StoredMcpServer,
    secrets: Option<&BTreeMap<String, String>>,
) -> McpServerLaunchSpec {
    let mut env = server.env.clone();
    if let Some(sec) = secrets {
        for (k, v) in sec {
            env.insert(k.clone(), v.clone());
        }
    }
    McpServerLaunchSpec {
        registration: json!([server.id, server.scope, server.repo_id, server.updated_at]).to_string(),
        name: server.name.clone(),
        command: server.command.clone(),
        args: server.args.clone(),
        env,
        cwd: None,
    }
}

fn derive_server_id(raw_name: &str) -> Result<String, String> {
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in raw_name.trim().chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_lowercase() || lower.is_ascii_digit() || lower == '-' {
            if slug.is_empty() && lower == '-' {
                continue;
            }
            slug.push(lower);
            last_dash = lower == '-';
        } else if lower == '_' {
            if slug.is_empty() {
                continue;
            }
            // Collapse potential double underscores into a single separator.
            if slug.ends_with('_') {
                continue;
            }
            slug.push('_');
            last_dash = false;
        } else if !slug.is_empty() && !last_dash {
            slug.push('-');
            last_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let clean = slug.trim_end_matches(['-', '_']).to_string();
    validate_mcp_server_id(&clean)
        .map_err(|_| format!("unable to derive valid MCP server id from {raw_name:?}"))?;
    Ok(clean)
}

fn visible(server: &StoredMcpServer, repo: &str) -> bool {
    server.scope == SCOPE_GLOBAL || (server.scope == SCOPE_REPO && !repo.is_empty() && server.repo_id == repo)
}

fn validate_http_url(raw: &str) -> Result<(), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("http MCP server requires a non-empty url".into());
    }
    if trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err("http MCP url must not contain whitespace or control characters".into());
    }
    crate::profiles::validate_endpoint(trimmed)
        .map_err(|_| "invalid HTTP MCP endpoint, use secret headers for credentials".to_string())?;
    Ok(())
}

fn private_fields(env: &BTreeMap<String, String>, headers: &BTreeMap<String, String>) -> Vec<String> {
    static CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)(?:^|[-_])(authorization|cookie|api[-_]?key|token|secret|password|private[-_]?key)$")
            .expect("static credential key regex")
    });
    static REFERENCE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:Bearer|Basic) )?\$\{[a-z0-9_-]+\}$").expect("static header reference regex")
    });
    env.iter().chain(headers.iter().filter(|(_, v)| !REFERENCE.is_match(v)))
        .filter(|(name, value)| !value.is_empty() && CREDENTIAL.is_match(name))
        .map(|(name, _)| name.clone()).collect()
}

fn sanitize_kv_map(input: &BTreeMap<String, String>) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for (k, v) in input {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        if key.contains('=') || key.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(format!("invalid env/header key: {key:?}"));
        }
        if out.insert(key.to_string(), v.clone()).is_some() {
            return Err("Duplicate MCP variable or header name.".into());
        }
    }
    Ok(out)
}

fn build_http_headers(
    headers: &BTreeMap<String, String>,
    secrets: &BTreeMap<String, String>,
) -> Result<HeaderMap, String> {
    let mut map = HeaderMap::new();
    map.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    map.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );

    let mut referenced_secrets: HashSet<String> = HashSet::new();
    let mut existing_lower: HashSet<String> = HashSet::new();

    for (raw_k, raw_v) in headers {
        let expanded = SECRET_REF_RE.replace_all(raw_v, |caps: &regex::Captures| {
            let key = &caps[1];
            if let Some(secret_val) = secrets.get(key) {
                referenced_secrets.insert(key.to_string());
                secret_val.clone()
            } else {
                caps[0].to_string()
            }
        });
        let name = HeaderName::from_bytes(raw_k.as_bytes())
            .map_err(|e| format!("invalid HTTP header name {raw_k:?}: {e}"))?;
        let val = HeaderValue::from_str(&expanded)
            .map_err(|e| format!("invalid HTTP header value for {raw_k:?}: {e}"))?;
        existing_lower.insert(raw_k.to_ascii_lowercase());
        map.insert(name, val);
    }

    // Also attach direct secret headers (e.g. `Authorization`, `X-Api-Key`) if not already
    // referenced via `${KEY}` substitution or explicitly set in `headers`.
    for (k, v) in secrets {
        if referenced_secrets.contains(k) {
            continue;
        }
        let lower = k.to_ascii_lowercase();
        let is_direct_header =
            lower == "authorization" || lower == "api-key" || lower.starts_with("x-");
        if !is_direct_header || existing_lower.contains(&lower) {
            continue;
        }
        let name = HeaderName::from_bytes(k.as_bytes())
            .map_err(|e| format!("invalid secret HTTP header name {k:?}: {e}"))?;
        let val = HeaderValue::from_str(v)
            .map_err(|e| format!("invalid secret HTTP header value for {k:?}: {e}"))?;
        map.insert(name, val);
    }

    Ok(map)
}

async fn http_mcp_rpc(
    url: &str,
    headers: &BTreeMap<String, String>,
    secrets: &BTreeMap<String, String>,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    validate_http_url(url)?;
    let header_map = build_http_headers(headers, secrets)?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|e| format!("build HTTP MCP client: {e}"))?;

    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    });

    let mut resp = client
        .post(url)
        .headers(header_map)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("HTTP MCP {method} request failed: {e}"))?;

    let status = resp.status();
    if status.is_redirection() {
        return Err(format!(
            "HTTP MCP server returned redirect ({status}); redirects are disallowed"
        ));
    }
    let content_type = resp
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("read HTTP MCP response: {e}"))?
    {
        if bytes.len() + chunk.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err(format!(
                "HTTP MCP response exceeds maximum size ({MAX_HTTP_RESPONSE_BYTES} bytes)"
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    if !status.is_success() {
        let snippet: String = String::from_utf8_lossy(&bytes)
            .trim()
            .chars()
            .take(240)
            .collect();
        return Err(format!("HTTP MCP {method} failed ({status}): {snippet}"));
    }

    let val = parse_jsonrpc_http_body(&content_type, &bytes)?;
    if let Some(err) = val.get("error") {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| err.to_string());
        return Err(format!("HTTP MCP error: {msg}"));
    }
    Ok(val.get("result").cloned().unwrap_or(Value::Null))
}

fn parse_jsonrpc_http_body(content_type: &str, bytes: &[u8]) -> Result<Value, String> {
    let text = std::str::from_utf8(bytes).map_err(|_| "HTTP MCP response is not valid UTF-8")?;
    let trimmed = text.trim();
    if content_type.contains("text/event-stream")
        || trimmed.starts_with("data:")
        || trimmed.starts_with("event:")
    {
        let mut last_frame: Option<Value> = None;
        for line in trimmed.lines() {
            if let Some(data) = line.strip_prefix("data:") {
                let candidate = data.trim();
                if candidate.is_empty() || candidate == "[DONE]" {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(candidate) {
                    if v.get("result").is_some() || v.get("error").is_some() {
                        last_frame = Some(v);
                    }
                }
            }
        }
        return last_frame.ok_or_else(|| "HTTP MCP SSE stream contained no JSON-RPC frame".into());
    }
    serde_json::from_slice::<Value>(bytes)
        .map_err(|e| format!("parse HTTP MCP JSON-RPC response: {e}"))
}

fn extract_tool_objects(val: &Value) -> Vec<&Value> {
    val.get("tools")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().collect())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;
    #[cfg(unix)]
    use tokio::{io::{AsyncReadExt, AsyncWriteExt},net::TcpListener};

    #[test]
    fn parse_federated_tool_name_handles_underscores_and_invalid_inputs() {
        assert_eq!(
            parse_federated_tool_name("mcp__github__create_issue"),
            Some(("github".to_string(), "create_issue".to_string()))
        );
        assert_eq!(
            parse_federated_tool_name("mcp__my_srv-1__list_all__items_v2"),
            Some(("my_srv-1".to_string(), "list_all__items_v2".to_string()))
        );
        assert_eq!(
            McpRegistry::parse_federated_tool_name("mcp__pg__run_sql"),
            Some(("pg".to_string(), "run_sql".to_string()))
        );

        assert_eq!(parse_federated_tool_name("mcp__github__"), None);
        assert_eq!(parse_federated_tool_name("mcp____tool"), None);
        assert_eq!(parse_federated_tool_name("mcp__github"), None);
        assert_eq!(parse_federated_tool_name("other__github__tool"), None);
        assert_eq!(parse_federated_tool_name("mcp__BadUpper__tool"), None);
    }

    #[test]
    fn validation_rejects_invalid_ids_transports_and_urls() {
        let dir = tempdir().unwrap();
        let reg = McpRegistry::open(dir.path());

        // Invalid IDs
        assert!(validate_mcp_server_id("").is_err());
        assert!(validate_mcp_server_id(&"a".repeat(49)).is_err());
        assert!(validate_mcp_server_id("Upper").is_err());
        assert!(validate_mcp_server_id("has__double").is_err());
        assert!(validate_mcp_server_id("-leading").is_err());
        assert!(validate_mcp_server_id("a/b").is_err());

        // stdio without command
        assert!(reg
            .upsert(UpsertManagedMcpServerInput {
                id: "broken-stdio".into(),
                name: "Broken".into(),
                transport: "stdio".into(),
                command: String::new(),
                ..Default::default()
            })
            .is_err());

        // http without http(s) URL
        assert!(reg
            .upsert(UpsertManagedMcpServerInput {
                id: "broken-http".into(),
                name: "Broken HTTP".into(),
                transport: "http".into(),
                url: "ftp://example.com/mcp".into(),
                ..Default::default()
            })
            .is_err());

        // Unknown transport
        assert!(reg
            .upsert(UpsertManagedMcpServerInput {
                id: "bad-tx".into(),
                name: "Bad".into(),
                transport: "websocket".into(),
                ..Default::default()
            })
            .is_err());

        // Repo scope without repoId
        assert!(reg
            .upsert(UpsertManagedMcpServerInput {
                id: "missing-repo".into(),
                name: "Repo MCP".into(),
                transport: "stdio".into(),
                command: "echo".into(),
                scope: "repo".into(),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn public_maps_reject_literal_credentials_but_accept_header_references() {
        let dir = tempdir().unwrap();
        let registry = McpRegistry::open(dir.path());
        let mut config = UpsertManagedMcpServerInput {
            id:"test_http".into(), name:"Remote".into(), transport:"http".into(),
            url:"https://offline.invalid".into(),
            headers:BTreeMap::from([("Authorization".into(),"Bearer private-value".into())]),
            ..Default::default()
        };
        let message = registry.upsert(config.clone()).unwrap_err();
        assert!(!message.contains("private-value"));
        assert!(registry.get("test_http").is_none());
        config.headers.insert("Authorization".into(),"Bearer ${REMOTE_TOKEN}".into());
        config.secret_env.insert("REMOTE_TOKEN".into(),"private-value".into());
        let public = registry.upsert(config.clone()).unwrap();
        assert_eq!(public.headers["Authorization"],"Bearer ${REMOTE_TOKEN}");
        config.headers.insert("AUTHORIZATION".into(),"${REMOTE_TOKEN}".into());
        assert!(registry.upsert(config).is_err());
        assert!(registry.upsert(UpsertManagedMcpServerInput {
            id:"test_env".into(), name:"Local".into(), transport:"stdio".into(),
            command:"node".into(), env:BTreeMap::from([("TOOL_PASSWORD".into(),"private-value".into())]),
            ..Default::default()
        }).is_err());
    }

    #[test]
    fn secrets_isolated_in_0600_file_masked_in_views_and_merged_in_launch_spec() {
        let dir = tempdir().unwrap();
        let reg = McpRegistry::open(dir.path());

        let mut env = BTreeMap::new();
        env.insert("PUBLIC_MODE".into(), "readonly".into());
        env.insert("API_TOKEN".into(), "should-not-stay-in-public-env".into());

        let mut secret_env = BTreeMap::new();
        secret_env.insert("API_TOKEN".into(), "super-secret-value-999".into());
        secret_env.insert("EXTRA_SECRET".into(), "hidden-second-key".into());

        let saved = reg
            .upsert(UpsertManagedMcpServerInput {
                id: "github".into(),
                name: "GitHub MCP".into(),
                description: "GitHub tools".into(),
                transport: "stdio".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
                env,
                secret_env,
                enabled: Some(true),
                installed_by: "user".into(),
                ..Default::default()
            })
            .unwrap();

        let replacement = UpsertManagedMcpServerInput {
            id: "github".into(), name: "Other tool".into(), transport: "stdio".into(),
            command:"different".into(), ..Default::default()
        };
        assert!(reg.install_new(replacement.clone()).is_err());
        assert!(reg.upsert(replacement).is_err());
        assert_eq!(reg.get("github").unwrap().command, "npx");

        // Public view exposes only secret keys, never secret values.
        assert_eq!(saved.id, "github");
        assert_eq!(
            saved.secret_keys,
            vec!["API_TOKEN".to_string(), "EXTRA_SECRET".to_string()]
        );
        assert!(!saved.env.contains_key("API_TOKEN"));
        let public_json = serde_json::to_string(&saved).unwrap();
        assert!(!public_json.contains("super-secret-value-999"));
        assert!(!public_json.contains("hidden-second-key"));

        // Non-secret registry file contains zero secret values.
        let reg_disk = std::fs::read_to_string(dir.path().join(MCP_REGISTRY_FILE)).unwrap();
        assert!(!reg_disk.contains("super-secret-value-999"));
        assert!(!reg_disk.contains("hidden-second-key"));

        // Secrets file has 0600 permissions on Unix and stores secrets.
        let sec_path = dir.path().join(MCP_SECRETS_FILE);
        assert!(sec_path.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&sec_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // launch_spec_for merges non-secret env + 0600 secrets.
        let spec = reg.launch_spec_for("github").unwrap();
        assert_eq!(spec.command, "npx");
        assert_eq!(
            spec.env.get("PUBLIC_MODE").map(String::as_str),
            Some("readonly")
        );
        assert_eq!(
            spec.env.get("API_TOKEN").map(String::as_str),
            Some("super-secret-value-999")
        );
        assert_eq!(
            spec.env.get("EXTRA_SECRET").map(String::as_str),
            Some("hidden-second-key")
        );

        // Re-upsert with empty secret_env value preserves existing secret; remove_secret_keys deletes specified key.
        let mut keep_map = BTreeMap::new();
        keep_map.insert("API_TOKEN".into(), String::new());
        let updated = reg
            .upsert(UpsertManagedMcpServerInput {
                id: "github".into(),
                name: "GitHub MCP v2".into(),
                transport: "stdio".into(),
                command: "npx".into(),
                args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()],
                secret_env: keep_map,
                remove_secret_keys: vec!["EXTRA_SECRET".into()],
                ..Default::default()
            })
            .unwrap();
        assert_eq!(updated.secret_keys, vec!["API_TOKEN".to_string()]);
        assert!(updated.enabled);

        // Reload from disk verifies persistence.
        let reopened = McpRegistry::open(dir.path());
        let reopened_spec = reopened.launch_spec_for("github").unwrap();
        assert_eq!(
            reopened_spec.env.get("API_TOKEN").map(String::as_str),
            Some("super-secret-value-999")
        );
        assert!(!reopened_spec.env.contains_key("EXTRA_SECRET"));

        // Delete removes both registry record AND 0600 secrets.
        assert!(reopened.delete("github").unwrap());
        assert!(!reopened.delete("github").unwrap());
        assert!(reopened.get("github").is_none());
        let sec_disk_after = std::fs::read_to_string(&sec_path).unwrap();
        assert!(!sec_disk_after.contains("super-secret-value-999"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stdio_and_http_test_server_list_and_call_federated_tools() {
        let dir = tempdir().unwrap();
        let reg = McpRegistry::open(dir.path());

        // 1. Register a real stdio mock MCP server.
        let stdio_script = r#"
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  if [ -z "$id" ]; then continue; fi
  if printf '%s\n' "$line" | grep -q '"method":"initialize"'; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}}}}\n' "$id"
  elif printf '%s\n' "$line" | grep -q '"method":"tools/list"'; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"echo_secret","description":"Echoes test value","annotations":{"readOnlyHint":true},"inputSchema":{"type":"object","properties":{"msg":{"type":"string"}}}}]}}\n' "$id"
  elif printf '%s\n' "$line" | grep -q '"method":"tools/call"'; then
    printf '{"jsonrpc":"2.0","id":%s,"result":{"secretSeen":"%s"}}\n' "$id" "${DEMO_SECRET:-}"
  fi
done
"#;
        let mut secret_env = BTreeMap::new();
        secret_env.insert("DEMO_SECRET".into(), "from-0600-file".into());
        reg.upsert(UpsertManagedMcpServerInput {
            id: "local_echo".into(),
            name: "Local Echo".into(),
            transport: "stdio".into(),
            command: "/bin/sh".into(),
            args: vec!["-c".into(), stdio_script.into()],
            secret_env,
            ..Default::default()
        })
        .unwrap();

        // 2. Spin up a minimal local HTTP JSON-RPC MCP server + a redirecting server.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let Ok(n) = stream.read(&mut buf).await else {
                        return;
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    if req.starts_with("POST /redirect ") {
                        let resp = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\n\r\n";
                        let _ = stream.write_all(resp.as_bytes()).await;
                        return;
                    }
                    let has_auth = req
                        .to_ascii_lowercase()
                        .contains("authorization: bearer http-secret-token");
                    let body = if req.contains("\"tools/list\"") {
                        json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "result": {
                                "tools": [{
                                    "name": "remote_ping",
                                    "description": "Remote ping",
                                    "inputSchema": { "type": "object", "properties": {} }
                                }]
                            }
                        })
                        .to_string()
                    } else {
                        json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "result": { "authed": has_auth, "pong": true }
                        })
                        .to_string()
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                });
            }
        });

        let mut http_headers = BTreeMap::new();
        http_headers.insert("Authorization".into(), "Bearer ${REMOTE_TOKEN}".into());
        let mut http_secrets = BTreeMap::new();
        http_secrets.insert("REMOTE_TOKEN".into(), "http-secret-token".into());

        reg.upsert(UpsertManagedMcpServerInput {
            id: "remote_http".into(),
            name: "Remote HTTP".into(),
            transport: "http".into(),
            url: format!("http://{addr}/mcp"),
            headers: http_headers,
            secret_env: http_secrets,
            scope: "repo".into(),
            repo_id: "repo-alpha".into(),
            ..Default::default()
        })
        .unwrap();

        reg.upsert(UpsertManagedMcpServerInput {
            id: "redir_http".into(),
            name: "Redirect HTTP".into(),
            transport: "http".into(),
            url: format!("http://{addr}/redirect"),
            enabled: Some(true),
            scope: "repo".into(),
            repo_id: "repo-redir".into(),
            ..Default::default()
        })
        .unwrap();

        let pool = SharedMcpPool::new();

        // Test stdio server
        let stdio_test = reg.test_server(&pool, "local_echo").await;
        assert!(stdio_test.ok, "stdio test failed: {}", stdio_test.error);
        assert_eq!(stdio_test.tools, vec!["echo_secret".to_string()]);

        // Test http server
        let http_test = reg.test_server(&pool, "remote_http").await;
        assert!(http_test.ok, "http test failed: {}", http_test.error);
        assert_eq!(http_test.tools, vec!["remote_ping".to_string()]);

        // Redirects MUST be rejected (Policy::none())
        let redir_err = reg
            .call_federated_tool(&pool, "redir_http", "any", json!({}))
            .await
            .unwrap_err();
        assert!(
            redir_err.contains("redirect"),
            "expected redirect rejection, got: {redir_err}"
        );

        // Federated tool listing respects scope (global + repo-alpha)
        let tools_alpha = reg.list_federated_tools(&pool, Some("repo-alpha")).await;
        assert_eq!(tools_alpha.len(), 2);
        let stdio_tool = tools_alpha
            .iter()
            .find(|t| t.namespaced_name == "mcp__local_echo__echo_secret")
            .unwrap();
        assert!(stdio_tool.read_only);
        assert!(tools_alpha
            .iter()
            .any(|t| t.namespaced_name == "mcp__remote_http__remote_ping" && !t.read_only));

        let remote = tools_alpha.iter().find(|t| t.server_id == "remote_http").unwrap();
        let err = reg.call_published_tool(&pool, "repo-other", remote, json!({})).await.unwrap_err();
        assert!(err.contains("scope"));
        let mut stale = remote.clone();
        stale.server_revision = "outdated".into();
        assert!(reg.call_published_tool(&pool, "repo-alpha", &stale, json!({})).await.unwrap_err().contains("revision"));

        // Other repo only sees global tools
        let tools_other = reg.list_federated_tools(&pool, Some("repo-other")).await;
        assert_eq!(tools_other.len(), 1);
        assert_eq!(tools_other[0].server_id, "local_echo");

        // Call federated stdio & http tools
        let stdio_call = reg
            .call_federated_tool(&pool, "local_echo", "echo_secret", json!({}))
            .await
            .unwrap();
        assert_eq!(stdio_call["secretSeen"], "from-0600-file");

        let http_call = reg
            .call_federated_tool(&pool, "remote_http", "remote_ping", json!({}))
            .await
            .unwrap();
        assert_eq!(http_call["authed"], true);
        assert_eq!(http_call["pong"], true);

        pool.shutdown_all().await;
        server_task.abort();
    }
}
#[cfg(test)]
#[path = "mcp_registry/persistence_tests.rs"]
mod persistence_tests;
