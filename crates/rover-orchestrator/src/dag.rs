//! Unified Session DAG combining Checkpoints, Fork edges, and Parent->Sub-Worker trees.

use rover_protocol::{Checkpoint, DagEdge, Thread};
use rover_store::Store;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DagNode {
    pub thread: Thread,
    pub checkpoints: Vec<Checkpoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDag {
    pub root_thread_id: String,
    pub nodes: Vec<DagNode>,
    pub edges: Vec<DagEdge>,
}

pub fn build_session_dag(store: &Store, root_or_member_id: &str) -> Result<SessionDag, String> {
    let all_threads = store.list_threads("", "").map_err(|e| e.to_string())?;
    let all_edges = store.list_dag_edges("").map_err(|e| e.to_string())?;

    // Walk upward via parent_thread_id / dag_edges to find the root of this family.
    let mut root = root_or_member_id.to_string();
    let mut guard = 0;
    while guard < 32 {
        guard += 1;
        let parent = all_threads
            .iter()
            .find(|t| t.id == root && !t.parent_thread_id.is_empty())
            .map(|t| t.parent_thread_id.clone())
            .or_else(|| {
                all_edges
                    .iter()
                    .find(|e| e.child_thread_id == root)
                    .map(|e| e.parent_thread_id.clone())
            });
        match parent {
            Some(p) if p != root => root = p,
            _ => break,
        }
    }

    // BFS downward from root collecting all descendants and connecting edges.
    let mut visited: HashSet<String> = HashSet::new();
    let mut queue = vec![root.clone()];
    visited.insert(root.clone());
    let mut family_edges = Vec::new();

    while let Some(cur) = queue.pop() {
        for e in &all_edges {
            if e.parent_thread_id == cur {
                family_edges.push(e.clone());
                if visited.insert(e.child_thread_id.clone()) {
                    queue.push(e.child_thread_id.clone());
                }
            }
        }
        for t in &all_threads {
            if t.parent_thread_id == cur && visited.insert(t.id.clone()) {
                queue.push(t.id.clone());
            }
        }
    }

    let mut nodes = Vec::new();
    for th in all_threads {
        if visited.contains(&th.id) {
            let checkpoints = store.list_checkpoints(&th.id).unwrap_or_default();
            nodes.push(DagNode {
                thread: th,
                checkpoints,
            });
        }
    }
    nodes.sort_by(|a, b| a.thread.created_at.cmp(&b.thread.created_at));

    Ok(SessionDag {
        root_thread_id: root,
        nodes,
        edges: family_edges,
    })
}
