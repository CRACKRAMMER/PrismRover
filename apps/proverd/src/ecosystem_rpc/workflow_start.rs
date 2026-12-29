//! Manual starts share a transaction with the frozen run and every pending
//! step. Replaying a request only reads the original journal, never advances it.
use super::{drive_workflow, DaemonHandles, WorkflowStepSpec};
use rover_net::RpcContext;
use rover_orchestrator::workflows::ManualLaunch;
use rover_protocol::RpcError;
use rover_store::{canonical_json_digest, ScopedReceiptAdmission, WorkflowStartReceipt};
use serde_json::{json, Value};
use std::sync::Arc;

fn command(ctx: &RpcContext, raw: &Value) -> Result<Option<WorkflowStartReceipt>, RpcError> {
    if raw
        .get("expectedReceiptScope")
        .is_some_and(|v| v.as_str() != Some(&ctx.receipt_scope()))
    {
        return Err(RpcError::permission_denied(
            "The original host or pairing changed",
        ));
    }
    let Some(id) = raw.get("requestId") else {
        return Ok(None);
    };
    let id = id
        .as_str()
        .filter(|v| {
            !v.is_empty() && v.len() <= 128 && v.trim() == *v && !v.chars().any(char::is_control)
        })
        .ok_or_else(|| RpcError::invalid_params("a valid requestId is required"))?;
    if raw["expectedVersion"].as_i64().is_none_or(|n| n <= 0) {
        return Err(RpcError::invalid_params(
            "a manual request requires a workflow version",
        ));
    }
    Ok(Some(WorkflowStartReceipt {
        subject: ctx.command_subject(),
        request_id: id.to_owned(),
        input_digest: canonical_json_digest(raw),
        auth_epoch: ctx.server.auth_epoch(),
    }))
}

fn replay(h: &DaemonHandles, req: &WorkflowStartReceipt) -> Result<Option<Value>, RpcError> {
    match h
        .agent
        .store
        .check_scoped_command_receipt(
            &req.subject,
            &req.request_id,
            "workflow.start",
            &req.input_digest,
        )
        .map_err(|_| RpcError::internal("workflow receipt unavailable"))?
    {
        ScopedReceiptAdmission::Fresh => Ok(None),
        ScopedReceiptAdmission::Conflict(_) => Err(RpcError::conflict("workflow command conflict")),
        ScopedReceiptAdmission::Replay(receipt) => {
            let id = receipt.result["runId"]
                .as_str()
                .filter(|v| !v.is_empty() && *v == receipt.effect_id)
                .ok_or_else(|| {
                    RpcError::conflict("review the original receipt before starting again")
                })?;
            let view = h
                .workflows
                .get_run_view(id)
                .map_err(|_| RpcError::conflict("original workflow run unavailable"))?;
            Ok(Some(json!(view)))
        }
    }
}

pub(super) async fn start(
    h: Arc<DaemonHandles>,
    ctx: RpcContext,
    raw: Value,
) -> Result<Value, RpcError> {
    let epoch = ctx.server.auth_epoch();
    let receipt = command(&ctx, &raw)?;
    if let Some(req) = &receipt {
        if let Some(result) = replay(&h, req)? {
            return Ok(result);
        }
    }
    let wf_id = raw["workflowId"].as_str().unwrap_or_default();
    let def = h
        .agent
        .store
        .get_durable_workflow(wf_id)
        .map_err(|_| RpcError::internal("workflow unavailable"))?
        .ok_or_else(|| RpcError::invalid_params("unknown workflow"))?;
    let specs: Vec<WorkflowStepSpec> = serde_json::from_str(&def.steps_json)
        .map_err(|_| RpcError::conflict("invalid workflow definition"))?;
    if specs.iter().any(|s| s.flow.is_some())
        && (def.repo_id.is_empty() || raw["expectedVersion"].as_i64() != Some(def.version))
    {
        return Err(RpcError::conflict(
            "review the workflow version before starting",
        ));
    }
    if raw
        .get("expectedVersion")
        .is_some_and(|v| v.as_i64() != Some(def.version))
    {
        return Err(RpcError::conflict(
            "workflow changed; review the new version",
        ));
    }
    let wt_id = raw["worktreeId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    let isolated = specs.first().is_some_and(|s| s.kind == "worktree_create");
    if isolated == wt_id.is_some() || (isolated && raw.get("expectedBranch").is_some()) {
        return Err(RpcError::invalid_params(
            "choose the correct checkout for this workflow",
        ));
    }
    let (repo_id, lease, checkout) = if let Some(id) = wt_id.as_deref() {
        let tree = h
            .git
            .get_worktree(id)
            .map_err(|_| RpcError::invalid_params("unknown worktree"))?;
        if tree.status != "ready" {
            return Err(RpcError::conflict("worktree not ready"));
        }
        let lease = h
            .git
            .try_checkout_activity(&tree.path, "start workflow")
            .map_err(|e| RpcError::conflict(e.to_string()))?;
        let binding = h
            .git
            .delivery_checkout(&tree)
            .map_err(|_| RpcError::conflict("workflow checkout unavailable"))?;
        if raw
            .get("expectedBranch")
            .is_some_and(|branch| branch.as_str() != Some(&binding.1))
        {
            return Err(RpcError::conflict(
                "workflow branch changed; review the selected checkout",
            ));
        }
        (Some(tree.repo_id), Some(lease), Some(binding))
    } else {
        (None, None, None)
    };
    if ctx.server.auth_epoch() != epoch || !ctx.conn.can_control() {
        return Err(RpcError::permission_denied(
            "workflow authorization changed",
        ));
    }
    let launch = ManualLaunch { checkout, receipt };
    let result =
        h.workflows
            .begin_manual(&def, wt_id, repo_id, raw.get("context").cloned(), &launch);
    drop(lease);
    let run = match result {
        Ok(run) => run,
        Err(e) => {
            // A concurrent caller may have committed during validation.
            if let Some(request) = &launch.receipt {
                if let Some(prior) = replay(&h, request)? {
                    return Ok(prior);
                }
            }
            return Err(RpcError::invalid_params(e));
        }
    };
    let engine = h.workflows.clone();
    drive_workflow(h, run.id.clone(), async move {
        engine
            .advance_run(&run.id)
            .await
            .map_err(RpcError::internal)
    })
    .await
}
