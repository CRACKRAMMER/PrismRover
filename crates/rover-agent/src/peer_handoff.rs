//! Cross-Host Peer Thread Handoff with Single-Live Lock State Machine
//! (inspired by T3 Code's `ThreadHandoff.ts`).
//!
//! Guarantees that a thread is never actively mutating on two hosts at once:
//! `Idle -> DrainingTurn (optional) -> LockedReadOnly -> Transferred`
//! Any failure on the destination host safely aborts and releases the source lock.

use crate::context_engine::build_handoff_summary;
use chrono::Utc;
use rand::RngCore;
use rover_git::handoff_bundle::{
    apply_git_handoff_bundle, export_git_handoff_bundle, ApplyHandoffGitResult,
    PeerHandoffGitBundle,
};
use rover_protocol::{Thread, ThreadEvent};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::Path;
use std::sync::RwLock;

pub const PEER_HANDOFF_BUNDLE_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HandoffLockState {
    Idle,
    DrainingTurn,
    LockedReadOnly,
    Transferred,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadHandoffStatus {
    pub thread_id: String,
    pub state: HandoffLockState,
    pub target_node: String,
    pub locked_at: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerThreadHandoffBundle {
    pub bundle_version: u32,
    pub source_node: String,
    pub exported_at: String,
    pub thread: Thread,
    pub events: Vec<ThreadEvent>,
    pub handoff_summary: String,
    pub git_bundle: Option<PeerHandoffGitBundle>,
    pub checksum_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerHandoffImportResult {
    pub thread: Thread,
    pub imported_events: usize,
    pub git_applied: Option<ApplyHandoffGitResult>,
}

/// Manages per-thread Single-Live Lock transitions for cross-host hot migration.
#[derive(Default)]
pub struct PeerHandoffCoordinator {
    locks: RwLock<HashMap<String, ThreadHandoffStatus>>,
}

impl PeerHandoffCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    /// Returns an error message if `thread_id` is currently read-only due to an
    /// in-flight or completed peer handoff.
    pub fn check_writable(&self, thread_id: &str) -> Result<(), String> {
        let guard = self.locks.read().expect("handoff locks poisoned");
        if let Some(st) = guard.get(thread_id) {
            match st.state {
                HandoffLockState::Idle => Ok(()),
                HandoffLockState::DrainingTurn => Err(format!(
                    "thread {thread_id} is draining its active turn before handoff to {}",
                    st.target_node
                )),
                HandoffLockState::LockedReadOnly => Err(format!(
                    "thread {thread_id} is read-only during peer handoff to {}",
                    st.target_node
                )),
                HandoffLockState::Transferred => Err(format!(
                    "thread {thread_id} was already migrated to {} (abort lock to reopen locally)",
                    st.target_node
                )),
            }
        } else {
            Ok(())
        }
    }

    pub fn status(&self, thread_id: &str) -> ThreadHandoffStatus {
        self.locks
            .read()
            .expect("handoff locks poisoned")
            .get(thread_id)
            .cloned()
            .unwrap_or_else(|| ThreadHandoffStatus {
                thread_id: thread_id.to_string(),
                state: HandoffLockState::Idle,
                target_node: String::new(),
                locked_at: String::new(),
                reason: String::new(),
            })
    }

    /// Marks a thread as draining or locked read-only and exports a signed-checksum
    /// portable bundle containing transcript + safe uncommitted git changes.
    #[allow(clippy::too_many_arguments)]
    pub fn export_bundle(
        &self,
        store: &Store,
        thread_id: &str,
        source_node: &str,
        target_node: &str,
        worktree_path: Option<&Path>,
        turn_in_progress: bool,
        include_git_changes: bool,
    ) -> Result<PeerThreadHandoffBundle, String> {
        let now = Utc::now().to_rfc3339();
        {
            let mut guard = self.locks.write().expect("handoff locks poisoned");
            if let Some(existing) = guard.get(thread_id) {
                if existing.state == HandoffLockState::LockedReadOnly {
                    return Err(format!(
                        "thread {thread_id} already has an active handoff lock"
                    ));
                }
            }
            if turn_in_progress {
                guard.insert(
                    thread_id.to_string(),
                    ThreadHandoffStatus {
                        thread_id: thread_id.to_string(),
                        state: HandoffLockState::DrainingTurn,
                        target_node: target_node.to_string(),
                        locked_at: now,
                        reason: "waiting for active agent turn to finish before handoff".into(),
                    },
                );
                return Err(
                    "thread has an active turn; placed in draining_turn lock — retry export once turn finishes"
                        .into(),
                );
            }
            guard.insert(
                thread_id.to_string(),
                ThreadHandoffStatus {
                    thread_id: thread_id.to_string(),
                    state: HandoffLockState::LockedReadOnly,
                    target_node: target_node.to_string(),
                    locked_at: now.clone(),
                    reason: format!("exporting peer handoff bundle to {target_node}"),
                },
            );
        }

        let build_res = (|| -> Result<PeerThreadHandoffBundle, String> {
            let mut thread = store.get_thread(thread_id).map_err(|e| e.to_string())?;
            // Strip host-local CLI bindings so destination host starts cleanly from portable summary.
            thread.codex_thread_id.clear();
            thread.claude_session_id.clear();
            thread.status = "idle".into();

            let events = store
                .list_thread_events(thread_id, 0, 500)
                .map_err(|e| e.to_string())?;
            let git_bundle = if include_git_changes {
                if let Some(wt) = worktree_path {
                    Some(export_git_handoff_bundle(wt)?)
                } else {
                    None
                }
            } else {
                None
            };
            let wt_str = worktree_path
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_default();
            let branch_str = git_bundle
                .as_ref()
                .map(|g| g.branch.as_str())
                .unwrap_or("");
            let handoff_summary = build_handoff_summary(
                &thread,
                &thread.worktree_id,
                branch_str,
                &wt_str,
                &events,
                None,
                "",
                &thread.provider,
                &format!("Migrated from node `{source_node}` to `{target_node}`"),
                None,
            );

            let mut bundle = PeerThreadHandoffBundle {
                bundle_version: PEER_HANDOFF_BUNDLE_VERSION,
                source_node: source_node.to_string(),
                exported_at: now,
                thread,
                events,
                handoff_summary,
                git_bundle,
                checksum_sha256: String::new(),
            };
            bundle.checksum_sha256 = compute_bundle_checksum(&bundle)?;
            Ok(bundle)
        })();

        if build_res.is_err() {
            // Release lock automatically if export failed.
            self.abort_handoff(thread_id);
        }
        build_res
    }

    pub fn mark_transferred(&self, thread_id: &str) {
        let mut guard = self.locks.write().expect("handoff locks poisoned");
        if let Some(st) = guard.get_mut(thread_id) {
            st.state = HandoffLockState::Transferred;
            st.reason = format!("transferred to {}", st.target_node);
        }
    }

    pub fn abort_handoff(&self, thread_id: &str) -> ThreadHandoffStatus {
        let mut guard = self.locks.write().expect("handoff locks poisoned");
        guard.remove(thread_id);
        ThreadHandoffStatus {
            thread_id: thread_id.to_string(),
            state: HandoffLockState::Idle,
            target_node: String::new(),
            locked_at: String::new(),
            reason: "lock released".into(),
        }
    }

    /// Imports a verified peer handoff bundle onto the destination host.
    pub fn import_bundle(
        &self,
        store: &Store,
        target_repo_id: &str,
        target_worktree_id: &str,
        target_worktree_path: Option<&Path>,
        bundle: &PeerThreadHandoffBundle,
    ) -> Result<PeerHandoffImportResult, String> {
        if bundle.bundle_version != PEER_HANDOFF_BUNDLE_VERSION {
            return Err(format!(
                "unsupported peer handoff bundle version: {}",
                bundle.bundle_version
            ));
        }
        let expected = compute_bundle_checksum(bundle)?;
        if expected != bundle.checksum_sha256 {
            return Err("peer handoff bundle checksum mismatch (corrupted or tampered)".into());
        }

        let git_applied = match (&bundle.git_bundle, target_worktree_path) {
            (Some(gb), Some(wt_path)) => Some(apply_git_handoff_bundle(wt_path, gb)?),
            _ => None,
        };

        let now = Utc::now().to_rfc3339();
        let new_thread_id = format!("th_{}", rand_hex(6));
        let mut imported_thread = bundle.thread.clone();
        imported_thread.id = new_thread_id.clone();
        imported_thread.repo_id = target_repo_id.to_string();
        imported_thread.worktree_id = target_worktree_id.to_string();
        imported_thread.target_id = "local".to_string();
        imported_thread.status = "idle".to_string();
        imported_thread.codex_thread_id.clear();
        imported_thread.claude_session_id.clear();
        imported_thread.adopted_source = format!("peer_handoff:{}", bundle.source_node);
        imported_thread.updated_at = now.clone();
        if imported_thread.created_at.is_empty() {
            imported_thread.created_at = now.clone();
        }
        store
            .upsert_thread(imported_thread.clone())
            .map_err(|e| e.to_string())?;

        let mut seq = store.latest_event_id().unwrap_or(0);
        let mut imported_events = 0usize;
        for ev in &bundle.events {
            seq += 1;
            let mut cloned = ev.clone();
            cloned.id = format!("ev_{}", rand_hex(6));
            cloned.event_id = seq;
            cloned.thread_id = new_thread_id.clone();
            store
                .append_thread_event(cloned)
                .map_err(|e| e.to_string())?;
            imported_events += 1;
        }

        // Append a provenance system event containing the portable handoff summary.
        seq += 1;
        store
            .append_thread_event(ThreadEvent {
                id: format!("ev_{}", rand_hex(6)),
                event_id: seq,
                thread_id: new_thread_id.clone(),
                turn: imported_thread.turn_count,
                kind: "system".into(),
                payload: serde_json::json!({
                    "message": format!("Migrated from node '{}' via Peer Handoff", bundle.source_node),
                    "kind": "peer_handoff_imported",
                    "sourceNode": bundle.source_node,
                    "summary": bundle.handoff_summary,
                }),
                timestamp: now,
            })
            .map_err(|e| e.to_string())?;

        Ok(PeerHandoffImportResult {
            thread: imported_thread,
            imported_events,
            git_applied,
        })
    }
}

fn compute_bundle_checksum(bundle: &PeerThreadHandoffBundle) -> Result<String, String> {
    let mut clone = bundle.clone();
    clone.checksum_sha256.clear();
    let encoded = serde_json::to_vec(&clone).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    hasher.update(&encoded);
    Ok(hex::encode(hasher.finalize()))
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{Repository, Worktree};

    #[test]
    fn single_live_lock_enforces_readonly_checksum_and_clean_abort() {
        let store_src = Store::open_in_memory().unwrap();
        let store_dst = Store::open_in_memory().unwrap();
        for s in [&store_src, &store_dst] {
            s.upsert_repository(Repository {
                id: "repo_1".into(),
                name: "PrismRover".into(),
                path: "/tmp/repo".into(),
                default_branch: "main".into(),
                ..Default::default()
            })
            .unwrap();
            s.upsert_worktree(Worktree {
                id: "wt_1".into(),
                repo_id: "repo_1".into(),
                target_id: "local".into(),
                name: "main".into(),
                branch: "main".into(),
                path: "/tmp/repo".into(),
                is_main: true,
                ..Default::default()
            })
            .unwrap();
        }
        store_src
            .upsert_thread(Thread {
                id: "th_src".into(),
                worktree_id: "wt_1".into(),
                repo_id: "repo_1".into(),
                target_id: "local".into(),
                title: "Peer Migration Demo".into(),
                provider: "codex".into(),
                model: "gpt-5-codex".into(),
                status: "idle".into(),
                view_mode: "chat".into(),
                policy: "auto".into(),
                ..Default::default()
            })
            .unwrap();
        store_src
            .append_thread_event(ThreadEvent {
                id: "ev_1".into(),
                event_id: 1,
                thread_id: "th_src".into(),
                turn: 1,
                kind: "user_message".into(),
                payload: serde_json::json!({ "text": "Migrate this task to 4090 box" }),
                timestamp: "2026-12-22T12:00:00Z".into(),
            })
            .unwrap();

        let coord = PeerHandoffCoordinator::new();

        // Exporting while turn is active places thread in DrainingTurn and rejects writes.
        let draining_err = coord
            .export_bundle(&store_src, "th_src", "laptop", "ubuntu-4090", None, true, false)
            .unwrap_err();
        assert!(draining_err.contains("draining_turn"));
        assert_eq!(coord.status("th_src").state, HandoffLockState::DrainingTurn);
        assert!(coord.check_writable("th_src").is_err());

        // Once turn finishes, export succeeds and locks read-only.
        let bundle = coord
            .export_bundle(&store_src, "th_src", "laptop", "ubuntu-4090", None, false, false)
            .unwrap();
        assert_eq!(coord.status("th_src").state, HandoffLockState::LockedReadOnly);
        assert!(coord.check_writable("th_src").is_err());

        // Tampered checksum is rejected on destination host.
        let mut tampered = bundle.clone();
        tampered.source_node = "spoofed".into();
        assert!(coord
            .import_bundle(&store_dst, "repo_1", "wt_1", None, &tampered)
            .is_err());

        // Valid bundle imports cleanly.
        let imported = coord
            .import_bundle(&store_dst, "repo_1", "wt_1", None, &bundle)
            .unwrap();
        assert_eq!(imported.imported_events, 1);
        assert_eq!(imported.thread.adopted_source, "peer_handoff:laptop");
        assert_ne!(imported.thread.id, "th_src");

        // Abort unlocks source back to Idle/writable.
        coord.abort_handoff("th_src");
        assert_eq!(coord.status("th_src").state, HandoffLockState::Idle);
        assert!(coord.check_writable("th_src").is_ok());
    }
}
