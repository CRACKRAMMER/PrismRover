//! Connection identity, paired-device `view`/`control` access control, and
//! single-owner PTY control arbitration (`pty.takeControl` / `pty.controlChanged`).

use rover_protocol::{Notification, EVENT_PTY_CONTROL_CHANGED, JSONRPC_VERSION};
use serde::Serialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

pub type RoleLookup = Arc<dyn Fn() -> String + Send + Sync>;

#[derive(Clone)]
pub enum ClientRole {
    LocalOwner,
    Paired { device_id: String, role: RoleLookup },
}

pub struct ClientConn {
    pub id: String,
    pub local: bool,
    pub role: ClientRole,
    tx: mpsc::Sender<String>,
    closed_tx: watch::Sender<bool>,
    closed_rx: watch::Receiver<bool>,
    pty_hooks: Mutex<HashMap<String, Box<dyn FnOnce() + Send>>>,
}

impl ClientConn {
    pub fn new(id: String, local: bool, role: ClientRole) -> (Arc<Self>, mpsc::Receiver<String>) {
        let (tx, rx) = mpsc::channel(256);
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
        match &self.role {
            ClientRole::LocalOwner => "control".to_string(),
            ClientRole::Paired { role, .. } => role(),
        }
    }

    pub fn can_control(&self) -> bool {
        self.effective_access() == "control"
    }

    pub fn method_allowed(&self, method: &str) -> bool {
        match &self.role {
            ClientRole::LocalOwner => true,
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
        self.tx.try_send(frame).is_ok()
    }

    pub async fn queue_json<T: Serialize>(&self, value: &T) -> bool {
        if self.is_closed() {
            return false;
        }
        let Ok(frame) = serde_json::to_string(value) else {
            return false;
        };
        self.tx.send(frame).await.is_ok()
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

    pub fn track_pty(&self, session_id: String, detach: Box<dyn FnOnce() + Send>) {
        if self.is_closed() {
            detach();
            return;
        }
        let prev = self
            .pty_hooks
            .lock()
            .expect("pty hooks lock poisoned")
            .insert(session_id, detach);
        if let Some(old) = prev {
            old();
        }
    }

    pub fn has_pty(&self, session_id: &str) -> bool {
        self.pty_hooks
            .lock()
            .expect("pty hooks lock poisoned")
            .contains_key(session_id)
    }

    pub fn detach_pty(&self, session_id: &str) -> bool {
        let hook = self
            .pty_hooks
            .lock()
            .expect("pty hooks lock poisoned")
            .remove(session_id);
        if let Some(fn_once) = hook {
            fn_once();
            true
        } else {
            false
        }
    }

    pub fn detach_all_ptys(&self) {
        let hooks: Vec<Box<dyn FnOnce() + Send>> = {
            let mut guard = self.pty_hooks.lock().expect("pty hooks lock poisoned");
            guard.drain().map(|(_, v)| v).collect()
        };
        for h in hooks {
            h();
        }
    }
}

/// Arbitrates single-owner interactive PTY input/resize control across connected clients.
#[derive(Default)]
pub struct PtyControlRegistry {
    owners: Mutex<HashMap<String, Arc<ClientConn>>>,
}

impl PtyControlRegistry {
    pub fn acquire(&self, conn: &Arc<ClientConn>, session_id: &str, take: bool) -> bool {
        if !conn.has_pty(session_id) || !conn.can_control() || conn.is_closed() {
            return false;
        }
        let mut guard = self.owners.lock().expect("pty owners lock poisoned");
        if let Some(prev) = guard.get(session_id) {
            if prev.id != conn.id {
                if !take {
                    return false;
                }
                let prev_clone = prev.clone();
                let _ = prev_clone.notify(
                    EVENT_PTY_CONTROL_CHANGED,
                    &json!({"sessionId": session_id, "controlling": false}),
                );
            }
        }
        guard.insert(session_id.to_string(), conn.clone());
        true
    }

    pub fn is_owner(&self, conn: &Arc<ClientConn>, session_id: &str) -> bool {
        self.owners
            .lock()
            .expect("pty owners lock poisoned")
            .get(session_id)
            .map(|o| o.id == conn.id)
            .unwrap_or(false)
    }

    pub fn has_owner(&self, session_id: &str) -> bool {
        self.owners
            .lock()
            .expect("pty owners lock poisoned")
            .contains_key(session_id)
    }

    pub fn release(&self, conn: &Arc<ClientConn>, session_id: &str) {
        let mut guard = self.owners.lock().expect("pty owners lock poisoned");
        if guard.get(session_id).map(|o| o.id == conn.id).unwrap_or(false) {
            guard.remove(session_id);
        }
    }

    pub fn release_all_for(&self, conn: &Arc<ClientConn>) {
        let mut guard = self.owners.lock().expect("pty owners lock poisoned");
        let owned: Vec<String> = guard
            .iter()
            .filter(|(_, o)| o.id == conn.id)
            .map(|(k, _)| k.clone())
            .collect();
        for sid in owned {
            guard.remove(&sid);
            let _ = conn.notify(
                EVENT_PTY_CONTROL_CHANGED,
                &json!({"sessionId": sid, "controlling": false}),
            );
        }
    }
}

fn is_paired_read_method(method: &str) -> bool {
    matches!(
        method,
        "agent.listProviders"
            | "agent.listCommands"
            | "agent.listModels"
            | "agent.probeDoctor"
            | "appearance.get"
            | "node.info"
            | "node.telemetry"
            | "sync.hello"
            | "sync.replay"
            | "repo.list"
            | "worktree.list"
            | "git.status"
            | "git.diff"
            | "git.branches"
            | "fs.listTree"
            | "fs.searchFiles"
            | "fs.readFile"
            | "checkpoint.list"
            | "checkpoint.diff"
            | "pty.list"
            | "pty.attach"
            | "pty.detach"
            | "thread.list"
            | "thread.get"
            | "thread.events"
            | "permission.list"
            | "question.list"
            | "port.list"
            | "port.discover"
            | "device.access"
            | "context.status"
            | "usage.summary"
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
            | "automation.listTriggers"
            | "bot.list"
            | "provider.listInstances"
            | "provider.listProfiles"
            | "session.listExternal"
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
            | "workflow.runs"
            | "mcpApp.readResource"
            | "mcpApp.listContext"
            | "speech.getConfig"
    )
}

fn is_paired_control_method(method: &str) -> bool {
    matches!(
        method,
        "reference.preview"
            | "desk.edit"
            | "appearance.save"
            | "repo.trustSetup"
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
            | "port.forward"
            | "port.remove"
            | "port.unforward"
            | "thread.create"
            | "thread.fork"
            | "thread.promote"
            | "thread.rename"
            | "thread.prompt"
            | "thread.cancel"
            | "thread.handoffToTerminal"
            | "thread.setPolicy"
            | "thread.restart"
            | "thread.handoff"
            | "thread.import"
            | "provider.upsertInstance"
            | "provider.deleteInstance"
            | "session.adoptExternal"
            | "question.answer"
            | "review.sendInlineComments"
            | "permission.resolve"
            | "context.compact"
            | "verification.run"
            | "racing.start"
            | "racing.judge"
            | "racing.adopt"
            | "memory.upsert"
            | "memory.delete"
            | "orchestrator.upsertTask"
            | "task.upsert"
            | "connectors.createPr"
            | "automation.upsertTrigger"
            | "automation.deleteTrigger"
            | "automation.run"
            | "wol.wake"
            | "bot.upsert"
            | "bot.delete"
            | "bot.run"
            | "rover.memory.upsert"
            | "rover.memory.delete"
            | "rover.thread"
            | "mcp.poolRestart"
            | "mcp.poolEvict"
            | "worktree.cleanupExecute"
            | "vault.reindex"
            | "thread.handoffExport"
            | "thread.handoffImport"
            | "thread.handoffAbort"
            | "review.markStopRead"
            | "review.askStop"
            | "rateLimit.setConfig"
            | "rateLimit.clearCooldown"
            | "diagnostics.dismissPressure"
            | "workflow.upsert"
            | "workflow.delete"
            | "workflow.start"
            | "workflow.signal"
            | "workflow.cancel"
            | "mcpApp.callTool"
            | "mcpApp.updateModelContext"
            | "speech.transcribe"
            | "speech.setConfig"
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
            | "agent.setCliOverride"
            | "appearance.configure"
            | "automation.agentTool"
            | "coord.auth.citadel"
            | "coord.device.list"
            | "coord.device.register"
            | "coord.device.revoke"
            | "coord.notify.blind"
            | "coord.token.create"
            | "core.event"
            | "core.register"
            | "core.reply"
            | "device.invite"
            | "device.list"
            | "device.setAccess"
            | "engine.coordinate"
            | "engine.quit"
            | "engine.setRemote"
            | "engine.status"
            | "extension.access"
            | "extension.call"
            | "pair.list"
            | "pair.update"
            | "permission.request"
            | "policy.getRules"
            | "policy.setRules"
            | "provider.deleteProfile"
            | "provider.probeProfileModels"
            | "provider.testProfile"
            | "provider.upsertProfile"
            | "question.ask"
            | "repo.add"
            | "repo.remove"
            | "review.exportAuditBundle"
            | "rover.metaTool"
            | "ssh.bootstrap"
            | "ssh.connect"
            | "ssh.deleteTarget"
            | "ssh.listTargets"
            | "ssh.manageRemote"
            | "ssh.openPty"
            | "ssh.remoteService"
            | "ssh.upsertTarget"
            | "telemetry.updateBudget"
            | "usage.setBudget"
    )
}

/// Returns all local-owner-only RPC methods (for exhaustive anti-drift checks).
pub fn local_owner_only_methods() -> &'static [&'static str] {
    &[
        "agent.deleteProvider",
        "agent.saveProvider",
        "agent.setCliOverride",
        "appearance.configure",
        "automation.agentTool",
        "coord.auth.citadel",
        "coord.device.list",
        "coord.device.register",
        "coord.device.revoke",
        "coord.notify.blind",
        "coord.token.create",
        "core.event",
        "core.register",
        "core.reply",
        "device.invite",
        "device.list",
        "device.setAccess",
        "engine.coordinate",
        "engine.quit",
        "engine.setRemote",
        "engine.status",
        "extension.access",
        "extension.call",
        "pair.list",
        "pair.update",
        "permission.request",
        "policy.getRules",
        "policy.setRules",
        "provider.deleteProfile",
        "provider.probeProfileModels",
        "provider.testProfile",
        "provider.upsertProfile",
        "question.ask",
        "repo.add",
        "repo.remove",
        "review.exportAuditBundle",
        "rover.metaTool",
        "ssh.bootstrap",
        "ssh.connect",
        "ssh.deleteTarget",
        "ssh.listTargets",
        "ssh.manageRemote",
        "ssh.openPty",
        "ssh.remoteService",
        "ssh.upsertTarget",
        "telemetry.updateBudget",
        "usage.setBudget",
    ]
}

/// Returns all paired-device allowlisted RPC method names (for anti-drift verification tests).
pub fn paired_allowlisted_methods() -> &'static [&'static str] {
    &[
        "agent.listProviders",
        "agent.listCommands",
        "agent.listModels",
        "agent.probeDoctor",
        "appearance.get",
        "node.info",
        "node.telemetry",
        "sync.hello",
        "sync.replay",
        "repo.list",
        "worktree.list",
        "git.status",
        "git.diff",
        "git.branches",
        "fs.listTree",
        "fs.searchFiles",
        "fs.readFile",
        "checkpoint.list",
        "checkpoint.diff",
        "pty.list",
        "pty.attach",
        "pty.detach",
        "thread.list",
        "thread.get",
        "thread.events",
        "permission.list",
        "question.list",
        "port.list",
        "port.discover",
        "device.access",
        "context.status",
        "usage.summary",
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
        "automation.listTriggers",
        "bot.list",
        "provider.listInstances",
        "provider.listProfiles",
        "session.listExternal",
        "rover.overview",
        "rover.contextHub",
        "reference.preview",
        "desk.edit",
        "appearance.save",
        "repo.trustSetup",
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
        "port.forward",
        "port.remove",
        "port.unforward",
        "thread.create",
        "thread.fork",
        "thread.promote",
        "thread.rename",
        "thread.prompt",
        "thread.cancel",
        "thread.handoffToTerminal",
        "thread.setPolicy",
        "thread.restart",
        "thread.handoff",
        "thread.import",
        "provider.upsertInstance",
        "provider.deleteInstance",
        "session.adoptExternal",
        "question.answer",
        "review.sendInlineComments",
        "permission.resolve",
        "context.compact",
        "verification.run",
        "racing.start",
        "racing.judge",
        "racing.adopt",
        "memory.upsert",
        "memory.delete",
        "orchestrator.upsertTask",
        "task.upsert",
        "connectors.createPr",
        "automation.upsertTrigger",
        "automation.deleteTrigger",
        "automation.run",
        "wol.wake",
        "bot.upsert",
        "bot.delete",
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
        "workflow.runs",
        "mcpApp.readResource",
        "mcpApp.listContext",
        "speech.getConfig",
        "mcp.poolRestart",
        "mcp.poolEvict",
        "worktree.cleanupExecute",
        "vault.reindex",
        "thread.handoffExport",
        "thread.handoffImport",
        "thread.handoffAbort",
        "review.markStopRead",
        "review.askStop",
        "rateLimit.setConfig",
        "rateLimit.clearCooldown",
        "diagnostics.dismissPressure",
        "workflow.upsert",
        "workflow.delete",
        "workflow.start",
        "workflow.signal",
        "workflow.cancel",
        "mcpApp.callTool",
        "mcpApp.updateModelContext",
        "speech.transcribe",
        "speech.setConfig",
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
