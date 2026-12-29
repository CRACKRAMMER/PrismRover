//! Manual project checks. Reading the preview must never execute project code.
//! A decision binds one actor, a single checkout and the exact reviewed suite.
use super::{assert_checkout_idle_for_worktree, DaemonHandles};
use rover_agent::{scan_for_secrets, ACTION_SHELL, POLICY_AUTO};
use rover_git::verification::{timeout_seconds, validate};
use rover_net::{RpcContext, RpcServer};
use rover_protocol::{RpcError, VerificationProjectConfig, Worktree};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

struct Ticket {
    revision: String,
    created: Instant,
}

fn stale() -> RpcError {
    RpcError::conflict("The verification preview changed or expired. Review the checks again.")
}

struct Suite {
    workspace: Worktree,
    thread: String,
    turn: i32,
    config: VerificationProjectConfig,
    revision: String,
    epoch: u64,
}

fn review(ctx: &RpcContext, h: &DaemonHandles, raw: &Value) -> Result<Suite, RpcError> {
    let epoch = ctx.server.auth_epoch();
    if !ctx.conn.can_control() {
        return Err(RpcError::permission_denied("Control required"));
    }
    let wid = raw["worktreeId"].as_str().ok_or_else(stale)?;
    let workspace = h.git.get_worktree(wid).map_err(|_| stale())?;
    let thread = raw["threadId"].as_str().unwrap_or_default().to_owned();
    let turn = if thread.is_empty() {
        0
    } else {
        let th = ctx.server.store.get_thread(&thread).map_err(|_| stale())?;
        if th.worktree_id != wid
            || !matches!(th.lifecycle.as_str(), "" | "active")
            || th.role_id.starts_with("consult:")
            || rover_agent::is_delegated_child(&th, &th.parent_thread_id)
        {
            return Err(stale());
        }
        th.turn_count
    };
    let path = Path::new(&workspace.path);
    let config = rover_git::load_project_config(path)
        .map_err(RpcError::invalid_params)?
        .and_then(|c| c.verification)
        .ok_or_else(|| RpcError::invalid_params("No verification checks in prover.yaml"))?;
    validate(&config).map_err(RpcError::invalid_params)?;
    let rules = h
        .agent
        .effective_policy_for_worktree(path)
        .map_err(RpcError::invalid_params)?;
    for c in &config.checks {
        if !scan_for_secrets(&c.command).is_empty()
            || !scan_for_secrets(&c.name).is_empty()
            || matches!(
                rover_agent::evaluate_policy(
                    POLICY_AUTO,
                    ACTION_SHELL,
                    &c.command,
                    "",
                    &c.command,
                    Some(&rules)
                ),
                rover_agent::PolicyDecision::Deny { .. }
            )
        {
            return Err(RpcError::permission_denied(
                "Check denied by policy or contains a possible secret",
            ));
        }
    }
    let revision = rover_store::canonical_json_digest(&json!([
        epoch,
        ctx.conn.local,
        ctx.conn.paired_id(),
        wid,
        workspace.repo_id,
        workspace.path,
        h.git.delivery_checkout(&workspace).map_err(|_| stale())?,
        thread,
        turn,
        config,
        rules
    ]));
    Ok(Suite {
        workspace,
        thread,
        turn,
        config,
        revision,
        epoch,
    })
}

pub(super) fn register(server: &Arc<RpcServer>, h: &Arc<DaemonHandles>) {
    let tickets = Arc::new(Mutex::new(HashMap::<String, Ticket>::new()));
    {
        let h = h.clone();
        let tickets = tickets.clone();
        server.register_method("verification.preview", move |ctx, raw| {
            let (h, tickets) = (h.clone(), tickets.clone());
            async move {
                let suite = review(&ctx, &h, &raw)?;
                let mut list = tickets.lock().map_err(|_| stale())?;
                list.retain(|_, t| t.created.elapsed() < Duration::from_secs(120));
                if list.len() >= 128 {
                    return Err(RpcError::conflict("Too many outstanding previews"));
                }
                let id = format!("{:032x}", rand::random::<u128>());
                list.insert(
                    id.clone(),
                    Ticket {
                        revision: suite.revision,
                        created: Instant::now(),
                    },
                );
                let any_required = suite.config.checks.iter().any(|c| c.required);
                let checks=suite.config.checks.iter().map(|c|json!({
                    "name":c.name,"command":c.command,
                    "timeoutSec":timeout_seconds(c.timeout_sec),"required":c.required||!any_required
                })).collect::<Vec<_>>();
                Ok(json!({"ticket":id,"checks":checks}))
            }
        });
    }
    let h = h.clone();
    server.register_method("verification.run", move |ctx, raw| {
        let (h, tickets) = (h.clone(), tickets.clone());
        async move {
            let id = raw["ticket"].as_str().ok_or_else(stale)?;
            let ticket = tickets
                .lock()
                .map_err(|_| stale())?
                .remove(id)
                .ok_or_else(stale)?;
            let wid = raw["worktreeId"].as_str().ok_or_else(stale)?;
            let _lease = assert_checkout_idle_for_worktree(
                &h.git,
                &ctx.server.store,
                &h.agent,
                wid,
                "verify workspace",
            )?;
            let suite = review(&ctx, &h, &raw)?;
            if ticket.created.elapsed() >= Duration::from_secs(120)
                || ticket.revision != suite.revision
            {
                return Err(stale());
            }
            let mut closed = ctx.conn.closed_signal();
            let stopped = async {
                loop {
                    if ctx.conn.is_closed()
                        || !ctx.conn.can_control()
                        || ctx.server.auth_epoch() != suite.epoch
                    {
                        return;
                    }
                    tokio::select! {
                        _=closed.changed()=>return,
                        _=tokio::time::sleep(Duration::from_millis(200))=>{}
                    }
                }
            };
            let future = h.git.check_project(
                &suite.workspace,
                &suite.thread,
                suite.turn,
                0,
                &suite.config,
            );
            let mut report = tokio::select! {
                biased;
                _=stopped=>return Err(RpcError::permission_denied("Verification access changed")),
                result=tokio::time::timeout(Duration::from_secs(600),future)=>result
                    .map_err(|_|RpcError::internal("Verification timed out"))?
                    .map_err(|_|RpcError::internal("Could not run project checks"))?,
            };
            if ctx.server.auth_epoch() != suite.epoch || !ctx.conn.can_control() {
                return Err(stale());
            }
            rover_agent::redact_verification(&mut report);
            ctx.server
                .store
                .save_verification_report(report.clone())
                .map_err(|_| RpcError::internal("Could not record verification result"))?;
            ctx.server
                .bus
                .publish_durable(
                    &format!("thread:{}", suite.thread),
                    rover_protocol::EVENT_VERIFICATION_UPDATED,
                    &report,
                )
                .map_err(|_| RpcError::internal("Could not publish verification result"))?;
            h.agent.publish_needs_you();
            Ok(json!({"report":report}))
        }
    });
}
