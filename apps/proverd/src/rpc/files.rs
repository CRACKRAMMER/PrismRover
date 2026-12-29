//! Saving in place must name the version the editor actually opened.
//! Missing content must never become an implicit request to truncate.
use super::{Arc, GitManager, RpcError, Value};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Save {
    worktree_id: String,
    path: String,
    content: String,
    encoding: Option<String>,
    expected_revision: Option<String>,
}

pub(super) async fn save(
    git: Arc<GitManager>,
    raw: Value,
    create: bool,
) -> Result<Value, RpcError> {
    let p: Save = serde_json::from_value(raw)
        .map_err(|_| RpcError::invalid_params("worktreeId, path and content must be strings"))?;
    if p.worktree_id.is_empty()
        || p.path.trim().is_empty()
        || !matches!(p.encoding.as_deref(), None | Some("utf-8" | "base64"))
    {
        return Err(RpcError::invalid_params("invalid file path or encoding"));
    }
    if create && p.expected_revision.is_some()
        || !create
            && !p
                .expected_revision
                .as_deref()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
    {
        return Err(RpcError::invalid_params(
            "read the current file revision before saving in place",
        ));
    }
    let res = tokio::task::spawn_blocking(move || {
        let enc = p.encoding.as_deref().unwrap_or("utf-8");
        if create {
            git.write_file(&p.worktree_id, &p.path, &p.content, enc, true)
        } else {
            git.write_checked(
                &p.worktree_id,
                &p.path,
                &p.content,
                enc,
                p.expected_revision.as_deref(),
            )
        }
    })
    .await
    .map_err(|_| RpcError::internal("file worker unavailable"))?
    .map_err(|e| match e {
        rover_git::GitError::Conflict(_) => RpcError::conflict(e.to_string()),
        rover_git::GitError::InvalidParams(_) => RpcError::invalid_params(e.to_string()),
        _ => RpcError::internal(e.to_string()),
    })?;
    serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
}
