//! Connection identity, paired-device `view`/`control` access control, and
//! single-owner PTY control arbitration (`pty.takeControl` / `pty.controlChanged`).

use rover_protocol::{
    Notification, StoredEvent, EVENT_AUTOMATION_FRAME, EVENT_DEVICE_ACCESS_CHANGED,
    EVENT_PTY_CONTROL_CHANGED, JSONRPC_VERSION,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;
use crate::outbound;

pub type RoleLookup = Arc<dyn Fn() -> String + Send + Sync>;

#[derive(Clone)]
pub enum ClientRole {
    LocalOwner,
    Paired { device_id: String, role: RoleLookup },
}

struct PtyWatch {
    views: std::collections::HashSet<String>,
    detach: Box<dyn FnOnce()+Send>,
}

pub struct ClientConn {
    pub id: String,
    pub local: bool,
    pub role: ClientRole,
    tx: outbound::Sender<String>,
    closed_tx: watch::Sender<bool>,
    closed_rx: watch::Receiver<bool>,
    pty_hooks: Mutex<HashMap<String, PtyWatch>>,
}

impl ClientConn {
    pub fn new(id: String, local: bool, role: ClientRole) -> (Arc<Self>, outbound::Receiver<String>) {
        // Loopback is a transport property, not a role. Paired peers can
        // arrive through local tunnels or adb forwards.
        let local=local&&matches!(role,ClientRole::LocalOwner);
        let (tx, rx) = outbound::channel(256);
        let (closed_tx, closed_rx) = watch::channel(false);
        (
            Arc::new(Self {
                id,
                local,
                role,
                tx,
                closed_tx,
                closed_rx,
                pty_hooks: Mutex::new(HashMap::new()),
            }),
            rx,
        )
    }

    pub fn paired_id(&self) -> &str {
        match &self.role {
            ClientRole::LocalOwner => "",
            ClientRole::Paired { device_id, .. } => device_id,
        }
    }

    pub fn effective_access(&self) -> String {
        if self.is_closed() { return String::new(); }
        match &self.role {
            ClientRole::LocalOwner if self.local => "control".to_string(),
            ClientRole::LocalOwner => String::new(),
            ClientRole::Paired { role, .. } => role(),
        }
    }

    pub fn can_control(&self) -> bool {
        self.effective_access() == "control"
    }

    pub fn is_active_access(&self) -> bool {
        if self.is_closed() { return false; }
        match &self.role {
            ClientRole::LocalOwner => self.local,
            ClientRole::Paired { role, .. } => matches!(role().as_str(), "view" | "control"),
        }
    }

    pub fn method_allowed(&self, method: &str) -> bool {
        if self.is_closed() { return false; }
        match &self.role {
            ClientRole::LocalOwner => self.local,
            ClientRole::Paired { role, .. } => {
                let r = role();
                if r != "control" && r != "view" {
                    return false;
                }
                if is_paired_read_method(method) {
                    return true;
                }
                if is_paired_control_method(method) {
                    return r == "control";
                }
                false
            }
        }
    }

    pub fn is_closed(&self) -> bool {
        *self.closed_rx.borrow()
    }

    pub fn closed_signal(&self) -> watch::Receiver<bool> {
        self.closed_rx.clone()
    }

    pub fn send_raw(&self, frame: String) -> bool {
        if self.is_closed() {
            return false;
        }
        let size = frame.len();
        self.tx.try_send(frame, size)
    }

    pub async fn queue_json<T: Serialize>(&self, value: &T) -> bool {
        if self.is_closed() {
            return false;
        }
        let Ok(frame) = serde_json::to_string(value) else {
            return false;
        };
        let size = frame.len();
        let mut closed = self.closed_signal();
        tokio::select! {
            biased;
            _ = closed.wait_for(|stop| *stop) => false,
            result = self.tx.send(frame, size) => result,
        }
    }

    pub fn notify<T: Serialize>(&self, method: &str, params: &T) -> bool {
        let Ok(val) = serde_json::to_value(params) else {
            return false;
        };
        let n = Notification {
            jsonrpc: JSONRPC_VERSION.to_string(),
            method: method.to_string(),
            params: val,
            event_id: 0,
            timestamp: String::new(),
        };
        let Ok(frame) = serde_json::to_string(&n) else {
            return false;
        };
        self.send_raw(frame)
    }

    pub fn close(&self) {
        let _ = self.closed_tx.send(true);
        self.detach_all_ptys();
    }

    // A shared connection can have more than one pane watching a terminal.
    // Replace its output stream on replay but retain every live view handle.
    pub fn track_pty(&self, session_id:String, view_id:&str, detach: Box<dyn FnOnce()+Send>) -> bool {
        let mut hooks=self.pty_hooks.lock().expect("pty hooks lock poisoned");
        if self.is_closed() || (hooks.len()>=128&&!hooks.contains_key(&session_id)) ||
            hooks.get(&session_id).is_some_and(|w|w.views.len()>=16&&!w.views.contains(view_id)) {
            drop(hooks);
            detach();
            return false;
        }
        let old=hooks.remove(&session_id);
        let (mut views,previous)=old.map_or_else(Default::default,|w|(w.views,Some(w.detach)));
        views.insert(view_id.into());
        hooks.insert(session_id,PtyWatch{views,detach});
        drop(hooks);
        if let Some(done)=previous { done(); }
        true
    }

    pub fn has_pty(&self, session_id:&str,view_id:&str)->bool{
        self.pty_hooks.lock().expect("pty hooks lock poisoned")
            .get(session_id).is_some_and(|w|w.views.contains(view_id))
    }

    pub fn detach_pty(&self,session_id:&str,view_id:&str)->bool{
        let mut hooks=self.pty_hooks.lock().expect("pty hooks lock poisoned");
        if let Some(watch)=hooks.get_mut(session_id){
            if !watch.views.remove(view_id){return false;}
            if watch.views.is_empty(){
                if let Some(old)=hooks.remove(session_id){drop(hooks);(old.detach)();}
            }
            return true;
        }
        false
    }

    pub fn detach_all_ptys(&self) {
        let hooks: Vec<Box<dyn FnOnce() + Send>> = {
            let mut guard = self.pty_hooks.lock().expect("pty hooks lock poisoned");
            guard.drain().map(|(_, v)| v.detach).collect()
        };
        for h in hooks {
            h();
        }
    }
}

/// Input leases belong to a single (connection, view) pair. A new
/// control epoch invalidates delayed packets even on an A -> B -> A handoff.
struct PtyLease{
    conn:Arc<ClientConn>,
    view:String,
    epoch:u64,
}
impl PtyLease{
    fn owns(&self,conn:&ClientConn,view:&str)->bool{
        self.conn.id==conn.id && self.view==view
    }
    fn revoked(&self,sid:&str){
        let _=self.conn.notify(EVENT_PTY_CONTROL_CHANGED,&json!({
            "sessionId":sid,"viewId":self.view,"controlEpoch":self.epoch,"controlling":false
        }));
    }
}
#[derive(Default)]
pub struct PtyControlRegistry{
    owners:Mutex<HashMap<String,PtyLease>>,
    next:std::sync::atomic::AtomicU64,
}

impl PtyControlRegistry{
    pub fn acquire(&self,conn:&Arc<ClientConn>,sid:&str,view:&str,if_free:bool)->Option<u64>{
        let mut owners=self.owners.lock().expect("pty owners lock poisoned");
        if conn.is_closed()||!conn.can_control()||!conn.has_pty(sid,view){return None;}
        if let Some(prev)=owners.get(sid){
            if prev.owns(conn,view){return Some(prev.epoch);}
            if if_free{return None;}
            prev.revoked(sid);
        }
        let epoch=self.next.fetch_add(1,std::sync::atomic::Ordering::Relaxed)+1;
        owners.insert(sid.into(),PtyLease{conn:conn.clone(),view:view.into(),epoch});
        Some(epoch)
    }
    pub fn epoch(&self,conn:&ClientConn,sid:&str,view:&str)->Option<u64>{
        if !conn.can_control()||conn.is_closed(){return None;}
        self.owners.lock().expect("pty owners lock poisoned").get(sid)
            .filter(|l|l.owns(conn,view)&&conn.has_pty(sid,view)).map(|l|l.epoch)
    }
    pub fn release(&self,conn:&ClientConn,sid:&str,view:&str){
        let mut owners=self.owners.lock().expect("pty owners lock poisoned");
        if owners.get(sid).is_some_and(|l|l.owns(conn,view)){owners.remove(sid);}
    }
    pub fn finish(&self,sid:&str){
        if let Some(lease)=self.owners.lock().expect("pty owners lock poisoned").remove(sid){lease.revoked(sid);}
    }
    pub fn release_all_for(&self,conn:&Arc<ClientConn>){
        self.owners.lock().expect("pty owners lock poisoned").retain(|sid,lease|{
            if lease.conn.id!=conn.id{return true;}
            lease.revoked(sid);
            false
        });
    }
}

fn is_paired_read_method(method: &str) -> bool {
    matches!(
        method,
        "agent.listProviders"
            | "agent.listCommands"
            | "agent.listModels"
            | "appearance.get"
            | "node.info"
            | "node.telemetry"
            | "chart.snapshots"
            | "sync.hello"
            | "sync.replay"
            | "repo.list"
            | "worktree.list"
            | "git.status"
            | "git.diff"
            | "git.branches"
            | "fs.listTree"
            | "fs.searchFiles"
            | "fs.searchText"
            | "fs.readFile"
            | "checkpoint.list"
            | "checkpoint.diff"
            | "pty.list"
            | "pty.attach"
            | "pty.detach"
            | "group.list"
            | "thread.list"
            | "thread.get"
            | "thread.events"
            | "permission.list"
            | "question.list"
            | "port.list"
            | "device.access"
            | "context.status"
            | "usage.summary"
            | "usage.analytics"
            | "usage.entries"
            | "telemetry.usage"
            | "needsYou.list"
            | "orchestrator.listTasks"
            | "task.list"
            | "memory.list"
            | "dag.get"
            | "dag.tree"
            | "racing.list"
            | "racing.get"
            | "verification.list"
            | "connectors.listIssues"
            | "connectors.pullPrComments"
            | "connectors.getPrStatus"
            | "connectors.getCiFailureLogs"
            | "automation.listTriggers"
            | "workflow.scheduleStatus"
            | "bot.list"
            | "provider.listInstances"
            | "provider.listProfiles"
            | "rover.overview"
            | "rover.contextHub"
            | "mcp.poolStatus"
            | "worktree.spaceAnalysis"
            | "vault.search"
            | "vault.stats"
            | "thread.handoffStatus"
            | "review.buildTour"
            | "rateLimit.status"
            | "diagnostics.telemetry"
            | "diagnostics.breadcrumbs"
            | "workflow.list"
            | "workflow.pending"
            | "workflow.activity"
            | "workflow.runs"
            | "speech.getConfig"
            | "skill.list"
            | "skill.read"
            | "mcp.registryList"
            | "agent.available"
            | "swarm.list"
            | "swarm.get"
            | "swarm.board"
    )
}

fn is_paired_control_method(method: &str) -> bool {
    matches!(
        method,
        "reference.preview"
            | "reference.authorize"
            | "desk.edit"
            | "appearance.save"
            | "worktree.linkFolder"
            | "worktree.create"
            | "worktree.remove"
            | "git.stage"
            | "git.unstage"
            | "git.stageHunk"
            | "git.unstageHunk"
            | "git.discardHunk"
            | "git.discard"
            | "git.commit"
            | "git.draftCommit"
            | "git.push"
            | "git.operation"
            | "fs.createFile"
            | "fs.writeFile"
            | "checkpoint.create"
            | "checkpoint.preview"
            | "checkpoint.rollback"
            | "pty.create"
            | "pty.input"
            | "pty.resize"
            | "pty.kill"
            | "pty.takeControl"
            | "thread.create"
            | "thread.fork"
            | "thread.promote"
            | "group.change"
            | "continuity.status"
            | "continuity.fetch"
            | "continuity.publish"
            | "continuity.dismiss"
            | "thread.rename"
            | "thread.setDone"
            | "thread.summarizeTitle"
            | "thread.predictPrompt"
            | "thread.prompt"
            | "thread.withdrawPrompt"
            | "thread.cancel"
            | "thread.handoffToTerminal"
            | "thread.setPolicy"
            | "thread.restart"
            | "thread.handoff"
            | "thread.import"
            | "question.answer"
            | "review.sendInlineComments"
            | "permission.resolve"
            | "context.compact"
            | "verification.preview"
            | "verification.run"
            | "racing.start"
            | "racing.snapshot"
            | "racing.compare"
            | "racing.compose"
            | "racing.deliver"
            | "racing.prepareTarget"
            | "racing.judge"
            | "racing.adopt"
            | "memory.upsert"
            | "memory.delete"
            | "orchestrator.upsertTask"
            | "task.upsert"
            | "connectors.createPr"
            | "connectors.replyPrComment"
            | "automation.run"
            | "automation.pauseTrigger"
            | "wol.wake"
            | "bot.run"
            | "rover.memory.upsert"
            | "rover.memory.delete"
            | "rover.thread"
            | "worktree.cleanupExecute"
            | "thread.handoffExport"
            | "thread.handoffImport"
            | "thread.handoffAbort"
            | "review.markStopRead"
            | "review.askStop"
            | "diagnostics.dismissPressure"
            | "workflow.start"
            | "workflow.signal"
            | "workflow.cancel"
            | "workflow.pauseSchedule"
            | "speech.transcribe"
            | "agent.invoke"
            | "agent.sendMessage"
            | "agent.status"
            | "agent.cancel"
            | "swarm.create"
            | "swarm.addMember"
            | "swarm.post"
            | "swarm.upsertTask"
            | "swarm.pause"
            | "swarm.resume"
            | "swarm.abort"
            | "swarm.mergeMember"
            | "command.lookup"
    )
}

/// RPC methods explicitly restricted to `ClientRole::LocalOwner` (host secrets,
/// device/pairing management, SSH/Coord administration, daemon lifecycle, and
/// local-only MCP/engine callbacks). Paired devices are always denied.
pub fn is_local_owner_only_method(method: &str) -> bool {
    matches!(
        method,
        "agent.deleteProvider"
            | "agent.saveProvider"
            | "agent.probeDoctor"
            | "agent.setCliOverride"
            | "appearance.configure"
            | "repo.trustSetup"
            | "session.listExternal"
            | "session.adoptExternal"
            | "vault.reindex"
            | "automation.upsertTrigger"
            | "automation.deleteTrigger"
            | "bot.upsert"
            | "bot.delete"
            | "automation.agentTool"
            | "bot.webhookConfig"
            | "coord.auth.citadel"
            | "coord.device.list"
            | "coord.device.register"
            | "coord.device.revoke"
            | "coord.notify.blind"
            | "coord.token.create"
            | "core.event"
            | "core.register"
            | "core.reply"
            | "device.requestSsh"
            | "device.invite"
            | "device.list"
            | "device.setAccess"
            | "chart.share"
            | "continuity.share"
            | "engine.coordinate"
            | "engine.quit"
            | "engine.setRemote"
            | "engine.status"
            | "extension.tools"
            | "extension.agent"
            | "extension.preview"
            | "extension.access"
            | "plugin.list"
            | "plugin.inspect"
            | "plugin.manage"
            | "plugin.session"
            | "extension.call"
            | "extension.cancel"
            | "racing.previewRestore"
            | "racing.restore"
            | "racing.verify"
            | "rateLimit.setConfig"
            | "rateLimit.clearCooldown"
            | "hub.agentTool"
            | "mcpApp.readResource"
            | "mcpApp.listContext"
            | "mcpApp.callTool"
            | "mcpApp.updateModelContext"
            | "mcp.poolEvict"
            | "mcp.poolRestart"
            | "mcp.registryDelete"
            | "mcp.registryTest"
            | "mcp.registryUpsert"
            | "pair.list"
            | "pair.update"
            | "permission.request"
            | "policy.getRules"
            | "policy.setRules"
            | "provider.deleteInstance"
            | "provider.deleteProfile"
            | "provider.probeProfileModels"
            | "provider.testProfile"
            | "provider.upsertInstance"
            | "provider.upsertProfile"
            | "question.ask"
            | "repo.add"
            | "repo.remove"
            | "review.exportAuditBundle"
            | "rover.metaTool"
            | "skill.importExternal"
            | "skill.install"
            | "skill.remove"
            | "skill.toggle"
            | "speech.setConfig"
            | "port.discover"
            | "port.forward"
            | "port.remove"
            | "port.unforward"
            | "ssh.bootstrap"
            | "ssh.connect"
            | "ssh.deleteTarget"
            | "ssh.listTargets"
            | "ssh.manageRemote"
            | "ssh.openPty"
            | "ssh.remoteService"
            | "ssh.upsertTarget"
            | "telemetry.updateBudget"
            | "racing.previewJudge"
            | "usage.setBudget"
            | "workflow.delete"
            | "workflow.preview"
            | "workflow.schedules"
            | "workflow.schedule"
            | "workflow.upsert"
    )
}

/// Returns all local-owner-only RPC methods (for exhaustive anti-drift checks).
pub fn local_owner_only_methods() -> &'static [&'static str] {
    &[
        "agent.deleteProvider",
        "agent.saveProvider",
        "agent.probeDoctor",
        "agent.setCliOverride",
        "appearance.configure",
        "repo.trustSetup",
        "session.listExternal",
        "session.adoptExternal",
        "vault.reindex",
        "automation.upsertTrigger",
        "automation.deleteTrigger",
        "bot.upsert",
        "bot.delete",
        "automation.agentTool",
        "bot.webhookConfig",
        "coord.auth.citadel",
        "coord.device.list",
        "coord.device.register",
        "coord.device.revoke",
        "coord.notify.blind",
        "coord.token.create",
        "core.event",
        "core.register",
        "core.reply",
        "device.requestSsh",
        "device.invite",
        "device.list",
        "device.setAccess",
        "chart.share",
        "continuity.share",
        "engine.coordinate",
        "engine.quit",
        "engine.setRemote",
        "engine.status",
        "extension.tools",
        "extension.agent",
        "extension.preview",
        "extension.access",
        "plugin.list",
        "plugin.inspect",
        "plugin.manage",
        "plugin.session",
        "extension.call",
        "extension.cancel",
        "racing.previewRestore",
        "racing.restore",
        "racing.verify",
        "rateLimit.setConfig",
        "rateLimit.clearCooldown",
        "hub.agentTool",
        "mcpApp.readResource",
        "mcpApp.listContext",
        "mcpApp.callTool",
        "mcpApp.updateModelContext",
        "mcp.poolEvict",
        "mcp.poolRestart",
        "mcp.registryDelete",
        "mcp.registryTest",
        "mcp.registryUpsert",
        "pair.list",
        "pair.update",
        "permission.request",
        "policy.getRules",
        "policy.setRules",
        "provider.deleteInstance",
        "provider.deleteProfile",
        "provider.probeProfileModels",
        "provider.testProfile",
        "provider.upsertInstance",
        "provider.upsertProfile",
        "question.ask",
        "repo.add",
        "repo.remove",
        "review.exportAuditBundle",
        "rover.metaTool",
        "skill.importExternal",
        "skill.install",
        "skill.remove",
        "skill.toggle",
        "speech.setConfig",
        "port.discover",
        "port.forward",
        "port.remove",
        "port.unforward",
        "ssh.bootstrap",
        "ssh.connect",
        "ssh.deleteTarget",
        "ssh.listTargets",
        "ssh.manageRemote",
        "ssh.openPty",
        "ssh.remoteService",
        "ssh.upsertTarget",
        "telemetry.updateBudget",
        "racing.previewJudge",
        "usage.setBudget",
        "workflow.delete",
        "workflow.preview",
        "workflow.schedules",
        "workflow.schedule",
        "workflow.upsert",
    ]
}

/// Returns all paired-device allowlisted RPC method names (for anti-drift verification tests).
pub fn paired_allowlisted_methods() -> &'static [&'static str] {
    &[
        "agent.listProviders",
        "agent.listCommands",
        "agent.listModels",
        "appearance.get",
        "node.info",
        "node.telemetry",
        "chart.snapshots",
        "sync.hello",
        "sync.replay",
        "repo.list",
        "worktree.list",
        "git.status",
        "git.diff",
        "git.branches",
        "fs.listTree",
        "fs.searchFiles",
        "fs.searchText",
        "fs.readFile",
        "checkpoint.list",
        "checkpoint.diff",
        "pty.list",
        "pty.attach",
        "pty.detach",
        "group.list",
        "thread.list",
        "thread.get",
        "thread.events",
        "permission.list",
        "question.list",
        "port.list",
        "device.access",
        "context.status",
        "usage.summary",
        "usage.analytics",
        "usage.entries",
        "telemetry.usage",
        "needsYou.list",
        "orchestrator.listTasks",
        "task.list",
        "memory.list",
        "dag.get",
        "dag.tree",
        "racing.list",
        "racing.get",
        "verification.list",
        "connectors.listIssues",
        "connectors.pullPrComments",
        "connectors.getPrStatus",
        "connectors.getCiFailureLogs",
        "automation.listTriggers",
        "workflow.scheduleStatus",
        "bot.list",
        "provider.listInstances",
        "provider.listProfiles",
        "rover.overview",
        "rover.contextHub",
        "reference.preview",
        "reference.authorize",
        "desk.edit",
        "appearance.save",
        "worktree.linkFolder",
        "worktree.create",
        "worktree.remove",
        "git.stage",
        "git.unstage",
        "git.stageHunk",
        "git.unstageHunk",
        "git.discardHunk",
        "git.discard",
        "git.commit",
        "git.draftCommit",
        "git.push",
        "git.operation",
        "fs.createFile",
        "fs.writeFile",
        "checkpoint.create",
        "checkpoint.preview",
        "checkpoint.rollback",
        "pty.create",
        "pty.input",
        "pty.resize",
        "pty.kill",
        "pty.takeControl",
        "thread.create",
        "thread.fork",
        "thread.promote",
        "group.change",
        "continuity.status",
        "continuity.fetch",
        "continuity.publish",
        "continuity.dismiss",
        "thread.rename",
        "thread.setDone",
        "thread.summarizeTitle",
        "thread.predictPrompt",
        "thread.prompt",
        "thread.withdrawPrompt",
        "thread.cancel",
        "thread.handoffToTerminal",
        "thread.setPolicy",
        "thread.restart",
        "thread.handoff",
        "thread.import",
        "question.answer",
        "review.sendInlineComments",
        "permission.resolve",
        "context.compact",
        "verification.preview",
        "verification.run",
        "racing.start",
        "racing.snapshot",
        "racing.compare",
        "racing.compose",
        "racing.deliver",
        "racing.prepareTarget",
        "racing.judge",
        "racing.adopt",
        "memory.upsert",
        "memory.delete",
        "orchestrator.upsertTask",
        "task.upsert",
        "connectors.createPr",
        "connectors.replyPrComment",
        "automation.run",
        "automation.pauseTrigger",
        "wol.wake",
        "bot.run",
        "rover.memory.upsert",
        "rover.memory.delete",
        "rover.thread",
        "mcp.poolStatus",
        "worktree.spaceAnalysis",
        "vault.search",
        "vault.stats",
        "thread.handoffStatus",
        "review.buildTour",
        "rateLimit.status",
        "diagnostics.telemetry",
        "diagnostics.breadcrumbs",
        "workflow.list",
        "workflow.pending",
        "workflow.activity",
        "workflow.runs",
        "speech.getConfig",
        "skill.list",
        "skill.read",
        "mcp.registryList",
        "agent.available",
        "swarm.list",
        "swarm.get",
        "swarm.board",
        "worktree.cleanupExecute",
        "thread.handoffExport",
        "thread.handoffImport",
        "thread.handoffAbort",
        "review.markStopRead",
        "review.askStop",
        "diagnostics.dismissPressure",
        "workflow.start",
        "workflow.signal",
        "workflow.cancel",
        "workflow.pauseSchedule",
        "speech.transcribe",
        "agent.invoke",
        "agent.sendMessage",
        "agent.status",
        "agent.cancel",
        "swarm.create",
        "swarm.addMember",
        "swarm.post",
        "swarm.upsertTask",
        "swarm.pause",
        "swarm.resume",
        "swarm.abort",
        "swarm.mergeMember",
        "command.lookup",
    ]
}

/// Evaluates whether a durable `StoredEvent` is visible to a connection with
/// `conn_role` and `conn_device_id`. Shared consistently by `sync.hello`,
/// `sync.replay`, and live `EventBus` fanout.
pub fn is_event_visible_for_connection(
    event: &StoredEvent,
    conn_role: &ClientRole,
    conn_device_id: &str,
) -> bool {
    is_event_parts_visible_for_connection(
        &event.stream,
        &event.method,
        &event.payload,
        conn_role,
        conn_device_id,
    )
}

/// Evaluates event visibility from `(stream, method, payload)` so both live
/// `EventBus` fanout and SQLite replay enforce the exact same authorization rules.
///
/// Rules are strictly fail-closed:
/// - `ClientRole::LocalOwner` sees all host events.
/// - Revoked / pending / unknown paired connections see zero events.
/// - Private / owner-only streams (`private*`, `owner*`, `local_owner`), owner-only
///   methods, and payloads marked `ownerOnly: true` / `private: true` / `visibility: "owner" | "local_owner" | "local_only" | "private"`
///   are hidden from paired devices unless explicitly scoped to that device via
///   `targetDeviceId`, `allowedDeviceIds`, or a `device:<id>` stream.
/// - `control` / `control_only` visibility or `minAccess: "control"` is hidden from
///   paired `view` devices.
/// - Unrecognized `visibility` / `minAccess` values fail closed for paired devices.
pub(crate) fn pty_visible(role: &ClientRole, shell: &str) -> bool {
    matches!(role, ClientRole::LocalOwner) || !shell.starts_with("ssh://")
}

pub fn is_event_parts_visible_for_connection(
    stream: &str,
    method: &str,
    payload: &Value,
    conn_role: &ClientRole,
    conn_device_id: &str,
) -> bool {
    let ClientRole::Paired {device_id, role} = conn_role else { return true; };
    let effective = if conn_device_id.is_empty() { device_id } else { conn_device_id };
    event_visible_with_access(stream, method, payload, conn_role, effective, &role())
}

/// Pure filter for a single live frame or a version-fenced replay page.
/// In particular it must not call the database-backed role lookup under
/// Store::list_events_after_filtered's SQLite lock.
pub(crate) fn event_visible_with_access(
    stream: &str, method: &str, payload: &Value, conn_role: &ClientRole,
    effective_device_id: &str, access: &str,
) -> bool {
    if matches!(conn_role, ClientRole::LocalOwner) { return access == "control"; }
    if !matches!(access, "view" | "control") || effective_device_id.is_empty() {
        return false;
    }

    // 1. Stream-level restrictions
    let stream_low = stream.trim().to_ascii_lowercase();
    if stream_low == "owner"
        || stream_low == "local_owner"
        || stream_low == "owner_only"
        || stream_low.starts_with("owner:")
        || stream_low.starts_with("local_owner:")
    {
        return false;
    }
    if (stream_low == "control" || stream_low.starts_with("control:")) && access != "control" {
        return false;
    }
    if let Some(rest) = stream.trim().strip_prefix("device:") {
        let target = rest.split(':').next().unwrap_or("");
        if target.is_empty() || effective_device_id != target {
            return false;
        }
    } else if let Some(rest) = stream.trim().strip_prefix("private:device:") {
        let target = rest.split(':').next().unwrap_or("");
        if target.is_empty() || effective_device_id != target {
            return false;
        }
    } else if (stream_low == "private" || stream_low.starts_with("private:"))
        && !payload_explicitly_grants_device(payload, effective_device_id)
    {
        return false;
    }

    // 2. Method-level restrictions
    let method_trimmed = method.trim();
    if matches!(method_trimmed, rover_protocol::EVENT_EXTENSION_DOCUMENT_CHANGED | rover_protocol::EVENT_PLUGIN_CATALOG_CHANGED) {
        return false;
    }
    if method_trimmed == rover_protocol::EVENT_PTY_CHANGED
        && !payload.pointer("/session/shell").and_then(Value::as_str)
            .is_some_and(|shell| pty_visible(conn_role, shell))
    {
        return false;
    }
    if (method_trimmed == EVENT_AUTOMATION_FRAME
        || method_trimmed == rover_protocol::EVENT_PORTS_DISCOVERED
        || is_local_owner_only_method(method_trimmed)
        || method_trimmed.starts_with("private.")
        || method_trimmed.starts_with("owner.")
        || method_trimmed.starts_with("local."))
        && !payload_explicitly_grants_device(payload, effective_device_id)
    {
        return false;
    }
    if method_trimmed == EVENT_DEVICE_ACCESS_CHANGED
        && !payload_explicitly_grants_device(payload, effective_device_id)
    {
        return false;
    }

    // 3. Payload-level visibility / audience metadata (fail-closed)
    if let Some(obj) = payload.as_object() {
        if obj
            .get("ownerOnly")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return false;
        }

        if let Some(target_dev) = obj.get("targetDeviceId").and_then(Value::as_str) {
            if !target_dev.is_empty() && effective_device_id != target_dev {
                return false;
            }
        }

        if let Some(allowed) = obj.get("allowedDeviceIds").and_then(Value::as_array) {
            let matched = allowed
                .iter()
                .filter_map(Value::as_str)
                .any(|id| !id.is_empty() && id == effective_device_id);
            if !matched {
                return false;
            }
        }

        if let Some(min_access) = obj.get("minAccess").and_then(Value::as_str) {
            match min_access.trim().to_ascii_lowercase().as_str() {
                "view" => {}
                "control" => {
                    if access != "control" {
                        return false;
                    }
                }
                _ => return false,
            }
        }

        if obj.get("private").and_then(Value::as_bool).unwrap_or(false)
            && !payload_explicitly_grants_device(payload, effective_device_id)
        {
            return false;
        }

        let vis = obj
            .get("visibility")
            .or_else(|| obj.get("_visibility"))
            .and_then(Value::as_str);
        if let Some(vis_raw) = vis {
            match vis_raw.trim().to_ascii_lowercase().as_str() {
                "" | "public" | "shared" => {}
                "control" | "control_only" => {
                    if access != "control" {
                        return false;
                    }
                }
                "device" | "device_only" | "private" => {
                    if !payload_explicitly_grants_device(payload, effective_device_id) {
                        return false;
                    }
                }
                "owner" | "local_owner" | "local_only" => return false,
                // Fail closed on any unrecognized visibility tag.
                _ => return false,
            }
        }
    }

    true
}

fn payload_explicitly_grants_device(payload: &Value, device_id: &str) -> bool {
    if device_id.is_empty() {
        return false;
    }
    let Some(obj) = payload.as_object() else {
        return false;
    };
    if obj
        .get("ownerOnly")
        .and_then(Value::as_bool)
        .unwrap_or(false)
    {
        return false;
    }
    if let Some(target_dev) = obj.get("targetDeviceId").and_then(Value::as_str) {
        if target_dev == device_id {
            return true;
        }
    }
    if let Some(allowed) = obj.get("allowedDeviceIds").and_then(Value::as_array) {
        if allowed
            .iter()
            .filter_map(Value::as_str)
            .any(|id| id == device_id)
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pressure_is_byte_bounded_and_close_wakes_waiting_replies() {
        let (client, mut rx) = ClientConn::new("slow".into(), true, ClientRole::LocalOwner);
        for _ in 0..256 {
            assert!(client.send_raw("ready".into()));
        }
        let blocked=client.queue_json(&"reply");
        tokio::pin!(blocked);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(15),&mut blocked).await.is_err());
        client.close();
        assert!(matches!(tokio::time::timeout(std::time::Duration::from_millis(200),blocked).await, Ok(false)));
        assert_eq!(rx.recv().await.as_deref(),Some("ready"));

        let (client, mut rx) = ClientConn::new("heavy".into(), true, ClientRole::LocalOwner);
        let frame = "X".repeat(1024*1024);
        let mut sent = 0;
        while sent<48 && client.send_raw(frame.clone()) { sent+=1; }
        assert!((1..48).contains(&sent));
        for _ in 0..sent {assert_eq!(rx.recv().await.unwrap().len(),frame.len());}
        assert!(client.send_raw(frame));
    }

    use std::collections::HashSet;

    #[test]
    fn paired_roles_fail_closed_and_recheck_every_request() {
        let current = Arc::new(Mutex::new(String::from("pending")));
        let lookup = current.clone();
        let (client, _rx) = ClientConn::new(
            "test".into(),
            false,
            ClientRole::Paired {
                device_id: "test".into(),
                role: Arc::new(move || lookup.lock().unwrap().clone()),
            },
        );
        for role in ["pending", "control", "view", "revoked", "unknown"] {
            *current.lock().unwrap() = role.to_owned();
            assert!(!client.method_allowed("method.never.registered"));
            for method in ["pty.input", "permission.resolve", "fs.writeFile"] {
                assert_eq!(
                    client.method_allowed(method),
                    role == "control",
                    "{method} {role}"
                );
            }
            for method in ["question.list", "dag.get", "telemetry.usage", "task.list"] {
                assert_eq!(
                    client.method_allowed(method),
                    matches!(role, "control" | "view"),
                    "{method} {role}"
                );
            }
            for method in local_owner_only_methods() {
                assert!(
                    !client.method_allowed(method),
                    "local-only method {method} must never be allowed for paired role {role}"
                );
            }
            for host_only in [
                "session.listExternal",
                "session.adoptExternal",
                "vault.reindex",
                "provider.upsertInstance",
                "provider.deleteInstance",
                "mcp.poolRestart",
                "mcp.poolEvict",
                "speech.setConfig",
                "workflow.preview",
                "workflow.schedules",
                "workflow.schedule",
                "workflow.upsert",
                "workflow.delete",
            ] {
                assert!(
                    !client.method_allowed(host_only),
                    "host-only method {host_only} must be denied for paired role {role}"
                );
            }
        }
    }

    #[test]
    fn access_classification_buckets_are_mutually_exclusive_and_consistent() {
        let mut seen = HashSet::new();
        for &m in paired_allowlisted_methods() {
            assert!(seen.insert(m), "duplicate in paired_allowlisted_methods: {m}");
            let is_r = is_paired_read_method(m);
            let is_c = is_paired_control_method(m);
            let is_l = is_local_owner_only_method(m);
            assert!(
                (is_r ^ is_c) && !is_l,
                "paired method {m} must belong exclusively to read or control (r={is_r}, c={is_c}, l={is_l})"
            );
        }
        for &m in local_owner_only_methods() {
            assert!(seen.insert(m), "overlap or duplicate in local_owner_only_methods: {m}");
            assert!(is_local_owner_only_method(m), "missing from is_local_owner_only_method: {m}");
            assert!(!is_paired_read_method(m) && !is_paired_control_method(m));
        }
    }

    #[test]
    fn event_visibility_filter_enforces_owner_control_device_and_revoked_boundaries() {
        let owner = ClientRole::LocalOwner;
        let view_a = ClientRole::Paired {
            device_id: "dev_a".into(),
            role: Arc::new(|| "view".into()),
        };
        let ctrl_b = ClientRole::Paired {
            device_id: "dev_b".into(),
            role: Arc::new(|| "control".into()),
        };
        let revoked = ClientRole::Paired {
            device_id: "dev_a".into(),
            role: Arc::new(|| "revoke".into()),
        };

        let make = |stream: &str, method: &str, payload: Value| StoredEvent {
            event_id: 1,
            stream: stream.into(),
            method: method.into(),
            payload,
            created_at: String::new(),
        };

        for method in [
            rover_protocol::EVENT_EXTENSION_DOCUMENT_CHANGED,
            rover_protocol::EVENT_PLUGIN_CATALOG_CHANGED,
        ] {
            let private = make("ephemeral", method, json!({"deviceId":"dev_b"}));
            assert!(is_event_visible_for_connection(&private, &owner, ""));
            for paired in [&view_a, &ctrl_b, &revoked] {
                assert!(!is_event_visible_for_connection(&private, paired, ""));
            }
        }
        for shell in [Some("ssh://remote"), None, Some("/bin/sh")] {
            let event = make("pty", rover_protocol::EVENT_PTY_CHANGED, json!({"session":{"shell":shell}}));
            assert!(is_event_visible_for_connection(&event, &owner, ""));
            for role in [&view_a, &ctrl_b] {
                assert_eq!(is_event_visible_for_connection(&event, role, ""), shell == Some("/bin/sh"));
            }
        }

        // Public event visible to owner, view, control; never to revoked.
        let pub_ev = make("thread:t1", "thread.event", json!({"text": "hello"}));
        assert!(is_event_visible_for_connection(&pub_ev, &owner, ""));
        assert!(is_event_visible_for_connection(&pub_ev, &view_a, "dev_a"));
        assert!(is_event_visible_for_connection(&pub_ev, &ctrl_b, "dev_b"));
        assert!(!is_event_visible_for_connection(&pub_ev, &revoked, "dev_a"));

        // Private / owner-only event hidden from all paired devices.
        let priv_stream = make("private:drafts", "thread.event", json!({"draft": "secret"}));
        assert!(is_event_visible_for_connection(&priv_stream, &owner, ""));
        assert!(!is_event_visible_for_connection(&priv_stream, &view_a, "dev_a"));
        assert!(!is_event_visible_for_connection(&priv_stream, &ctrl_b, "dev_b"));

        let owner_only = make("thread:t1", "thread.event", json!({"ownerOnly": true}));
        assert!(is_event_visible_for_connection(&owner_only, &owner, ""));
        assert!(!is_event_visible_for_connection(&owner_only, &ctrl_b, "dev_b"));

        // Device-scoped event visible ONLY to owner and matching device.
        let dev_a_only = make(
            "device:dev_a:drafts",
            "thread.event",
            json!({"visibility": "device_only", "targetDeviceId": "dev_a", "draft": "mine"}),
        );
        assert!(is_event_visible_for_connection(&dev_a_only, &owner, ""));
        assert!(is_event_visible_for_connection(&dev_a_only, &view_a, "dev_a"));
        assert!(!is_event_visible_for_connection(&dev_a_only, &ctrl_b, "dev_b"));
        assert!(!is_event_visible_for_connection(&dev_a_only, &revoked, "dev_a"));

        // Control-only event hidden from view, visible to control & owner.
        let ctrl_only = make("thread:t1", "thread.event", json!({"visibility": "control_only"}));
        assert!(is_event_visible_for_connection(&ctrl_only, &owner, ""));
        assert!(!is_event_visible_for_connection(&ctrl_only, &view_a, "dev_a"));
        assert!(is_event_visible_for_connection(&ctrl_only, &ctrl_b, "dev_b"));

        // Unknown visibility fails closed for paired devices.
        let unknown_vis = make("thread:t1", "thread.event", json!({"visibility": "future_restricted"}));
        assert!(is_event_visible_for_connection(&unknown_vis, &owner, ""));
        assert!(!is_event_visible_for_connection(&unknown_vis, &ctrl_b, "dev_b"));
    }
}
