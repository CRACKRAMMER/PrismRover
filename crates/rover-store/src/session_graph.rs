//! Lightweight, project-scoped graph for the inspector. Use one read snapshot
//! for threads, their lineage and changed turns, without loading prompts.
use crate::{Store, StoreError, StoreResult};
use rover_protocol::{Checkpoint, DagEdge, Thread};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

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

impl Store {
    /// The detailed view preserves the dag.get wire format. Resolve the root
    /// without an arbitrary depth limit; broken or cyclic historical links
    /// cannot pull in threads from another project.
    pub fn session_family(&self, member: &str) -> StoreResult<SessionDag> {
        use crate::queries::{scan_checkpoint, scan_thread, THREAD_COLUMNS};
        let mut db = self.lock_read_conn();
        let tx = db.transaction()?;
        let threads = {
            let mut stmt=tx.prepare(&format!(
                "{THREAD_COLUMNS} FROM threads WHERE repo_id=(SELECT repo_id FROM threads WHERE id=?1)
                 AND lifecycle IN ('','active','archiving') ORDER BY created_at,id"))?;
            let rows = stmt.query_map([member], scan_thread)?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let ids: HashSet<_> = threads.iter().map(|th| th.id.as_str()).collect();
        if !ids.contains(member) {
            return Err(StoreError::NotFound);
        }
        let mut edges = {
            let mut stmt=tx.prepare("SELECT id,parent_thread_id,parent_turn,child_thread_id,checkpoint_id,label,created_at
                FROM dag_edges WHERE child_thread_id IN (SELECT id FROM threads WHERE repo_id=(SELECT repo_id FROM threads WHERE id=?1))
                ORDER BY created_at,id")?;
            let rows = stmt.query_map([member], crate::v2::scan_dag_edge)?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        edges.retain(|e| {
            e.parent_thread_id != e.child_thread_id
                && ids.contains(e.parent_thread_id.as_str())
                && ids.contains(e.child_thread_id.as_str())
        });
        let mut parents = HashMap::new();
        let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
        for th in &threads {
            if ids.contains(th.parent_thread_id.as_str()) && th.parent_thread_id != th.id {
                parents.insert(th.id.as_str(), th.parent_thread_id.as_str());
                children
                    .entry(&th.parent_thread_id)
                    .or_default()
                    .push(&th.id);
            }
        }
        for edge in &edges {
            parents
                .entry(edge.child_thread_id.as_str())
                .or_insert(edge.parent_thread_id.as_str());
            children
                .entry(&edge.parent_thread_id)
                .or_default()
                .push(&edge.child_thread_id);
        }
        let mut root = member;
        let mut seen = HashSet::new();
        while let Some(&parent) = parents.get(root) {
            if !seen.insert(root) {
                break;
            }
            root = parent;
        }
        let mut index = HashSet::new();
        let mut queue = vec![root];
        while let Some(id) = queue.pop() {
            if index.insert(id.to_owned()) {
                if let Some(list) = children.get(id) {
                    queue.extend_from_slice(list)
                }
            }
        }
        let root_thread_id = root.to_owned();
        edges.retain(|e| index.contains(&e.parent_thread_id) && index.contains(&e.child_thread_id));
        let mut turns: HashMap<String, Vec<Checkpoint>> = HashMap::new();
        {
            let mut stmt=tx.prepare(
                "SELECT c.id,c.thread_id,c.worktree_id,c.turn,c.ref,c.commit_sha,c.summary,c.files_changed,c.additions,c.deletions,c.created_at
                 FROM checkpoints c JOIN threads t ON t.id=c.thread_id AND t.worktree_id=c.worktree_id
                 WHERE c.thread_id IN (SELECT value FROM json_each(?1)) ORDER BY c.thread_id,c.turn")?;
            for item in stmt.query_map([serde_json::to_string(&index)?], scan_checkpoint)? {
                let cp = item?;
                turns.entry(cp.thread_id.clone()).or_default().push(cp);
            }
        }
        let nodes = threads
            .into_iter()
            .filter(|th| index.contains(&th.id))
            .map(|thread| DagNode {
                checkpoints: turns.remove(&thread.id).unwrap_or_default(),
                thread,
            })
            .collect();
        tx.commit()?;
        Ok(SessionDag {
            root_thread_id,
            nodes,
            edges,
        })
    }

    pub fn session_graph(&self, repo: &str) -> StoreResult<Value> {
        let mut db = self.lock_read_conn();
        let tx = db.transaction()?;
        let mut nodes = vec![];
        let mut edges = vec![];
        let mut lineage = Vec::new();
        let mut active = HashMap::new();
        {
            let mut stmt=tx.prepare(
                "SELECT id, repo_id, parent_thread_id, side_chat_parent_id, role_id, title, status, provider,
                        additions, deletions, created_at FROM threads
                 WHERE (?1='' OR repo_id=?1) AND lifecycle IN ('','active','archiving')
                 ORDER BY updated_at DESC, id")?;
            let mut rows = stmt.query([repo])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let parent: String = row.get(2)?;
                let side: String = row.get(3)?;
                let role: String = row.get(4)?;
                let relation = if !side.is_empty() && side == parent {
                    "side_chat"
                } else if rover_protocol::delegation_role_for(&role, &parent) {
                    "sub_worker"
                } else {
                    "fork"
                };
                let created: String = row.get(10)?;
                nodes.push(json!({
                    "id":id,"threadId":id,"kind":"thread","label":row.get::<_,String>(5)?,
                    "status":row.get::<_,String>(6)?,"provider":row.get::<_,String>(7)?,
                    "additions":row.get::<_,i32>(8)?,"deletions":row.get::<_,i32>(9)?,"createdAt":created
                }));
                if !parent.is_empty() && parent != id {
                    lineage.push((parent, id.clone(), created));
                }
                active.insert(id, (row.get::<_, String>(1)?, relation));
            }
        }
        let mut known = HashSet::new();
        {
            // The historical edge label can contain a whole conversation
            // title. Never forward it as a UI relationship discriminator.
            let mut stmt=tx.prepare(
                "SELECT e.id, e.parent_thread_id, e.child_thread_id,
                    e.parent_turn, e.created_at FROM dag_edges e JOIN threads t ON t.id=e.child_thread_id
                 WHERE (?1='' OR t.repo_id=?1) ORDER BY e.created_at, e.id")?;
            let mut rows = stmt.query([repo])?;
            while let Some(row) = rows.next()? {
                let (parent, child): (String, String) = (row.get(1)?, row.get(2)?);
                let (Some((project, _)), Some((target, kind))) =
                    (active.get(&parent), active.get(&child))
                else {
                    continue;
                };
                if parent == child
                    || project != target
                    || !known.insert((parent.clone(), child.clone()))
                {
                    continue;
                }
                let relation = *kind;
                edges.push(json!({"id":row.get::<_,String>(0)?,"parentThreadId":parent,"childThreadId":child,
                    "parentTurn":row.get::<_,i32>(3)?, "relation":relation,"createdAt":row.get::<_,String>(4)?}));
            }
        }
        for (parent, child, created) in lineage {
            let (Some((project, _)), Some((target, kind))) =
                (active.get(&parent), active.get(&child))
            else {
                continue;
            };
            if project == target && !known.contains(&(parent.clone(), child.clone())) {
                edges.push(json!({"id":format!("parent_{child}"),"parentThreadId":parent,"childThreadId":child,
                    "relation":kind,"createdAt":created}));
            }
        }
        {
            let mut stmt=tx.prepare(
                "SELECT c.id,c.thread_id,c.turn,substr(c.summary,1,240),c.additions,c.deletions,c.created_at
                 FROM checkpoints c JOIN threads t ON t.id=c.thread_id AND t.worktree_id=c.worktree_id
                 WHERE (?1='' OR t.repo_id=?1) AND t.lifecycle IN ('','active','archiving')
                   AND (c.files_changed>0 OR c.additions>0 OR c.deletions>0)
                 ORDER BY c.thread_id, c.turn")?;
            let mut rows = stmt.query([repo])?;
            while let Some(row) = rows.next()? {
                nodes.push(json!({"id":row.get::<_,String>(0)?,"threadId":row.get::<_,String>(1)?,"kind":"checkpoint",
                    "turn":row.get::<_,i32>(2)?, "label":row.get::<_,String>(3)?, "additions":row.get::<_,i32>(4)?,
                    "deletions":row.get::<_,i32>(5)?,"createdAt":row.get::<_,String>(6)?}));
            }
        }
        tx.commit()?;
        Ok(json!({"nodes":nodes,"edges":edges}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{Checkpoint, DagEdge, Thread};

    fn check_graph(store: &Store) {
        for (id, repo, parent, lifecycle) in [
            ("root", "repo", "", "active"),
            ("fork", "repo", "root", ""),
            ("side", "repo", "root", "active"),
            ("delegated", "repo", "fork", "active"),
            ("deleted", "repo", "root", "trashed"),
            ("other", "different", "root", "active"),
        ] {
            store
                .upsert_thread(Thread {
                    id: id.into(),
                    repo_id: repo.into(),
                    worktree_id: "wt".into(),
                    parent_thread_id: parent.into(),
                    lifecycle: lifecycle.into(),
                    side_chat_parent_id: if id == "side" { "root" } else { "" }.into(),
                    role_id: if id == "delegated" {
                        "delegate:fork:Independent review:docs"
                    } else {
                        ""
                    }
                    .into(),
                    ..Default::default()
                })
                .unwrap();
        }
        for (id, child) in [
            ("a", "fork"),
            ("b", "fork"),
            ("c", "deleted"),
            ("d", "other"),
            ("e", "missing"),
        ] {
            store
                .add_dag_edge(DagEdge {
                    id: id.into(),
                    parent_thread_id: "root".into(),
                    child_thread_id: child.into(),
                    parent_turn: 8,
                    checkpoint_id: String::new(),
                    label: "user-written title".into(),
                    created_at: "2026-01-01".into(),
                })
                .unwrap();
        }
        for (turn, worktree, files) in [(1, "wt", 0), (2, "wt", 1), (3, "wrong", 1)] {
            store
                .save_checkpoint(Checkpoint {
                    id: format!("cp-{turn}"),
                    thread_id: "fork".into(),
                    worktree_id: worktree.into(),
                    turn,
                    files_changed: files,
                    ..Default::default()
                })
                .unwrap();
        }
        let graph = store.session_graph("repo").unwrap();
        let edges = graph["edges"].as_array().unwrap();
        assert_eq!(edges.len(), 3);
        assert_eq!(edges[0]["parentTurn"], 8);
        for (id, kind) in [
            ("fork", "fork"),
            ("side", "side_chat"),
            ("delegated", "sub_worker"),
        ] {
            assert!(edges
                .iter()
                .any(|e| e["childThreadId"] == id && e["relation"] == kind));
        }
        let nodes = graph["nodes"].as_array().unwrap();
        assert_eq!(nodes.len(), 5);
        assert_eq!(nodes[4]["id"], "cp-2");
        assert_eq!(
            store.session_graph("").unwrap()["edges"]
                .as_array()
                .unwrap()
                .len(),
            3
        );
        assert!(!graph.to_string().contains("user-written"));
        let family = store.session_family("delegated").unwrap();
        assert_eq!(family.root_thread_id, "root");
        assert_eq!(family.nodes.len(), 4);
        assert_eq!(
            family
                .nodes
                .iter()
                .map(|n| n.checkpoints.len())
                .sum::<usize>(),
            2
        );
        assert!(family.edges.iter().all(|e| e.child_thread_id == "fork"));
        assert!(store.session_family("deleted").is_err());
        assert_eq!(store.session_family("other").unwrap().nodes.len(), 1);
    }

    #[test]
    fn family_can_walk_past_32_forks_and_terminate_a_legacy_cycle() {
        let store = Store::open_in_memory().unwrap();
        for i in 0..80 {
            store
                .upsert_thread(Thread {
                    id: i.to_string(),
                    repo_id: "repo".into(),
                    parent_thread_id: if i > 0 {
                        (i - 1).to_string()
                    } else {
                        String::new()
                    },
                    ..Default::default()
                })
                .unwrap();
        }
        let family = store.session_family("79").unwrap();
        assert_eq!(family.root_thread_id, "0");
        assert_eq!(family.nodes.len(), 80);
        let mut first = store.get_thread("0").unwrap();
        first.parent_thread_id = "79".into();
        store.upsert_thread(first).unwrap();
        assert_eq!(store.session_family("79").unwrap().nodes.len(), 80);
    }

    #[test]
    fn project_graph_scopes_both_ends_and_reads_only_changed_turns() {
        check_graph(&Store::open_in_memory().unwrap());
        let tmp = tempfile::tempdir().unwrap();
        check_graph(&Store::open(tmp.path().join("wal.db")).unwrap());
    }
}
