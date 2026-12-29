//! Validate user-submitted messages before they can allocate a thread, enqueue,
//! start a turn or interrupt another one. Internal triggers set their own origin.
use super::{RpcError, Value};

/// Omission is supported for older clients. A malformed key must never opt a
/// retry out of the durable receipt ledger, or alias a different command.
pub(crate) fn key<'a>(raw: &'a Value, field: &str) -> Result<Option<&'a str>, RpcError> {
    let Some(value) = raw.get(field) else {
        return Ok(None);
    };
    let id = value
        .as_str()
        .filter(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id.trim() == *id
                && !id.chars().any(char::is_control)
        })
        .ok_or_else(|| RpcError::invalid_params(format!("invalid {field}")))?;
    Ok(Some(id))
}

pub(super) fn thread_key(raw: &Value) -> Result<Option<&str>, RpcError> {
    let command = key(raw, "commandId")?;
    let request = key(raw, "requestId")?;
    if command.is_some() && request.is_some() && command != request {
        return Err(RpcError::invalid_params("conflicting command identifiers"));
    }
    Ok(command.or(request))
}

pub(super) fn check_prompt(prompt: &Value) -> Result<(), RpcError> {
    // Unknown intent must not fall through to the default (execute) mode.
    if !prompt.is_object()
        || prompt
            .get("mode")
            .is_some_and(|v| !matches!(v.as_str(), Some("execute" | "plan")))
        || prompt.get("grillMe").is_some_and(|v| !v.is_boolean())
        || prompt.get("threadId").is_some_and(|v| !v.is_string())
    {
        return Err(RpcError::invalid_params("invalid prompt or execution mode"));
    }
    if prompt.get("triggerProvenance").is_some_and(|v| v != "") {
        return Err(RpcError::invalid_params(
            "only the host can supply a trigger origin",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn absent_is_distinct_from_corrupt_or_conflicting_receipt_keys() {
        assert_eq!(thread_key(&json!({})).unwrap(), None);
        for raw in [
            json!({"requestId":"send-81"}),
            json!({"commandId":"send-81"}),
            json!({"commandId":"send-81","requestId":"send-81"}),
        ] {
            assert_eq!(thread_key(&raw).unwrap(), Some("send-81"));
        }
        for value in [
            json!(null),
            json!(true),
            json!(7),
            json!([]),
            json!({}),
            json!(""),
            json!(" "),
            json!("send-81 "),
            json!("send\n81"),
            json!("x".repeat(129)),
            json!("send-82"),
        ] {
            assert!(thread_key(&json!({"commandId":value, "requestId":"send-81"})).is_err());
            assert!(thread_key(&json!({"commandId":"send-81","requestId":value})).is_err());
        }
    }

    #[test]
    fn unrecognized_intent_never_becomes_execute_or_claims_a_trigger() {
        for raw in [
            json!({}),
            json!({"mode":"plan","grillMe":true}),
            json!({"mode":"execute"}),
        ] {
            check_prompt(&raw).unwrap();
        }
        for raw in [
            json!(null),
            json!([]),
            json!({"mode":null}),
            json!({"mode":true}),
            json!({"mode":"plan-only"}),
            json!({"grillMe":"true"}),
            json!({"threadId":34}),
            json!({"triggerProvenance":"Scheduled run"}),
        ] {
            assert!(check_prompt(&raw).is_err());
        }
    }
}
