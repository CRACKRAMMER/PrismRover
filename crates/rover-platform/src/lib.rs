//! Build-time trusted Platform 1.4 product manifest, role/profile permissions,
//! frozen context `Snapshot` validation, JSON Schema tool registry, and
//! SHA-256 verified extension service pool (`rpc1` and `mcp`).
//!
//! Shared identically by PrismRover and derived products such as BI Harness.

pub mod adapter_guard;
pub mod cli_env;
pub mod package;
pub mod process;
pub mod schema;
pub mod service;

pub use service::{ServiceDataBinding, SERVICE_DATA_BINDING_SCHEMA_VERSION};

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;
use thiserror::Error;

const EMBEDDED_PRODUCT_JSON: &str = include_str!("../product.json");

static TOOL_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$").expect("static tool id regex"));
pub(crate) static BINARY_NAME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]+(\.exe)?$").expect("static binary name regex"));

#[derive(Debug, Error)]
pub enum PlatformError {
    #[error("{0}")]
    Invalid(String),
    #[error("tool unavailable")]
    ToolUnavailable,
    #[error("service manager closed")]
    Closed,
    #[error("service error: {0}")]
    ServiceError(String),
    #[error("service transport error: {0}")]
    ServiceTransport(String),
    #[error("timed out")]
    Timeout,
    #[error("authorization denied: {0}")]
    Unauthorized(String),
}

pub type PlatformResult<T> = Result<T, PlatformError>;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    #[serde(default)]
    pub coding_agents: bool,
    #[serde(default)]
    pub git: bool,
    #[serde(default)]
    pub worktree: bool,
    #[serde(default)]
    pub remote_access: bool,
    #[serde(default)]
    pub automation: bool,
    #[serde(default)]
    pub terminal: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub local_actions: bool,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub instructions: String,
    #[serde(default)]
    pub tools: Vec<String>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub contexts: Vec<String>,
    #[serde(default)]
    pub input_per_million: f64,
    #[serde(default)]
    pub output_per_million: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Service {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub binary: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub protocol: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub service: String,
    #[serde(default)]
    pub method: String,
    #[serde(default)]
    pub permission: String,
    #[serde(default)]
    pub risk: String,
    #[serde(default)]
    pub parameters: Map<String, Value>,
    #[serde(default)]
    pub ui: bool,
    #[serde(default)]
    pub agent: bool,
    #[serde(default)]
    pub workflow: bool,
    #[serde(default)]
    pub write: bool,
    #[serde(default)]
    pub approval_fields: Vec<String>,
    #[serde(default)]
    pub timeout_sec: i32,
    #[serde(skip)]
    pub(crate) compiled_schema: Option<Arc<schema::CompiledSchema>>,
    #[serde(skip)]
    pub(crate) revision: u64,
}

impl Tool {
    pub fn revision(&self)->u64{ self.revision }
    pub fn wire_name(&self) -> String {
        self.id.replace('.', "__")
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default)]
    pub workspace_id: String,
    #[serde(default)]
    pub thread_id: String,
    #[serde(default)]
    pub values: HashMap<String, Value>,
}

#[derive(Debug, Clone, Default)]
pub struct Scope {
    pub workspace: String,
    pub thread: String,
    pub root: String,
    pub context: Option<Snapshot>,
}

/// Stable, path- and binary-independent storage identity for plugin/service data.
///
/// Passed alongside [`Scope`] so persistent plugin data directories depend strictly on
/// stable identifiers (`project_id`, fallback `scope.workspace`, optional `dataset_id`)
/// rather than binary SHA-256 hashes or mutable filesystem paths (`scope.root`).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DataIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dataset_id: Option<String>,
}

impl DataIdentity {
    pub fn project(project_id: impl Into<String>) -> Self {
        Self {
            project_id: Some(project_id.into()),
            dataset_id: None,
        }
    }

    pub fn project_dataset(
        project_id: impl Into<String>,
        dataset_id: impl Into<String>,
    ) -> Self {
        Self {
            project_id: Some(project_id.into()),
            dataset_id: Some(dataset_id.into()),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Product {
    #[serde(default)]
    pub product_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub default_role: String,
    #[serde(default)]
    pub default_agent: String,
    #[serde(default)]
    pub default_workspace: String,
    #[serde(default)]
    pub features: Features,
    #[serde(default)]
    pub agents: Vec<Profile>,
    #[serde(default)]
    pub services: Vec<Service>,
    #[serde(default)]
    pub tools: Vec<Tool>,
    #[serde(default)]
    pub contexts: Vec<String>,
    #[serde(default)]
    pub workspace_kinds: Vec<String>,
    #[serde(default)]
    pub extensions: Vec<String>,
}

impl Product {
    /// Parses the default build-time embedded PrismRover `product.json`.
    pub fn embedded_prism_rover() -> Self {
        Self::from_json(EMBEDDED_PRODUCT_JSON).expect("embedded products/prism-rover/product.json must be valid")
    }

    pub fn from_json(raw: &str) -> PlatformResult<Self> {
        let p: Product = serde_json::from_str(raw)
            .map_err(|e| PlatformError::Invalid(format!("invalid product profile: {e}")))?;
        if p.product_id.len()>96 || p.product_id.starts_with('.') || p.product_id.contains("..")
            || !p.product_id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !p.product_id.bytes().all(|c|c.is_ascii_alphanumeric()||matches!(c,b'-'|b'_'|b'.')) {
            return Err(PlatformError::Invalid("missing productId".to_string()));
        }
        Ok(p)
    }

    pub fn profile(&self, id: &str) -> Option<&Profile> {
        self.agents.iter().find(|a| a.id == id)
    }

    /// Enforces frozen context `Snapshot` boundaries (<= 16 KiB, matching
    /// workspace/thread, allowed by both product and agent role profile, JSON objects only).
    pub fn validate_snapshot(
        &self,
        snapshot: Option<&Snapshot>,
        workspace: &str,
        thread: &str,
        agent: &str,
    ) -> PlatformResult<()> {
        let Some(s) = snapshot else {
            return Ok(());
        };
        let encoded = serde_json::to_vec(s)
            .map_err(|_| PlatformError::Invalid("invalid context scope or size".to_string()))?;
        if encoded.len() > 16_384
            || s.workspace_id != workspace
            || s.thread_id != thread
            || thread.is_empty()
            || s.values.is_empty()
        {
            return Err(PlatformError::Invalid(
                "invalid context scope or size".to_string(),
            ));
        }
        let Some(profile) = self.profile(agent) else {
            return Err(PlatformError::Invalid(
                "agent does not support extension context".to_string(),
            ));
        };
        for (k, v) in &s.values {
            if !self.contexts.contains(k) || !profile.contexts.contains(k) || !v.is_object() {
                return Err(PlatformError::Invalid(
                    "unsupported context provider".to_string(),
                ));
            }
        }
        Ok(())
    }

    /// Returns whether the product's enabled feature flags allow invoking `method`.
    pub fn allows(&self, method: &str) -> bool {
        let f = &self.features;
        let prefix = method.split('.').next().unwrap_or("");
        match prefix {
            "git" | "checkpoint" | "review" => return f.git,
            "racing" => return f.git && f.worktree,
            "worktree" => return method == "worktree.list" || (f.git && f.worktree),
            "pty" => return f.terminal,
            "ssh" | "port" | "pair" | "device" | "wol" => {
                return method == "device.access" || f.remote_access;
            }
            "automation" | "browser" => return f.automation,
            _ => {}
        }
        if method == "agent.saveProvider" || method == "agent.deleteProvider" {
            return f.coding_agents;
        }
        if method == "engine.setRemote" || method == "engine.coordinate" {
            return f.remote_access;
        }
        true
    }
}

struct RegistryInner {
    tools: HashMap<String, Tool>,
    disabled: HashSet<String>,
    changes:HashMap<String,tokio::sync::watch::Sender<u64>>,
    next_rev: u64,
}

pub struct Registry {
    inner: RwLock<RegistryInner>,
}

impl Default for Registry {
    fn default() -> Self {
        Self::new()
    }
}

impl Registry {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(RegistryInner {
                tools: HashMap::new(),
                disabled: HashSet::new(),
                changes: HashMap::new(),
                next_rev: 1,
            }),
        }
    }

    pub fn register(&self, mut tool: Tool) -> PlatformResult<()> {
        let risk_ok = matches!(tool.risk.as_str(), "read" | "write" | "high");
        let type_is_object = tool
            .parameters
            .get("type")
            .and_then(Value::as_str)
            == Some("object");
        if !TOOL_ID_RE.is_match(&tool.id)
            || tool.id.contains("__")
            || tool.wire_name().len() > 64
            || !TOOL_ID_RE.is_match(&tool.permission)
            || !type_is_object
            || tool.timeout_sec < 0
            || tool.timeout_sec > 60
            || !risk_ok
            || tool.write != (tool.risk != "read")
            || (!tool.agent && !tool.ui && !tool.workflow)
        {
            return Err(PlatformError::Invalid(format!(
                "invalid tool declaration: {}",
                tool.id
            )));
        }

        let compiled = schema::CompiledSchema::compile(&Value::Object(tool.parameters.clone()))
            .map_err(PlatformError::Invalid)?;
        tool.compiled_schema = Some(Arc::new(compiled));

        let mut guard = self.inner.write().expect("registry lock poisoned");
        if guard.tools.contains_key(&tool.id) {
            return Err(PlatformError::Invalid("duplicate tool".to_string()));
        }
        tool.revision = guard.next_rev;
        guard.next_rev += 1;
        guard.changes.insert(tool.id.clone(), tokio::sync::watch::channel(tool.revision).0);
        guard.tools.insert(tool.id.clone(), tool);
        Ok(())
    }

    pub fn unregister(&self, id: &str) {
        let mut guard = self.inner.write().expect("registry lock poisoned");
        guard.changes.remove(id);
        guard.tools.remove(id);
        guard.disabled.remove(id);
    }

    pub fn enable(&self, id: &str, on: bool) {
        let mut guard = self.inner.write().expect("registry lock poisoned");
        if guard.tools.contains_key(id) && on == guard.disabled.contains(id) {
            if on {
                guard.disabled.remove(id);
            } else {
                guard.disabled.insert(id.to_string());
            }
            // An off/on cycle invalidates leases even if the schema did not change.
            let revision = guard.next_rev;
            guard.next_rev += 1;
            if let Some(tool) = guard.tools.get_mut(id) {tool.revision=revision;}
            if let Some(signal)=guard.changes.get(id){signal.send_replace(revision);}
        }
    }

    pub fn lookup(&self, id: &str) -> Option<Tool> {
        let guard = self.inner.read().expect("registry lock poisoned");
        if guard.disabled.contains(id) {
            return None;
        }
        guard.tools.get(id).cloned()
    }

    fn lease(&self,tool:&Tool)-> PlatformResult<tokio::sync::watch::Receiver<u64>>{
        let state=self.inner.read().map_err(|_|PlatformError::Closed)?;
        if state.disabled.contains(&tool.id)||state.tools.get(&tool.id).is_none_or(|active|active.revision!=tool.revision){
            return Err(PlatformError::ToolUnavailable)
        }
        state.changes.get(&tool.id).map(|tx|tx.subscribe()).ok_or(PlatformError::ToolUnavailable)
    }

    pub fn list_for_profile(&self, profile: &Profile) -> Vec<Tool> {
        let mut out = Vec::new();
        for id in &profile.tools {
            if let Some(t) = self.lookup(id) {
                if t.agent {
                    out.push(t);
                }
            }
        }
        out
    }
}

pub struct Host {
    pub registry: Registry,
    product: Product,
    services: HashMap<String, Service>,
    pool: Arc<service::WorkerPool>,
}

impl Host {
    pub fn new(product: Product, data_dir: PathBuf) -> PlatformResult<Self> {
        Self::new_with_binary_dir(product, data_dir, None)
    }

    /// Creates a Host whose sidecar binaries are resolved from `binary_dir`
    /// (defaults to the directory containing the current executable when `None`).
    pub fn new_with_binary_dir(
        product: Product,
        data_dir: PathBuf,
        binary_dir: Option<PathBuf>,
    ) -> PlatformResult<Self> {
        let mut services = HashMap::new();
        for s in &product.services {
            if services.contains_key(&s.id)
                || !TOOL_ID_RE.is_match(&s.id)
                || !BINARY_NAME_RE.is_match(&s.binary)
                || s.sha256.len() != 64 || !s.sha256.bytes().all(|c|c.is_ascii_hexdigit())
                || (s.protocol != "rpc1" && s.protocol != "mcp")
            {
                return Err(PlatformError::Invalid(format!("invalid service: {}", s.id)));
            }
            services.insert(s.id.clone(), s.clone());
        }

        let registry = Registry::new();
        for t in &product.tools {
            if !services.contains_key(&t.service) || t.method.is_empty() {
                return Err(PlatformError::Invalid("unknown tool service".to_string()));
            }
            registry.register(t.clone())?;
        }

        let mut seen = HashSet::new();
        for a in &product.agents {
            if !TOOL_ID_RE.is_match(&a.id) || !seen.insert(a.id.clone()) || a.name.trim().is_empty()
            {
                return Err(PlatformError::Invalid(
                    "invalid or duplicate agent".to_string(),
                ));
            }
            if registry.list_for_profile(a).len() != a.tools.len() {
                return Err(PlatformError::Invalid(
                    "invalid profile tool list".to_string(),
                ));
            }
        }

        let pool = Arc::new(service::WorkerPool::new(
            product.product_id.clone(),
            data_dir,
            binary_dir,
        ));
        Ok(Self {
            registry,
            product,
            services,
            pool,
        })
    }

    pub fn product(&self) -> &Product {
        &self.product
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    /// Validates arguments against the compiled schema, authorizes execution,
    /// re-verifies the tool was neither disabled nor replaced during approval,
    /// and invokes the verified extension service with timeout enforcement.
    pub async fn execute<F, Fut>(
        &self,
        scope: &Scope,
        tool: &Tool,
        args: &Map<String, Value>,
        authorize: F,
    ) -> PlatformResult<Value>
    where
        F: FnOnce(&Tool) -> Fut,
        Fut: std::future::Future<Output = PlatformResult<()>>,
    {
        self.execute_with_identity(scope, &DataIdentity::default(), tool, args, authorize)
            .await
    }

    /// Like [`Host::execute`], with an explicit stable [`DataIdentity`] (`project_id` / `dataset_id`).
    pub async fn execute_with_identity<F, Fut>(
        &self,
        scope: &Scope,
        identity: &DataIdentity,
        tool: &Tool,
        args: &Map<String, Value>,
        authorize: F,
    ) -> PlatformResult<Value>
    where
        F: FnOnce(&Tool) -> Fut,
        Fut: std::future::Future<Output = PlatformResult<()>>,
    {
        // The caller may hold a stale or mutated clone. Authorize and invoke
        // only the registration looked up by the host.
        let registered = self.registry.lookup(&tool.id)
            .filter(|current|current.revision==tool.revision)
            .ok_or(PlatformError::ToolUnavailable)?;
        let tool=&registered;
        if scope.context.as_ref().is_some_and(|snapshot|
            scope.thread.is_empty() || snapshot.thread_id!=scope.thread || snapshot.workspace_id!=scope.workspace ||
            snapshot.values.is_empty() || snapshot.values.iter().any(|(key,v)| !self.product.contexts.contains(key) || !v.is_object()) ||
            serde_json::to_vec(snapshot).map_or(true,|data|data.len()>16_384)) {
            return Err(PlatformError::Invalid("invalid tool context".into()));
        }
        if serde_json::to_vec(args).map_or(true,|data|data.len()>1_048_576){
            return Err(PlatformError::Invalid("tool input too large".into()));
        }
        let Some(schema) = &tool.compiled_schema else {
            return Err(PlatformError::Invalid("invalid execution scope".to_string()));
        };
        if scope.workspace.is_empty() || scope.root.is_empty() {
            return Err(PlatformError::Invalid("invalid execution scope".to_string()));
        }
        let args_val = Value::Object(args.clone());
        if let Err(err) = schema.validate(&args_val) {
            return Err(PlatformError::Invalid(format!(
                "invalid arguments for {}: {err}",
                tool.id
            )));
        }

        let mut lease=self.registry.lease(tool)?;
        tokio::select!{
            biased;
            _=lease.changed()=>return Err(PlatformError::ToolUnavailable),
            result=authorize(tool)=>result?,
        }
        // Reacquire under the registry lock after waiting, including ABA
        // disable/enable and replacement while the approval was visible.
        let mut lease=self.registry.lease(tool)?;

        let svc = self
            .services
            .get(&tool.service)
            .ok_or_else(|| PlatformError::Invalid("unknown tool service".to_string()))?;
        let timeout_sec = if tool.timeout_sec == 0 {
            30
        } else {
            tool.timeout_sec as u64
        };
        tokio::select!{
            biased;
            _=lease.changed()=>Err(PlatformError::ToolUnavailable),
            result=self.pool.invoke_with_identity(scope,identity,svc,&tool.method,args,Duration::from_secs(timeout_sec))=>{
                self.registry.lease(tool)?;
                result
            }
        }
    }

    #[cfg(all(unix, test))]
    async fn invoke_service(
        &self,
        scope: &Scope,
        svc: &Service,
        method: &str,
        args: &Map<String, Value>,
        timeout: Duration,
    ) -> PlatformResult<Value> {
        self.pool
            .invoke_with_identity(scope, &DataIdentity::default(), svc, method, args, timeout)
            .await
    }

    /// Invokes a verified extension service with an explicit stable [`DataIdentity`]
    /// so persistent plugin storage is decoupled from binary SHA-256 and directory paths.
    #[cfg(all(unix, test))]
    async fn invoke_service_with_identity(
        &self,
        scope: &Scope,
        identity: &DataIdentity,
        svc: &Service,
        method: &str,
        args: &Map<String, Value>,
        timeout: Duration,
    ) -> PlatformResult<Value> {
        self.pool
            .invoke_with_identity(scope, identity, svc, method, args, timeout)
            .await
    }

    /// Computes the deterministic persistent data directory for a service and stable identity.
    pub fn resolve_data_dir(
        &self,
        service_id: &str,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<PathBuf> {
        self.pool.resolve_stable_data_dir(service_id, scope, identity)
    }

    /// Reads the `binding.json` metadata for a service's stable project (and optional dataset), if present.
    pub fn read_data_binding(
        &self,
        service_id: &str,
        stable_project_id: &str,
        dataset_id: Option<&str>,
    ) -> PlatformResult<Option<ServiceDataBinding>> {
        self.pool
            .read_data_binding(service_id, stable_project_id, dataset_id)
    }

    /// Verifies that `binding.json` for the given service and scope matches the expected
    /// project identity, schema version, and root path (failing closed on mismatch).
    pub fn verify_data_binding(
        &self,
        service_id: &str,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<ServiceDataBinding> {
        self.pool.verify_data_binding(service_id, scope, identity)
    }

    /// Explicitly relocates a project's persistent plugin data binding (`last_root` in `binding.json`)
    /// from `old_project_id_or_root` to `new_root` while keeping the exact same `stable_data_dir`.
    pub async fn relocate_project_data(
        &self,
        service_id: &str,
        old_project_id_or_root: &str,
        new_root: &str,
    ) -> PlatformResult<ServiceDataBinding> {
        self.pool
            .relocate_project_data(service_id, old_project_id_or_root, new_root)
            .await
    }

    /// Explicitly binds/migrates a legacy `services/<hash>` directory into the stable
    /// `plugin-data/<service>/<sha256(project_id)>` layout and writes `binding.json`.
    pub fn migrate_legacy_data_dir(
        &self,
        legacy_dir: &Path,
        svc: &Service,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<ServiceDataBinding> {
        self.pool
            .migrate_legacy_data_dir(legacy_dir, svc, scope, identity)
    }
}
