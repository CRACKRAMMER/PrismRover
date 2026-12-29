//! Workspace-isolated, SHA-256 verified extension service process pool
//! supporting Platform 1.4 `rpc1` and MCP (`2025-06-18`) over stdio.
//!
//! Process identity keys (runtime caching & binary verification) are strictly
//! separated from persistent plugin data directories, which are keyed ONLY on
//! stable identifiers (`service_id`, `project_id` / fallback `workspace`, optional
//! `dataset_id`) and guarded by `binding.json` so binary upgrades, rollbacks,
//! and explicit project directory relocations never silently spawn against an
//! empty data directory.

use crate::{DataIdentity, PlatformError, PlatformResult, Scope, Service};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, ChildStdout, Command};
use crate::process::ProcessTree;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const BINDING_FILE_NAME: &str = "binding.json";

pub const SERVICE_DATA_BINDING_SCHEMA_VERSION: u32 = 1;

/// Persistent binding metadata stored in `<stable_data_dir>/binding.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceDataBinding {
    pub schema_version: u32,
    #[serde(default)]
    pub product_id: String,
    pub service_id: String,
    pub project_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dataset_id: Option<String>,
    pub workspace: String,
    pub last_root: String,
    pub last_binary_sha256: String,
    pub data_dir: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migrated_from_legacy: Option<String>,
}

fn sanitize_id_segment(raw: &str) -> PlatformResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(PlatformError::Invalid(
            "service identifier cannot be empty".to_string(),
        ));
    }
    let cleaned: String = trimmed
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned == "." || cleaned == ".." || cleaned.contains("..") {
        return Err(PlatformError::Invalid(format!(
            "invalid service identifier for data directory: {raw}"
        )));
    }
    Ok(cleaned)
}

fn normalize_root_path(root: &str) -> String {
    let trimmed = root.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        if trimmed.starts_with('/') {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    } else if stripped.len() == 2 && stripped.as_bytes()[1] == b':' {
        // Keep Windows drive roots like `C:\` normalized.
        format!("{stripped}\\")
    } else {
        stripped.to_string()
    }
}

fn resolve_stable_project_id(
    scope: &Scope,
    identity: Option<&DataIdentity>,
) -> PlatformResult<String> {
    if let Some(pid) = identity
        .and_then(|id| id.project_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(pid.to_string());
    }
    let ws = scope.workspace.trim();
    if !ws.is_empty() {
        return Ok(ws.to_string());
    }
    Err(PlatformError::Invalid(
        "stable project_id or workspace identifier is required for plugin data storage".to_string(),
    ))
}

fn normalize_dataset_id(identity: Option<&DataIdentity>) -> Option<String> {
    identity
        .and_then(|id| id.dataset_id.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn compute_legacy_key(svc: &Service, scope: &Scope) -> String {
    let key_input = format!(
        "{}\0{}\0{}\0{}\0{}",
        svc.id, svc.protocol, svc.sha256, scope.workspace, scope.root
    );
    hex::encode(Sha256::digest(key_input.as_bytes()))
}

fn compute_process_key(
    svc: &Service,
    scope: &Scope,
    stable_project_id: &str,
    dataset_id: Option<&str>,
) -> String {
    let key_input = format!(
        "{}\0{}\0{}\0{}\0{}\0{}\0{}",
        svc.id,
        svc.protocol,
        svc.sha256,
        scope.workspace,
        normalize_root_path(&scope.root),
        stable_project_id,
        dataset_id.unwrap_or(""),
    );
    hex::encode(Sha256::digest(key_input.as_bytes()))
}

// Directory identities are host-owned. Do not follow links inside service
// data or metadata directories, even for a read-only preflight.
fn guard_path(root:&Path,path:&Path)->PlatformResult<()>{
    let invalid=||PlatformError::Invalid("unsafe plugin data path".into());
    let rest=path.strip_prefix(root).map_err(|_|invalid())?;
    let mut current=root.to_path_buf();
    for segment in rest.components(){
        let std::path::Component::Normal(component)=segment else{return Err(invalid())};
        current.push(component);
        match std::fs::symlink_metadata(&current){
            Ok(m) if m.is_symlink()||(!m.is_dir()&&!m.is_file())=>return Err(invalid()),
            Err(err) if err.kind()!=std::io::ErrorKind::NotFound=>return Err(invalid()),
            _=>{}
        }
    }
    Ok(())
}

fn dir_has_entries(path: &Path) -> std::io::Result<bool> {
    let mut it = std::fs::read_dir(path)?;
    Ok(it.next().is_some())
}

fn copy_legacy(src:&Path,dst:&Path,depth:usize)->std::io::Result<()>{
    if depth>64 || !src.symlink_metadata()?.is_dir(){
        return Err(std::io::Error::other("unsafe legacy tree"));
    }
    for entry in std::fs::read_dir(src)?{
        let entry=entry?;
        let file_type=entry.file_type()?;
        let to=dst.join(entry.file_name());
        if file_type.is_dir(){
            std::fs::create_dir(&to)?;
            copy_legacy(&entry.path(),&to,depth+1)?;
        }else if file_type.is_file() && (depth>0||entry.file_name()!=BINDING_FILE_NAME){
            let expected=entry.metadata()?.len();
            if std::fs::copy(entry.path(),&to)?!=expected{
                return Err(std::io::Error::other("incomplete copy"));
            }
        }else{return Err(std::io::Error::other("unsafe entry in legacy data"))}
    }
    Ok(())
}

// Migrate from a private copy; never remove a legacy dataset or silently
// skip an unsupported link. Only publish a complete copy on the same disk.
fn stage_legacy(legacy_dir:&Path,stable_dir:&Path)->PlatformResult<()>{
    let fail=||PlatformError::Invalid("could not stage legacy service data, original kept".into());
    let parent=stable_dir.parent().ok_or_else(fail)?;
    std::fs::create_dir_all(parent).map_err(|_|fail())?;
    let stage=tempfile::tempdir_in(parent).map_err(|_|fail())?;
    copy_legacy(legacy_dir,stage.path(),0).map_err(|_|fail())?;
    if stable_dir.try_exists().map_err(|_|fail())?{return Err(fail())}
    std::fs::rename(stage.path(),stable_dir).map_err(|_|fail())?;
    Ok(())
}

fn read_binding_file(binding_path: &Path) -> PlatformResult<ServiceDataBinding> {
    if !binding_path.symlink_metadata().is_ok_and(|m|m.is_file()&&m.len()<=65536){
        return Err(PlatformError::Invalid("invalid service data binding".into()));
    }
    let raw = std::fs::read_to_string(binding_path).map_err(|e| {
        PlatformError::Invalid(format!(
            "failed to read service data binding at {}: {e}",
            binding_path.display()
        ))
    })?;
    let binding: ServiceDataBinding = serde_json::from_str(&raw).map_err(|e| {
        PlatformError::Invalid(format!(
            "corrupt service data binding at {}: {e}",
            binding_path.display()
        ))
    })?;
    if binding.schema_version > SERVICE_DATA_BINDING_SCHEMA_VERSION {
        return Err(PlatformError::Invalid(format!(
            "service data binding schema version {} at {} is newer than supported version {}; refusing to overwrite",
            binding.schema_version,
            binding_path.display(),
            SERVICE_DATA_BINDING_SCHEMA_VERSION
        )));
    }
    Ok(binding)
}

fn write_binding_file_atomic(
    binding_path: &Path,
    binding: &ServiceDataBinding,
) -> PlatformResult<()> {
    let payload = serde_json::to_string_pretty(binding)
        .map_err(|e| PlatformError::Invalid(format!("failed to serialize binding.json: {e}")))?;
    use std::io::Write;
    let fail=||PlatformError::Invalid("failed to commit plugin metadata".into());
    let mut tmp=tempfile::NamedTempFile::new_in(binding_path.parent().ok_or_else(fail)?).map_err(|_|fail())?;
    tmp.write_all(payload.as_bytes()).map_err(|_|fail())?;
    tmp.as_file().sync_all().map_err(|_|fail())?;
    tmp.persist(binding_path).map_err(|_|fail())?;
    Ok(())
}

// Drop of a File alone can keep a Unix lock alive until every transient
// duplicate created by concurrent forks reaches exec. Unlock explicitly.
struct DatasetLease(std::fs::File);

impl Drop for DatasetLease {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

struct RunningChild {
    child: ProcessTree,
    owner: DatasetLease,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    seq: u64,
}

impl RunningChild {
    async fn stop(self) {
        drop(self.stop_with_lease().await);
    }

    async fn stop_with_lease(mut self) -> DatasetLease {
        drop(self.stdin);
        self.child.kill_and_wait().await;
        self.owner
    }

    async fn request(&mut self, method: &str, params: Value) -> PlatformResult<Value> {
        self.seq += 1;
        let expected_id = self.seq;
        let mut line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": expected_id,
            "method": method,
            "params": params,
        }))
        .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;

        use tokio::io::AsyncReadExt;
        const MAX_FRAME:u64=4*1024*1024;
        let mut buf = String::new();
        let mut frames=0;
        loop {
            buf.clear();
            let n = (&mut self.stdout).take(MAX_FRAME+1).read_line(&mut buf)
                .await
                .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
            frames+=1;
            if n == 0 || n as u64>MAX_FRAME || !buf.ends_with('\n') || frames>128 {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            }
            let Ok(resp) = serde_json::from_str::<Value>(buf.trim()) else {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            };
            if resp.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
                return Err(PlatformError::ServiceTransport(
                    "service disconnected or invalid response".to_string(),
                ));
            }
            if resp.get("id").is_none() && resp.get("method").and_then(Value::as_str).is_some_and(|m|m.starts_with("notifications/")) {
                continue;
            }
            if resp.get("id").and_then(Value::as_u64) != Some(expected_id)
                || resp.get("method").is_some()
                || resp.get("error").is_some()==resp.get("result").is_some() {
                return Err(PlatformError::ServiceTransport("invalid service response".into()));
            }
            if resp.get("error").is_some() {
                // The service may echo an entire query, token or local path.
                return Err(PlatformError::ServiceError("service rejected this operation".into()));
            }
            if let Some(result) = resp.get("result") {
                return Ok(result.clone());
            }
            return Err(PlatformError::ServiceTransport(
                "service disconnected or invalid response".to_string(),
            ));
        }
    }

    async fn notify(&mut self, method: &str) -> PlatformResult<()> {
        let mut line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": method,
        }))
        .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))?;
        self.stdin
            .flush()
            .await
            .map_err(|_| PlatformError::ServiceTransport("service disconnected".to_string()))
    }
}

struct WorkerSlot {
    running: Option<RunningChild>,
    process:String,
    idle_timer: Option<JoinHandle<()>>,
}

struct PoolState {
    closed: bool,
    workers: HashMap<PathBuf, Arc<Mutex<WorkerSlot>>>,
}

pub(crate) struct WorkerPool {
    product_id: String,
    data_dir: PathBuf,
    binary_dir: Option<PathBuf>,
    state: Mutex<PoolState>,
}

impl WorkerPool {
    pub fn new(product_id: String, data_dir: PathBuf, binary_dir: Option<PathBuf>) -> Self {
        Self {
            product_id,
            data_dir,
            binary_dir,
            state: Mutex::new(PoolState {
                closed: false,
                workers: HashMap::new(),
            }),
        }
    }

    pub async fn close(&self) {
        let workers: Vec<Arc<Mutex<WorkerSlot>>> = {
            let mut st = self.state.lock().await;
            st.closed = true;
            st.workers.drain().map(|(_, v)| v).collect()
        };
        for slot in workers {
            let mut guard = slot.lock().await;
            if let Some(timer) = guard.idle_timer.take() {
                timer.abort();
            }
            if let Some(child) = guard.running.take() {
                child.stop().await;
            }
        }
    }

    fn compute_stable_data_dir(
        &self,
        service_id: &str,
        stable_project_id: &str,
        dataset_id: Option<&str>,
    ) -> PlatformResult<PathBuf> {
        let safe_service = sanitize_id_segment(service_id)?;
        let project_hash = hex::encode(Sha256::digest(stable_project_id.as_bytes()));
        let base = self
            .data_dir
            .join("plugin-data")
            .join(safe_service)
            .join(project_hash);
        if let Some(ds) = dataset_id.map(str::trim).filter(|s| !s.is_empty()) {
            let ds_hash = hex::encode(Sha256::digest(ds.as_bytes()));
            Ok(base.join("datasets").join(ds_hash))
        } else {
            Ok(base)
        }
    }

    pub fn resolve_stable_data_dir(
        &self,
        service_id: &str,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<PathBuf> {
        let stable_project_id = resolve_stable_project_id(scope, identity)?;
        let dataset_id = normalize_dataset_id(identity);
        self.compute_stable_data_dir(service_id, &stable_project_id, dataset_id.as_deref())
    }

    pub fn read_data_binding(
        &self,
        service_id: &str,
        stable_project_id: &str,
        dataset_id: Option<&str>,
    ) -> PlatformResult<Option<ServiceDataBinding>> {
        if stable_project_id.trim().is_empty() {
            return Err(PlatformError::Invalid(
                "stable project identifier cannot be empty".to_string(),
            ));
        }
        let dir = self.compute_stable_data_dir(service_id, stable_project_id.trim(), dataset_id)?;
        let binding_path = dir.join(BINDING_FILE_NAME);
        guard_path(&self.data_dir,&binding_path)?;
        if !binding_path.exists() {
            return Ok(None);
        }
        read_binding_file(&binding_path).map(Some)
    }

    pub fn verify_data_binding(
        &self,
        service_id: &str,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<ServiceDataBinding> {
        let stable_project_id = resolve_stable_project_id(scope, identity)?;
        let dataset_id = normalize_dataset_id(identity);
        let stable_dir =
            self.compute_stable_data_dir(service_id, &stable_project_id, dataset_id.as_deref())?;
        let binding_path = stable_dir.join(BINDING_FILE_NAME);
        guard_path(&self.data_dir,&binding_path)?;
        if !binding_path.is_file() {
            return Err(PlatformError::Invalid(format!(
                "no binding metadata found for service '{service_id}' project '{stable_project_id}'"
            )));
        }
        let binding = read_binding_file(&binding_path)?;
        self.assert_binding_matches(&binding, service_id, &stable_project_id, dataset_id.as_deref(), scope)?;
        Ok(binding)
    }

    fn assert_binding_matches(
        &self,
        binding: &ServiceDataBinding,
        service_id: &str,
        stable_project_id: &str,
        dataset_id: Option<&str>,
        scope: &Scope,
    ) -> PlatformResult<()> {
        if binding.product_id!=self.product_id || binding.schema_version!=SERVICE_DATA_BINDING_SCHEMA_VERSION
            || Path::new(&binding.data_dir)!=self.compute_stable_data_dir(service_id,stable_project_id,dataset_id)?{
            return Err(PlatformError::Invalid("different product, schema or data location".into()));
        }
        if binding.service_id != service_id {
            return Err(PlatformError::Invalid(format!(
                "service data binding mismatch: expected service '{}', found '{}'",
                service_id, binding.service_id
            )));
        }
        if binding.project_id != stable_project_id {
            return Err(PlatformError::Invalid(format!(
                "service data binding mismatch: expected project '{}', found '{}'",
                stable_project_id, binding.project_id
            )));
        }
        if binding.dataset_id.as_deref() != dataset_id {
            return Err(PlatformError::Invalid(format!(
                "service data binding mismatch: expected dataset {:?}, found {:?}",
                dataset_id, binding.dataset_id
            )));
        }
        let expected_root = normalize_root_path(&binding.last_root);
        let requested_root = normalize_root_path(&scope.root);
        if !expected_root.is_empty()
            && !requested_root.is_empty()
            && expected_root != requested_root
        {
            return Err(PlatformError::Invalid(format!(
                "project data binding root mismatch for service '{service_id}' project '{stable_project_id}': bound to '{expected_root}', requested '{requested_root}'; call relocate_project_data to confirm relocation"
            )));
        }
        Ok(())
    }

    fn collect_service_binding_paths(&self, service_id: &str) -> PlatformResult<Vec<PathBuf>> {
        let safe_service = sanitize_id_segment(service_id)?;
        let svc_root = self.data_dir.join("plugin-data").join(safe_service);
        if !svc_root.is_dir() {
            return Ok(Vec::new());
        }
        let mut paths = Vec::new();
        let entries = std::fs::read_dir(&svc_root).map_err(|e| {
            PlatformError::Invalid(format!(
                "failed to scan plugin data directory {}: {e}",
                svc_root.display()
            ))
        })?;
        for entry in entries {
            let entry = entry.map_err(|e| PlatformError::Invalid(e.to_string()))?;
            let proj_dir = entry.path();
            if !proj_dir.is_dir() {
                continue;
            }
            let top_binding = proj_dir.join(BINDING_FILE_NAME);
            if top_binding.is_file() {
                paths.push(top_binding);
            }
            let datasets_dir = proj_dir.join("datasets");
            if datasets_dir.is_dir() {
                let ds_entries = std::fs::read_dir(&datasets_dir)
                    .map_err(|e| PlatformError::Invalid(e.to_string()))?;
                for ds_entry in ds_entries {
                    let ds_entry = ds_entry.map_err(|e| PlatformError::Invalid(e.to_string()))?;
                    let ds_binding = ds_entry.path().join(BINDING_FILE_NAME);
                    if ds_binding.is_file() {
                        paths.push(ds_binding);
                    }
                }
            }
        }
        paths.sort();
        Ok(paths)
    }

    pub async fn relocate_project_data(
        &self,
        service_id: &str,
        old_project_id_or_root: &str,
        new_root: &str,
    ) -> PlatformResult<ServiceDataBinding> {
        let query = old_project_id_or_root.trim();
        if query.is_empty() {
            return Err(PlatformError::Invalid(
                "old project_id or root path is required for relocation".to_string(),
            ));
        }
        let normalized_new_root = normalize_root_path(new_root);
        if normalized_new_root.is_empty() {
            return Err(PlatformError::Invalid(
                "new_root path cannot be empty for relocation".to_string(),
            ));
        }

        // First try matching directly by stable project_id (covers project binding + its dataset bindings).
        let safe_service = sanitize_id_segment(service_id)?;
        let direct_proj_dir = self
            .data_dir
            .join("plugin-data")
            .join(&safe_service)
            .join(hex::encode(Sha256::digest(query.as_bytes())));
        let mut matched: Vec<(PathBuf, ServiceDataBinding)> = Vec::new();
        if direct_proj_dir.is_dir() {
            let direct_binding = direct_proj_dir.join(BINDING_FILE_NAME);
            if direct_binding.is_file() {
                matched.push((direct_binding.clone(), read_binding_file(&direct_binding)?));
            }
            let ds_dir = direct_proj_dir.join("datasets");
            if ds_dir.is_dir() {
                let ds_entries =
                    std::fs::read_dir(&ds_dir).map_err(|e| PlatformError::Invalid(e.to_string()))?;
                for entry in ds_entries {
                    let entry = entry.map_err(|e| PlatformError::Invalid(e.to_string()))?;
                    let ds_binding = entry.path().join(BINDING_FILE_NAME);
                    if ds_binding.is_file() {
                        matched.push((ds_binding.clone(), read_binding_file(&ds_binding)?));
                    }
                }
            }
        }

        // Otherwise match by normalized `last_root` across bindings for this service.
        if matched.is_empty() {
            let normalized_old_root = normalize_root_path(query);
            for path in self.collect_service_binding_paths(service_id)? {
                let binding = read_binding_file(&path)?;
                if normalize_root_path(&binding.last_root) == normalized_old_root {
                    matched.push((path, binding));
                }
            }
        }

        if matched.is_empty() {
            return Err(PlatformError::Invalid(format!(
                "no existing plugin data binding found for service '{service_id}' matching '{query}'"
            )));
        }

        let distinct_projects: HashSet<&str> = matched
            .iter()
            .map(|(_, b)| b.project_id.as_str())
            .collect();
        if distinct_projects.len() > 1 {
            return Err(PlatformError::Invalid(format!(
                "ambiguous relocation for service '{service_id}' root '{query}': multiple projects bound; specify project_id explicitly"
            )));
        }

        // Acquire every affected lease before mutating any dataset. An
        // in-flight service or another host prevents partial relocation.
        let mut leases = Vec::new();
        let mut slots = Vec::new();
        let busy = || PlatformError::Unauthorized("plugin service is busy".into());
        {
            let state = self.state.try_lock().map_err(|_| busy())?;
            if state.closed {
                return Err(PlatformError::Closed);
            }
            for (path, binding) in &matched {
                guard_path(&self.data_dir, path)?;
                let folder = path.parent().ok_or_else(|| PlatformError::Invalid("invalid dataset".into()))?;
                self.assert_binding_matches(
                    binding, service_id, &binding.project_id, binding.dataset_id.as_deref(), &Scope::default()
                )?;
                let slot = state.workers.get(folder)
                    .map(|slot| slot.clone().try_lock_owned().map_err(|_| busy())).transpose()?;
                if slot.as_ref().is_none_or(|worker| worker.running.is_none()) {
                    leases.push(self.lock_dataset(folder)?);
                }
                if let Some(worker) = slot {
                    slots.push(worker);
                }
                if read_binding_file(path)? != *binding {
                    return Err(busy());
                }
            }
        }
        // First secure every slot. Drain idle processes without a gap in
        // ownership. Calls using another dataset remain free to proceed.
        for worker in &mut slots {
            if let Some(timer) = worker.idle_timer.take() {
                timer.abort();
            }
            if let Some(child) = worker.running.take() {
                leases.push(child.stop_with_lease().await);
            }
        }
        for (path, binding) in &matched {
            if read_binding_file(path)? != *binding {
                return Err(busy());
            }
        }

        let mut primary: Option<ServiceDataBinding> = None;
        for (path, mut binding) in matched {
            binding.last_root = normalized_new_root.clone();
            write_binding_file_atomic(&path, &binding)?;
            if binding.dataset_id.is_none() || primary.is_none() {
                primary = Some(binding);
            }
        }

        primary.ok_or_else(|| {
            PlatformError::Invalid(format!(
                "failed to update binding for service '{service_id}'"
            ))
        })
    }

    pub fn migrate_legacy_data_dir(
        &self,
        legacy_dir: &Path,
        svc: &Service,
        scope: &Scope,
        identity: Option<&DataIdentity>,
    ) -> PlatformResult<ServiceDataBinding> {
        if !legacy_dir.is_dir() {
            return Err(PlatformError::Invalid(format!(
                "legacy service data directory does not exist: {}",
                legacy_dir.display()
            )));
        }
        let stable_project_id = resolve_stable_project_id(scope, identity)?;
        let dataset_id = normalize_dataset_id(identity);
        let stable_dir =
            self.compute_stable_data_dir(&svc.id, &stable_project_id, dataset_id.as_deref())?;
        guard_path(&self.data_dir,&stable_dir)?;
        guard_path(&self.data_dir,legacy_dir)?;
        let _lease=self.lock_dataset(&stable_dir)?;
        if stable_dir.exists() {
            return Err(PlatformError::Invalid(format!(
                "stable plugin data directory already exists at {}; refusing to overwrite during legacy migration",
                stable_dir.display()
            )));
        }
        stage_legacy(legacy_dir, &stable_dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&stable_dir, std::fs::Permissions::from_mode(0o700));
        }
        let binding = ServiceDataBinding {
            schema_version: SERVICE_DATA_BINDING_SCHEMA_VERSION,
            product_id: self.product_id.clone(),
            service_id: svc.id.clone(),
            project_id: stable_project_id,
            dataset_id,
            workspace: scope.workspace.clone(),
            last_root: normalize_root_path(&scope.root),
            last_binary_sha256: svc.sha256.clone(),
            data_dir: stable_dir.to_string_lossy().into_owned(),
            migrated_from_legacy: Some(legacy_dir.to_string_lossy().into_owned()),
        };
        write_binding_file_atomic(&stable_dir.join(BINDING_FILE_NAME), &binding)?;
        Ok(binding)
    }

    fn verify_existing_binding_read_only(
        &self,
        svc: &Service,
        scope: &Scope,
        stable_project_id: &str,
        dataset_id: Option<&str>,
        stable_dir: &Path,
    ) -> PlatformResult<()> {
        let binding_path = stable_dir.join(BINDING_FILE_NAME);
        guard_path(&self.data_dir,&binding_path)?;
        if !binding_path.exists() {
            return Ok(());
        }
        let binding = read_binding_file(&binding_path)?;
        self.assert_binding_matches(&binding, &svc.id, stable_project_id, dataset_id, scope)
    }

    fn prepare_stable_data_dir_and_binding(
        &self,
        svc: &Service,
        scope: &Scope,
        stable_project_id: &str,
        dataset_id: Option<&str>,
        stable_dir: &Path,
    ) -> PlatformResult<ServiceDataBinding> {
        let binding_path = stable_dir.join(BINDING_FILE_NAME);
        let normalized_root = normalize_root_path(&scope.root);

        if binding_path.is_file() {
            let mut binding = read_binding_file(&binding_path)?;
            self.assert_binding_matches(&binding, &svc.id, stable_project_id, dataset_id, scope)?;
            let mut dirty = false;
            if binding.last_binary_sha256 != svc.sha256 {
                binding.last_binary_sha256 = svc.sha256.clone();
                dirty = true;
            }
            if binding.workspace != scope.workspace && !scope.workspace.is_empty() {
                binding.workspace = scope.workspace.clone();
                dirty = true;
            }
            if binding.last_root.is_empty() && !normalized_root.is_empty() {
                binding.last_root = normalized_root;
                dirty = true;
            }
            if dirty {
                write_binding_file_atomic(&binding_path, &binding)?;
            }
            return Ok(binding);
        }

        let mut migrated_from_legacy = None;
        if !stable_dir.exists() {
            let legacy_key = compute_legacy_key(svc, scope);
            let legacy_dir = self.data_dir.join("services").join(&legacy_key);
            guard_path(&self.data_dir,&legacy_dir)?;
            if legacy_dir.is_dir() && dir_has_entries(&legacy_dir).map_err(|_|PlatformError::Invalid("legacy service data unavailable".into()))? {
                stage_legacy(&legacy_dir, stable_dir)?;
                migrated_from_legacy = Some(legacy_dir.to_string_lossy().into_owned());
            } else {
                std::fs::create_dir_all(stable_dir)
                    .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(stable_dir, std::fs::Permissions::from_mode(0o700));
        }

        let binding = ServiceDataBinding {
            schema_version: SERVICE_DATA_BINDING_SCHEMA_VERSION,
            product_id: self.product_id.clone(),
            service_id: svc.id.clone(),
            project_id: stable_project_id.to_string(),
            dataset_id: dataset_id.map(ToString::to_string),
            workspace: scope.workspace.clone(),
            last_root: normalized_root,
            last_binary_sha256: svc.sha256.clone(),
            data_dir: stable_dir.to_string_lossy().into_owned(),
            migrated_from_legacy,
        };
        write_binding_file_atomic(&binding_path, &binding)?;
        Ok(binding)
    }

    fn verify_service_binary(&self, svc: &Service) -> PlatformResult<PathBuf> {
        let bin_dir = match &self.binary_dir {
            Some(dir) => dir.clone(),
            None => std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(Path::to_path_buf))
                .ok_or_else(|| {
                    PlatformError::ServiceTransport("service binary unavailable".to_string())
                })?,
        };
        if !crate::BINARY_NAME_RE.is_match(&svc.binary) {
           return Err(PlatformError::Invalid("invalid service binary name".into()))
        }
        crate::adapter_guard::check_command(&svc.binary, &[])
            .map_err(|reason| PlatformError::Invalid(reason.into()))?;
        let bin_path = bin_dir.join(&svc.binary);
        if !bin_path.symlink_metadata().is_ok_and(|m|m.is_file()){
           return Err(PlatformError::ServiceTransport("service binary unavailable".into()))
        }
        let actual_hash = sha256_file(&bin_path).map_err(|_| {
            PlatformError::ServiceTransport("service binary unavailable".to_string())
        })?;
        if actual_hash != svc.sha256 {
            return Err(PlatformError::ServiceTransport(
                "service integrity check failed".to_string(),
            ));
        }
        Ok(bin_path)
    }

    pub async fn invoke_with_identity(
        &self,
        scope: &Scope,
        identity: &DataIdentity,
        svc: &Service,
        method: &str,
        args: &Map<String, Value>,
        timeout: Duration,
    ) -> PlatformResult<Value> {
        let stable_project_id = resolve_stable_project_id(scope, Some(identity))?;
        let dataset_id = normalize_dataset_id(Some(identity));
        let stable_data_dir = self.compute_stable_data_dir(
            &svc.id,
            &stable_project_id,
            dataset_id.as_deref(),
        )?;
        // Fail closed on binding root/schema mismatch BEFORE touching worker slots or disk.
        self.verify_existing_binding_read_only(
            svc,
            scope,
            &stable_project_id,
            dataset_id.as_deref(),
            &stable_data_dir,
        )?;

        let process_key =
            compute_process_key(svc, scope, &stable_project_id, dataset_id.as_deref());
        let cache_dir = self.data_dir.join("service-cache").join(&process_key);

        // One slot per persistent dataset. Switching a build, workspace or
        // protocol must stop the previous child before another can own it.
        let operation=async {
            let slot={
                let mut st=self.state.lock().await;
                if st.closed{return Err(PlatformError::Closed)}
                if st.workers.len()>=32&&!st.workers.contains_key(&stable_data_dir){
                    st.workers.retain(|_,s|Arc::strong_count(s)>1||!s.try_lock().is_ok_and(|worker|worker.running.is_none()));
                    if st.workers.len()>=32{
                        return Err(PlatformError::ServiceTransport("too many active service datasets".into()))
                    }
                }
                st.workers.entry(stable_data_dir.clone()).or_insert_with(||Arc::new(Mutex::new(WorkerSlot{
                    running:None,idle_timer:None,process:String::new()
                }))).clone()
            };
            let mut guard=slot.lock().await;
            if self.state.lock().await.closed{return Err(PlatformError::Closed)}
            self.verify_existing_binding_read_only(svc,scope,&stable_project_id,dataset_id.as_deref(),&stable_data_dir)?;
            if let Some(timer)=guard.idle_timer.take(){timer.abort()}
            if guard.process!=process_key{
                if let Some(old)=guard.running.take(){old.stop().await;}
                guard.process=process_key;
            }
            // Move the child into the in-flight future. A dropped request or
            // aborted handshake kills the whole process tree. No stale frame
            // can become the next request's reply.
            let mut child=match guard.running.take(){
               Some(child)=>child,
               None=>self.spawn_verified(svc,scope,&stable_project_id,dataset_id.as_deref(),&stable_data_dir,&cache_dir).await?,
            };
            let result=if svc.protocol=="mcp"{
               child.request("tools/call",json!({"name":method,"arguments":args})).await
            }else{
               child.request(method,json!({"args":args,"context":scope.context,"thread":scope.thread})).await
            };
            if result.is_ok()||matches!(result,Err(PlatformError::ServiceError(_))){
                guard.running=Some(child);
                let slot_weak=Arc::downgrade(&slot);
                guard.idle_timer=Some(tokio::spawn(async move{
                    tokio::time::sleep(IDLE_TIMEOUT).await;
                    if let Some(strong)=slot_weak.upgrade(){
                        if let Ok(mut g)=strong.try_lock(){
                            if let Some(child)=g.running.take(){child.stop().await}
                        }
                    }
                }));
            }else{child.stop().await;}
            result
        };
        // Includes time spent waiting for earlier callers and initialization.
        tokio::time::timeout(timeout,operation).await.map_err(|_|PlatformError::Timeout)?
    }

    fn lock_dataset(&self, data: &Path) -> PlatformResult<DatasetLease> {
        let dir = self.data_dir.join("service-leases");
        let fail = || PlatformError::ServiceTransport("cannot lock plugin dataset".into());
        guard_path(&self.data_dir, &dir)?;
        rover_crypto::atomic::prepare_private_dir(&dir).map_err(|_| fail())?;
        let path = dir.join(hex::encode(Sha256::digest(data.as_os_str().as_encoded_bytes())));
        let file = rover_crypto::atomic::open_private_lock(&path).map_err(|_| fail())?;
        file.try_lock().map_err(|e| match e {
            std::fs::TryLockError::WouldBlock =>
                PlatformError::Unauthorized("plugin dataset already in use".into()),
            std::fs::TryLockError::Error(_) => fail(),
        })?;
        Ok(DatasetLease(file))
    }

    async fn spawn_verified(
        &self,
        svc: &Service,
        scope: &Scope,
        stable_project_id: &str,
        dataset_id: Option<&str>,
        stable_data_dir: &Path,
        cache_dir: &Path,
    ) -> PlatformResult<RunningChild> {
        // Verify binary SHA-256 BEFORE creating/updating persistent data directory or binding.json.
        let bin_path = self.verify_service_binary(svc)?;
        let owner=self.lock_dataset(stable_data_dir)?;
        guard_path(&self.data_dir,cache_dir)?;
        guard_path(&self.data_dir,stable_data_dir)?;

        self.prepare_stable_data_dir_and_binding(
            svc,
            scope,
            stable_project_id,
            dataset_id,
            stable_data_dir,
        )?;

        std::fs::create_dir_all(cache_dir)
            .map_err(|e| PlatformError::ServiceTransport(e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(cache_dir, std::fs::Permissions::from_mode(0o700));
        }

        let mut cmd = Command::new(&bin_path);
        cmd.current_dir(stable_data_dir)
            .env_clear()
            .env("HOME", stable_data_dir)
            .env("PRISM_ROVER_DATA_DIR", stable_data_dir)
            .env("PRISM_ROVER_CACHE_DIR", cache_dir)
            .env("XDG_CACHE_HOME", cache_dir)
            .env("TMPDIR", cache_dir)
            .env("LANG", "C.UTF-8")
            .env("PATH", if cfg!(windows) {
                std::env::var_os("SYSTEMROOT").map(|root|PathBuf::from(root).join("System32").into_os_string()).unwrap_or_default()
            }else{std::ffi::OsString::from("/usr/local/bin:/usr/bin:/bin")})
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Ok(sysroot) = std::env::var("SYSTEMROOT") {
            cmd.env("SYSTEMROOT", sysroot);
        }

        let mut child = ProcessTree::spawn(cmd)
            .map_err(|_| PlatformError::ServiceTransport("service failed to start".to_string()))?;
        let handle=child.child_mut().map_err(|_|PlatformError::Closed)?;
        let stdin = handle.stdin()
            .take()
            .ok_or_else(|| PlatformError::ServiceTransport("service stdin unavailable".into()))?;
        let stdout = handle.stdout()
            .take()
            .ok_or_else(|| PlatformError::ServiceTransport("service stdout unavailable".into()))?;

        let mut running = RunningChild {
            child,
            owner,
            stdin,
            stdout: BufReader::new(stdout),
            seq: 0,
        };

        if svc.protocol == "mcp" {
            let init = running
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": "2025-06-18",
                        "capabilities": {},
                        "clientInfo": {
                            "name": self.product_id,
                            "version": "1.0.0",
                        }
                    }),
                )
                .await;
            let ok = init
                .ok()
                .and_then(|v| {
                    v.get("protocolVersion")
                        .and_then(Value::as_str)
                        .map(|s| s == "2025-06-18")
                })
                .unwrap_or(false);
            if !ok {
                running.stop().await;
                return Err(PlatformError::ServiceTransport(
                    "unsupported MCP protocol".to_string(),
                ));
            }
            if let Err(err) = running.notify("notifications/initialized").await {
                running.stop().await;
                return Err(err);
            }
        } else {
            let init = running
                .request(
                    "initialize",
                    json!({
                        "version": 1,
                        "root": scope.root,
                        "dataDir": stable_data_dir.to_string_lossy(),
                        "cacheDir": cache_dir.to_string_lossy(),
                        "workspace": scope.workspace,
                        "projectId": stable_project_id,
                    }),
                )
                .await;
            let ok = init
                .ok()
                .and_then(|v| v.get("version").and_then(Value::as_i64))
                .map(|v| v == 1)
                .unwrap_or(false);
            if !ok {
                running.stop().await;
                return Err(PlatformError::ServiceTransport(
                    "service protocol mismatch".to_string(),
                ));
            }
        }

        Ok(running)
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

#[cfg(all(test, unix))]
mod deadline_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Features, Host, PlatformError, Product, Profile, Snapshot, Tool};

    #[cfg(unix)]
    #[test]
    fn dataset_owner_release_is_independent_of_transient_descriptor_copies() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("project");
        let pool = WorkerPool::new("fixture".into(), tmp.path().to_owned(), None);
        let lease = pool.lock_dataset(&folder).unwrap();
        // A simultaneous helper spawn can temporarily duplicate an open file
        // description, until the child reaches exec and closes CLOEXEC files.
        let duplicate = lease.0.try_clone().unwrap();
        assert!(pool.lock_dataset(&folder).is_err());
        drop(lease);
        let replacement = pool.lock_dataset(&folder).unwrap();
        drop(duplicate);
        assert!(pool.lock_dataset(&folder).is_err());
        drop(replacement);
    }

    #[tokio::test]
    async fn registry_schema_validation_and_bi_harness_isolation() {
        let params: Map<String, Value> = serde_json::from_value(json!({
            "type": "object",
            "required": ["name"],
            "properties": { "name": { "type": "string" } }
        }))
        .unwrap();
        let tool = Tool {
            id: "bi.query".into(),
            permission: "bi.data.read".into(),
            agent: true,
            service: "bi.engine".into(),
            method: "query".into(),
            risk: "read".into(),
            write: false,
            parameters: params,
            ..Default::default()
        };
        let analyst = Profile {
            id: "bi.analyst".into(),
            name: "BI Analyst".into(),
            read_only: true,
            tools: vec![tool.id.clone()],
            contexts: vec!["bi.selection".into()],
            ..Default::default()
        };

        // BI Harness product manifest: codingAgents=false, git=false, worktree=false, terminal=false,
        // while inheriting all Platform 1.4 + v2 orchestrator/telemetry/context capabilities!
        let bi_product = Product {
            product_id: "bi-harness".into(),
            name: "BI Harness".into(),
            default_role: "bi.analyst".into(),
            features: Features {
                coding_agents: false,
                git: false,
                worktree: false,
                remote_access: false,
                automation: true,
                terminal: false,
            },
            agents: vec![analyst.clone()],
            contexts: vec!["bi.selection".into()],
            ..Default::default()
        };

        assert!(!bi_product.allows("git.status"));
        assert!(!bi_product.allows("pty.create"));
        assert!(!bi_product.allows("worktree.create"));
        assert!(bi_product.allows("worktree.list"));
        assert!(!bi_product.allows("racing.start"));
        assert!(!bi_product.allows("engine.setRemote"));
        assert!(!bi_product.allows("agent.saveProvider"));
        // BI Harness inherits v2 context, telemetry, tasks, needs-you, and automation!
        assert!(bi_product.allows("context.compact"));
        assert!(bi_product.allows("telemetry.usage"));
        assert!(bi_product.allows("needsYou.list"));
        assert!(bi_product.allows("task.list"));
        assert!(bi_product.allows("automation.run"));

        // Frozen Snapshot boundary enforcement
        let snap = Snapshot {
            workspace_id: "w".into(),
            thread_id: "t".into(),
            values: HashMap::from([("bi.selection".into(), json!({"table": "revenue"}))]),
        };
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "t", "bi.analyst")
            .is_ok());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "wrong", "t", "bi.analyst")
            .is_err());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "wrong", "bi.analyst")
            .is_err());
        assert!(bi_product
            .validate_snapshot(Some(&snap), "w", "t", "other.role")
            .is_err());

        // Embedded PrismRover product loads cleanly and allows coding features.
        let pr = Product::embedded_prism_rover();
        assert_eq!(pr.product_id, "prism-rover");
        assert!(pr.allows("git.status"));
        assert!(pr.allows("worktree.create"));
        assert!(pr.allows("racing.start"));
        assert!(pr.allows("pty.create"));

        // Registry + post-approval re-validation
        let dir = tempfile::tempdir().unwrap();
        let host = Host::new(Product::default(), dir.path().to_path_buf()).unwrap();
        host.registry.register(tool.clone()).unwrap();
        assert!(host.registry.register(tool.clone()).is_err());
        assert_eq!(host.registry.list_for_profile(&analyst).len(), 1);

        let cached = host.registry.lookup(&tool.id).unwrap();
        let scope = Scope {
            workspace: "w".into(),
            thread: "t".into(),
            root: dir.path().to_string_lossy().into_owned(),
            context: None,
        };

        // Invalid argument type fails before authorization.
        let bad_args: Map<String, Value> =
            serde_json::from_value(json!({"name": 42})).unwrap();
        let err = host
            .execute(&scope, &cached, &bad_args, |_| async {
                Err(PlatformError::Unauthorized("should not run".into()))
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Invalid(_)));

        // Valid arguments reach authorization and return denied error.
        let ok_args: Map<String, Value> =
            serde_json::from_value(json!({"name": "q1"})).unwrap();
        let err = host
            .execute(&scope, &cached, &ok_args, |_| async {
                Err(PlatformError::Unauthorized("denied".into()))
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Unauthorized(_)));

        let mut forged = cached.clone();
        forged.method="replacement".into();
        forged.risk="high".into();
        let err=host.execute(&scope,&forged,&ok_args,|actual|{
            assert_eq!(actual.method,"query");
            assert_eq!(actual.risk,"read");
            async {Err(PlatformError::Unauthorized("denied".into()))}
        }).await.unwrap_err();
        assert!(matches!(err,PlatformError::Unauthorized(_)));
        // Disabling tool mid-approval causes ToolUnavailable.
        let reg_ref = &host.registry;
        let err = host
            .execute(&scope, &cached, &ok_args, |_| async {
                reg_ref.enable(&tool.id, false);
                reg_ref.enable(&tool.id, true);
                Ok(())
            })
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::ToolUnavailable));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn verified_service_pool_isolation_crash_recovery_timeout_and_mcp() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let fixture = bin_dir.join("fixture_svc");
        let script = r#"#!/usr/bin/env python3
import json, os, sys, time
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    m = req.get("method", "")
    if m == "crash":
        sys.exit(3)
    if m == "oversize":
        sys.stdout.write("x" * (5 * 1024 * 1024) + "\n")
        sys.stdout.flush()
        continue
    if m == "halt":
        with open(os.path.join(os.environ["PRISM_ROVER_DATA_DIR"], "active"),"w") as mark:
            mark.write(str(os.getpid()))
        time.sleep(8)
    if m == "error":
        print(json.dumps({"jsonrpc":"2.0","id":req["id"],"error":{"message":"private-path-and-token"}}),flush=True)
        continue
    if m == "wait":
        time.sleep(10)
    if m == "notifications/initialized":
        continue
    resp = {"jsonrpc": "2.0", "id": req.get("id"), "result": {"version": 1, "protocolVersion": "2025-06-18", "pid": os.getpid(), "method": m}}
    sys.stdout.write(json.dumps(resp) + "\n")
    sys.stdout.flush()
"#;
        std::fs::write(&fixture, script).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        let hash = sha256_file(&fixture).unwrap();

        let svc = Service {
            id: "demo.engine".into(),
            binary: "fixture_svc".into(),
            sha256: hash.clone(),
            protocol: "rpc1".into(),
        };
        let product = Product {
            product_id: "prism-rover".into(),
            services: vec![svc.clone()],
            ..Default::default()
        };
        let host = Host::new_with_binary_dir(
            product,
            dir.path().join("data"),
            Some(bin_dir.clone()),
        )
        .unwrap();

        let scope1 = Scope {
            workspace: "w1".into(),
            root: dir.path().to_string_lossy().into_owned(),
            thread: "t1".into(),
            context: None,
        };
        let scope2 = Scope {
            workspace: "w2".into(),
            root: dir.path().to_string_lossy().into_owned(),
            thread: "t2".into(),
            context: None,
        };
        let empty = Map::new();

        let r1 = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        let pid1 = r1["pid"].as_i64().unwrap();
        let r1_again = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(r1_again["pid"].as_i64().unwrap(), pid1);

        // Separate workspace gets isolated worker PID.
        let r2 = host
            .invoke_service(&scope2, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_ne!(r2["pid"].as_i64().unwrap(), pid1);

        // Crash recovers with a fresh PID on next call.
        assert!(host
            .invoke_service(&scope1, &svc, "crash", &empty, Duration::from_secs(5))
            .await
            .is_err());
        let r1_recovered = host
            .invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_ne!(r1_recovered["pid"].as_i64().unwrap(), pid1);

        // Service failures do not forward secrets or desynchronise frames.
        let secret=host.invoke_service(&scope1,&svc,"error",&empty,Duration::from_secs(2)).await.unwrap_err();
        assert!(!secret.to_string().contains("private-path"));
        assert!(host.invoke_service(&scope1,&svc,"oversize",&empty,Duration::from_secs(2)).await.is_err());
        let signal=host.resolve_data_dir(&svc.id,&scope1,None).unwrap().join("active");
        let blocked=host.invoke_service(&scope1,&svc,"halt",&empty,Duration::from_secs(6));
        let mut blocked=Box::pin(blocked);
        tokio::select!{
            _=&mut blocked=>panic!("fixture returned too early"),
            _=tokio::time::timeout(Duration::from_secs(2),async {
                while std::fs::read_to_string(&signal).unwrap_or_default().is_empty(){
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })=>assert!(signal.exists()),
        }
        // Queue wait counts against the caller budget, another service is not blocked.
        assert!(matches!(host.invoke_service(&scope1,&svc,"ping",&empty,Duration::from_millis(40)).await,Err(PlatformError::Timeout)));
        assert!(host.invoke_service(&scope2,&svc,"ping",&empty,Duration::from_secs(1)).await.is_ok());
        let peer=Host::new_with_binary_dir(host.product().clone(),dir.path().join("data"),Some(bin_dir.clone())).unwrap();
        assert!(matches!(peer.invoke_service(&scope1,&svc,"ping",&empty,Duration::from_secs(1)).await,Err(PlatformError::Unauthorized(_))));
        let old=std::fs::read_to_string(&signal).unwrap();
        drop(blocked);
        let fresh=host.invoke_service(&scope1,&svc,"ping",&empty,Duration::from_secs(2)).await.unwrap();
        assert_ne!(fresh["pid"].to_string(),old);
        #[cfg(target_os="linux")]
        tokio::time::timeout(Duration::from_secs(2),async{
           while Path::new("/proc").join(old.trim()).exists(){tokio::time::sleep(Duration::from_millis(5)).await}
        }).await.expect("service child must be reaped");
        // Timeout terminates hung call cleanly.
        let err = host
            .invoke_service(&scope1, &svc, "wait", &empty, Duration::from_millis(80))
            .await
            .unwrap_err();
        assert!(matches!(err, PlatformError::Timeout));

        // MCP protocol handshake + tools/call succeeds.
        let mcp_svc = Service {
            protocol: "mcp".into(),
            ..svc.clone()
        };
        let mcp_res = host
            .invoke_service(&scope1, &mcp_svc, "action", &empty, Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(mcp_res["method"], "tools/call");

        // Bad SHA-256 hash is rejected before exec.
        let bad_svc = Service {
            sha256: "0".repeat(64),
            ..svc.clone()
        };
        assert!(host
            .invoke_service(&scope2, &bad_svc, "ping", &empty, Duration::from_secs(5))
            .await
            .is_err());

        host.close().await;
        assert!(matches!(
            host.invoke_service(&scope1, &svc, "ping", &empty, Duration::from_secs(5))
                .await
                .unwrap_err(),
            PlatformError::Closed
        ));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn p0_07_binary_upgrade_relocation_and_rollback_preserve_stable_plugin_data() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let data_dir = dir.path().join("data");
        let project_root_v1 = dir.path().join("workspace_a");
        let project_root_relocated = dir.path().join("moved").join("workspace_b");
        let project_root_relocated_2 = dir.path().join("moved").join("workspace_c");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&project_root_v1).unwrap();
        std::fs::create_dir_all(&project_root_relocated).unwrap();
        std::fs::create_dir_all(&project_root_relocated_2).unwrap();

        let make_script = |version_tag: &str| {
            format!(
                r#"#!/usr/bin/env python3
import json, os, sys
data_dir = ""
cache_dir = ""
project_id = ""
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    m = req.get("method", "")
    params = req.get("params") or {{}}
    if m == "initialize":
        data_dir = params.get("dataDir", "")
        cache_dir = params.get("cacheDir", "")
        project_id = params.get("projectId", "")
        res = {{"version": 1}}
    elif m == "write_marker":
        marker_path = os.path.join(data_dir, "marker.txt")
        with open(marker_path, "w", encoding="utf-8") as f:
            f.write(params.get("args", {{}}).get("value", ""))
        res = {{"dataDir": data_dir, "cacheDir": cache_dir, "projectId": project_id, "tag": "{version_tag}", "pid": os.getpid()}}
    elif m == "read_marker":
        marker_path = os.path.join(data_dir, "marker.txt")
        val = open(marker_path, "r", encoding="utf-8").read() if os.path.exists(marker_path) else None
        res = {{"dataDir": data_dir, "cacheDir": cache_dir, "projectId": project_id, "tag": "{version_tag}", "pid": os.getpid(), "value": val}}
    else:
        res = {{"ok": True}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req.get("id"), "result": res}}) + "\n")
    sys.stdout.flush()
"#
            )
        };

        let fixture = bin_dir.join("marker_svc");
        std::fs::write(&fixture, make_script("v1")).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        let hash_v1 = sha256_file(&fixture).unwrap();

        let svc_v1 = Service {
            id: "bi.engine".into(),
            binary: "marker_svc".into(),
            sha256: hash_v1.clone(),
            protocol: "rpc1".into(),
        };
        let host_v1 = Host::new_with_binary_dir(
            Product {
                product_id: "prism-rover".into(),
                services: vec![svc_v1.clone()],
                ..Default::default()
            },
            data_dir.clone(),
            Some(bin_dir.clone()),
        )
        .unwrap();

        let identity = DataIdentity::project("proj_sales_bi");
        let scope_v1 = Scope {
            workspace: "ws_stable_1".into(),
            root: project_root_v1.to_string_lossy().into_owned(),
            thread: "th_1".into(),
            context: None,
        };
        let write_args: Map<String, Value> =
            serde_json::from_value(json!({ "value": "MARKER-42" })).unwrap();
        let w = host_v1
            .invoke_service_with_identity(
                &scope_v1,
                &identity,
                &svc_v1,
                "write_marker",
                &write_args,
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        let dir_v1 = w["dataDir"].as_str().unwrap().to_string();
        let cache_v1 = w["cacheDir"].as_str().unwrap().to_string();
        assert!(dir_v1.contains("plugin-data") && dir_v1.contains("bi.engine"));
        assert!(cache_v1.contains("service-cache"));
        assert_ne!(dir_v1, cache_v1);
        assert_eq!(w["projectId"].as_str(), Some("proj_sales_bi"));

        let binding_v1 = host_v1
            .read_data_binding("bi.engine", "proj_sales_bi", None)
            .unwrap()
            .unwrap();
        assert_eq!(binding_v1.schema_version, SERVICE_DATA_BINDING_SCHEMA_VERSION);
        assert_eq!(binding_v1.service_id, "bi.engine");
        assert_eq!(binding_v1.project_id, "proj_sales_bi");
        assert_eq!(binding_v1.workspace, "ws_stable_1");
        assert_eq!(binding_v1.last_binary_sha256, hash_v1);
        host_v1.close().await;

        // 1. Replace service binary with v2 (new sha256) and restart Host -> same stable_data_dir, new cacheDir/process_key, same marker!
        std::fs::write(&fixture, make_script("v2")).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        let hash_v2 = sha256_file(&fixture).unwrap();
        assert_ne!(hash_v1, hash_v2);

        let svc_v2 = Service {
            sha256: hash_v2.clone(),
            ..svc_v1.clone()
        };
        let host_v2 = Host::new_with_binary_dir(
            Product {
                product_id: "prism-rover".into(),
                services: vec![svc_v2.clone()],
                ..Default::default()
            },
            data_dir.clone(),
            Some(bin_dir.clone()),
        )
        .unwrap();

        let r_v2 = host_v2
            .invoke_service_with_identity(
                &scope_v1,
                &identity,
                &svc_v2,
                "read_marker",
                &Map::new(),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(r_v2["dataDir"].as_str().unwrap(), dir_v1);
        assert_ne!(
            r_v2["cacheDir"].as_str().unwrap(),
            cache_v1,
            "binary upgrade must partition execution cache under new process_key"
        );
        assert_eq!(r_v2["tag"].as_str(), Some("v2"));
        assert_eq!(r_v2["value"].as_str(), Some("MARKER-42"));
        assert_eq!(
            host_v2
                .read_data_binding("bi.engine", "proj_sales_bi", None)
                .unwrap()
                .unwrap()
                .last_binary_sha256,
            hash_v2
        );

        // 2. Unannounced root relocation must FAIL CLOSED instead of silently creating an empty dir!
        let scope_relocated = Scope {
            root: project_root_relocated.to_string_lossy().into_owned(),
            ..scope_v1.clone()
        };
        let mismatch_err = host_v2
            .invoke_service_with_identity(
                &scope_relocated,
                &identity,
                &svc_v2,
                "read_marker",
                &Map::new(),
                Duration::from_secs(5),
            )
            .await
            .unwrap_err();
        assert!(
            mismatch_err.to_string().contains("relocate_project_data"),
            "expected explicit relocation error, got: {mismatch_err}"
        );
        // Verify zero extra project directories were silently created under plugin-data/bi.engine.
        let proj_dirs: Vec<_> = std::fs::read_dir(data_dir.join("plugin-data").join("bi.engine"))
            .unwrap()
            .collect();
        assert_eq!(proj_dirs.len(), 1);

        // 3. Explicitly relocate by project_id -> reads exact same stable_data_dir and marker!
        let relocated_binding = host_v2
            .relocate_project_data(
                "bi.engine",
                "proj_sales_bi",
                &project_root_relocated.to_string_lossy(),
            )
            .await
            .unwrap();
        assert_eq!(relocated_binding.data_dir, dir_v1);
        assert_eq!(
            relocated_binding.last_root,
            project_root_relocated.to_string_lossy()
        );
        let r_relocated = host_v2
            .invoke_service_with_identity(
                &scope_relocated,
                &identity,
                &svc_v2,
                "read_marker",
                &Map::new(),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(r_relocated["dataDir"].as_str().unwrap(), dir_v1);
        assert_eq!(r_relocated["value"].as_str(), Some("MARKER-42"));

        // 3b. Explicitly relocate by old_root -> also finds and updates the exact same binding!
        let relocated_by_root = host_v2
            .relocate_project_data(
                "bi.engine",
                &project_root_relocated.to_string_lossy(),
                &project_root_relocated_2.to_string_lossy(),
            )
            .await
            .unwrap();
        assert_eq!(relocated_by_root.project_id, "proj_sales_bi");
        assert_eq!(relocated_by_root.data_dir, dir_v1);
        let scope_relocated_2 = Scope {
            root: project_root_relocated_2.to_string_lossy().into_owned(),
            ..scope_v1.clone()
        };
        let r_relocated_2 = host_v2
            .invoke_service_with_identity(
                &scope_relocated_2,
                &identity,
                &svc_v2,
                "read_marker",
                &Map::new(),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(r_relocated_2["dataDir"].as_str().unwrap(), dir_v1);
        assert_eq!(r_relocated_2["value"].as_str(), Some("MARKER-42"));
        host_v2.close().await;

        // 4. Roll back binary to original v1 (original sha256) and restart Host -> still reads exact same marker!
        std::fs::write(&fixture, make_script("v1")).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(sha256_file(&fixture).unwrap(), hash_v1);

        let host_rollback = Host::new_with_binary_dir(
            Product {
                product_id: "prism-rover".into(),
                services: vec![svc_v1.clone()],
                ..Default::default()
            },
            data_dir.clone(),
            Some(bin_dir.clone()),
        )
        .unwrap();
        let r_rollback = host_rollback
            .invoke_service_with_identity(
                &scope_relocated_2,
                &identity,
                &svc_v1,
                "read_marker",
                &Map::new(),
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        assert_eq!(r_rollback["dataDir"].as_str().unwrap(), dir_v1);
        assert_eq!(r_rollback["tag"].as_str(), Some("v1"));
        assert_eq!(r_rollback["value"].as_str(), Some("MARKER-42"));
        assert_eq!(
            host_rollback
                .read_data_binding("bi.engine", "proj_sales_bi", None)
                .unwrap()
                .unwrap()
                .last_binary_sha256,
            hash_v1
        );
        host_rollback.close().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn p0_07_legacy_migration_dataset_isolation_dual_app_and_newer_binding_guard() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin_dir = dir.path().join("bin");
        let rover_data = dir.path().join("prism-rover-data");
        let standalone_data = dir.path().join("bi-harness-data");
        let root_a = dir.path().join("repo_a");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&root_a).unwrap();

        let fixture = bin_dir.join("legacy_svc");
        let script = r#"#!/usr/bin/env python3
import json, os, sys
data_dir = ""
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    m = req.get("method", "")
    params = req.get("params") or {}
    if m == "initialize":
        data_dir = params.get("dataDir", "")
        res = {"version": 1}
    elif m == "read_marker":
        p = os.path.join(data_dir, "marker.txt")
        val = open(p, "r", encoding="utf-8").read() if os.path.exists(p) else None
        res = {"dataDir": data_dir, "value": val}
    elif m == "write_marker":
        p = os.path.join(data_dir, "marker.txt")
        with open(p, "w", encoding="utf-8") as f:
            f.write(params.get("args", {}).get("value", ""))
        res = {"dataDir": data_dir}
    else:
        res = {"ok": True}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": req.get("id"), "result": res}) + "\n")
    sys.stdout.flush()
"#;
        std::fs::write(&fixture, script).unwrap();
        std::fs::set_permissions(&fixture, std::fs::Permissions::from_mode(0o700)).unwrap();
        let hash = sha256_file(&fixture).unwrap();

        let svc = Service {
            id: "bi.engine".into(),
            binary: "legacy_svc".into(),
            sha256: hash,
            protocol: "rpc1".into(),
        };
        let scope = Scope {
            workspace: "ws_legacy".into(),
            root: root_a.to_string_lossy().into_owned(),
            thread: "th_1".into(),
            context: None,
        };

        // 1. Seed a legacy `services/<legacy_key>/marker.txt` directory before starting Host.
        let legacy_key = compute_legacy_key(&svc, &scope);
        let legacy_dir = rover_data.join("services").join(&legacy_key);
        std::fs::create_dir_all(&legacy_dir).unwrap();
        std::fs::write(legacy_dir.join("marker.txt"), "LEGACY-DATA-99").unwrap();

        let rover_host = Host::new_with_binary_dir(
            Product {
                product_id: "prism-rover".into(),
                services: vec![svc.clone()],
                ..Default::default()
            },
            rover_data.clone(),
            Some(bin_dir.clone()),
        )
        .unwrap();

        let migrated = rover_host
            .invoke_service(&scope, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(migrated["value"].as_str(), Some("LEGACY-DATA-99"));
        let binding = rover_host
            .read_data_binding("bi.engine", "ws_legacy", None)
            .unwrap()
            .unwrap();
        assert!(binding.migrated_from_legacy.is_some());
        assert_eq!(binding.product_id, "prism-rover");

        // 2. Dual-app coexistence: standalone BI Harness with its own data_dir is completely isolated.
        let standalone_host = Host::new_with_binary_dir(
            Product {
                product_id: "bi-harness".into(),
                services: vec![svc.clone()],
                ..Default::default()
            },
            standalone_data.clone(),
            Some(bin_dir.clone()),
        )
        .unwrap();
        let write_standalone: Map<String, Value> =
            serde_json::from_value(json!({ "value": "STANDALONE-ONLY" })).unwrap();
        standalone_host
            .invoke_service(
                &scope,
                &svc,
                "write_marker",
                &write_standalone,
                Duration::from_secs(5),
            )
            .await
            .unwrap();
        let check_rover = rover_host
            .invoke_service(&scope, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(check_rover["value"].as_str(), Some("LEGACY-DATA-99"));
        let check_standalone = standalone_host
            .invoke_service(&scope, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(check_standalone["value"].as_str(), Some("STANDALONE-ONLY"));

        // 3. Dataset isolation within the same project_id.
        let ds_a = DataIdentity::project_dataset("proj_shared", "sales_2025");
        let ds_b = DataIdentity::project_dataset("proj_shared", "sales_2026");
        let wa: Map<String, Value> = serde_json::from_value(json!({ "value": "DS-2025" })).unwrap();
        let wb: Map<String, Value> = serde_json::from_value(json!({ "value": "DS-2026" })).unwrap();
        rover_host
            .invoke_service_with_identity(&scope, &ds_a, &svc, "write_marker", &wa, Duration::from_secs(5))
            .await
            .unwrap();
        rover_host
            .invoke_service_with_identity(&scope, &ds_b, &svc, "write_marker", &wb, Duration::from_secs(5))
            .await
            .unwrap();
        let ra = rover_host
            .invoke_service_with_identity(&scope, &ds_a, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap();
        let rb = rover_host
            .invoke_service_with_identity(&scope, &ds_b, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(ra["value"].as_str(), Some("DS-2025"));
        assert_eq!(rb["value"].as_str(), Some("DS-2026"));
        assert_ne!(ra["dataDir"], rb["dataDir"]);

        // 4. Newer binding.json schema version fails closed without mutating or recreating empty dir.
        let stable_dir = rover_host
            .resolve_data_dir("bi.engine", &scope, Some(&ds_a))
            .unwrap();
        let binding_path = stable_dir.join(BINDING_FILE_NAME);
        let mut future_binding: ServiceDataBinding =
            serde_json::from_str(&std::fs::read_to_string(&binding_path).unwrap()).unwrap();
        future_binding.schema_version = 99;
        std::fs::write(
            &binding_path,
            serde_json::to_string_pretty(&future_binding).unwrap(),
        )
        .unwrap();
        let err = rover_host
            .invoke_service_with_identity(&scope, &ds_a, &svc, "read_marker", &Map::new(), Duration::from_secs(5))
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("newer than supported version"),
            "expected newer schema guard error, got: {err}"
        );
        assert_eq!(
            std::fs::read_to_string(stable_dir.join("marker.txt")).unwrap(),
            "DS-2025",
            "failing closed on newer binding schema must preserve existing data"
        );

        rover_host.close().await;
        standalone_host.close().await;
    }
}
