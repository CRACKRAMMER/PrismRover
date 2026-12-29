//! Shared-checkout collision guard (inspired by `t3code/sharedCheckoutGuard.ts`).
//!
//! Prevents destructive working-tree operations (`worktree.remove`, `git.discard`,
//! `checkpoint.rollback`) from mutating a checkout while any live Agent turn
//! (including archived/background threads or symlink/subdirectory aliases) is
//! actively executing inside that same checkout.

use std::path::{Component, Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutBusyThread {
    pub id: String,
    pub title: String,
    pub worktree_path: String,
}

/// Returns true for UNC / SMB network paths where `canonicalize` may stall on
/// OS authentication or offline shares (Windows/macOS).
pub fn is_network_path(raw: &str) -> bool {
    // A local canonical drive path has the verbatim prefix too. It must
    // still pass the ordinary existence, alias and checkout checks.
    #[cfg(windows)]
    if matches!(Path::new(raw).components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::VerbatimDisk(_)))
    {
        return false;
    }
    raw.starts_with("\\\\") || raw.starts_with("//")
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_path(raw: &str) -> PathBuf {
    let p = Path::new(raw);
    if is_network_path(raw) {
        return normalize_lexical(p);
    }
    std::fs::canonicalize(p).unwrap_or_else(|_| normalize_lexical(p))
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    a == b || a.starts_with(b) || b.starts_with(a)
}

/// Finds all active threads whose checkout overlaps `target_path`
/// (exact match, canonicalized symlink alias, or parent/child subdirectory).
pub fn find_busy_threads_in_checkout(
    target_path: &str,
    active_threads: &[CheckoutBusyThread],
) -> Vec<CheckoutBusyThread> {
    if target_path.trim().is_empty() || active_threads.is_empty() {
        return Vec::new();
    }
    let target_resolved = resolve_path(target_path);
    active_threads
        .iter()
        .filter(|th| {
            if th.worktree_path.trim().is_empty() {
                return false;
            }
            let th_resolved = resolve_path(&th.worktree_path);
            paths_overlap(&target_resolved, &th_resolved)
        })
        .cloned()
        .collect()
}

/// Formats an actionable human-readable collision error naming the active threads.
pub fn describe_busy_checkout(operation: &str, busy: &[CheckoutBusyThread]) -> String {
    let labels: Vec<String> = busy
        .iter()
        .map(|t| {
            let name = if t.title.trim().is_empty() {
                t.id.as_str()
            } else {
                t.title.trim()
            };
            format!("'{name}'")
        })
        .collect();
    let names = if labels.len() <= 2 {
        labels.join(" and ")
    } else {
        format!(
            "{} and {} more",
            labels[..2].join(", "),
            labels.len() - 2
        )
    };
    let verb = if labels.len() == 1 { "is" } else { "are" };
    let pronoun = if labels.len() == 1 { "it" } else { "them" };
    format!(
        "Cannot {operation}: {names} {verb} still actively working in this checkout. Wait for {pronoun} to finish (or stop the run), or use an isolated Git worktree."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_exact_subdir_and_symlink_checkout_collisions_while_allowing_isolated_worktrees() {
        let td = tempfile::tempdir().unwrap();
        let main_wt = td.path().join("repo-main");
        let sub_dir = main_wt.join("packages/web");
        let sibling_wt = td.path().join("repo-wt-feat");
        std::fs::create_dir_all(&sub_dir).unwrap();
        std::fs::create_dir_all(&sibling_wt).unwrap();

        #[cfg(unix)]
        let alias_path = {
            let link = td.path().join("repo-alias");
            std::os::unix::fs::symlink(&main_wt, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let alias_path = main_wt.clone();

        let active = vec![
            CheckoutBusyThread {
                id: "th_sub".into(),
                title: "Refactor UI".into(),
                worktree_path: sub_dir.to_string_lossy().into_owned(),
            },
            CheckoutBusyThread {
                id: "th_sib".into(),
                title: "Sibling Feature".into(),
                worktree_path: sibling_wt.to_string_lossy().into_owned(),
            },
        ];

        // Operating on the symlink alias of main_wt collides with the thread inside its subdir,
        // but NOT with the sibling isolated worktree.
        let hits = find_busy_threads_in_checkout(&alias_path.to_string_lossy(), &active);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "th_sub");

        let msg = describe_busy_checkout("remove worktree", &hits);
        assert!(msg.contains("Refactor UI"));
        assert!(msg.contains("isolated Git worktree"));

        // Sibling worktree only collides with its own thread.
        let sib_hits = find_busy_threads_in_checkout(&sibling_wt.to_string_lossy(), &active);
        assert_eq!(sib_hits.len(), 1);
        assert_eq!(sib_hits[0].id, "th_sib");
    }

    #[test]
    fn skips_canonicalize_on_network_paths() {
        assert!(is_network_path(r"\\fileserver\repo"));
        assert!(is_network_path("//fileserver/repo"));
        assert!(!is_network_path("/home/user/repo"));
        #[cfg(windows)]
        {
            assert!(!is_network_path(r"\\?\C:\repo"));
            assert!(is_network_path(r"\\?\UNC\fileserver\repo"));
            let tmp = tempfile::tempdir().unwrap();
            let missing = tmp.path().canonicalize().unwrap().join("gone");
            assert!(crate::manager::resolve_checkout_canonical_path(
                missing.to_str().unwrap(), true
            ).is_err());
        }
    }
}
