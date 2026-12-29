//! Repository Markdown is authoritative. SQLite is a scoped projection and
//! contains legacy entries created before Markdown filenames were persisted.
use rover_git::{load_repo_memories_from_disk, memory::remove_repo_memory_file, write_repo_memory_to_disk};
use rover_protocol::{RepoMemoryEntry, RpcError};
use rover_store::Store;
use rover_git::memory::read_repo_memories as read;
use std::path::Path;
use std::sync::Mutex;

// Only held inside spawn_blocking. Serialize the disk compare/write and
// projection update across devices. External edits also require the revision.
static MEMORY_IO: Mutex<()> = Mutex::new(());

pub fn list(store: &Store, repo_id: &str) -> Result<Vec<RepoMemoryEntry>, String> {
    let _io = MEMORY_IO.lock().map_err(|_| "memory store unavailable")?;
    if repo_id.trim().is_empty() { return Err("repoId required".into()); }
    let repo = store.get_repository(repo_id).map_err(|_| "project unavailable")?;
    read(store, repo_id, Path::new(&repo.path))
}

pub fn save(store: &Store, mut entry: RepoMemoryEntry) -> Result<RepoMemoryEntry, RpcError> {
    let _io = MEMORY_IO.lock().map_err(|_| RpcError::internal("memory store unavailable"))?;
    if entry.id.trim().is_empty() || entry.repo_id.trim().is_empty() || entry.title.trim().is_empty() {
        return Err(RpcError::invalid_params("memory id, repoId and title are required"));
    }
    let repo = store.get_repository(&entry.repo_id).map_err(|_| RpcError::not_found("project unavailable"))?;
    let root = Path::new(&repo.path);
    let entries = read(store, &entry.repo_id, root).map_err(RpcError::conflict)?;
    if let Some(old) = entries.iter().find(|m| m.id == entry.id) {
        if old.metadata_invalid {
            return Err(RpcError::conflict("repair the Markdown header before editing"));
        }
        if old.revision != entry.revision || (!old.file_name.is_empty() && entry.file_name != old.file_name) {
            return Err(RpcError::conflict("memory changed or moved; refresh before editing"));
        }
    } else if !entry.revision.is_empty() {
        return Err(RpcError::conflict("memory removed; refresh before editing"));
    }
    entry.updated_at = chrono::Utc::now().to_rfc3339();
    write_repo_memory_to_disk(root, &entry).map_err(|e| RpcError::conflict(e.to_string()))?;
    let saved = load_repo_memories_from_disk(root, &entry.repo_id)
        .map_err(|e| RpcError::internal(e.to_string()))?.into_iter().find(|m| m.id == entry.id)
        .ok_or_else(|| RpcError::internal("could not read back memory"))?;
    store.upsert_repo_memory(saved.clone()).map_err(|e| RpcError::internal(e.to_string()))?;
    Ok(saved)
}

pub fn delete(store: &Store, repo_id: &str, id: &str, expected: &str) -> Result<bool, RpcError> {
    let _io = MEMORY_IO.lock().map_err(|_| RpcError::internal("memory store unavailable"))?;
    if repo_id.is_empty() || id.is_empty() {
        return Err(RpcError::invalid_params("repoId and id are required"));
    }
    let repo = store.get_repository(repo_id).map_err(|_| RpcError::not_found("project unavailable"))?;
    let root = Path::new(&repo.path);
    let entries = read(store, repo_id, root).map_err(RpcError::conflict)?;
    let Some(entry) = entries.iter().find(|m| m.id == id) else { return Ok(false); };
    if entry.metadata_invalid {
        return Err(RpcError::conflict("repair the Markdown header before deleting"));
    }
    if entry.revision != expected {
        return Err(RpcError::conflict("memory changed on disk; refresh before deleting"));
    }
    if !entry.revision.is_empty() {
        remove_repo_memory_file(root, entry).map_err(|e| RpcError::conflict(e.to_string()))?;
    }
    store.delete_repo_memory(repo_id, id).map_err(|e| RpcError::internal(e.to_string()))?;
    Ok(true)
}
