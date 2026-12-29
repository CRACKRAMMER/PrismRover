//! Family view for dag.get. The store reads all parts from one snapshot.
pub use rover_store::{DagNode, SessionDag};
use rover_store::Store;

pub fn build_session_dag(store: &Store, root_or_member_id: &str) -> Result<SessionDag, String> {
    store.session_family(root_or_member_id).map_err(|e| e.to_string())
}
