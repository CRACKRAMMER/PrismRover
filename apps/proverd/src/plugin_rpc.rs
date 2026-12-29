//! Owner-only, signed local extensions. Untrusted packages supply typed data
//! only. All rendering, lifecycle and delivery actions belong to the host.
use crate::rpc::DaemonHandles;
use rover_net::RpcServer;
use rover_platform::package::{Envelope, Summary, Verified, API_VERSION, MAX_BYTES};
use rover_protocol::RpcError;
use rover_store::{Store, StoreError};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

const KEY: &str = "rover.plugin.inventory.v1";
const MAX_CATALOG: usize = 4 * 1024 * 1024;
const TTL: Duration = Duration::from_secs(90);
type Result<T> = std::result::Result<T, RpcError>;

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Inventory {
    revision: u64,
    slots: BTreeMap<String, Slot>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Slot {
    fingerprint: String,
    newest: String,
    newest_digest: String,
    current: Option<Envelope>,
    previous: Option<Envelope>,
    global: bool,
    projects: BTreeMap<String, bool>,
}

impl Slot {
    fn active(&self, id: &str) -> Result<Verified> {
        let item = self
            .current
            .as_ref()
            .ok_or_else(missing)?
            .verify()
            .map_err(invalid)?;
        if item.summary.manifest.id != id || self.fingerprint != item.summary.fingerprint {
            return Err(invalid("package source changed"));
        }
        Ok(item)
    }
    fn review(&self, summary: &Summary) -> Result<()> {
        if self.fingerprint != summary.fingerprint {
            return Err(RpcError::permission_denied(
                "publisher key does not match original installation",
            ));
        }
        if summary.newer_than(&self.newest) {
            return Ok(());
        }
        // After an explicit rollback or uninstall, allow the exact previously
        // verified high-water mark again. A same-version repack is not it.
        if summary.digest == self.newest_digest
            && (self.current.is_none()
                || self.active(&summary.manifest.id)?.summary.digest != summary.digest)
        {
            return Ok(());
        }
        Err(RpcError::conflict("package version must advance"))
    }
    fn reset(&mut self) {
        self.global = false;
        self.projects.retain(|_, on| !*on);
    }
}

fn load(store: &Store) -> Result<(Option<String>, Inventory)> {
    match store.get_meta(KEY) {
        Ok(raw) if raw.len() <= MAX_CATALOG => {
            let doc = serde_json::from_str(&raw)
                .map_err(|_| RpcError::internal("catalog invalid, changes blocked"))?;
            Ok((Some(raw), doc))
        }
        Err(StoreError::NotFound) => Ok((None, Inventory::default())),
        _ => Err(RpcError::internal("catalog unavailable")),
    }
}
fn stale() -> RpcError {
    RpcError::conflict("plugins changed, refresh before continuing")
}
fn missing() -> RpcError {
    RpcError::not_found("no installed package")
}
fn invalid(message: &str) -> RpcError {
    RpcError::invalid_params(message)
}
fn parse<T: DeserializeOwned>(raw: Value) -> Result<T> {
    serde_json::from_value(raw).map_err(|_| invalid("invalid plugin request"))
}
fn verify(raw: &str) -> Result<(Envelope, Verified)> {
    if raw.len() > MAX_BYTES * 2 {
        return Err(invalid("package too large"));
    }
    let package = serde_json::from_str::<Envelope>(raw)
        .map_err(|_| invalid("signed plugin package required"))?;
    let verified = package.verify().map_err(invalid)?;
    Ok((package, verified))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Scope {
    worktree_id: Option<String>,
    thread_id: Option<String>,
}
impl Scope {
    fn project(&self, h: &DaemonHandles, store: &Store) -> Result<Option<String>> {
        let Some(id) = self.worktree_id.as_deref() else {
            return if self.thread_id.is_none() {
                Ok(None)
            } else {
                Err(invalid("worktree required"))
            };
        };
        let wt = h
            .git
            .get_worktree(id)
            .map_err(|_| invalid("worktree unavailable"))?;
        if wt.repo_id.is_empty()
            || self.thread_id.as_deref().is_some_and(|tid| {
                !store
                    .get_thread(tid)
                    .is_ok_and(|t| t.worktree_id == wt.id && !t.role_id.starts_with("consult:"))
            })
        {
            return Err(RpcError::permission_denied("invalid project or thread"));
        }
        Ok(Some(wt.repo_id))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    package: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manage {
    revision: u64,
    id: String,
    digest: String,
    action: Action,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    Install {
        package: String,
        fingerprint: String,
    },
    Global {
        enabled: bool,
    },
    Project {
        worktree_id: String,
        enabled: Option<bool>,
    },
    Disable,
    Remove,
    Rollback,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Session {
    Open {
        scope: Scope,
        id: String,
        digest: String,
        command: String,
        temporary: bool,
    },
    Renew {
        lease: String,
    },
    Close {
        lease: String,
    },
}

struct Lease {
    id: String,
    digest: String,
    expires: Instant,
    project: Option<String>,
}
type Leases = BTreeMap<String, Lease>;

fn inspect(store: &Store, preview: Preview) -> Result<Value> {
    let (_, data) = load(store)?;
    let (_, verified) = verify(&preview.package)?;
    let summary = verified.summary;
    let slot = data.slots.get(&summary.manifest.id);
    if let Some(current) = slot {
        current.review(&summary)?;
    }
    let old = slot.and_then(|s| s.active(&summary.manifest.id).ok());
    let permissions: Vec<_> = summary
        .manifest
        .permissions
        .iter()
        .filter(|cap| {
            !old.as_ref().is_some_and(|o| {
                o.summary
                    .manifest
                    .permissions
                    .iter()
                    .any(|p| p.id == cap.id && p.reason == cap.reason)
            })
        })
        .map(|cap| &cap.id)
        .collect();
    Ok(
        json!({"revision":data.revision,"summary":summary,"added":permissions,"knownPublisher":slot.is_some(),
 "previousVersion":old.map(|o|o.summary.manifest.version)}),
    )
}

fn list(store: &Store, scope: Scope, h: &DaemonHandles, leases: &Leases) -> Result<Value> {
    let project = scope.project(h, store)?;
    let (_, data) = load(store)?;
    let mut items = Vec::new();
    let mut quarantined = Vec::new();
    for (id, slot) in data.slots {
        if slot.current.is_none() {
            continue;
        }
        let Ok(active) = slot.active(&id) else {
            quarantined.push(id);
            continue;
        };
        let specific = project
            .as_ref()
            .and_then(|repo| slot.projects.get(repo))
            .copied();
        let previous = slot
            .previous
            .as_ref()
            .and_then(|e| e.verify().ok())
            .map(|p| p.summary.manifest.version);
        items.push(json!({"summary":active.summary,"global":slot.global,"project":specific,"enabled":specific.unwrap_or(slot.global),
      "previousVersion":previous,"active":leases.values().filter(|l|l.id==id&&l.expires>Instant::now()).count()}));
    }
    // Native services can only be supplied by the host build. These are
    // capabilities, not user-installable catalog entries or process handles.
    let product = h.platform_host.product();
    let mut native = Vec::new();
    if let Some(service) = product.services.iter().find(|s| s.id == "bi.engine" && s.protocol == "rpc1") {
        if h.platform_host.registry.lookup("bi.open").is_some_and(|tool| tool.ui && tool.service == service.id) {
            native.push(json!({
                "id":"bi", "sha256":service.sha256,
                "analyst":product.profile("bi.analyst").is_some_and(|p|
                    p.contexts.iter().any(|c| c=="bi.selection") && p.tools.iter().any(|t| t=="bi.selected")),
            }));
        }
    }
    Ok(json!({"revision":data.revision,"apiVersion":API_VERSION,
        "items":items,"quarantined":quarantined,"native":native}))
}

fn manage(store: &Store, raw: Manage, h: &DaemonHandles, leases: &mut Leases) -> Result<Value> {
    let Manage {
        id,
        revision,
        digest,
        action,
    } = raw;
    let (before, mut data) = load(store)?;
    if revision != data.revision {
        return Err(stale());
    }
    let active = leases
        .values()
        .any(|l| l.id == id && l.expires > Instant::now());
    let mut revoked = None;
    if let Action::Install {
        package,
        fingerprint,
    } = action
    {
        let (envelope, verified) = verify(&package)?;
        let summary = verified.summary;
        if id != summary.manifest.id
            || digest != summary.digest
            || fingerprint != summary.fingerprint
        {
            return Err(stale());
        }
        if active {
            return Err(RpcError::conflict(
                "close active plugin views before updating",
            ));
        }
        if let Some(old) = data.slots.get(&id) {
            old.review(&summary)?;
        } else if data.slots.len() >= 256 {
            return Err(invalid("too many local plugins"));
        }
        let slot = data.slots.entry(id.clone()).or_default();
        slot.newest = summary.manifest.version;
        slot.newest_digest = summary.digest;
        slot.fingerprint = summary.fingerprint;
        slot.previous = slot.current.replace(envelope);
        slot.reset();
    } else {
        let slot = data.slots.get_mut(&id).ok_or_else(missing)?;
        if slot.active(&id)?.summary.digest != digest {
            return Err(stale());
        }
        match action {
            Action::Global { enabled } => {
                slot.global = enabled;
                if !enabled {
                    revoked = Some(None)
                }
            }
            Action::Project {
                worktree_id,
                enabled,
            } => {
                let project = Scope {
                    worktree_id: Some(worktree_id),
                    thread_id: None,
                }
                .project(h, store)?
                .ok_or_else(missing)?;
                if let Some(on) = enabled {
                    slot.projects.insert(project.clone(), on);
                } else {
                    slot.projects.remove(&project);
                }
                if !enabled.unwrap_or(slot.global) {
                    revoked = Some(Some(project))
                }
            }
            Action::Disable => {
                slot.reset();
                revoked = Some(None);
            }
            Action::Remove | Action::Rollback if active => {
                return Err(RpcError::conflict("close active plugin views first"))
            }
            Action::Remove => {
                slot.reset();
                slot.current = None;
                slot.previous = None;
                // Persist publisher continuity even when all package contents are removed.
            }
            Action::Rollback => {
                let saved = slot.previous.take().ok_or_else(missing)?;
                let old = saved.verify().map_err(invalid)?;
                if old.summary.fingerprint != slot.fingerprint || old.summary.manifest.id != id {
                    return Err(stale());
                }
                slot.current = Some(saved);
                slot.reset();
            }
            Action::Install { .. } => return Err(stale()),
        }
    }
    data.revision = revision.checked_add(1).ok_or_else(stale)?;
    let json = serde_json::to_string(&data).map_err(|_| invalid("invalid package state"))?;
    if json.len() > MAX_CATALOG {
        return Err(invalid("plugin directory size limit reached"));
    }
    if !store
        .compare_and_set_meta(KEY, before.as_deref(), &json)
        .map_err(|_| RpcError::internal("plugin catalog could not be saved"))?
    {
        return Err(stale());
    }
    if let Some(project) = &revoked {
        leases.retain(|_, l| l.id != id || (project.is_some() && &l.project != project))
    }
    // Publish only the committed revision and revocation scope. Never send a
    // plugin package, path, form content, or any lease through the event bus.
    h.agent.bus.publish_ephemeral(
        rover_protocol::EVENT_PLUGIN_CATALOG_CHANGED,
        &json!({
            "revision":data.revision,"id":id,
            "revoked":revoked.is_some(),"project":revoked.flatten()
        }),
    );
    Ok(json!({"revision":data.revision}))
}

fn session(store: &Store, op: Session, h: &DaemonHandles, leases: &mut Leases) -> Result<Value> {
    let ttl = Instant::now() + TTL;
    match op {
        Session::Close { lease } => {
            leases.remove(&lease);
            Ok(json!({"closed":true}))
        }
        Session::Renew { lease } => {
            let l = leases.get_mut(&lease).ok_or_else(missing)?;
            let (_, doc) = load(store)?;
            let slot = doc.slots.get(&l.id).ok_or_else(missing)?;
            if slot.active(&l.id)?.summary.digest != l.digest {
                return Err(stale());
            }
            l.expires = ttl;
            Ok(json!({"renewed":true}))
        }
        Session::Open {
            scope,
            id,
            digest,
            command,
            temporary,
        } => {
            let project = scope.project(h, store)?;
            let (_, doc) = load(store)?;
            let slot = doc.slots.get(&id).ok_or_else(missing)?;
            let mode = project.as_ref().and_then(|p| slot.projects.get(p)).copied();
            if mode == Some(false) || (!mode.unwrap_or(slot.global) && !temporary) {
                return Err(RpcError::permission_denied(
                    "plugin disabled for this scope",
                ));
            }
            if leases.len() >= 32 {
                return Err(RpcError::conflict(
                    "close unused views before opening another",
                ));
            }
            let verified = slot.active(&id)?;
            if verified.summary.digest != digest {
                return Err(stale());
            }
            let c = &verified.summary.manifest.contributes;
            let cmd = c
                .commands
                .iter()
                .find(|c| c.id == command)
                .ok_or_else(missing)?;
            let view = c
                .views
                .iter()
                .find(|v| v.id == cmd.view)
                .ok_or_else(missing)?;
            let panel = verified.panels.get(&view.asset).ok_or_else(missing)?;
            let lease = crate::rand_hex(24);
            leases.insert(
                lease.clone(),
                Lease {
                    id,
                    digest,
                    expires: ttl,
                    project,
                },
            );
            Ok(
                json!({"lease":lease,"kind":view.kind,"panel":panel,"permissions":verified.summary.manifest.permissions,"apiVersion":API_VERSION}),
            )
        }
    }
}

pub fn register(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    let live = Arc::new(Mutex::new(Leases::new()));
    server.register_method("plugin.inspect", move |ctx, raw| async move {
        inspect(&ctx.server.store, parse(raw)?)
    });
    let view = h.clone();
    let for_list = live.clone();
    server.register_method("plugin.list", move |ctx, raw| {
        let live = for_list.clone();
        let h = view.clone();
        async move {
            let leases = live
                .lock()
                .map_err(|_| RpcError::internal("plugin manager unavailable"))?;
            list(&ctx.server.store, parse(raw)?, &h, &leases)
        }
    });
    let admin = h.clone();
    let for_manage = live.clone();
    server.register_method("plugin.manage", move |ctx, raw| {
        let live = for_manage.clone();
        let h = admin.clone();
        async move {
            let mut leases = live
                .lock()
                .map_err(|_| RpcError::internal("plugin manager unavailable"))?;
            manage(&ctx.server.store, parse(raw)?, &h, &mut leases)
        }
    });
    server.register_method("plugin.session", move |ctx, raw| {
        let live = live.clone();
        let h = h.clone();
        async move {
            let mut leases = live
                .lock()
                .map_err(|_| RpcError::internal("plugin manager unavailable"))?;
            leases.retain(|_, l| l.expires > Instant::now());
            session(&ctx.server.store, parse(raw)?, &h, &mut leases)
        }
    });
}
