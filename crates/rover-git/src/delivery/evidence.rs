//! A gate result belongs to the candidate bytes it checked. Later changes,
//! even on the same turn, invalidate both the verdict and the recommendation.
use super::*;
use rover_protocol::{Thread, VerificationProjectConfig, VerificationReport};

#[derive(Default)]
pub struct CandidateVerification {
    pub passed: Option<bool>,
    pub report_id: Option<String>,
    pub stale: bool,
}

impl GitManager {
    fn verification_revision(
        &self,
        wt: &Worktree,
        revision: &str,
        running: Option<&VerificationProjectConfig>,
    ) -> Option<String> {
        let config = crate::load_project_config(Path::new(&wt.path))
            .ok()??
            .verification?;
        if config.checks.is_empty() || running.is_some_and(|plan| plan.checks != config.checks) {
            return None;
        }
        let checkout = self.delivery_checkout(wt).ok()?;
        digest(&("candidate-v1", &checkout, revision, config)).ok()
    }

    async fn candidate_before_or_after(
        &self,
        baseline: &Baseline,
        wt: &Worktree,
        config: &VerificationProjectConfig,
    ) -> Option<String> {
        let scan = self.delivery_scan(wt, Some(baseline)).await.ok()?;
        if scan.skipped != 0 {
            return None;
        }
        let stamp = scan.stamp(wt).ok()?;
        self.verification_revision(wt, &stamp, Some(config))
    }

    /// Avoid a full checkout scan for ordinary conversations. A failed or
    /// partial scan leaves the check useful in history but ineligible for scoring.
    pub async fn check_project(
        &self,
        wt: &Worktree,
        thread: &str,
        turn: i32,
        round: i32,
        config: &VerificationProjectConfig,
    ) -> GitResult<VerificationReport> {
        let baseline = if thread.is_empty() {
            None
        } else {
            self.store
                .race_for_candidate(&wt.repo_id, &wt.id, thread)?
                .and_then(|key| self.delivery_base(&key).ok())
                .filter(|b| b.repo_id == wt.repo_id)
        };
        let start = if let Some(b) = baseline.as_ref() {
            self.candidate_before_or_after(b, wt, config).await
        } else {
            None
        };
        let mut result =
            crate::run_verification_gates(Path::new(&wt.path), &wt.id, thread, turn, round, config)
                .await?;
        if let (Some(b), Some(before)) = (baseline, start) {
            if self
                .candidate_before_or_after(&b, wt, config)
                .await
                .as_ref()
                == Some(&before)
            {
                result.candidate_revision = before;
            }
        }
        Ok(result)
    }

    /// Never look past a newer failure, an unbound legacy check, or a
    /// different configuration in search of an earlier successful run.
    pub fn candidate_verification(
        &self,
        th: &Thread,
        wt: &Worktree,
        revision: &str,
        skipped: usize,
    ) -> GitResult<CandidateVerification> {
        if th.worktree_id != wt.id || th.repo_id != wt.repo_id {
            return Err(changed());
        }
        let report = self
            .store
            .list_verification_reports(&th.id)?
            .into_iter()
            .find(|v| v.worktree_id == wt.id && v.turn == th.turn_count);
        let Some(report) = report else {
            return Ok(CandidateVerification::default());
        };
        if skipped > 0
            || report.checks.is_empty()
            || report.candidate_revision.is_empty()
            || self.verification_revision(wt, revision, None).as_ref()
                != Some(&report.candidate_revision)
        {
            return Ok(CandidateVerification {
                stale: true,
                ..Default::default()
            });
        }
        Ok(CandidateVerification {
            passed: Some(report.passed),
            report_id: Some(report.id),
            stale: false,
        })
    }
}
