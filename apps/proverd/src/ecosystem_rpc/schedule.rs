//! Local-owner schedule management. Clocks wake on the same tick as Desk
//! prompts. A run created here goes through the ordinary frozen graph executor.
use super::{steps, DaemonHandles as Host, RpcError, RpcServer, WorkflowStepSpec as Step};
use chrono::Utc;
use futures_util::{stream, StreamExt};
use rover_orchestrator::workflows::calendar::{Plan, Source};
use rover_store::{
    schedules::{Clock, Fire},
    DurableWorkflowDef as Def,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use rover_git::watch_mark::file_mark;
use std::{path::Path, sync::Arc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    op: String,
    workflow_id: String,
    expected_version: i64,
    expected_revision: i64,
    worktree_id: String,
    settings: Plan,
    #[serde(default)]
    consent: String,
}
fn digest(v: &Value) -> String {
    hex::encode(Sha256::digest(v.to_string().as_bytes()))
}

async fn inspect(
    h: &rover_agent::AgentManager,
    id: &str,
    version: i64,
    tree: &str,
    plan: &Plan,
) -> Result<(Def, String, String), String> {
    let def = h
        .store
        .get_durable_workflow(id)
        .map_err(|_| "cannot inspect workflow")?
        .filter(|d| d.enabled && !d.repo_id.is_empty() && d.version == version)
        .ok_or("review the saved workflow version")?;
    let mut specs: Vec<Step> =
        serde_json::from_str(&def.steps_json).map_err(|_| "invalid workflow")?;
    plan.validate(&specs)?;
    let revisions = specs
        .iter()
        .map(|s| s.target_revision.clone())
        .collect::<Vec<_>>();
    steps::prepare(h, &mut specs)?;
    if specs
        .iter()
        .zip(revisions)
        .any(|(s, v)| s.target_revision != v)
    {
        return Err("recipient or tool changed; republish the workflow".into());
    }
    let wt = h
        .git
        .get_worktree(tree)
        .map_err(|_| "choose an available workspace")?;
    let root = Path::new(&wt.path);
    if wt.repo_id != def.repo_id
        || wt.status != "ready"
        || !matches!(wt.target_id.as_str(), "" | "local")
        || !root.is_absolute()
        || !root.is_dir()
        || root.canonicalize().ok().as_deref() != Some(root)
    {
        return Err("choose a ready local checkout for this project".into());
    }
    let (checkout, branch_at_review) = h.git.delivery_checkout(&wt)
        .map_err(|_| "cannot verify the selected checkout")?;
    let head = matches!(plan.source, Source::Head);
    let (branch, mut cursor) = if wt.git_enabled() {
        h.git
            .workflow_branch(root, head)
            .await
            .ok_or("choose an attached Git branch")?
    } else if head {
        return Err("a commit trigger requires a Git workspace".into());
    } else {
        (String::new(), String::new())
    };
    if let Source::File { path } = &plan.source {
        let file = path.clone();
        let dir = root.to_owned();
        cursor = tokio::task::spawn_blocking(move || file_mark(&dir, &file))
            .await
            .map_err(|_| "cannot watch file")??;
    }
    if branch != branch_at_review
        || h.git.delivery_checkout(&wt).map_err(|_| "workspace unavailable")? != (checkout.clone(), branch.clone())
    {
        return Err("workspace changed during review".into());
    }
    let scope = digest(&json!([
        checkout,
        def.id,
        def.version,
        def.created_at,
        def.updated_at,
        def.steps_json,
        def.repo_id,
        plan,
        tree,
        wt.path,
        wt.kind,
        wt.created_at,
        wt.target_id,
        wt.shared_links,
        branch
    ]));
    Ok((def, scope, cursor))
}
fn public(c: &Clock, now: i64) -> Value {
    let Some(settings) = serde_json::from_str::<Plan>(&c.settings).ok() else {
        return json!({"workflowId":c.workflow_id,"revision":c.revision,"state":"needsReview","note":"invalid"});
    };
    let slots = if c.state == "active" && c.due != 0 {
        settings.source.upcoming(c.due - 1).unwrap_or_default()
    } else {
        vec![]
    };
    json!({"workflowId":c.workflow_id,"version":c.version,"revision":c.revision,"worktreeId":c.worktree_id,
      "note":c.note,"state":c.state,"settings":settings,"next":slots,"lastRun":c.last_run,
      "updated":c.touched,"overdue":c.due>0 && c.due+60<now && c.state=="active"})
}
fn list(h: &Host) -> Result<Value, RpcError> {
    let store = &h.agent.store;
    let now = Utc::now().timestamp();
    let items = store
        .workflow_clocks(None)
        .map_err(|_| RpcError::internal("schedule list unavailable"))?;
    let pending = store
        .pending_workflow_writes()
        .map_err(|_| RpcError::internal("write history unavailable"))?;
    Ok(
        json!({"schedules":items.iter().map(|c|public(c,now)).collect::<Vec<_>>(),"pending":pending}),
    )
}
fn verify(h: &Host, raw: &Value) -> Result<(), RpcError> {
    let pending = h
        .agent
        .store
        .pending_workflow_writes()
        .map_err(|_| RpcError::internal("cannot load receipts"))?
        .into_iter()
        .find(|row| {
            row.run_id == raw["runId"]
                && row.step_id == raw["stepId"]
                && row.worktree_id == raw["worktreeId"]
                && row.output == raw["output"]
        })
        .ok_or_else(|| RpcError::conflict("receipt already resolved or unavailable"))?;
    let wt = h
        .git
        .get_worktree(&pending.worktree_id)
        .map_err(|_| RpcError::conflict("workspace unavailable"))?;
    let run = h
        .agent
        .store
        .get_durable_workflow_run(&pending.run_id)
        .ok()
        .flatten()
        .filter(|run| {
            matches!(run.status.as_str(), "failed" | "cancelled" | "canceled")
                && run.worktree_id == wt.id
                && run.repo_id == wt.repo_id
                && wt.status == "ready"
        })
        .ok_or_else(|| {
            RpcError::conflict("wait for a terminal result in the original workspace")
        })?;
    let dir = Path::new(&wt.path);
    let result = match rover_git::open_regular_file(dir, &pending.output) {
        Ok(_) => "seen",
        Err(_)
            if dir.is_dir()
                && std::fs::symlink_metadata(dir.join(&pending.output))
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            "absent"
        }
        _ => return Err(RpcError::conflict("cannot verify the output safely")),
    };
    if raw["observed"] != result {
        return Err(RpcError::conflict(
            "inspect the file and confirm its current status",
        ));
    }
    h.agent
        .store
        .settle_workflow_write(&run.id, &pending.step_id, &pending.output, result)
        .map_err(|_| RpcError::conflict("cannot resolve this receipt"))
}
async fn edit(h: &Host, raw: Value) -> Result<Value, RpcError> {
    let store = &h.agent.store;
    match raw["op"].as_str() {
        Some("pause") => {
            let id = raw["workflowId"].as_str().unwrap_or("");
            store
                .pause_clock(id, raw["expectedRevision"].as_i64().unwrap_or(-1), "paused")
                .map_err(|_| RpcError::conflict("schedule changed"))?;
            return list(h);
        }
        Some("verify") => {
            verify(h, &raw)?;
            return list(h);
        }
        _ => (),
    }
    let e: Edit = serde_json::from_value(raw)
        .map_err(|_| RpcError::invalid_params("check schedule settings"))?;
    let wt = h.git.get_worktree(&e.worktree_id).map_err(|_|RpcError::conflict("workspace unavailable"))?;
    let _activity=h.git.try_checkout_activity(&wt.path,"edit workflow schedule")
        .map_err(|e| RpcError::conflict(e.to_string()))?;
    let (_, scope, cursor) = inspect(
        &h.agent,
        &e.workflow_id,
        e.expected_version,
        &e.worktree_id,
        &e.settings,
    )
    .await
    .map_err(RpcError::conflict)?;
    let now = Utc::now().timestamp();
    let next = e
        .settings
        .source
        .upcoming(now)
        .map_err(RpcError::invalid_params)?;
    if !e.settings.source.event() && next.is_empty() {
        return Err(RpcError::invalid_params("choose a future time"));
    }
    let consent = digest(&json!([scope, cursor, e.expected_revision]));
    if e.op == "preview" {
        return Ok(json!({"consent":consent,"next":next}));
    }
    if e.op != "arm" || e.consent != consent {
        return Err(RpcError::conflict(
            "review the schedule and its recipients first",
        ));
    }
    let c = Clock {
        workflow_id: e.workflow_id,
        worktree_id: e.worktree_id,
        version: e.expected_version,
        revision: e
            .expected_revision
            .checked_add(1)
            .ok_or_else(|| RpcError::invalid_params("invalid revision"))?,
        state: "active".into(),
        scope,
        settings: serde_json::to_string(&e.settings)
            .map_err(|_| RpcError::invalid_params("invalid settings"))?,
        due: next.first().map_or(0, |x| x.utc),
        cursor,
        touched: now,
        ..Default::default()
    };
    store
        .save_clock(&c, e.expected_revision)
        .map_err(|_| RpcError::conflict("schedule changed or limit reached"))?;
    list(h)
}
fn notify(h:&Host){
    h.agent.bus.publish_ephemeral(rover_protocol::EVENT_AUTOMATION_CHANGED,&json!({"scope":"workflow"}));
}
pub(super) fn register(server: &Arc<RpcServer>, h: &Arc<Host>) {
    let target = h.clone();
    server.register_method("workflow.scheduleStatus", move |_, _| {
        let h = target.clone();
        async move {
            let now = Utc::now().timestamp();
            let rows=h.agent.store.workflow_clocks(None)
                .map_err(|_|RpcError::internal("schedule status unavailable"))?;
            // Expose status only. Exclude watch paths, release grants, receipts and write targets.
            Ok(json!({"schedules":rows.iter().map(|c|{
                let view=public(c,now);
                json!({"workflowId":c.workflow_id,"version":c.version,"revision":c.revision,"worktreeId":c.worktree_id,
                    "state":view["state"],"note":view["note"],"next":view.get("next").cloned().unwrap_or(json!([])),
                    "updated":c.touched,"lastRun":c.last_run,"overdue":view["overdue"].as_bool().unwrap_or(false)})
            }).collect::<Vec<_>>()}))
        }
    });
    server.register_method("workflow.pauseSchedule", move |ctx, raw| async move {
        ctx.server.store.pause_clock(raw["workflowId"].as_str().unwrap_or(""),
            raw["expectedRevision"].as_i64().unwrap_or(-1),"paused")
            .map_err(|_|RpcError::conflict("schedule changed"))?;
        ctx.server.bus.publish_ephemeral(rover_protocol::EVENT_AUTOMATION_CHANGED,&json!({"scope":"workflow"}));
        Ok(json!({"paused":true}))
    });
    let target=h.clone();
    server.register_method("workflow.schedules", move |_, _| {
        let h = target.clone();
        async move { list(&h) }
    });
    let target = h.clone();
    server.register_method("workflow.schedule", move |_, raw| {
        let h = target.clone();
        async move {
            let response=edit(&h,raw).await?;
            if response.get("schedules").is_some(){notify(&h);}
            Ok(response)
        }
    });
}

async fn fire(h: &Arc<Host>, c: &Clock, now: i64) -> Result<(), String> {
    let plan: Plan = serde_json::from_str(&c.settings).map_err(|_| "invalid")?;
    let (def, scope, cursor) =
        inspect(&h.agent, &c.workflow_id, c.version, &c.worktree_id, &plan).await?;
    if scope != c.scope {
        return Err("binding".into());
    }
    let mut f = Fire {
        clock: c.clone(),
        now,
        source_key: String::new(),
        note: "onTime".into(),
        next_due: 0,
        cursor,
        state: "active".into(),
        max_per_hour: plan.max_runs_per_hour,
    };
    let run = if plan.source.event() {
        if f.cursor == c.cursor {
            return Ok(());
        }
        f.source_key = format!("change.{}.{}", c.seq, f.cursor);
        f.note = "change".into();
        true
    } else {
        let due = plan.source.due(c.due, now, plan.missed)?;
        f.source_key = due.slot.to_string();
        if let Some(next) = due.next {
            f.next_due = next.utc;
            if next.skipped > 0 {
                f.note = "dstGap".into()
            }
        } else {
            f.state = "completed".into()
        }
        if due.missed {
            f.note = if due.run {
                "latest".into()
            } else {
                "skipped".into()
            };
        }
        due.run
    };
    if run {
        match h.workflows.begin_triggered(&def, &f) {
            Ok(r) => {
                let engine = h.workflows.clone();
                let _ = super::drive_workflow(h.clone(), r.id.clone(), async move {
                    engine.advance_run(&r.id).await.map_err(RpcError::internal)
                })
                .await;
                return Ok(());
            }
            Err(reason)
                if reason.contains("already active")
                    || reason.contains("trigger budget exhausted") =>
            {
                f.note = if reason.contains("budget") {
                    "limit".into()
                } else {
                    "busy".into()
                };
            }
            Err(_) => return Err("binding".into()),
        }
    }
    if h.agent.store.skip_fire(&f).is_ok(){notify(h);}
    Ok(())
}

pub fn schedule_hook(h: &Arc<Host>,server:std::sync::Weak<rover_net::RpcServer>) -> impl Fn(i64) + Send + 'static {
    let weak = Arc::downgrade(h);
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    move |now| {
        let Some(h) = weak.upgrade() else { return };
        let Some(permit)=server.upgrade().and_then(|s|s.admit()) else{return};
        let Ok(lease) = lock.clone().try_lock_owned() else {
            return;
        };
        tokio::spawn(async move {
            let _permit=permit;
            let _lease = lease;
            let Ok(clocks) = h.agent.store.workflow_clocks(Some(now)) else {
                return;
            };
            stream::iter(clocks)
                .for_each_concurrent(4, move |clock| {
                    let h = h.clone();
                    async move {
                        if fire(&h, &clock, now).await.is_err() {
                            let _ = h.agent.store.pause_clock(
                                &clock.workflow_id,
                                clock.revision,
                                "binding",
                            );
                            notify(&h);
                        }
                    }
                })
                .await;
        });
    }
}

/// Re-evaluate against live host bindings before every external step, even
/// after a seven-day wait or restart. Never mutate the frozen definition.
pub(super) async fn recheck(
    agent: &rover_agent::AgentManager,
    run: &rover_store::DurableWorkflowRunRecord,
    ctx: &Value,
) -> Result<(), String> {
    let Some(clock) = agent
        .store
        .clock_for_run(&run.id)
        .map_err(|_| "schedule changed or paused")?
    else {
        if ctx.get("__trigger").is_some() {
            return Err("scheduled grant missing".into());
        }
        // Only the first step of an isolated run may create its own checkout.
        if run.worktree_id.is_empty() {
            if run.current_step != 0 || ctx.get("__checkout").is_some() {
                return Err("workflow checkout missing".into());
            }
            return Ok(());
        }
        let wt = agent.git.get_worktree(&run.worktree_id)
            .map_err(|_| "workflow checkout unavailable")?;
        if run.repo_id.is_empty() || wt.repo_id != run.repo_id || wt.status != "ready" {
            return Err("workflow project or checkout changed".into());
        }
        let binding = agent.git.delivery_checkout(&wt).map_err(|_| "workflow checkout unavailable")?;
        if ctx.get("__checkout") != Some(&json!(binding)) {
            return Err("workflow branch or checkout changed; review before starting again".into());
        }
        return Ok(());
    };
    if clock.worktree_id != run.worktree_id || clock.workflow_id != run.workflow_id
        || clock.version != run.definition_version || ctx["__trigger"]["revision"] != clock.revision
    {
        return Err("schedule no longer matches the running workflow".into());
    }
    let plan: Plan = serde_json::from_str(&clock.settings).map_err(|_| "schedule unavailable")?;
    match inspect(
        agent,
        &clock.workflow_id,
        clock.version,
        &clock.worktree_id,
        &plan,
    )
    .await
    {
        Ok((_, scope, _)) if scope == clock.scope => Ok(()),
        _ => {
            let _ = agent
                .store
                .pause_clock(&clock.workflow_id, clock.revision, "binding");
            Err("schedule binding changed; review the target".into())
        }
    }
}
