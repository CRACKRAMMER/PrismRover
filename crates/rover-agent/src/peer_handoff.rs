//! Cross-Host Peer Thread Handoff with Single-Live Lock State Machine
//! (inspired by T3 Code's `ThreadHandoff.ts`).
//!
//! A durable source lease protects the export until it is explicitly released.
//! A portable file is a snapshot; its checksum is not authentication or a
//! remote commit acknowledgement. No target operation can unlock the source.

mod portable;
use crate::context_engine::l2_build_structured_summary;
use chrono::Utc;
use rover_git::handoff_bundle::{ApplyHandoffGitResult, PeerHandoffGitBundle};
use rover_git::GitManager;
use rover_protocol::Worktree;
use rover_protocol::{Thread, ThreadEvent};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;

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
    pub replayed: bool,
    pub git_applied: Option<ApplyHandoffGitResult>,
}

pub struct PeerHandoffCoordinator {
    store: Arc<Store>,
}

impl PeerHandoffCoordinator {
    pub fn new(store: Arc<Store>) -> Self {
        Self { store }
    }

    /// Returns an error message if `thread_id` is currently read-only due to an
    /// in-flight or completed peer handoff.
    pub fn check_writable(&self, thread_id: &str) -> Result<(), String> {
        if let Some((st, _)) = self.current(thread_id)? {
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

    fn current(&self, thread_id: &str) -> Result<Option<(ThreadHandoffStatus, String)>, String> {
        self.store
            .peer_lease(thread_id)
            .map_err(|e| e.to_string())?
            .map(|raw| {
                let status: ThreadHandoffStatus =
                    serde_json::from_str(&raw).map_err(|_| "Handoff lock unavailable")?;
                if status.thread_id != thread_id || status.state == HandoffLockState::Idle {
                    return Err("Invalid source lock".into());
                }
                Ok((status, raw))
            })
            .transpose()
    }

    pub fn status(&self, thread_id: &str) -> Result<ThreadHandoffStatus, String> {
        Ok(self
            .current(thread_id)?
            .map(|(st, _)| st)
            .unwrap_or_else(|| ThreadHandoffStatus {
                thread_id: thread_id.into(),
                state: HandoffLockState::Idle,
                target_node: String::new(),
                locked_at: String::new(),
                reason: String::new(),
            }))
    }

    /// Acquire the source-side lock before reading portable data. Releasing
    /// a failed export can never clear a later export's lease.
    pub fn export_bundle(
        &self,
        thread_id: &str,
        source_node: &str,
        target_node: &str,
        checkout: Option<(&GitManager, &Worktree)>,
        turn_in_progress: bool,
    ) -> Result<PeerThreadHandoffBundle, String> {
        if target_node.len() > 512
            || target_node.chars().any(char::is_control)
            || source_node.len() > 512
            || source_node.chars().any(char::is_control)
        {
            return Err("Invalid handoff node".into());
        }
        let store = self.store.as_ref();
        let now = Utc::now().to_rfc3339();
        let previous = self.current(thread_id)?;
        if previous
            .as_ref()
            .is_some_and(|(st, _)| st.state != HandoffLockState::DrainingTurn)
        {
            return Err("The session already has a handoff lock.".into());
        }
        let lease = ThreadHandoffStatus {
            thread_id: thread_id.into(),
            state: if turn_in_progress {
                HandoffLockState::DrainingTurn
            } else {
                HandoffLockState::LockedReadOnly
            },
            target_node: target_node.to_string(),
            locked_at: now.clone(),
            reason: if turn_in_progress {
                "Finish the current turn, then retry the export."
            } else {
                "Read-only until resumed on this host."
            }
            .into(),
        };
        let encoded = serde_json::to_string(&lease).map_err(|e| e.to_string())?;
        store
            .change_peer_lease(
                thread_id,
                previous.as_ref().map(|(_, raw)| raw.as_str()),
                Some(&encoded),
                !turn_in_progress,
            )
            .map_err(|e| e.to_string())?;
        if turn_in_progress {
            return Err(
                "draining_turn: finish the current agent turn before retrying the export".into(),
            );
        }

        let build_res = (|| -> Result<PeerThreadHandoffBundle, String> {
            let source = store.get_thread(thread_id).map_err(|e| e.to_string())?;
            if crate::is_delegated_child(&source, &source.parent_thread_id) {
                return Err("Export the originating conversation instead.".into());
            }
            let thread = portable::safe_thread(&source)?;
            let window = store
                .chat_window(thread_id, thread.turn_count.saturating_add(1))
                .map_err(|e| e.to_string())?;
            let events = portable::snapshot(window)?;
            let git_bundle = checkout
                .map(|(git, wt)| git.export_transfer(wt))
                .transpose()?;
            let handoff_summary = l2_build_structured_summary(&thread, &events, None, "");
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
            portable::checked_entries(&bundle)?;
            if serde_json::to_vec(&bundle)
                .map_err(|e| e.to_string())?
                .len()
                > 8 * 1024 * 1024
            {
                return Err(
                    "Handoff exceeds 8 MiB. Compact the chat or export without files.".into(),
                );
            }
            if self.status(thread_id)?.locked_at != lease.locked_at {
                return Err("This export has been cancelled.".into());
            }
            Ok(bundle)
        })();

        if build_res.is_err() {
            let _ = store.change_peer_lease(thread_id, Some(&encoded), None, false);
        }
        build_res
    }

    pub fn settle(
        &self,
        thread_id: &str,
        locked_at: &str,
        mark_transferred: bool,
    ) -> Result<ThreadHandoffStatus, String> {
        let Some((mut status, raw)) = self.current(thread_id)? else {
            return self.status(thread_id);
        };
        if status.locked_at != locked_at {
            return Err("Handoff changed. Refresh before continuing.".into());
        }
        let next = if mark_transferred {
            if status.state == HandoffLockState::DrainingTurn {
                return Err("Finish exporting this conversation first.".into());
            }
            status.state = HandoffLockState::Transferred;
            status.reason = "Transferred. Resume explicitly to write on this host.".into();
            Some(serde_json::to_string(&status).map_err(|e| e.to_string())?)
        } else {
            None
        };
        self.store
            .change_peer_lease(thread_id, Some(&raw), next.as_deref(), false)
            .map_err(|e| e.to_string())?;
        self.status(thread_id)
    }

    /// Imports a verified peer handoff bundle onto the destination host.
    pub fn import_bundle(
        &self,
        target_repo_id: &str,
        target_worktree_id: &str,
        checkout: Option<(&GitManager, &Worktree)>,
        bundle: &PeerThreadHandoffBundle,
    ) -> Result<PeerHandoffImportResult, String> {
        if bundle.bundle_version != PEER_HANDOFF_BUNDLE_VERSION {
            return Err(format!(
                "unsupported peer handoff bundle version: {}",
                bundle.bundle_version
            ));
        }
        if serde_json::to_vec(bundle).map_err(|e| e.to_string())?.len() > 8 * 1024 * 1024 {
            return Err("Transfer exceeds 8 MiB.".into());
        }
        let expected = compute_bundle_checksum(bundle)?;
        if expected != bundle.checksum_sha256 {
            return Err("peer handoff bundle checksum mismatch (corrupted or tampered)".into());
        }

        let mut imported_thread = portable::safe_thread(&bundle.thread)?;
        let mut entries = portable::checked_entries(bundle)?;
        let store = self.store.as_ref();
        // Replay an identical transfer after a dropped acknowledgement without
        // creating a second working copy or copying another event stream.
        let new_thread_id = format!(
            "th_transfer_{}",
            &hex::encode(Sha256::digest(
                serde_json::to_vec(&(expected, target_repo_id, target_worktree_id))
                    .map_err(|_| "Cannot identify transfer.")?
            ))[..32]
        );
        let imported_events = entries.len();
        let replay = || -> Result<Option<PeerHandoffImportResult>, String> {
            match store.get_thread(&new_thread_id) {
                Ok(thread)
                    if thread.repo_id == target_repo_id
                        && matches!(thread.lifecycle.as_str(), "" | "active") =>
                {
                    Ok(Some(PeerHandoffImportResult {
                        thread,
                        imported_events,
                        replayed: true,
                        git_applied: None,
                    }))
                }
                Ok(_) => {
                    Err("This transfer was already imported. Check the archive or trash.".into())
                }
                Err(rover_store::StoreError::NotFound) => Ok(None),
                Err(_) => Err("Cannot verify earlier imports.".into()),
            }
        };
        if let Some(existing) = replay()? {
            return Ok(existing);
        }
        let staged = match (&bundle.git_bundle, checkout) {
            (Some(gb), Some((git, wt)))
                if wt.id == target_worktree_id && wt.repo_id == target_repo_id =>
            {
                Some(git.stage_transfer(wt, gb)?)
            }
            (Some(_), _) => return Err("Confirm the destination before importing files.".into()),
            (None, _) => None,
        };
        let now = Utc::now().to_rfc3339();
        imported_thread.id.clone_from(&new_thread_id);
        imported_thread.repo_id = target_repo_id.into();
        imported_thread.worktree_id = staged
            .as_ref()
            .map(|s| s.worktree().id.as_str())
            .unwrap_or(target_worktree_id)
            .into();
        imported_thread.target_id = "local".into();
        imported_thread.adopted_source = format!("peer_handoff:{}", bundle.source_node);
        imported_thread.updated_at = now.clone();
        imported_thread.created_at = now.clone();
        entries.push(ThreadEvent{
            id:String::new(), event_id:0, thread_id:String::new(),turn:imported_thread.turn_count,
            kind:"system".into(),payload:serde_json::json!({
                "message":"Imported conversation. Review access and choose a local assistant before continuing.",
                "kind":"peer_handoff_imported","sourceNode":bundle.source_node
            }),timestamp:now
        });
        if let Err(err) = store.import_prepared_history(
            &mut imported_thread,
            entries,
            staged.as_ref().map(|s| s.worktree()),
        ) {
            if let Some(existing) = replay()? {
                return Ok(existing);
            }
            return Err(err.to_string());
        }
        Ok(PeerHandoffImportResult {
            thread: imported_thread,
            imported_events,
            replayed: false,
            git_applied: staged.map(|s| s.accept()),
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

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{Repository, Worktree};

    #[test]
    fn single_live_lock_enforces_readonly_checksum_and_clean_abort() {
        let store_src = Arc::new(Store::open_in_memory().unwrap());
        let store_dst = Arc::new(Store::open_in_memory().unwrap());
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
                turn_count: 1,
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

        let coord = PeerHandoffCoordinator::new(store_src.clone());

        // Exporting while turn is active places thread in DrainingTurn and rejects writes.
        let draining_err = coord
            .export_bundle("th_src", "laptop", "ubuntu-4090", None, true)
            .unwrap_err();
        assert!(draining_err.contains("draining_turn"));
        assert_eq!(
            coord.status("th_src").unwrap().state,
            HandoffLockState::DrainingTurn
        );
        assert!(coord.check_writable("th_src").is_err());

        // Once turn finishes, export succeeds and locks read-only.
        let bundle = coord
            .export_bundle("th_src", "laptop", "ubuntu-4090", None, false)
            .unwrap();
        assert_eq!(
            coord.status("th_src").unwrap().state,
            HandoffLockState::LockedReadOnly
        );
        assert!(coord.check_writable("th_src").is_err());

        // Tampered checksum is rejected on destination host.
        let mut tampered = bundle.clone();
        tampered.source_node = "spoofed".into();
        let destination = PeerHandoffCoordinator::new(store_dst.clone());
        assert!(destination
            .import_bundle("repo_1", "wt_1", None, &tampered)
            .is_err());

        // Valid bundle imports cleanly.
        let imported = destination
            .import_bundle("repo_1", "wt_1", None, &bundle)
            .unwrap();
        assert_eq!(imported.imported_events, 1);
        assert_eq!(imported.thread.adopted_source, "peer_handoff:laptop");
        assert_ne!(imported.thread.id, "th_src");

        // Abort unlocks source back to Idle/writable.
        let lock = coord.status("th_src").unwrap();
        let after_restart = PeerHandoffCoordinator::new(store_src.clone());
        assert!(after_restart.check_writable("th_src").is_err());
        assert!(after_restart.settle("th_src", "stale", false).is_err());
        coord.settle("th_src", &lock.locked_at, false).unwrap();
        assert_eq!(
            coord.status("th_src").unwrap().state,
            HandoffLockState::Idle
        );
        assert!(coord.check_writable("th_src").is_ok());
    }
}
