//! Withdrawal and prompt admission compete on the same caller-scoped key.
//! A read followed by a best-effort delete would let a delayed prompt win.
use rover_net::RpcContext;
use rover_protocol::{RpcError, ERR_CODE_CONFLICT};
use rover_store::{canonical_json_digest, ScopedReceiptAdmission};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Withdrawal {
    request_id: String,
    thread_id: String,
    expected_worktree_id: String,
    expected_node_id: String,
    expected_receipt_scope: String,
}

pub(super) async fn withdraw(ctx: RpcContext, raw: Value) -> Result<Value, RpcError> {
    let cmd: Withdrawal =
        serde_json::from_value(raw).map_err(|_| RpcError::invalid_params("invalid withdrawal"))?;
    let id = &cmd.request_id;
    if !id
        .strip_prefix("send_")
        .or_else(|| id.strip_prefix("oq_"))
        .is_some_and(|tail| tail.len() == 32 && tail.bytes().all(|c| c.is_ascii_hexdigit()))
        || cmd.thread_id.is_empty()
        || cmd.expected_worktree_id.is_empty()
        || ctx.receipt_scope() != cmd.expected_receipt_scope
        || ctx.server.node_info().id != cmd.expected_node_id
    {
        return Err(RpcError::invalid_params(
            "invalid submission or pairing changed",
        ));
    }
    let db = &ctx.server.store;
    let th = db
        .get_thread(&cmd.thread_id)
        .map_err(|_| RpcError::invalid_params("session unavailable"))?;
    if th.worktree_id != cmd.expected_worktree_id {
        return Err(RpcError::invalid_params("workspace changed"));
    }
    let target = json!({
        "nodeId":cmd.expected_node_id,
        "repoId":th.repo_id,
        "worktreeId":th.worktree_id,
        "threadId":th.id
    });
    let mut reply = json!({
        "nodeId":cmd.expected_node_id,
        "worktreeId":th.worktree_id,
        "threadId":th.id,
        "commandId":id,
        "status":"withdrawn"
    });
    // A distinct operation ensures delayed thread.prompt calls cannot replay
    // a withdrawal as an accepted turn, including after process restart.
    let admission = db
        .record_scoped_command_receipt(
            &ctx.command_subject(),
            id,
            "thread.withdrawPrompt",
            "completed",
            &target,
            &canonical_json_digest(&target),
            ctx.server.auth_epoch(),
            "",
            None,
            &reply,
        )
        .map_err(|_| RpcError::internal("cannot confirm withdrawal"))?;
    match admission {
        ScopedReceiptAdmission::Fresh | ScopedReceiptAdmission::Replay(_) => Ok(reply),
        ScopedReceiptAdmission::Conflict(rec)
            if rec.command_type == "thread.prompt"
                && rec.target == target
                && rec.result["accepted"] == true
                && rec.result["commandId"] == *id
                && rec.result["threadId"] == th.id
                && rec
                    .turn
                    .is_some_and(|turn| turn > 0 && rec.result["turn"] == turn) =>
        {
            reply["status"] = json!("accepted");
            reply["turn"] = rec.result["turn"].clone();
            Ok(reply)
        }
        _ => Err(RpcError::with_data(
            ERR_CODE_CONFLICT,
            "submission is not an ordinary prompt for this session",
            json!({"version":1,"code":"command_conflict","commandId":id}),
        )),
    }
}
