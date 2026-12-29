//! SQLite is authoritative. Cross-project memories may only be changed
//! explicitly. A stale editor/tool cannot create a replacement after deletion.
use rand::RngCore;
use rover_agent::AgentManager;
use rover_crypto::atomic;
use rover_protocol::{GlobalMemoryEntry, RpcError};
use rover_store::{Store, StoreError};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};

// Serialize the projection and database write, never across awaits.
// SQL also checks the revision atomically, independent of this lock.
static WRITE: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    title: String,
    content: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    pinned: bool,
    id: Option<String>,
    expected_updated_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Delete {
    id: String,
    expected_updated_at: String,
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn new_id() -> String {
    let mut bytes = [0_u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("gmem_{}", hex::encode(bytes))
}

pub(super) fn mirror(dir: &Path, m: &GlobalMemoryEntry) -> std::io::Result<()> {
    if !valid_id(&m.id) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    atomic::prepare_private_dir(dir)?;
    let md = format!(
        "# {}\n\n- id: {}\n- category: {}\n- pinned: {}\n- source: {}\n- updatedAt: {}\n\n{}\n",
        m.title, m.id, m.category, m.pinned, m.source, m.updated_at, m.content
    );
    atomic::replace_private(&dir.join(format!("{}.md", m.id)), md.as_bytes())
}

pub(super) fn remove_mirror(dir: &Path, id: &str) -> std::io::Result<()> {
    if !valid_id(id) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    atomic::check_private_dir(dir)?;
    match std::fs::remove_file(dir.join(format!("{id}.md"))) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn err(e: StoreError) -> RpcError {
    match e {
        StoreError::Invalid(message) => RpcError::invalid_params(message),
        _ => RpcError::internal("global memory store unavailable"),
    }
}

pub async fn save(
    agent: Arc<AgentManager>,
    store: Arc<Store>,
    input: Value,
    source: &'static str,
) -> Result<Value, RpcError> {
    let req: Entry = serde_json::from_value(input)
        .map_err(|_| RpcError::invalid_params("invalid global memory"))?;
    if req.id.is_some() != req.expected_updated_at.is_some()
        || req.id.as_ref().is_some_and(|id| !valid_id(id))
    {
        return Err(RpcError::invalid_params(
            "id and expectedUpdatedAt must refer to an existing memory",
        ));
    }
    tokio::task::spawn_blocking(move || {
        let _write = WRITE
            .lock()
            .map_err(|_| RpcError::internal("memory unavailable"))?;
        let saved = store
            .save_global_memory(
                GlobalMemoryEntry {
                    id: req.id.unwrap_or_else(new_id),
                    title: req.title.trim().to_owned(),
                    content: req.content.trim().to_owned(),
                    category: req.category.trim().to_owned(),
                    pinned: req.pinned,
                    source: source.into(),
                    ..Default::default()
                },
                req.expected_updated_at.as_deref(),
            )
            .map_err(err)?;
        let mirrored = mirror(&agent.rover_memory_dir(), &saved).is_ok();
        Ok(json!({"memory":saved,"mirrored":mirrored}))
    })
    .await
    .map_err(|_| RpcError::internal("memory worker unavailable"))?
}

pub async fn delete(
    agent: Arc<AgentManager>,
    store: Arc<Store>,
    input: Value,
) -> Result<Value, RpcError> {
    let req: Delete = serde_json::from_value(input)
        .map_err(|_| RpcError::invalid_params("memory revision required"))?;
    if !valid_id(&req.id) {
        return Err(RpcError::invalid_params("invalid memory id"));
    }
    tokio::task::spawn_blocking(move || {
        let _write = WRITE
            .lock()
            .map_err(|_| RpcError::internal("memory unavailable"))?;
        store
            .delete_global_memory(&req.id, &req.expected_updated_at)
            .map_err(err)?;
        let mirrored = remove_mirror(&agent.rover_memory_dir(), &req.id).is_ok();
        Ok(json!({"deleted":true,"mirrored":mirrored}))
    })
    .await
    .map_err(|_| RpcError::internal("memory worker unavailable"))?
}

#[cfg(unix)]
#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn projections_do_not_follow_links_or_fold_distinct_ids() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link");
        symlink(dir.path(), &link).unwrap();
        let entry = GlobalMemoryEntry {
            id: "a".into(),
            content: "new".into(),
            ..Default::default()
        };
        let file = dir.path().join("a.md");
        std::fs::write(&file, "original").unwrap();
        assert!(mirror(&link, &entry).is_err());
        assert!(remove_mirror(&link, "a").is_err());
        assert!(remove_mirror(dir.path(), "a/").is_err());
        assert!(mirror(
            dir.path(),
            &GlobalMemoryEntry {
                id: "./a".into(),
                ..entry
            }
        )
        .is_err());
        assert_eq!(std::fs::read_to_string(file).unwrap(), "original");
    }
}
