//! Deterministic scoring stays local. Model evaluation requires an expiring
//! one-use preview bound to the profile revision, evidence and complete text.
use super::*;
use rover_agent::{
    providers::{judge_input_size, JUDGE_OUTPUT_TOKENS},
    scan_for_secrets, StoredApiProfile,
};
use rover_store::canonical_json_digest;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

pub(super) type Tickets = Mutex<HashMap<String, (String, Instant)>>;
const TTL: Duration = Duration::from_secs(180);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JudgePreview {
    pub ticket: String,
    pub profile_id: String,
    pub profile: String,
    pub origin: String,
    pub model: String,
    pub candidates: usize,
    pub estimated_input_tokens: i64,
    pub max_output_tokens: i32,
    pub content: String,
}

struct Assessment {
    original: RacingSession,
    session: RacingSession,
    entries: Vec<Value>,
}

fn label(i: usize) -> String {
    char::from(b'A' + i as u8).to_string()
}

impl RacingOrchestrator {
    async fn assess(&self, session_id: &str, external: bool) -> Result<Assessment, String> {
        let mut session = self
            .store
            .get_racing_session(session_id)
            .map_err(|e| e.to_string())?;

        let original = session.clone();
        let mut entries = Vec::new();
        let mut bytes = 0usize;

        let baseline = self
            .git
            .delivery_base(session_id)
            .map_err(|_| "No verified starting point. View candidates separately.")?;
        if matches!(
            session.status.as_str(),
            "adopted" | "preparing" | "cancelled"
        ) || !(2..=8).contains(&session.candidates.len())
        {
            return Err("Race not open for judging".into());
        }
        for (index, cand) in session.candidates.iter_mut().enumerate() {
            cand.judge_score = None;
            cand.judge_report_id.clear();
            cand.verification_passed = None;
            cand.additions = 0;
            cand.deletions = 0;
            let th = self
                .store
                .get_thread(&cand.thread_id)
                .map_err(|e| e.to_string())?;
            if th.worktree_id != cand.worktree_id || th.repo_id != session.repo_id {
                return Err("Candidate workspace changed".into());
            }
            cand.status = th.status.clone();
            cand.estimated_cost_usd = th.estimated_cost_usd.unwrap_or(0.0);
            if !matches!(th.lifecycle.as_str(), "" | "active")
                || self.agent.is_thread_running(&cand.thread_id)
                || cand.status != "idle"
                || th.turn_count == 0
            {
                cand.judge_notes = "No completed, idle candidate".into();
                continue;
            }
            let wt = self
                .git
                .delivery_source(&session.repo_id, &cand.worktree_id)
                .map_err(|e| e.to_string())?;
            let Ok(_lease) = self
                .git
                .try_review_checkout(&wt.id, "judge candidate")
            else {
                cand.judge_notes = "Candidate is busy".into();
                continue;
            };
            let Ok(compare) = self.git.compare_candidate(&baseline, &wt).await else {
                cand.judge_notes = "Comparison unavailable".into();
                continue;
            };
            if compare.hunks.is_empty() || compare.skipped > 0 {
                cand.judge_notes = "Empty or incomplete comparison".into();
                continue;
            }
            cand.additions = compare.hunks.iter().map(|h| h.additions as i32).sum();
            cand.deletions = compare.hunks.iter().map(|h| h.deletions as i32).sum();
            let evidence = self
                .git
                .candidate_verification(&th, &wt, &compare.revision, compare.skipped)
                .map_err(|e| e.to_string())?;
            if evidence.stale {
                cand.judge_notes = "Checks are stale. Verify the current revision.".into();
                continue;
            }
            let ver_passed = evidence.passed;
            cand.verification_passed = ver_passed;
            if ver_passed != Some(true) {
                cand.judge_notes = if ver_passed == Some(false) {
                    "Verification failed"
                } else {
                    "No verification for this turn"
                }
                .into();
                continue;
            }
            cand.judge_report_id = evidence.report_id.ok_or("Missing verification evidence")?;

            if external {
                for h in &compare.hunks {
                    bytes = bytes.saturating_add(h.path.len() + h.inserted.len() + h.removed.len());
                }
                if bytes > 96 * 1024 {
                    return Err(
                        "Comparison too large for a complete model review. Score locally.".into(),
                    );
                }
                // A stable letter aligns with the review UI. Do not expose
                // local thread IDs, absolute roots, model identities or costs.
                let changes:Vec<_>=compare.hunks.iter().map(|h|json!({
                    "path":h.path,"kind":h.kind,"line":h.line,"removed":h.removed,"inserted":h.inserted
                })).collect();
                entries.push(json!({"id":label(index),"changes":changes}));
            }
            let churn = cand.additions + cand.deletions;
            let focus = if churn > 0 && churn <= 400 {
                10.0_f64
            } else if churn > 400 {
                3.0
            } else {
                0.0
            };
            let score = 85.0 + focus - (cand.estimated_cost_usd * 5.0).clamp(0.0, 15.0);
            cand.judge_score = Some((score * 10.0).round() / 10.0);
            cand.judge_notes = format!(
                "Verified · +{} −{} · Local score",
                cand.additions, cand.deletions
            );
        }
        if external && entries.is_empty() {
            return Err(
                "Verify at least one current candidate before requesting model review.".into(),
            );
        }
        Ok(Assessment {
            original,
            session,
            entries,
        })
    }

    fn judge_profile(&self) -> Result<StoredApiProfile, String> {
        let cfg = self.agent.cfg.lock().expect("cfg lock").telemetry.clone();
        if cfg.pause_on_budget_exceeded
            && rover_agent::telemetry::check_daily_budget_exceeded(
                &self.store,
                cfg.daily_budget_usd,
            )
        {
            return Err("Daily budget reached or unavailable. Score locally.".into());
        }
        if self
            .agent
            .rate_limits
            .is_target_cooled_down(&format!("profile:{}", cfg.judge_profile_id))
        {
            return Err("Review model is cooling down. Score locally.".into());
        }
        self.agent
            .profiles
            .get_raw(&cfg.judge_profile_id)
            .ok_or_else(|| "Choose a review profile in settings.".into())
    }

    pub async fn preview_judge(&self, id: &str, epoch: u64) -> Result<JudgePreview, String> {
        let profile = self.judge_profile()?;
        let review = self.assess(id, true).await?;
        let (content, estimate) = review.prompt(&profile)?;
        let origin = reqwest::Url::parse(&profile.base_url)
            .map_err(|_| "Review endpoint is invalid.")?
            .origin()
            .ascii_serialization();
        let ticket = rand_hex(20);
        let mut tickets = self.tickets.lock().map_err(|_| "Review unavailable.")?;
        tickets.retain(|_, (_, when)| when.elapsed() < TTL);
        if tickets.len() >= 64 {
            return Err("Too many open review previews. Retry in a few minutes.".into());
        }
        tickets.insert(
            ticket.clone(),
            (review.stamp(&profile, epoch), Instant::now()),
        );
        Ok(JudgePreview {
            ticket,
            profile_id: profile.id,
            profile: profile.name,
            origin,
            model: profile.model,
            candidates: review.entries.len(),
            estimated_input_tokens: estimate,
            max_output_tokens: JUDGE_OUTPUT_TOKENS,
            content,
        })
    }

    pub async fn judge(
        &self,
        id: &str,
        confirmed: &str,
        ticket: &str,
        epoch: u64,
    ) -> Result<RacingSession, String> {
        let external = !confirmed.is_empty() || !ticket.is_empty();
        let expected = if external {
            let (stamp, when) = self
                .tickets
                .lock()
                .map_err(|_| "Review unavailable.")?
                .remove(ticket)
                .ok_or("Open a new review preview before sending.")?;
            if when.elapsed() >= TTL {
                return Err("Review preview expired.".into());
            }
            Some((stamp, when))
        } else {
            None
        };
        let mut review = self.assess(id, external).await?;
        if let Some((expected, when)) = expected {
            let profile = self.judge_profile()?;
            if profile.id != confirmed
                || review.stamp(&profile, epoch) != expected
                || when.elapsed() >= TTL
            {
                return Err("Profile or candidate changed. Refresh the preview.".into());
            }
            let (prompt, _) = review.prompt(&profile)?;
            let started = Instant::now();
            let reply = tokio::time::timeout(
                Duration::from_secs(50),
                rover_agent::run_llm_judge(&profile, &prompt),
            )
            .await
            .map_err(|_| "Model review timed out. No score applied.")?;
            self.agent.observe_utility_response(&profile, &reply);
            let reply = reply.map_err(|_| "Model review unavailable. No score applied.")?;
            self.agent.record_utility_usage(
                "",
                &review.session.repo_id,
                "",
                "api",
                Some(&profile),
                &reply.model,
                0,
                "judge",
                reply.input_tokens,
                reply.cached_input_tokens,
                reply.cache_creation_tokens,
                reply.output_tokens,
                reply.reasoning_tokens,
                started.elapsed().as_millis() as i64,
            );
            // Do not hold a checkout lease across the network. Re-read both
            // the report and the actual working tree after the model returns.
            let current = self.assess(id, true).await?;
            let current_profile = self
                .agent
                .profiles
                .get_raw(confirmed)
                .ok_or("Review profile removed. No score applied.")?;
            if current.stamp(&current_profile, epoch) != expected
                || self
                    .agent
                    .cfg
                    .lock()
                    .expect("cfg lock")
                    .telemetry
                    .judge_profile_id
                    != confirmed
            {
                return Err("Review changed while waiting. No score applied.".into());
            }
            model_scores(&mut review.session.candidates, &reply.text)?;
        }
        let mut session = review.session;
        session.status = "judged".into();
        session.winner_thread_id = unique_leader(&session.candidates);
        self.store
            .save_racing_judgment(&review.original, &session)
            .map_err(|e| e.to_string())?;
        let _ = self
            .bus
            .publish_durable("racing", EVENT_RACING_UPDATED, &session);
        Ok(session)
    }
}

impl Assessment {
    fn prompt(&self, profile: &StoredApiProfile) -> Result<(String, i64), String> {
        let content = json!({"task":self.session.prompt,"candidates":self.entries}).to_string();
        let estimate = judge_input_size(profile, &content)?;
        if !scan_for_secrets(&content).is_empty() {
            return Err("Potentially sensitive content detected. Score locally.".into());
        }
        Ok((content, estimate))
    }
    fn stamp(&self, p: &StoredApiProfile, epoch: u64) -> String {
        canonical_json_digest(&json!([
            epoch,
            p.id,
            p.protocol,
            p.model,
            p.base_url,
            p.updated_at,
            p.context_window,
            self.original,
            self.session,
            self.entries
        ]))
    }
}

/// A tied or unavailable score cannot select a candidate by list order.
fn unique_leader(items: &[RacingCandidate]) -> String {
    let mut scored = items
        .iter()
        .filter_map(|c| c.judge_score.map(|v| (v, &c.thread_id)))
        .collect::<Vec<_>>();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0));
    if let Some((score, id)) = scored.first() {
        if *score > 0.0 && !scored.get(1).is_some_and(|(next, _)| *next == *score) {
            return id.to_string();
        }
    }
    String::new()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Verdict {
    id: String,
    score: f64,
    notes: String,
}

fn model_scores(items: &mut [RacingCandidate], body: &str) -> Result<(), String> {
    const ERROR: &str = "Incomplete or invalid model review. No score applied.";
    if body.len() > 32 * 1024 || !scan_for_secrets(body).is_empty() {
        return Err(ERROR.into());
    }
    let verdicts: Vec<Verdict> = serde_json::from_str(
        body.trim()
            .trim_start_matches("\x60\x60\x60json")
            .trim_end_matches("\x60\x60\x60")
            .trim(),
    )
    .map_err(|_| ERROR)?;
    if verdicts.len() != items.iter().filter(|c| c.judge_score.is_some()).count() {
        return Err(ERROR.into());
    }
    let mut pending = Vec::new();
    for (i, candidate) in items.iter().enumerate() {
        if candidate.judge_score.is_none() {
            continue;
        }
        let entry = verdicts.iter().find(|s| s.id == label(i)).ok_or(ERROR)?;
        let notes = entry.notes.trim();
        if !(0.0..=100.0).contains(&entry.score)
            || notes.is_empty()
            || notes.chars().count() > 400
            || notes.chars().any(char::is_control)
        {
            return Err(ERROR.into());
        }
        pending.push((
            i,
            (entry.score * 10.0).round() / 10.0,
            format!("Model review · {notes}"),
        ));
    }
    for (i, score, notes) in pending {
        items[i].judge_score = Some(score);
        items[i].judge_notes = notes;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, score: Option<f64>) -> RacingCandidate {
        RacingCandidate {
            thread_id: id.into(),
            worktree_id: format!("w-{id}"),
            branch: String::new(),
            provider: "api".into(),
            model: String::new(),
            status: "idle".into(),
            additions: 1,
            deletions: 0,
            verification_passed: score.map(|_| true),
            duration_ms: 0,
            estimated_cost_usd: 0.0,
            judge_score: score,
            judge_report_id: String::new(),
            judge_notes: "previous".into(),
        }
    }
    #[test]
    fn judgment_is_all_or_none_across_invalid_scores_and_ties() {
        let initial = vec![
            sample("a", Some(83.0)),
            sample("b", None),
            sample("c", Some(92.0)),
        ];
        let mut items = initial.clone();
        assert_eq!(unique_leader(&items), "c");
        for invalid in [
            r#"[]"#,
            r#"[{"id":"A","score":99,"notes":"missing C"}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"B","score":70,"notes":"excluded"}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"A","score":70,"notes":"twice"}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"C","score":101,"notes":"too high"}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"C","score":70,"notes":"  "}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"C","score":70,"notes":"ok","extra":"!"}]"#,
            r#"[{"id":"A","score":99,"notes":"ok"},{"id":"C","score":70,"notes":"unfinished"#,
        ] {
            assert!(model_scores(&mut items, invalid).is_err());
            assert_eq!(items, initial);
        }
        model_scores(
            &mut items,
            r#"[{"id":"C","score":91.03,"notes":"clear"},{"id":"A","score":91,"notes":"simple"}]"#,
        )
        .unwrap();
        assert_eq!(items[0].judge_score, Some(91.0));
        assert_eq!(items[1], initial[1]);
        assert_eq!(items[2].judge_notes, "Model review · clear");
        assert_eq!(unique_leader(&items), "");
        assert_eq!(unique_leader(&[sample("t", Some(0.0))]), "");
        assert_eq!(unique_leader(&[sample("t", None)]), "");
    }
}
