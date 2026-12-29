//! A legacy snapshot is a redundant projection of explicit inline references.
//! Never accept additional values or a different recipient in this projection.
//! The execution path still revalidates each attachment, its role and revision.
use super::{AgentManager, RpcError, Value};
use rover_protocol::ContextAttachment;
use std::collections::BTreeMap;

fn invalid() -> RpcError {
    RpcError::invalid_params("extension context does not match the selected references")
}

pub(super) fn check(agent: &AgentManager, thread: &str, prompt: &Value) -> Result<(), RpcError> {
    let Some(snapshot) = prompt.get("context").filter(|v| !v.is_null()) else {
        return Ok(());
    };
    let th = agent.store.get_thread(thread).map_err(|_| invalid())?;
    let attachments: Vec<ContextAttachment> =
        serde_json::from_value(prompt.get("attachments").cloned().ok_or_else(invalid)?)
            .map_err(|_| invalid())?;
    if !matches_snapshot(snapshot, &th.id, &th.worktree_id, &attachments) {
        return Err(invalid());
    }
    Ok(())
}

fn matches_snapshot(
    snapshot: &Value,
    thread: &str,
    workspace: &str,
    attachments: &[ContextAttachment],
) -> bool {
    let Some(payload) = snapshot.as_object() else {
        return false;
    };
    let Some(values) = snapshot.get("values").and_then(Value::as_object) else {
        return false;
    };
    if payload
        .keys()
        .any(|k| !matches!(k.as_str(), "workspaceId" | "threadId" | "values"))
        || values.is_empty()
        || workspace.is_empty()
        || snapshot["workspaceId"] != workspace
        || snapshot.get("threadId").is_some_and(|id| id != thread)
        || serde_json::to_vec(snapshot).map_or(true, |bytes| bytes.len() > 16_384)
    {
        return false;
    }
    let mut explicit = BTreeMap::<&str, Vec<&Value>>::new();
    for attachment in attachments {
        let Some(item) = &attachment.extension else {
            if attachment.kind == "extension" {
                return false;
            }
            continue;
        };
        if attachment.kind != "extension"
            || item.workspace_id != workspace
            || !item.value.is_object()
        {
            return false;
        }
        explicit.entry(&item.key).or_default().push(&item.value);
    }
    values.len() == explicit.len()
        && explicit.iter().all(|(key, selection)| {
            let Some(actual) = values.get(*key) else {
                return false;
            };
            if selection.len() == 1 && actual == selection[0] {
                return true;
            }
            let Some(wrapper) = actual.as_object().filter(|m| m.len() == 1) else {
                return false;
            };
            ["references", "items", "selected"].iter().any(|field| {
                wrapper
                    .get(*field)
                    .and_then(Value::as_array)
                    .is_some_and(|items| items.iter().eq(selection.iter().copied()))
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::InlineReference;
    use serde_json::json;

    #[test]
    fn extension_snapshot_matches_only_the_ordered_explicit_references() {
        let reference = |id| ContextAttachment {
            kind: "extension".into(),
            extension: Some(InlineReference {
                workspace_id: "w".into(),
                key: "bi.selection".into(),
                value: json!({"id":id}),
            }),
            ..Default::default()
        };
        let selected = [reference(2), reference(1)];
        let snapshot = |value: Value| {
            json!({
                "workspaceId":"w","threadId":"t","values":{"bi.selection":value}
            })
        };
        let allowed = snapshot(json!({"references":[{"id":2},{"id":1}]}));
        assert!(matches_snapshot(&allowed, "t", "w", &selected));
        assert!(matches_snapshot(
            &snapshot(json!({"id":2})),
            "t",
            "w",
            &selected[..1]
        ));
        assert!(!matches_snapshot(&allowed, "other", "w", &selected));
        assert!(!matches_snapshot(&allowed, "t", "other", &selected));
        assert!(!matches_snapshot(&allowed, "t", "w", &[]));
        for forged in [
            json!({"references":[{"id":1},{"id":2}]}),
            json!({"references":[{"id":2},{"id":1}], "extra":"hidden"}),
            json!({"references":[{"id":2},{"id":1,"extra":"hidden"}]}),
            json!({"references":[{"id":2},{"id":1},{"id":3}]}),
        ] {
            assert!(!matches_snapshot(&snapshot(forged), "t", "w", &selected));
        }
    }
}
