use super::{
    graph, rand_hex, ChronoDuration, DurableWorkflowEngine as Engine,
    DurableWorkflowRunRecord as Run, DurableWorkflowStepRecord as Journal,
    StepExecutionOutput as Output, WorkflowStepSpec as Step, MAX_SIGNAL_WAIT_DAYS,
};
use chrono::Utc;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const MAX_MS: u64 = 30 * 60 * 1000;
fn stamp() -> String {
    Utc::now().to_rfc3339()
}

impl Engine {
    fn publish(&self, r: &mut Run, steps: &[Journal], generation: i64) -> Result<bool, String> {
        r.run_revision += 1;
        r.updated_at = stamp();
        self.store
            .commit_workflow_batch_if_generation(r, steps, generation)
            .map_err(|e| e.to_string())
    }
    fn suspend(
        &self,
        r: &mut Run,
        s: &Step,
        next: Option<&Step>,
        ctx: &Value,
        mut entry: Journal,
    ) -> Result<(), String> {
        let hours = match s.signal_timeout_hours {
            0 => 24,
            h => h.clamp(1, MAX_SIGNAL_WAIT_DAYS * 24),
        };
        let (prompt, review) = graph::review(s, next, ctx)?;
        r.status = "waiting_signal".into();
        r.waiting_signal = if s.signal_name.trim().is_empty() {
            s.id.clone()
        } else {
            s.signal_name.clone()
        };
        r.signal_prompt = prompt;
        r.signal_deadline = (Utc::now() + ChronoDuration::hours(hours)).to_rfc3339();
        r.active_request_id = format!("wfsig_{}", rand_hex(12));
        r.active_attempt += 1;
        entry.started_at = stamp();
        entry.status = r.status.clone();
        let mut pending = json!({
            "requestId":r.active_request_id,"attempt":r.active_attempt,"deadline":r.signal_deadline
        });
        if let Some(detail) = review {
            pending["review"] = detail;
        }
        entry.output_json = pending.to_string();
        self.publish(r, &[entry], r.cancel_generation)?;
        Ok(())
    }
    async fn execute_one(
        &self,
        r: &Run,
        s: &Step,
        ctx: &Value,
        remaining: u64,
    ) -> Result<Output, String> {
        let timeout = s
            .flow
            .as_ref()
            .and_then(|v| v.timeout_sec)
            .unwrap_or(if s.flow.is_some() { 120 } else { 660 });
        let attempts = s.flow.as_ref().and_then(|v| v.max_attempts).unwrap_or(1);
        let work = async {
            if let Some(out) = graph::local(s, ctx) {
                return out;
            }
            for n in 1..=attempts {
                let result = (self.executor)(r.clone(), s.clone(), ctx.clone()).await;
                match result {
                    // Only explicit, safe read unavailability is retryable.
                    Err(ref reason)
                        if n < attempts && reason == "retryable read" && graph::pure_read(s) =>
                    {
                        let jitter = rand::random::<u8>() as u64;
                        tokio::time::sleep(Duration::from_millis(250 * (1u64 << n) + jitter)).await;
                    }
                    other => return other,
                }
            }
            Err("run budget exhausted".into())
        };
        tokio::time::timeout(Duration::from_millis((timeout * 1000).min(remaining)), work)
            .await
            .map_err(|_| "step timed out · verify possible side effects before restarting")?
    }

    pub(super) async fn advance_steps(
        &self,
        r: &mut Run,
        specs: &[Step],
        log: &[Journal],
        cancel: &mut oneshot::Receiver<()>,
        generation: i64,
    ) -> Result<(), String> {
        let mut ctx: Value =
            serde_json::from_str(&r.context_json).map_err(|_| "invalid workflow input")?;
        if !ctx.is_object() {
            return Err("missing workflow context".into());
        }
        let mut used = ctx
            .get("__activeMs")
            .map_or(Ok(0), |v| v.as_u64().ok_or("invalid workflow time budget"))?;
        while let Some(spec) = specs.get(r.current_step as usize) {
            let auth = super::calendar::approval(&self.store, r)?;
            let i = r.current_step as usize;
            if used >= MAX_MS {
                return Err("active time budget exhausted".into());
            }
            let now = stamp();
            if !graph::selected(spec, &ctx)? {
                let mut skipped = log[i].clone();
                skipped.status = "skipped".into();
                skipped.completed_at = now;
                let output = json!({"skipped":true});
                skipped.output_json = output.to_string();
                ctx[&spec.id] = output;
                r.context_json = ctx.to_string();
                r.current_step += 1;
                if !self.publish(r, &[skipped], generation)? {
                    return Ok(());
                }
                continue;
            }
            let next = specs.get(i + 1);
            if spec.kind == "human_signal" {
                if let (Some((revision, plan)), Some(next)) = (&auth, next) {
                    if plan.releases.contains(&next.id)
                        && matches!(graph::action(next), Some(graph::Action::Analyze { .. }))
                    {
                        // This is an explicit scheduled grant, never a decision
                        // from chat or a reusable grant for the next action.
                        graph::review(spec, Some(next), &ctx)?;
                        let mut entry = log[i].clone();
                        entry.status = "completed".into();
                        entry.started_at = now.clone();
                        entry.completed_at = now;
                        r.last_decision_id = format!("periodic.{}.{}.{}", revision, r.id, next.id);
                        let receipt = json!({"approved":true,"actor":"schedule","revision":revision,
                            "node":next.id,"decisionId":r.last_decision_id,"fields":["channel","sales"]});
                        entry.output_json = receipt.to_string();
                        ctx[&spec.id] = receipt;
                        r.context_json = ctx.to_string();
                        r.current_step += 1;
                        if !self.publish(r, &[entry], generation)? {
                            return Ok(());
                        }
                        continue;
                    }
                }
                return self.suspend(r, spec, next, &ctx, log[i].clone());
            }
            // Never move a read across an effect or a decision. An adjacent
            // independent pair shares a snapshot and a journal transaction.
            let pairing = if let Some(other) = next {
                graph::pure_read(spec)
                    && graph::pure_read(other)
                    && other
                        .flow
                        .as_ref()
                        .is_some_and(|links| !links.needs.contains(&spec.id))
                    && graph::selected(other, &ctx)?
            } else {
                false
            };
            let mut entries = log[i..=i + usize::from(pairing)].to_vec();
            for entry in &mut entries {
                entry.status = "running".into();
                entry.started_at = now.clone();
            }
            if !self.publish(r, &entries, generation)? {
                return Ok(());
            }
            let started = Instant::now();
            let work = async {
                let first = self.execute_one(r, spec, &ctx, MAX_MS - used);
                if pairing {
                    let (a, b) = tokio::join!(
                        first,
                        self.execute_one(r, &specs[i + 1], &ctx, MAX_MS - used)
                    );
                    vec![a, b]
                } else {
                    vec![first.await]
                }
            };
            let results = tokio::select! {biased; _= &mut *cancel=>return Ok(()),value=work=>value};
            used = used.saturating_add(started.elapsed().as_millis() as u64);
            ctx["__activeMs"] = json!(used);
            let done = stamp();
            for (entry, result) in entries.iter_mut().zip(results) {
                entry.completed_at = done.clone();
                match result {
                    Ok(out) => {
                        if let Some(wt) = out.worktree_id.filter(|v| !v.is_empty()) {
                            if entry.step_kind != "worktree_create" {
                                return Err("unexpected working directory change".into());
                            }
                            r.worktree_id = wt;
                            if let Some(binding) = out.output.get("checkout") {
                                ctx["__checkout"] = binding.clone();
                            }
                        }
                        entry.output_json = out.output.to_string();
                        if entry.output_json.len() > 65536 {
                            return Err("step output too large".into());
                        }
                        entry.status = "completed".into();
                        ctx[&entry.step_id] = out.output;
                    }
                    Err(err) => {
                        entry.status = "failed".into();
                        entry.error_text = err.chars().take(1024).collect();
                        if r.status == "running" {
                            r.last_error = entry.error_text.clone();
                            r.status = "failed".into();
                            r.completed_at = done.clone();
                            r.current_step = entry.step_index;
                        }
                    }
                }
            }
            r.context_json = ctx.to_string();
            if r.context_json.len() > 512 * 1024 {
                return Err("run output limit reached".into());
            }
            if r.status == "running" {
                r.current_step += entries.len() as i32;
            }
            if !self.publish(r, &entries, generation)? || r.status == "failed" {
                return Ok(());
            }
        }
        r.status = "completed".into();
        r.completed_at = stamp();
        self.publish(r, &[], generation)?;
        Ok(())
    }
}
