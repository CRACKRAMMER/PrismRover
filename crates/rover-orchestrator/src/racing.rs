//! Parallel Racing + Auto Judge:
//! Spawns N isolated Git Worktrees + parallel Agent threads for the same prompt,
//! scores them via Verification Gates + Diff minimalism + Cost (+ optional Judge
//! API Profile), and adopts the winner while cleaning up losing worktrees.

use chrono::Utc;
use rand::RngCore;
use rover_agent::{AgentManager, CreateThreadOptions, PromptOptions};
use rover_git::{CreateWorktreeOptions, DiffOptions, GitManager};
use rover_net::EventBus;
use rover_protocol::{
    RacingCandidate, RacingSession, EVENT_RACING_UPDATED,
};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RacingContestant {
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub profile_id: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRacingOptions {
    pub repo_id: String,
    #[serde(default)]
    pub base_branch: String,
    pub prompt: String,
    pub contestants: Vec<RacingContestant>,
}

pub struct RacingOrchestrator {
    store: Arc<Store>,
    git: Arc<GitManager>,
    agent: Arc<AgentManager>,
    bus: Arc<EventBus>,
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
        }
    }

    pub async fn start(&self, opts: StartRacingOptions) -> Result<RacingSession, String> {
        if opts.prompt.trim().is_empty() || opts.contestants.len() < 2 {
            return Err("racing requires a prompt and at least 2 contestants".into());
        }
        let race_id = format!("race_{}", rand_hex(5));
        let mut candidates = Vec::with_capacity(opts.contestants.len());

        for (idx, c) in opts.contestants.iter().enumerate() {
            let label = if c.label.is_empty() {
                format!("{}-{}", c.provider, idx + 1)
            } else {
                c.label.clone()
            };
            let wt = self
                .git
                .create_worktree(CreateWorktreeOptions {
                    repo_id: opts.repo_id.clone(),
                    name: format!("{race_id}-{label}"),
                    branch: format!("wt/{race_id}-{label}"),
                    base_branch: opts.base_branch.clone(),
                    target_id: "local".into(),
                    run_setup: false,
                    trust_setup: false,
                })
                .await
                .map_err(|e| format!("create racing worktree: {e}"))?;

            let th = self
                .agent
                .create_thread(CreateThreadOptions {
                    worktree_id: wt.id.clone(),
                    title: format!("Race · {label}"),
                    provider: c.provider.clone(),
                    profile_id: c.profile_id.clone(),
                    model: c.model.clone(),
                    policy: "auto".into(),
                    ..Default::default()
                })
                .map_err(|e| format!("create racing thread: {e}"))?;

            self.agent
                .prompt(PromptOptions {
                    thread_id: th.id.clone(),
                    text: opts.prompt.clone(),
                    mode: "race".into(),
                    trigger_provenance: format!("Parallel Race {race_id}"),
                    attachments: Vec::new(),
                })
                .await
                .map_err(|e| format!("prompt racing thread: {e}"))?;

            candidates.push(RacingCandidate {
                thread_id: th.id,
                worktree_id: wt.id,
                branch: wt.branch,
                provider: c.provider.clone(),
                model: th.model,
                status: "working".into(),
                additions: 0,
                deletions: 0,
                verification_passed: None,
                duration_ms: 0,
                estimated_cost_usd: 0.0,
                judge_score: None,
                judge_notes: String::new(),
            });
        }

        let session = RacingSession {
            id: race_id,
            repo_id: opts.repo_id,
            prompt: opts.prompt,
            status: "running".into(),
            winner_thread_id: String::new(),
            candidates,
            created_at: Utc::now().to_rfc3339(),
        };
        self.store
            .save_racing_session(session.clone())
            .map_err(|e| e.to_string())?;
        let _ = self
            .bus
            .publish_durable("racing", EVENT_RACING_UPDATED, &session);
        Ok(session)
    }

    /// Evaluates every racing candidate deterministically using Verification Gate pass/fail,
    /// diff cleanliness, completion status, and cost, picking the top-ranked winner.
    pub async fn judge(&self, session_id: &str) -> Result<RacingSession, String> {
        let mut session = self
            .store
            .get_racing_session(session_id)
            .map_err(|e| e.to_string())?;

        let mut best_score = f64::NEG_INFINITY;
        let mut best_tid = String::new();
        let mut diff_summaries: Vec<String> = Vec::new();

        for cand in &mut session.candidates {
            if let Ok(th) = self.store.get_thread(&cand.thread_id) {
                cand.status = th.status;
                cand.estimated_cost_usd = th.estimated_cost_usd.unwrap_or(0.0);
            }
            let mut patch_preview = String::new();
            if let Ok(diff) = self
                .git
                .diff(DiffOptions {
                    worktree_id: cand.worktree_id.clone(),
                    ..Default::default()
                })
                .await
            {
                cand.additions = diff.total_additions;
                cand.deletions = diff.total_deletions;
                for f in diff.files.iter().take(6) {
                    patch_preview.push_str(&format!(
                        "--- {} (+{} -{}) ---\n{}\n",
                        f.path,
                        f.additions,
                        f.deletions,
                        f.raw_patch.chars().take(1200).collect::<String>()
                    ));
                }
            }
            let ver_passed = self
                .store
                .list_verification_reports(&cand.thread_id)
                .ok()
                .and_then(|r| r.first().map(|v| v.passed));
            cand.verification_passed = ver_passed;

            diff_summaries.push(format!(
                "Candidate threadId={} provider={} model={} status={} verification={:?} diff=+{} -{} cost=${:.4}\n{}",
                cand.thread_id,
                cand.provider,
                cand.model,
                cand.status,
                ver_passed,
                cand.additions,
                cand.deletions,
                cand.estimated_cost_usd,
                patch_preview
            ));

            // Deterministic baseline score (0..100), refined below if Judge LLM Profile is configured.
            let mut score = if cand.status == "idle" { 50.0 } else { 15.0 };
            let mut notes = Vec::new();
            match ver_passed {
                Some(true) => {
                    score += 35.0;
                    notes.push("Verification gates passed".to_string());
                }
                Some(false) => {
                    score -= 30.0;
                    notes.push("Verification gates failed".to_string());
                }
                None => notes.push("No verification gate run".to_string()),
            }
            let churn = (cand.additions + cand.deletions) as f64;
            if churn > 0.0 && churn <= 400.0 {
                score += 10.0;
                notes.push(format!("Focused diff (+{} -{})", cand.additions, cand.deletions));
            } else if churn > 400.0 {
                score += 3.0;
                notes.push(format!("Large diff (+{} -{})", cand.additions, cand.deletions));
            }
            score -= (cand.estimated_cost_usd * 5.0).min(15.0);
            score = score.clamp(0.0, 100.0);

            cand.judge_score = Some((score * 10.0).round() / 10.0);
            cand.judge_notes = notes.join(" · ");
            if score > best_score {
                best_score = score;
                best_tid = cand.thread_id.clone();
            }
        }

        // Optional LLM Auto-Judge using `telemetry.judge_profile_id`
        let judge_pid = self
            .agent
            .cfg
            .lock()
            .expect("cfg lock")
            .telemetry
            .judge_profile_id
            .clone();
        if !judge_pid.is_empty() {
            if let Some(prof) = self.agent.profiles.get_raw(&judge_pid) {
                let eval_prompt = format!(
                    "Original task prompt:\n{}\n\nCandidates:\n{}",
                    session.prompt,
                    diff_summaries.join("\n===\n")
                );
                if let Ok(raw) = rover_agent::run_llm_judge(&prof, &eval_prompt).await {
                    let trimmed = raw
                        .trim()
                        .trim_start_matches("```json")
                        .trim_start_matches("```")
                        .trim_end_matches("```")
                        .trim();
                    if let Ok(arr) = serde_json::from_str::<Vec<serde_json::Value>>(trimmed) {
                        best_score = f64::NEG_INFINITY;
                        for cand in &mut session.candidates {
                            if let Some(entry) = arr.iter().find(|v| {
                                v.get("threadId").and_then(serde_json::Value::as_str)
                                    == Some(cand.thread_id.as_str())
                            }) {
                                if let Some(s) = entry.get("score").and_then(serde_json::Value::as_f64) {
                                    let clamped = s.clamp(0.0, 100.0);
                                    cand.judge_score = Some((clamped * 10.0).round() / 10.0);
                                }
                                if let Some(n) = entry.get("notes").and_then(serde_json::Value::as_str) {
                                    if !n.trim().is_empty() {
                                        cand.judge_notes = format!("LLM Judge: {}", n.trim());
                                    }
                                }
                            }
                            let cur = cand.judge_score.unwrap_or(0.0);
                            if cur > best_score {
                                best_score = cur;
                                best_tid = cand.thread_id.clone();
                            }
                        }
                    }
                }
            }
        }

        session.status = "judged".to_string();
        session.winner_thread_id = best_tid;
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
        session.winner_thread_id = winner_thread_id.to_string();
        session.status = "adopted".to_string();

        if cleanup_losers {
            for c in &session.candidates {
                if c.thread_id != winner_thread_id {
                    let _ = self.agent.cancel_turn(&c.thread_id);
                    let _ = self.git.remove_worktree(&c.worktree_id, true, true).await;
                }
            }
        }

        self.store
            .save_racing_session(session.clone())
            .map_err(|e| e.to_string())?;
        let _ = self
            .bus
            .publish_durable("racing", EVENT_RACING_UPDATED, &session);
        Ok(session)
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
