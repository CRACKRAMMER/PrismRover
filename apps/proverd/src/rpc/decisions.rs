//! A decision may be acknowledged after a reconnect. Never resubmit the
//! operation or return the user's answer as part of the receipt.
use rover_net::RpcContext;
use rover_protocol::RpcError;
use rover_store::{canonical_json_digest, DecisionCaller, DecisionIntent, ScopedReceiptAdmission};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    thread_id: String,
    worktree_id: String,
    turn: i32,
    created_at: String,
    receipt_scope: String,
}

fn take_intent(ctx: &RpcContext, raw: &mut Value) -> Result<Option<DecisionIntent>, RpcError> {
    let invalid = || RpcError::invalid_params("invalid decision binding");
    if raw.get("decisionId").is_none() && raw.get("expected").is_none() {
        // Older clients still use a single-use request ID. They cannot
        // retrieve an earlier result by guessing an identifier.
        return Ok(None);
    }
    let digest = canonical_json_digest(raw);
    let fields = raw.as_object_mut().ok_or_else(invalid)?;
    let Some(Value::String(id)) = fields.remove("decisionId") else {
        return Err(invalid());
    };
    let expected: Target = serde_json::from_value(fields.remove("expected").ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    if !id
        .strip_prefix("choice_")
        .is_some_and(|suffix| suffix.len() == 32 && suffix.bytes().all(|b| b.is_ascii_hexdigit()))
        || expected.thread_id.is_empty()
        || expected.worktree_id.is_empty()
        || expected.turn < 0
        || expected.created_at.is_empty()
        || expected.receipt_scope != ctx.receipt_scope()
    {
        return Err(invalid());
    }
    Ok(Some(DecisionIntent {
        id,
        digest,
        thread_id: expected.thread_id,
        worktree_id: expected.worktree_id,
        turn: expected.turn,
        created_at: expected.created_at,
    }))
}

fn apply(
    ctx: &RpcContext,
    method: &str,
    mut raw: Value,
    decide: impl FnOnce(Value, &DecisionCaller) -> Result<Value, RpcError>,
) -> Result<Value, RpcError> {
    let db = &ctx.server.store;
    let subject = ctx.command_subject();
    let access_revision = db
        .queue_access_revision(&subject)
        .map_err(|_| RpcError::permission_denied("decision authority unavailable"))?;
    let caller = DecisionCaller {
        subject,
        access_revision,
        intent: take_intent(ctx, &mut raw)?,
    };
    let read = || -> Result<Option<Value>, RpcError> {
        let Some(input) = &caller.intent else {
            return Ok(None);
        };
        match db
            .check_scoped_command_receipt(&caller.subject, &input.id, method, &input.digest)
            .map_err(|_| RpcError::internal("decision receipt unavailable"))?
        {
            ScopedReceiptAdmission::Fresh => Ok(None),
            ScopedReceiptAdmission::Replay(record)
                if record.auth_epoch == access_revision && record.status == "completed" =>
            {
                let mut result = record.result;
                result["replayed"] = json!(true);
                Ok(Some(result))
            }
            _ => Err(RpcError::conflict(
                "decision conflict: changed request or authority",
            )),
        }
    };
    if let Some(replay) = read()? {
        return Ok(replay);
    }
    match decide(raw, &caller) {
        Ok(result) => Ok(result),
        // Another simultaneous submission may have committed after the
        // first read. Reconcile only this caller's exact successful command.
        Err(error) => read()?.ok_or(error),
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PermissionReply {
    permission_id: String,
    decision: String,
    #[serde(default)]
    reason: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QuestionReply {
    question_id: String,
    answers: HashMap<String, Vec<String>>,
    #[serde(default)]
    cancelled: bool,
}

fn decision_error(error: rover_agent::AgentError) -> RpcError {
    match error {
        rover_agent::AgentError::NotFound(_) => RpcError::not_found("decision no longer pending"),
        rover_agent::AgentError::InvalidParams(reason) => RpcError::invalid_params(reason),
        rover_agent::AgentError::Store(rover_store::StoreError::Invalid(reason))
            if reason.starts_with("decision ") || reason.starts_with("permission_changed:") =>
        {
            RpcError::conflict("decision conflict: refresh pending requests")
        }
        _ => RpcError::internal("Decision could not be saved. Check pending items and retry."),
    }
}

pub(super) fn approve(
    ctx: &RpcContext,
    agent: &rover_agent::AgentManager,
    raw: Value,
) -> Result<Value, RpcError> {
    apply(
        ctx,
        rover_protocol::METHOD_PERMISSION_RESOLVE,
        raw,
        |raw, caller| {
            let request: PermissionReply = serde_json::from_value(raw)
                .map_err(|_| RpcError::invalid_params("invalid approval response"))?;
            if request.permission_id.trim().is_empty() || request.reason.len() > 8192 {
                return Err(RpcError::invalid_params("invalid approval response"));
            }
            if !ctx.conn.local && request.decision == "allow_always" {
                return Err(RpcError::permission_denied(
                    "only one-time approvals are allowed off the host",
                ));
            }
            if !ctx.conn.local && agent.host_only_permission(&request.permission_id) {
                return Err(RpcError::permission_denied(
                    "review this request on the host",
                ));
            }
            let (perm, commit) = agent
                .resolve_permission_with_commit(
                    &request.permission_id,
                    &request.decision,
                    &request.reason,
                    Some(caller),
                )
                .map_err(decision_error)?;
            if caller.intent.is_some() {
                Ok(json!({ "permission": rover_store::approval_result(&perm), "commit":commit }))
            } else {
                Ok(json!({ "permission": perm, "commit":commit }))
            }
        },
    )
}

pub(super) fn answer(
    ctx: &RpcContext,
    agent: &rover_agent::AgentManager,
    raw: Value,
) -> Result<Value, RpcError> {
    apply(
        ctx,
        rover_protocol::METHOD_QUESTION_ANSWER,
        raw,
        |raw, caller| {
            let request: QuestionReply = serde_json::from_value(raw)
                .map_err(|_| RpcError::invalid_params("invalid question response"))?;
            if request.question_id.trim().is_empty() {
                return Err(RpcError::invalid_params("invalid question response"));
            }
            let (q, commit) = agent
                .resolve_question_with_commit(
                    &request.question_id,
                    request.answers,
                    request.cancelled,
                    &caller.subject,
                    Some(caller),
                )
                .map_err(decision_error)?;
            if caller.intent.is_some() {
                Ok(json!({ "question": rover_store::question_result(&q), "commit":commit }))
            } else {
                Ok(json!({ "question": q, "commit":commit }))
            }
        },
    )
}
