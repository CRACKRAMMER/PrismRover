//! A timer or a manual action first claims its slot and receipt in one
//! transaction. Only the claim winner may create a checkout or send a prompt.
use super::{DeskEditRequest, DeskSchedule, OrchestratorDesk, ScheduleExecution, DESK_META_KEY};
use chrono::Utc;
use rover_agent::AgentManager;
use rover_store::{canonical_json_digest, lifecycle::DeskWrite};
use serde_json::json;
use std::sync::Arc;

struct Claim {
    job: DeskSchedule,
    entry: ScheduleExecution,
}

fn occurrence(job: &DeskSchedule, now: i64) -> Option<(i64, i64, bool)> {
    let first = job.next;
    if !job.enabled || job.running || job.target_status != "bound" || first <= 0 || first > now {
        return None;
    }
    let catch_up = job.catch_up || job.missed_policy.eq_ignore_ascii_case("catchup_latest");
    let step = match job.every.as_str() {
        "daily" => 86_400,
        "weekly" => 604_800,
        "once" => return Some((first, first, catch_up || now - first <= 3600)),
        _ => return None,
    };
    let elapsed = (now - first) / step;
    let nominal = first + elapsed * step;
    Some((
        nominal,
        nominal.checked_add(step)?,
        elapsed == 0 || catch_up,
    ))
}

impl OrchestratorDesk {
    fn desk_notice(agent: &AgentManager, version: i64) {
        agent.bus.publish_ephemeral(
            rover_protocol::EVENT_DESK_CHANGED,
            &json!({"version":version}),
        );
    }

    /// Serialize claims with pause, edit and final delivery. Keep the lock
    /// only through persistence, never during checkout creation or transport.
    fn claim_schedule(
        &self,
        req: &DeskEditRequest,
        now: i64,
        manual: bool,
    ) -> Result<Option<Claim>, String> {
        let _delivery = self
            .schedule_delivery
            .lock()
            .map_err(|_| "schedule guard unavailable")?;
        let mut state = self.state.lock().map_err(|_| "schedule unavailable")?;
        let command = req.command_id.as_deref().unwrap_or("").trim();
        if command.is_empty() {
            return Err("commandId required".into());
        }
        let subject = if manual { "local" } else { "clock:desk" };
        let payload = serde_json::to_value(req).map_err(|e| e.to_string())?;
        let write =
            DeskWrite::new(subject, command, "", None, &payload).map_err(|e| e.to_string())?;
        if write.is_replay(&self.store).map_err(|e| e.to_string())? {
            return Ok(None);
        }
        let mut next = state.clone();
        let job = next
            .jobs
            .iter_mut()
            .find(|j| j.id == req.id)
            .ok_or("schedule missing")?;
        if req.expected_revision != Some(job.revision) {
            return Err("schedule changed. Refresh and retry".into());
        }
        if job.running || job.target_status != "bound" || job.binding.is_empty() {
            return Err("review the schedule or wait for its current run".into());
        }
        let (nominal_at, send) = if manual {
            // A deliberate one-off can make up a missed one-time run. It
            // neither re-arms a paused recurrence nor consumes another slot.
            let missed = job.every == "once"
                && job.next <= now
                && job.history.first().is_some_and(|h| {
                    !h.manual && matches!(h.result.as_str(), "skipped_missed" | "missed")
                });
            if !job.enabled && !missed {
                return Err("schedule is paused".into());
            }
            (if missed { job.next } else { now }, true)
        } else {
            let Some((nominal, next_at, send)) = occurrence(job, now) else {
                return Ok(None);
            };
            job.next = next_at;
            if job.every == "once" {
                job.enabled = false;
            }
            (nominal, send)
        };
        next.version = next.version.checked_add(1).ok_or("invalid desk version")?;
        job.revision = next.version;
        job.running = send;
        let entry = ScheduleExecution {
            run_id: canonical_json_digest(&json!([
                "desk-run",
                subject,
                command,
                job.id,
                job.revision
            ])),
            at: now,
            nominal_at,
            manual,
            result: if send { "claimed" } else { "skipped_missed" }.into(),
            thread_id: String::new(),
        };
        job.history.insert(0, entry.clone());
        job.history.truncate(25);
        let claim = Claim {
            job: job.clone(),
            entry,
        };
        if !write
            .commit(&self.store, DESK_META_KEY, &Self::encoded(&next)?, None)
            .map_err(|e| e.to_string())?
        {
            return Ok(None);
        }
        *state = next;
        Ok(Some(claim))
    }

    /// If writing the outcome fails, leave the durable claim in place. A
    /// restart will show "review" and cannot repeat the prompt automatically.
    fn finish_schedule(&self, job_id: &str, entry: ScheduleExecution) -> Result<i64, String> {
        let mut current = self.state.lock().map_err(|_| "schedule unavailable")?;
        let mut next = current.clone();
        let Some(job) = next.jobs.iter_mut().find(|j| j.id == job_id) else {
            return Ok(current.version);
        };
        let Some(index) = job
            .history
            .iter()
            .position(|h| h.run_id == entry.run_id && h.result == "claimed")
        else {
            return Ok(current.version);
        };
        if job.running && index == 0 {
            job.running = false;
            if entry.result.starts_with("requires_binding") {
                job.target_status = "requiresBinding".into();
                job.enabled = false;
            }
        }
        let run_id = entry.run_id.clone();
        job.history[index] = entry;
        next.version = next.version.checked_add(1).ok_or("invalid desk version")?;
        if self.persist_zone2_state(&next).is_err() {
            if let Some(active) = current
                .jobs
                .iter_mut()
                .find(|j| j.id == job_id && j.history.first().is_some_and(|h| h.run_id == run_id))
            {
                active.running = false;
                active.enabled = false;
                active.history[0].result = "review".into();
            }
            return Err("delivery may have occurred. Review the last run before retrying".into());
        }
        *current = next;
        Ok(current.version)
    }

    async fn dispatch_claim(
        &self,
        agent: &Arc<AgentManager>,
        claim: Claim,
    ) -> Result<bool, String> {
        let Claim { job, mut entry } = claim;
        Self::desk_notice(agent, job.revision);
        if !job.running {
            return Ok(false);
        }
        let key = format!("sched:{}", entry.run_id);
        let outcome = self
            .execute_desk_schedule(agent, &job, &key, entry.nominal_at)
            .await;
        let fired = outcome.is_ok();
        match outcome {
            Ok((tid, status)) => {
                entry.thread_id = tid;
                entry.result = status.into();
            }
            Err((status, needs_binding)) => {
                // No host paths, account data, provider diagnostics or raw
                // commands belong in shared history.
                entry.result = if needs_binding {
                    "requires_binding"
                } else {
                    match status.split(':').next() {
                        Some("worktree_create_failed") => "tree_error",
                        Some("thread_create_failed") => "unavailable",
                        Some("superseded") => "superseded",
                        Some("dispatch_error") => "rejected",
                        _ => "failed",
                    }
                }
                .into();
            }
        }
        let version = self.finish_schedule(&job.id, entry);
        Self::desk_notice(agent, version.as_ref().copied().unwrap_or(job.revision));
        version.map(|_| fired)
    }

    pub async fn tick_desk_schedules_at(&self, agent: &Arc<AgentManager>, now: i64) -> usize {
        let due: Vec<_> = {
            let Ok(state) = self.state.lock() else {
                return 0;
            };
            state
                .jobs
                .iter()
                .filter_map(|job| {
                    let (at, _, _) = occurrence(job, now)?;
                    Some(DeskEditRequest {
                        action: "job.due".into(),
                        id: job.id.clone(),
                        expected_revision: Some(job.revision),
                        command_id: Some(format!("clock:{}:{}:{}", job.id, job.revision, at)),
                        ..Default::default()
                    })
                })
                .collect()
        };
        let mut fired = 0;
        for request in due {
            if let Ok(Some(claim)) = self.claim_schedule(&request, now, false) {
                if self.dispatch_claim(agent, claim).await.unwrap_or(false) {
                    fired += 1;
                }
            }
        }
        fired
    }

    /// True means the UI retried a request whose claim already exists. The
    /// current history contains the best available result, including "claimed".
    pub async fn run_schedule_now(
        &self,
        agent: &Arc<AgentManager>,
        req: DeskEditRequest,
    ) -> Result<bool, String> {
        if req.action != "job.run" {
            return Err("invalid manual action".into());
        }
        let Some(claim) = self.claim_schedule(&req, Utc::now().timestamp(), true)? else {
            return Ok(true);
        };
        self.dispatch_claim(agent, claim).await?;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_store::Store;

    fn timer() -> (OrchestratorDesk, DeskEditRequest) {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let job = DeskSchedule {
            id: "timer".into(),
            enabled: true,
            every: "once".into(),
            next: 100,
            binding: "fixed".into(),
            target_status: "bound".into(),
            revision: 3,
            ..Default::default()
        };
        store
            .set_meta(
                DESK_META_KEY,
                &json!({"version":3,"jobs":[job]}).to_string(),
            )
            .unwrap();
        (
            OrchestratorDesk::load(store),
            DeskEditRequest {
                action: "job.due".into(),
                id: "timer".into(),
                expected_revision: Some(3),
                command_id: Some("timer-due".into()),
                ..Default::default()
            },
        )
    }

    #[test]
    fn restart_after_a_claim_never_redelivers_and_preserves_the_receipt() {
        let (desk, req) = timer();
        let claim = desk.claim_schedule(&req, 101, false).unwrap().unwrap();
        let reloaded = OrchestratorDesk::load(desk.store.clone());
        assert!(reloaded.claim_schedule(&req, 105, false).unwrap().is_none());
        let snap = reloaded.snapshot();
        let job = &snap.jobs[0];
        assert!(!job.running && !job.enabled);
        assert_eq!(job.history.len(), 1);
        assert_eq!(job.history[0].result, "review");
        assert_eq!(job.history[0].run_id, claim.entry.run_id);
        assert_eq!(job.history[0].nominal_at, 100);
    }

    #[test]
    fn a_late_one_off_can_be_run_once_by_hand_without_rearming_the_timer() {
        let (desk, mut req) = timer();
        let skipped = desk.claim_schedule(&req, 4001, false).unwrap().unwrap();
        assert!(!skipped.job.running);
        assert_eq!(skipped.entry.result, "skipped_missed");
        req.action = "job.run".into();
        req.command_id = Some("retry".into());
        req.expected_revision = Some(skipped.job.revision);
        let claim = desk.claim_schedule(&req, 4005, true).unwrap().unwrap();
        assert!(!claim.job.enabled);
        assert!(claim.entry.manual && claim.job.running);
        assert_eq!(claim.entry.nominal_at, 100);
        assert_ne!(claim.entry.run_id, skipped.entry.run_id);
        let mut outcome = claim.entry;
        outcome.result = "queued".into();
        desk.finish_schedule(&claim.job.id, outcome).unwrap();
        assert!(desk.claim_schedule(&req, 4006, true).unwrap().is_none());
        req.command_id = Some("new".into());
        req.expected_revision = Some(claim.job.revision);
        assert!(desk.claim_schedule(&req, 4006, true).is_err());
        let snap = OrchestratorDesk::load(desk.store.clone()).snapshot();
        assert_eq!(snap.jobs[0].history[0].result, "queued");
        assert!(!snap.jobs[0].running && !snap.jobs[0].enabled);
    }
}
