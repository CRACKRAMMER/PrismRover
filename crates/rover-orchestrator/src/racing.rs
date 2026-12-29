//! Parallel Racing + Auto Judge:
//! Spawns N isolated Git Worktrees + parallel Agent threads for the same prompt,
//! scores them via Verification Gates + Diff minimalism + Cost (+ optional Judge
//! API Profile). Scoring does not apply results or remove any checkout.
mod judge;
pub use judge::JudgePreview;

use chrono::Utc;
use rand::RngCore;
use rover_agent::{AgentManager, CreateThreadOptions, PromptOptions};
use rover_git::{GitError, GitManager};
use rover_net::EventBus;
use rover_protocol::{RacingCandidate, RacingSession, EVENT_RACING_UPDATED};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RacingCleanupOutcome {
    pub thread_id: String,
    pub worktree_id: String,
    pub branch: String,
    /// "cleaned" | "skipped_active" | "skipped_dirty" | "failed"
    pub status: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RacingAdoptOutcome {
    pub session: RacingSession,
    pub cleanup_requested: bool,
    pub cleanup_results: Vec<RacingCleanupOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RacingContestant {
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub instance_id: String,
    #[serde(default)]
    pub reasoning_effort: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRacingOptions {
    pub repo_id: String,
    #[serde(default)]
    pub base_branch: String,
    #[serde(default)]
    pub source_worktree_id: String,
    #[serde(default)]
    pub request_review: bool,
    #[serde(default)]
    pub snapshot_stamp: String,
    pub include_paths: Option<Vec<String>>,
    pub prompt: String,
    #[serde(alias = "candidates")]
    pub contestants: Vec<RacingContestant>,
}

pub struct RacingOrchestrator {
    store: Arc<Store>,
    git: Arc<GitManager>,
    agent: Arc<AgentManager>,
    bus: Arc<EventBus>,
    tickets: judge::Tickets,
}

impl RacingOrchestrator {
    pub fn new(
        store: Arc<Store>,
        git: Arc<GitManager>,
        agent: Arc<AgentManager>,
        bus: Arc<EventBus>,
    ) -> Self {
        Self {
            store,
            git,
            agent,
            bus,
            tickets: Default::default(),
        }
    }

    pub async fn start(&self, opts: StartRacingOptions, subject: &str) -> Result<RacingSession, String> {
        if opts.prompt.trim().is_empty()
            || opts.prompt.len() > 131072
            || !(2..=8).contains(&opts.contestants.len())
        {
            return Err("choose 2 to 8 candidates and enter a bounded task".into());
        }
        let race_id = format!("race_{}", rand_hex(10));
        let source = self
            .git
            .delivery_source(&opts.repo_id, &opts.source_worktree_id)
            .map_err(|e| e.to_string())?;
        let bindings = opts
            .contestants
            .iter()
            .map(|c| {
                self.agent
                    .prepare_candidate(CreateThreadOptions {
                        worktree_id: source.id.clone(),
                        provider: c.provider.clone(),
                        instance_id: c.instance_id.clone(),
                        profile_id: c.profile_id.clone(),
                        model: c.model.clone(),
                        reasoning_effort: c.reasoning_effort.clone(),
                        policy: if opts.request_review {
                            "request_review"
                        } else {
                            "auto"
                        }
                        .into(),
                        ..Default::default()
                    }, subject)
                    .map_err(|e| e.to_string())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let _guard = self
            .git
            .try_acquire_checkout_lease(&source.id, "prepare race snapshot")
            .map_err(|e| e.to_string())?;
        if source.git_enabled() && !opts.base_branch.is_empty() && opts.base_branch != source.branch
        {
            return Err("Choose the workspace checked out on this branch".into());
        }
        let baseline = self
            .git
            .freeze_delivery(
                &race_id,
                &source,
                &opts.snapshot_stamp,
                opts.include_paths.as_deref(),
            )
            .await
            .map_err(|e| e.to_string())?;
        let mut candidates = Vec::new();
        let mut copies = Vec::new();
        for (idx, c) in opts.contestants.iter().enumerate() {
            let label = if c.label.trim().is_empty() {
                format!("{}-{}", c.provider, idx + 1)
            } else {
                c.label.chars().take(80).collect()
            };
            let wt=self.git.copy_baseline(&baseline,&format!("wt/{race_id}-{}",idx+1),&label).await
               .map_err(|e|format!("Candidate {} could not be prepared. No tasks launched. Existing copies are retained: {e}",idx+1))?;
            copies.push((wt, label));
        }
        self.git
            .verify_source(&baseline)
            .await
            .map_err(|e| e.to_string())?;
        let mut pins = Vec::with_capacity(copies.len());
        for ((wt, label), (binding, mut pin)) in copies.into_iter().zip(bindings) {
            let (checkout, branch) = self.git.delivery_checkout(&wt).map_err(|e| e.to_string())?;
            pin["worktreeId"] = serde_json::json!(wt.id);
            pin["checkout"] = serde_json::json!(checkout);
            pin["checkoutBranch"] = serde_json::json!(branch);
            pins.push(pin);
            let th = self
                .agent
                .create_thread(CreateThreadOptions {
                    worktree_id: wt.id.clone(),
                    title: format!("Race · {label}"),
                    ..binding
                })
                .map_err(|e| format!("create racing thread: {e}"))?;

            candidates.push(RacingCandidate {
                thread_id: th.id,
                worktree_id: wt.id,
                branch: wt.branch,
                provider: th.provider,
                model: th.model,
                status: "preparing".into(),
                additions: 0,
                deletions: 0,
                verification_passed: None,
                duration_ms: 0,
                estimated_cost_usd: 0.0,
                judge_report_id: String::new(),
                judge_score: None,
                judge_notes: String::new(),
            });
        }

        let mut session = RacingSession {
            id: race_id,
            repo_id: opts.repo_id,
            prompt: opts.prompt,
            status: "preparing".into(),
            winner_thread_id: String::new(),
            candidates,
            created_at: Utc::now().to_rfc3339(),
        };
        self.store
            .save_racing_session(session.clone())
            .map_err(|e| e.to_string())?;
        // Persist all bindings before dispatch. A partial launch is never
        // retried automatically, including after a daemon restart.
        for (i, pin) in pins.iter().enumerate() {
            let candidate = &mut session.candidates[i];
            let result = self
                .agent
                .prompt_candidate(PromptOptions {
                    grill_me: false,
                    thread_id: candidate.thread_id.clone(),
                    text: session.prompt.clone(),
                    mode: "race".into(),
                    trigger_provenance: format!("Parallel Race {}", session.id),
                    attachments: vec![],
                }, pin, &format!("{}-{i}",session.id));
            candidate.status = if result.is_ok() {
                "working"
            } else {
                "launch_failed"
            }
            .into();
            if result.is_err() {
                candidate.judge_notes = "Not accepted. The copy was kept.".into();
            }
            self.store
                .save_racing_session(session.clone())
                .map_err(|e| e.to_string())?;
        }
        session.status = if session.candidates.iter().all(|c| c.status == "working") {
            "running"
        } else {
            "partial"
        }
        .into();
        self.store
            .save_racing_session(session.clone())
            .map_err(|e| e.to_string())?;
        let _ = self
            .bus
            .publish_durable("racing", EVENT_RACING_UPDATED, &session);
        Ok(session)
    }

    pub async fn adopt(
        &self,
        session_id: &str,
        winner_thread_id: &str,
        cleanup_losers: bool,
    ) -> Result<RacingSession, String> {
        self.adopt_detailed(session_id, winner_thread_id, cleanup_losers)
            .await
            .map(|out| out.session)
    }

    /// Marks `winner_thread_id` as the selected candidate without mutating the target branch
    /// or cancelling running candidates. When `cleanup_losers` is explicitly true, performs
    /// per-candidate fail-closed idle + cleanliness checks and removes ONLY clean, idle
    /// worktrees (preserving branches) while honestly reporting every skipped/failed item.
    pub async fn adopt_detailed(
        &self,
        session_id: &str,
        winner_thread_id: &str,
        cleanup_losers: bool,
    ) -> Result<RacingAdoptOutcome, String> {
        let mut session = self
            .store
            .get_racing_session(session_id)
            .map_err(|e| e.to_string())?;
        if !session
            .candidates
            .iter()
            .any(|c| c.thread_id == winner_thread_id)
        {
            return Err(format!("winner thread {winner_thread_id} not in session"));
        }
        if session.status == "preparing"
            || session.status == "cancelled"
            || (session.status == "adopted" && session.winner_thread_id != winner_thread_id)
        {
            return Err("The selection changed. Review the candidates again.".into());
        }
        session.winner_thread_id = winner_thread_id.to_string();
        session.status = "adopted".to_string();

        // Reserve the selected winner before inspecting losers. Two conflicting
        // adopters must never be able to remove each other's chosen checkout.
        self.store
            .save_racing_session(session.clone())
            .map_err(|e| e.to_string())?;
        let mut cleanup_results = Vec::new();
        if cleanup_losers {
            for c in &session.candidates {
                if c.thread_id == winner_thread_id {
                    continue;
                }
                let outcome = self.cleanup_losing_candidate(c).await;
                cleanup_results.push(outcome);
            }
        }

        let _ = self
            .bus
            .publish_durable("racing", EVENT_RACING_UPDATED, &session);
        Ok(RacingAdoptOutcome {
            session,
            cleanup_requested: cleanup_losers,
            cleanup_results,
        })
    }

    async fn cleanup_losing_candidate(&self, c: &RacingCandidate) -> RacingCleanupOutcome {
        let make = |status: &str, reason: String| RacingCleanupOutcome {
            thread_id: c.thread_id.clone(),
            worktree_id: c.worktree_id.clone(),
            branch: c.branch.clone(),
            status: status.to_string(),
            reason,
        };

        // Never auto-cancel a still-running candidate.
        if self.agent.is_thread_running(&c.thread_id) {
            return make(
                "skipped_active",
                format!(
                    "candidate thread '{}' is still running; not cancelled or removed",
                    c.thread_id
                ),
            );
        }

        // Acquire exclusive checkout lease fail-closed before inspecting/removing.
        let checkout_guard = match self
            .git
            .try_acquire_checkout_lease(&c.worktree_id, "racing.adopt cleanup")
        {
            Ok(guard) => guard,
            Err(GitError::Conflict(msg)) => return make("skipped_active", msg),
            Err(err) => return make("failed", err.to_string()),
        };

        // Fail-closed checkout idle verification across all worktrees and active/blocked threads.
        let all_wts = match self.git.list_worktrees("") {
            Ok(wts) => wts,
            Err(err) => {
                return make(
                    "failed",
                    format!("unable to list worktrees to verify candidate idle: {err}"),
                );
            }
        };
        let all_threads = match self.store.list_threads("", "") {
            Ok(ths) => ths,
            Err(err) => {
                return make(
                    "failed",
                    format!("unable to list threads to verify candidate idle: {err}"),
                );
            }
        };
        let running = self.agent.running_thread_ids();
        if let Err((code, msg)) = rover_git::manager::verify_checkout_idle_against_threads(
            checkout_guard.canonical_path(),
            &all_wts,
            &all_threads,
            &running,
            "racing.adopt cleanup",
        ) {
            let status = if code == "checkout_busy" {
                "skipped_active"
            } else {
                "failed"
            };
            return make(status, msg);
        }

        // Never force-delete dirty worktrees with uncommitted or untracked changes.
        let status = match self.git.status(&c.worktree_id).await {
            Ok(st) => st,
            Err(err) => {
                return make(
                    "failed",
                    format!("unable to inspect candidate worktree status: {err}"),
                );
            }
        };
        if !status.clean {
            return make(
                "skipped_dirty",
                format!(
                    "worktree has {} uncommitted or untracked change(s); preserved",
                    status.files.len()
                ),
            );
        }

        // Remove only clean, idle worktree without `--force` and without deleting its branch.
        match self
            .git
            .remove_worktree_with_guard(&c.worktree_id, false, false, Some(&checkout_guard))
            .await
        {
            Ok(true) => make(
                "cleaned",
                "removed clean, idle worktree (branch preserved)".to_string(),
            ),
            Ok(false) => make("failed", "worktree record was not deleted".to_string()),
            Err(err) => make("failed", err.to_string()),
        }
    }

    pub fn list(&self, repo_id: &str) -> Result<Vec<RacingSession>, String> {
        self.store
            .list_racing_sessions(repo_id)
            .map_err(|e| e.to_string())
    }
}

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn racing_adopt_outcome_serializes_honest_per_candidate_statuses() {
        let outcome = RacingAdoptOutcome {
            session: RacingSession {
                id: "race_1".into(),
                repo_id: "repo_1".into(),
                prompt: "fix bug".into(),
                status: "adopted".into(),
                winner_thread_id: "th_a".into(),
                candidates: vec![],
                created_at: "2026-01-01T00:00:00Z".into(),
            },
            cleanup_requested: true,
            cleanup_results: vec![
                RacingCleanupOutcome {
                    thread_id: "th_b".into(),
                    worktree_id: "wt_b".into(),
                    branch: "wt/race-b".into(),
                    status: "skipped_dirty".into(),
                    reason: "worktree has 1 uncommitted or untracked change(s); preserved".into(),
                },
                RacingCleanupOutcome {
                    thread_id: "th_c".into(),
                    worktree_id: "wt_c".into(),
                    branch: "wt/race-c".into(),
                    status: "skipped_active".into(),
                    reason: "candidate thread 'th_c' is still running; not cancelled or removed"
                        .into(),
                },
            ],
        };
        let v = serde_json::to_value(&outcome).unwrap();
        assert_eq!(v["cleanupRequested"], true);
        assert_eq!(v["cleanupResults"][0]["status"], "skipped_dirty");
        assert_eq!(v["cleanupResults"][1]["status"], "skipped_active");
    }
}
