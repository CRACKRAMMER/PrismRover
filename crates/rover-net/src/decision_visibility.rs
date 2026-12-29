//! Disclosure of approval details is narrower than visibility of a thread.
//! Project at delivery, without mutating the shared envelope or the host log.
//! Replay is historical. A controller must reload a current pending request.
use crate::{eventbus::BusEnvelope, ClientConn};
use rover_protocol::{
    Notification, PermissionRequest, EVENT_NEEDS_YOU_UPDATED, EVENT_PERMISSION_REQUESTED,
    EVENT_PERMISSION_RESOLVED, EVENT_THREAD_EVENT, METHOD_NEEDS_YOU_LIST, METHOD_PERMISSION_LIST,
    METHOD_PERMISSION_RESOLVE, METHOD_SYNC_HELLO, METHOD_SYNC_REPLAY, METHOD_THREAD_EVENTS,
    METHOD_THREAD_GET,
};
use serde_json::{json, Value};

fn project_permission(row: &mut Value, control: bool) {
    let Ok(mut p) = serde_json::from_value::<PermissionRequest>(row.take()) else {
        // Legacy or malformed records must not disclose unknown fields.
        *row = json!({"redacted":true,"single":true});
        return;
    };
    let host_only = !matches!(
        p.action_kind.as_str(),
        "shell"
            | "shell_command"
            | "file_write"
            | "file_delete"
            | "mcp_tool"
            | "git_push"
            | "browser_use"
            | "computer_use"
            | "verification"
            | "other"
    );
    if control && p.status == "pending" && !host_only {
        p.single = true;
        *row = json!(p);
        return;
    }
    *row = rover_store::approval_result(&p);
    row["single"] = json!(true);
    row["redacted"] = json!(true);
    if host_only {
        row["hostOnly"] = json!(true);
    }
}

fn each(value: &mut Value, key: &str, f: impl FnMut(&mut Value)) {
    if let Some(rows) = value.get_mut(key).and_then(Value::as_array_mut) {
        rows.iter_mut().for_each(f);
    }
}

fn inbox(value: &mut Value) {
    each(value, "items", |row| {
        if row["kind"] == "permission" {
            if let Some(fields) = row.as_object_mut() {
                fields.retain(|k, _| {
                    matches!(
                        k.as_str(),
                        "id" | "kind"
                            | "threadId"
                            | "worktreeId"
                            | "repoId"
                            | "severity"
                            | "createdAt"
                    )
                });
            }
            row["title"] = json!("Approval required");
            row["detail"] = json!("");
        }
    });
}

fn permission_event(event: &Value) -> bool {
    matches!(
        event["kind"].as_str(),
        Some("permission_requested" | "permission_resolved")
    )
}

fn history(event: &mut Value) {
    if permission_event(event) {
        let mut p = event
            .pointer_mut("/payload/permission")
            .map(Value::take)
            .unwrap_or_default();
        project_permission(&mut p, false);
        let mut payload = json!({"permission":p});
        if let Some(actor @ ("host" | "device")) = event["payload"]["handledBy"].as_str() {
            payload["handledBy"] = json!(actor);
        }
        event["payload"] = payload;
    }
}

fn project_push(method: &str, value: &mut Value, control: bool) {
    match method {
        EVENT_PERMISSION_REQUESTED | EVENT_PERMISSION_RESOLVED => {
            if let Some(p) = value.get_mut("permission") {
                project_permission(p, control && method == EVENT_PERMISSION_REQUESTED);
                if let Some(obj) = value.as_object_mut() {
                    obj.retain(|k, value| {
                        matches!(k.as_str(), "permission" | "commit")
                            || (k == "replayed" && value.is_boolean())
                            || (k == "handledBy"
                                && matches!(value.as_str(), Some("host" | "device")))
                    });
                }
            } else {
                *value = json!({});
            }
        }
        EVENT_NEEDS_YOU_UPDATED => inbox(value),
        EVENT_THREAD_EVENT => {
            if let Some(event) = value.get_mut("event") {
                history(event);
            }
        }
        _ => {}
    }
}

fn replay(ev: &mut Value) {
    let method = match ev["method"].as_str() {
        Some(EVENT_PERMISSION_REQUESTED) => EVENT_PERMISSION_REQUESTED,
        Some(EVENT_PERMISSION_RESOLVED) => EVENT_PERMISSION_RESOLVED,
        Some(EVENT_NEEDS_YOU_UPDATED) => EVENT_NEEDS_YOU_UPDATED,
        Some(EVENT_THREAD_EVENT) if permission_event(&ev["payload"]["event"]) => EVENT_THREAD_EVENT,
        _ => return,
    };
    if let Some(payload) = ev.get_mut("payload") {
        project_push(method, payload, false);
    }
}

pub(crate) fn project_response(conn: &ClientConn, method: &str, value: &mut Value) {
    if conn.local {
        return;
    }
    match method {
        METHOD_PERMISSION_LIST | METHOD_THREAD_GET => {
            let field = if method == METHOD_THREAD_GET {
                "pendingPermissions"
            } else {
                "permissions"
            };
            if value[field].as_array().is_some_and(|rows| !rows.is_empty()) {
                let control = conn.can_control();
                each(value, field, |p| project_permission(p, control));
            }
            if method == METHOD_THREAD_GET {
                each(value, "events", history);
            }
        }
        METHOD_PERMISSION_RESOLVE => project_push(EVENT_PERMISSION_RESOLVED, value, false),
        METHOD_THREAD_EVENTS => each(value, "events", history),
        METHOD_NEEDS_YOU_LIST => inbox(value),
        METHOD_SYNC_HELLO => each(value, "missedEvents", replay),
        METHOD_SYNC_REPLAY => each(value, "events", replay),
        _ => {}
    }
}

pub(crate) fn frame_for(env: &BusEnvelope, local: bool, access: &str) -> Option<String> {
    if local {
        return Some(env.frame.clone());
    }
    match env.method.as_str() {
        EVENT_PERMISSION_REQUESTED | EVENT_PERMISSION_RESOLVED | EVENT_NEEDS_YOU_UPDATED => {}
        EVENT_THREAD_EVENT if permission_event(&env.payload["event"]) => {}
        _ => return Some(env.frame.clone()),
    }
    let mut notification: Notification = serde_json::from_str(&env.frame).ok()?;
    project_push(&env.method, &mut notification.params, access == "control");
    serde_json::to_string(&notification).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(action: &str) -> Value {
        json!({
            "id":"p","worktreeId":"wt","nodeId":"node","threadId":"t",
            "title":"hidden","command":"hidden","description":"hidden","filePath":"hidden",
            "actionKind":action,"status":"pending","createdAt":"date","source":"native",
            "unknown":"hidden"
        })
    }

    #[test]
    fn pending_control_is_narrower_than_owner_and_history_never_issues_grants() {
        for kind in ["host_automation", "plugin_read", "plugin_tool", "unknown"] {
            let mut value = request(kind);
            project_permission(&mut value, true);
            assert_eq!(value["hostOnly"], true);
            assert_eq!(value["redacted"], true);
            assert!(!value.to_string().contains("hidden"));
        }
        let mut event = json!({
            "method":EVENT_THREAD_EVENT,
            "payload":{"event":{"kind":"permission_requested","payload":{
               "permission":request("shell"),"extra":"hidden"
            }}}
        });
        replay(&mut event);
        assert!(!event.to_string().contains("hidden"));
        assert_eq!(
            event["payload"]["event"]["payload"]["permission"]["id"],
            "p"
        );
        let mut invalid = json!({"description":"hidden"});
        project_permission(&mut invalid, true);
        assert!(!invalid.to_string().contains("hidden"));
    }

    #[test]
    fn projection_preserves_push_identity_and_never_changes_shared_frames() {
        let payload = json!({"permission":request("file_write")});
        let frame = json!({"jsonrpc":"2.0","eventId":17,"timestamp":"date",
            "method":EVENT_PERMISSION_REQUESTED,"params":payload})
        .to_string();
        let envelope = BusEnvelope {
            method: EVENT_PERMISSION_REQUESTED.into(),
            stream: "thread:t".into(),
            event_id: 17,
            payload,
            frame: frame.clone(),
        };
        for access in ["view", "control", "view"] {
            let frame = frame_for(&envelope, false, access).unwrap();
            let notification: Notification = serde_json::from_str(&frame).unwrap();
            assert_eq!(notification.event_id, 17);
            assert_eq!(notification.timestamp, "date");
            assert_eq!(notification.params["permission"]["single"], true);
            assert_eq!(frame.contains("hidden"), access == "control");
        }
        assert_eq!(frame_for(&envelope, true, "control"), Some(frame));
    }
}
