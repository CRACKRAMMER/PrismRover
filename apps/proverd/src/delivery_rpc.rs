//! The review is an immutable choice of server-derived hunk IDs. Rebuild the
//! composition under checkout leases at confirmation, including the target.
use crate::rpc::{assert_checkout_idle_for_worktree, verify_checkout_threads_idle, DaemonHandles};
use rover_git::delivery::{Baseline, Choice};
use rover_net::{RpcContext, RpcServer};
use rover_protocol::{RacingSession, RpcError};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

fn changed() -> RpcError {
    RpcError::with_data(
        rover_protocol::ERR_CODE_CONFLICT,
        "The comparison changed or is unavailable. Refresh the review.",
        json!({"reason":"delivery_changed"}),
    )
}
fn id<'a>(raw: &'a Value, key: &str) -> Result<&'a str, RpcError> {
    raw[key]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 160)
        .ok_or_else(changed)
}
fn base(
    ctx: &RpcContext,
    h: &DaemonHandles,
    key: &str,
) -> Result<(RacingSession, Baseline), RpcError> {
    let session = ctx
        .server
        .store
        .get_racing_session(key)
        .map_err(|_| changed())?;
    let b = h.git.delivery_base(key).map_err(|_| changed())?;
    if b.repo_id != session.repo_id || session.id != key || session.status == "cancelled" {
        return Err(changed());
    }
    Ok((session, b))
}
fn recheck(ctx: &RpcContext, epoch: u64) -> Result<(), RpcError> {
    if ctx.server.auth_epoch() != epoch || !ctx.conn.can_control() {
        return Err(RpcError::permission_denied("Review authorization changed"));
    }
    Ok(())
}
fn eligible(
    ctx: &RpcContext,
    h: &DaemonHandles,
    s: &RacingSession,
    wid: &str,
) -> Result<rover_protocol::Thread, RpcError> {
    let c = s
        .candidates
        .iter()
        .find(|c| c.worktree_id == wid && !wid.is_empty())
        .ok_or_else(changed)?;
    let th = ctx
        .server
        .store
        .get_thread(&c.thread_id)
        .map_err(|_| changed())?;
    if th.worktree_id != wid
        || th.repo_id != s.repo_id
        || th.status != "idle"
        || th.turn_count < 1
        || h.agent.is_thread_running(&th.id)
    {
        return Err(changed());
    }
    Ok(th)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Selection {
    session_id: String,
    target_id: String,
    choices: Vec<Choice>,
    #[serde(default)]
    revision: String,
    #[serde(default)]
    confirmed: bool,
    #[serde(default)]
    preview_id: String,
}

#[derive(PartialEq)]
enum Operation {
    Preview,
    Verify,
    Deliver,
}

#[derive(Serialize, Deserialize)]
struct Ticket {
    id: String,
    epoch: u64,
    host: String,
    issued: i64,
    until: i64,
    revision: String,
    state: String,
    proof: Value,
}
impl Ticket {
    fn new(epoch: u64, host: String, revision: &str, status: &str) -> Self {
        let issued = chrono::Utc::now().timestamp();
        Self {
            id: hex::encode(rand::random::<[u8; 16]>()),
            host,
            epoch,
            issued,
            until: issued + 600,
            revision: revision.to_owned(),
            state: status.to_owned(),
            proof: Value::Null,
        }
    }
    fn live(&self, epoch: u64, host: &str, request: &Selection, now: i64) -> bool {
        request.confirmed && self.matches(epoch, host, &request.preview_id, &request.revision, now)
    }
    fn matches(&self, epoch: u64, host: &str, preview_id: &str, revision: &str, now: i64) -> bool {
        self.id == preview_id
            && self.host == host
            && self.epoch == epoch
            && self.revision == revision
            && self.issued <= now
            && now < self.until
    }
    fn transition(
        &mut self,
        store: &rover_store::Store,
        key: &str,
        previous: &str,
        state: &str,
    ) -> Result<String, RpcError> {
        self.state = state.to_owned();
        let encoded = serde_json::to_string(self).map_err(|_| changed())?;
        if !store
            .compare_and_set_meta(key, Some(previous), &encoded)
            .map_err(|_| changed())?
        {
            return Err(changed());
        }
        Ok(encoded)
    }
}

async fn plan(
    ctx: RpcContext,
    h: Arc<DaemonHandles>,
    raw: Value,
    operation: Operation,
) -> Result<Value, RpcError> {
    let epoch = ctx.server.auth_epoch();
    let p: Selection = serde_json::from_value(raw).map_err(|_| changed())?;
    if p.target_id.is_empty()
        || !(1..=8).contains(&p.choices.len())
        || operation != Operation::Preview
            && (!p.confirmed || p.revision.is_empty() || p.preview_id.is_empty())
    {
        return Err(changed());
    }
    let (s, b) = base(&ctx, &h, &p.session_id)?;
    if s.candidates.iter().any(|c| c.worktree_id == p.target_id) {
        return Err(changed());
    }
    let target = h
        .git
        .delivery_source(&s.repo_id, &p.target_id)
        .map_err(|_| changed())?;
    let store = &ctx.server.store;
    let guard =
        assert_checkout_idle_for_worktree(&h.git, store, &h.agent, &target.id, "racing.deliver")?;
    let mut leases = Vec::new();
    for choice in &p.choices {
        let wid = &choice.worktree_id;
        eligible(&ctx, &h, &s, wid)?;
        leases.push(assert_checkout_idle_for_worktree(
            &h.git,
            store,
            &h.agent,
            wid,
            "racing.compose",
        )?);
    }
    let mut composition = h
        .git
        .compose_delivery(&b, &target, &p.choices)
        .await
        .map_err(|_| changed())?;
    recheck(&ctx, epoch)?;
    let verification_ids =
        |composition: &rover_git::delivery::Composition| -> Result<Vec<_>, RpcError> {
            let mut reports = Vec::new();
            for (wid, (revision, skipped)) in &composition.sources {
                let th = eligible(&ctx, &h, &s, wid)?;
                let wt = h
                    .git
                    .delivery_source(&s.repo_id, wid)
                    .map_err(|_| changed())?;
                let evidence = h
                    .git
                    .candidate_verification(&th, &wt, revision, *skipped)
                    .map_err(|_| changed())?;
                if evidence.stale {
                    return Err(RpcError::invalid_params(
                        "A candidate changed after verification. Check it again.",
                    ));
                }
                if evidence.passed == Some(false) {
                    return Err(RpcError::invalid_params("A candidate failed verification"));
                }
                reports.push(evidence.report_id);
            }
            Ok(reports)
        };
    let reports = verification_ids(&composition)?;
    let suite = h
        .git
        .delivery_suite(&target, &mut composition)
        .map_err(|_| changed())?;
    // Restoring a previous delivery can make every file byte-identical again.
    // Include the last receipt so even another device's unused preview expires.
    use sha2::{Digest, Sha256};
    let previous = h.git.last_delivery(&s.id).map_err(|_| changed())?;
    composition.revision = hex::encode(Sha256::digest(
        serde_json::to_vec(&(&composition.revision, &previous, &reports)).map_err(|_| changed())?,
    ));
    let actor = ctx.conn.paired_id();
    let local = ctx.conn.local && actor.is_empty();
    let key = format!(
        "delivery.preview:{}:{}",
        s.id,
        if local { "owner" } else { actor }
    );
    if operation == Operation::Preview {
        let rules = h
            .agent
            .effective_policy_for_worktree(std::path::Path::new(&target.path))
            .map_err(RpcError::invalid_params)?;
        let mut approval = suite.preview(local);
        for command in suite.commands() {
            let blocked = matches!(
                rover_agent::evaluate_policy(
                    rover_agent::POLICY_AUTO,
                    rover_agent::ACTION_SHELL,
                    command,
                    "",
                    command,
                    Some(&rules)
                ),
                rover_agent::PolicyDecision::Deny { .. }
            );
            if blocked || !rover_agent::scan_for_secrets(command).is_empty() {
                approval.status = "denied".into();
                approval.checks.clear();
                break;
            }
        }
        let ticket = Ticket::new(
            epoch,
            h.instance_id.clone(),
            &composition.revision,
            &approval.status,
        );
        let encoded = serde_json::to_string(&ticket).map_err(|_| changed())?;
        store.set_meta(&key, &encoded).map_err(|_| changed())?;
        let mut result = json!(composition);
        result["previewId"] = json!(ticket.id);
        result["expiresAt"] = json!(ticket.until);
        result["validation"] = json!(approval);
        return Ok(result);
    }
    let raw = store.get_meta(&key).map_err(|_| changed())?;
    let mut ticket: Ticket = serde_json::from_str(&raw).map_err(|_| changed())?;
    if composition.revision != p.revision
        || !composition.conflicts.is_empty()
        || composition.hunks.is_empty()
        || !ticket.live(epoch, &h.instance_id, &p, chrono::Utc::now().timestamp())
    {
        return Err(changed());
    }
    if operation == Operation::Verify {
        if !local || ticket.state != "approval_required" {
            return Err(changed());
        }
        let rules = h
            .agent
            .effective_policy_for_worktree(std::path::Path::new(&target.path))
            .map_err(RpcError::invalid_params)?;
        for command in suite.commands() {
            if matches!(
                rover_agent::evaluate_policy(
                    rover_agent::POLICY_AUTO,
                    rover_agent::ACTION_SHELL,
                    command,
                    "",
                    command,
                    Some(&rules)
                ),
                rover_agent::PolicyDecision::Deny { .. }
            ) {
                return Err(RpcError::permission_denied("Verification policy changed"));
            }
        }
        let current = ticket.transition(store, &key, &raw, "checking")?;
        let report = h
            .git
            .validate_composition(&target, &composition, &suite)
            .await
            .map_err(|_| changed())?;
        recheck(&ctx, epoch)?;
        ticket.proof=json!(report.checks.iter().map(|check|json!({
             "environment":check.environment,"durationMs":check.duration_ms,"exitCode":check.exit_code,"required":check.required
       })).collect::<Vec<_>>());
        ticket.transition(store, &key, &current, &report.status)?;
        return Ok(json!(report));
    }
    if !matches!(ticket.state.as_str(), "structural" | "passed") {
        return Err(RpcError::permission_denied(
            "Complete required verification first",
        ));
    }
    // Consume at the final write boundary. No stale verification, revoked
    // device, replaced preview, or approval that expired during Git reads.
    let receipt = h
        .git
        .publish_delivery(&s.id, composition, &p.revision, &guard, |plan| {
            verification_ids(plan).is_ok_and(|latest| latest == reports)
                && recheck(&ctx, epoch).is_ok()
                && ticket.live(epoch, &h.instance_id, &p, chrono::Utc::now().timestamp())
                && ticket.transition(store, &key, &raw, "consumed").is_ok()
        })
        .await
        .map_err(|_| recheck(&ctx, epoch).err().unwrap_or_else(changed))?;
    Ok(json!(receipt))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreRequest {
    session_id: String,
    receipt_id: String,
    preview_id: String,
    revision: String,
    confirmed: bool,
}

// The reverse diff can include a local preimage. Both operations are owner-only,
// even if a paired controller originally applied the reviewed selection.
fn restore_target(
    ctx: &RpcContext,
    h: &DaemonHandles,
    session: &str,
    receipt: &str,
) -> Result<String, RpcError> {
    if !ctx.conn.local || !ctx.conn.paired_id().is_empty() {
        return Err(RpcError::permission_denied("Restore on the host"));
    }
    let last = h
        .git
        .last_delivery(session)
        .map_err(|_| changed())?
        .ok_or_else(changed)?;
    if last.id != receipt {
        return Err(changed());
    }
    Ok(last.target_id)
}

pub fn register(server: &Arc<RpcServer>, handles: &Arc<DaemonHandles>) {
    let h = handles.clone();
    server.register_method("racing.snapshot", move |ctx, raw| {
        let h = h.clone();
        async move {
            let epoch = ctx.server.auth_epoch();
            let wt = h
                .git
                .delivery_source(id(&raw, "repoId")?, id(&raw, "worktreeId")?)
                .map_err(|_| changed())?;
            let snapshot = h
                .git
                .source_snapshot(&wt)
                .await
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            recheck(&ctx, epoch)?;
            Ok(json!(snapshot))
        }
    });
    let h = handles.clone();
    server.register_method("racing.compare", move|ctx,raw|{
        let h=h.clone();
        async move {
            let epoch=ctx.server.auth_epoch();
            let (s,b)=base(&ctx,&h,id(&raw,"sessionId")?)?;
            let mut results=Vec::new();
            let mut unavailable=Vec::new();
            let mut bytes=0usize;
            for c in &s.candidates {
                let wid=&c.worktree_id;
                let row=async {
                    let th=eligible(&ctx,&h,&s,wid)?;
                    let guard = h.git.try_review_checkout(wid, "racing.compare").map_err(|_| changed())?;
                    verify_checkout_threads_idle(&h.git, &ctx.server.store, &h.agent, guard.canonical_path(), "racing.compare")?;
                    let wt=h.git.delivery_source(&s.repo_id,wid).map_err(|_|changed())?;
                    let comparison=h.git.compare_candidate(&b,&wt).await.map_err(|_|changed())?;
                    let check=h.git.candidate_verification(&th,&wt,&comparison.revision,comparison.skipped).map_err(|_|changed())?;
                    let mut row=json!(comparison);
                    row["verification"]=json!(check.passed);
                    row["verificationStale"]=json!(check.stale);
                    row["canVerify"] = json!(rover_git::load_project_config(std::path::Path::new(&wt.path))
                        .ok().flatten().and_then(|p|p.verification).is_some_and(|plan|!plan.checks.is_empty()));
                    if let Some(id)=check.report_id {row["verificationReportId"]=json!(id);}
                    Ok::<_,RpcError>(row)
                }.await;
                if let Ok(value)=row {
                    bytes+=serde_json::to_vec(&value).map_err(|_|changed())?.len();
                    if bytes>12*1024*1024 {
                        return Err(RpcError::invalid_params("Comparison too large, inspect candidates separately"));
                    }
                    results.push(value);
                } else { unavailable.push(wid); }
            }
            let last=h.git.inspect_delivery(&s.id).await.map_err(|_|changed())?;
            recheck(&ctx,epoch)?;
            Ok(json!({"sourceId":b.source_id,"head":b.head,"results":results,"unavailable":unavailable,"last":last}))
        }
    });
    let h = handles.clone();
    server.register_method("racing.compose", move |ctx, raw| {
        plan(ctx, h.clone(), raw, Operation::Preview)
    });
    let h = handles.clone();
    server.register_method("racing.deliver", move |ctx, raw| {
        plan(ctx, h.clone(), raw, Operation::Deliver)
    });
    let h = handles.clone();
    server.register_method("racing.verify", move |ctx, raw| {
        plan(ctx, h.clone(), raw, Operation::Verify)
    });
    let h = handles.clone();
    server.register_method("racing.prepareTarget", move |ctx, raw| {
        let h = h.clone();
        async move {
            let (_, b) = base(&ctx, &h, id(&raw, "sessionId")?)?;
            let branch = id(&raw, "branch")?;
            let _guard = assert_checkout_idle_for_worktree(
                &h.git,
                &ctx.server.store,
                &h.agent,
                &b.source_id,
                "racing.prepareTarget",
            )?;
            let wt = h
                .git
                .copy_baseline(&b, branch, branch)
                .await
                .map_err(|e| RpcError::invalid_params(e.to_string()))?;
            Ok(json!({"worktree":wt}))
        }
    });
    let h = handles.clone();
    server.register_method("racing.previewRestore", move |ctx, raw| {
        let h = h.clone();
        async move {
            let epoch = ctx.server.auth_epoch();
            let session = id(&raw, "sessionId")?;
            let receipt = id(&raw, "receiptId")?;
            let target = restore_target(&ctx, &h, session, receipt)?;
            let guard = assert_checkout_idle_for_worktree(
                &h.git,
                &ctx.server.store,
                &h.agent,
                &target,
                "racing.previewRestore",
            )?;
            let review = h
                .git
                .preview_restore(session, receipt, &guard)
                .await
                .map_err(|_| changed())?;
            recheck(&ctx, epoch)?;
            let ticket = Ticket::new(epoch, h.instance_id.clone(), &review.revision, "restore");
            let key = format!("delivery.restore.preview:{session}");
            let mut result = json!(review);
            result["previewId"] = json!(ticket.id);
            result["expiresAt"] = json!(ticket.until);
            let encoded = serde_json::to_string(&ticket).map_err(|_| changed())?;
            ctx.server
                .store
                .set_meta(&key, &encoded)
                .map_err(|_| changed())?;
            Ok(result)
        }
    });
    let h = handles.clone();
    server.register_method("racing.restore", move |ctx, raw| {
        let h = h.clone();
        async move {
            let epoch = ctx.server.auth_epoch();
            let p: RestoreRequest = serde_json::from_value(raw).map_err(|_| changed())?;
            if !p.confirmed || p.session_id.is_empty() || p.session_id.len() > 160 {
                return Err(changed());
            }
            let target = restore_target(&ctx, &h, &p.session_id, &p.receipt_id)?;
            let guard = assert_checkout_idle_for_worktree(
                &h.git,
                &ctx.server.store,
                &h.agent,
                &target,
                "racing.restore",
            )?;
            let key = format!("delivery.restore.preview:{}", p.session_id);
            let store = &ctx.server.store;
            let previous = store.get_meta(&key).map_err(|_| changed())?;
            let mut ticket: Ticket = serde_json::from_str(&previous).map_err(|_| changed())?;
            if ticket.state != "restore"
                || p.revision != ticket.revision
                || ticket.id != p.preview_id
            {
                return Err(changed());
            }
            let result = h
                .git
                .recover_delivery(&p.session_id, &p.receipt_id, &p.revision, &guard, || {
                    recheck(&ctx, epoch).is_ok()
                        && ticket.matches(
                            epoch,
                            &h.instance_id,
                            &p.preview_id,
                            &p.revision,
                            chrono::Utc::now().timestamp(),
                        )
                        && ticket
                            .transition(store, &key, &previous, "consumed")
                            .is_ok()
                })
                .await
                .map_err(|_| recheck(&ctx, epoch).err().unwrap_or_else(changed))?;
            Ok(json!(result))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_expires_and_requires_the_same_host_generation() {
        let t = Ticket::new(5, "daemon".to_string(), "r1", "structural");
        let mut request = Selection {
            session_id: "race".into(),
            target_id: "dest".into(),
            choices: Vec::new(),
            revision: "r1".into(),
            preview_id: t.id.clone(),
            confirmed: true,
        };
        assert!(t.live(5, "daemon", &request, t.issued));
        assert!(!t.live(6, "daemon", &request, t.issued));
        assert!(!t.live(5, "other", &request, t.issued));
        assert!(!t.live(5, "daemon", &request, t.issued - 1));
        assert!(!t.live(5, "daemon", &request, t.until));
        request.revision = "r2".into();
        assert!(!t.live(5, "daemon", &request, t.issued));
    }
}
