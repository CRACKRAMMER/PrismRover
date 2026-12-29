//! A memory can change outside the workbench, even without changing its
//! date or length. Bind each FTS entry to the exact live version and
//! scope. Never hand a stale excerpt to the UI, including before reindex.
use super::{parse_ts_ms, VaultDocInput, VaultIndexer, VaultSearchHit};
use rover_git::memory::read_repo_memories;
use rover_protocol::Repository;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, path::Path, time::Instant};

#[derive(Default)]
pub(super) struct Pass {
    pub(super) indexed: usize,
    pub(super) skipped: usize,
    pub(super) complete: bool,
}

fn memory_doc(
    source: &str,
    id: String,
    title: String,
    body: String,
    updated_at: String,
    revision: &str,
) -> VaultDocInput {
    let mut digest = Sha256::new();
    for field in [&id[..], &title, &body, revision] {
        digest.update((field.len() as u64).to_be_bytes());
        digest.update(field.as_bytes());
    }
    let doc_id = format!("{source}:{:x}", digest.finalize());
    VaultDocInput {
        doc_id,
        source_kind: "memory".into(),
        ref_id: id,
        thread_id: String::new(),
        title,
        size_bytes: body.len() as i64,
        body,
        file_path: String::new(),
        mtime_ms: parse_ts_ms(&updated_at),
        updated_at,
    }
}

impl VaultIndexer {
    fn global_docs(&self) -> Result<Vec<VaultDocInput>, String> {
        Ok(self
            .store
            .list_global_memories()
            .map_err(|e| e.to_string())?
            .into_iter()
            .map(|m| {
                memory_doc(
                    "global",
                    m.id,
                    m.title,
                    m.content,
                    m.updated_at.clone(),
                    &m.updated_at,
                )
            })
            .collect())
    }

    fn project_docs(&self, repo: &Repository) -> Result<Vec<VaultDocInput>, String> {
        let source = format!("project:{}", hex::encode(repo.id.as_bytes()));
        let notes = read_repo_memories(&self.store, &repo.id, Path::new(&repo.path))?;
        Ok(notes
            .into_iter()
            .filter(|m| m.enabled && !m.metadata_invalid)
            .map(|m| {
                memory_doc(
                    &source,
                    m.id,
                    format!("[{}] {}", repo.name, m.title),
                    m.content,
                    m.updated_at,
                    &m.revision,
                )
            })
            .collect())
    }

    pub(super) fn filter_stale_memories(
        &self,
        hits: &mut Vec<VaultSearchHit>,
    ) -> Result<(), String> {
        if !hits.iter().any(|h| h.source_kind == "memory") {
            return Ok(());
        }
        let mut projects = HashSet::new();
        let mut globals = false;
        for hit in hits.iter().filter(|h| h.source_kind == "memory") {
            if let Some((source, _)) = hit.doc_id.rsplit_once(':') {
                if source == "global" {
                    globals = true;
                }
                if let Some(id) = source.strip_prefix("project:") {
                    projects.insert(id);
                }
            }
        }
        let mut active = HashSet::new();
        if globals {
            active.extend(self.global_docs()?.into_iter().map(|d| d.doc_id));
        }
        if !projects.is_empty() {
            for repo in self.store.list_repositories().map_err(|e| e.to_string())? {
                if projects.contains(hex::encode(&repo.id).as_str()) {
                    // An off-line project cannot authorize use of a cached copy.
                    if let Ok(docs) = self.project_docs(&repo) {
                        active.extend(docs.into_iter().map(|d| d.doc_id));
                    }
                }
            }
        }
        hits.retain(|hit| hit.source_kind != "memory" || active.contains(&hit.doc_id));
        Ok(())
    }

    pub(super) fn index_memories(&self, until: Instant, force: bool) -> Result<Pass, String> {
        let mut pass = Pass::default();
        let mut stale: HashSet<_> = self
            .store
            .vault_doc_ids("memory")
            .map_err(|e| e.to_string())?
            .into_iter()
            .collect();
        let globals = self.global_docs()?;
        let repos = self.store.list_repositories().map_err(|e| e.to_string())?;
        let batches =
            std::iter::once(Ok(globals)).chain(repos.iter().map(|repo| self.project_docs(repo)));
        for docs in batches {
            if Instant::now() >= until {
                return Ok(pass);
            }
            // Unavailable roots have no usable search results. Revisit them
            // after reconnection, without ever touching their source files.
            let Ok(docs) = docs else {
                pass.skipped += 1;
                continue;
            };
            for doc in docs {
                if Instant::now() >= until {
                    return Ok(pass);
                }
                if stale.remove(&doc.doc_id) && !force {
                    pass.skipped += 1;
                    continue;
                }
                self.store
                    .upsert_vault_doc(&doc)
                    .map_err(|e| e.to_string())?;
                pass.indexed += 1;
            }
        }
        for id in stale {
            if Instant::now() >= until {
                return Ok(pass);
            }
            self.store
                .delete_vault_doc(&id)
                .map_err(|e| e.to_string())?;
        }
        pass.complete = true;
        Ok(pass)
    }
}
