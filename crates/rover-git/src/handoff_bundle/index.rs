//! Reconstruct the staged and working trees in a disposable index. Git never
//! applies a peer-supplied patch to the selected checkout or its real index.
use super::*;
use probe::{git, string, valid_oid};
use std::collections::BTreeSet;

pub(super) struct Staged {
    pub(super) index_tree: String,
    pub(super) working_tree: String,
    pub(super) extra: Vec<(String, Vec<u8>)>,
}

fn extra_files(
    bundle: &PeerHandoffGitBundle,
    shared: &[String],
) -> Result<Vec<(String, Vec<u8>)>, String> {
    if bundle.untracked_files.len() > MAX_FILES || bundle.skipped_files.len() > MAX_FILES {
        return Err("Too many files in the transfer.".into());
    }
    let mut names = BTreeSet::new();
    let mut bytes = 0;
    let mut extra = Vec::new();
    for file in &bundle.untracked_files {
        let size = file.size_bytes;
        let name = &file.rel_path;
        if !path_allowed(name, shared)
            || !names.insert(name.to_lowercase())
            || size > MAX_UNTRACKED_FILE_BYTES
            || file.content_base64.len() != size.div_ceil(3) * 4
            || size > MAX_TOTAL_UNTRACKED_BYTES - bytes
        {
            return Err("Invalid, conflicting, protected or oversized file in transfer.".into());
        }
        let data = STANDARD
            .decode(&file.content_base64)
            .map_err(|_| "Cannot decode transfer file.")?;
        if data.len() != size {
            return Err("Transfer file size mismatch.".into());
        }
        bytes += size;
        extra.push((name.clone(), data));
    }
    for name in &names {
        if name
            .match_indices('/')
            .any(|(n, _)| names.contains(&name[..n]))
        {
            return Err("Overlapping paths in transfer.".into());
        }
    }
    Ok(extra)
}

fn step(
    root: &Path,
    index: &Path,
    base: &str,
    patch: &str,
    shared: &[String],
) -> Result<String, String> {
    if !patch.is_empty() {
        text_patch(patch)?;
        if patch.len() > 8 * 1024 * 1024 || patch.as_bytes().contains(&0) {
            return Err("Unsupported Git patch.".into());
        }
        git(
            root,
            &["apply", "--cached", "--whitespace=nowarn", "-"],
            Some(index),
            Some(patch.as_bytes()),
        )?;
        let raw = string(git(
            root,
            &[
                "diff-index",
                "--cached",
                "--no-abbrev",
                "--raw",
                "-z",
                "--no-renames",
                "--ignore-submodules=none",
                base,
                "--",
            ],
            Some(index),
            None,
        )?)?;
        if raw.is_empty() {
            return Err("Patch contains no applicable changes.".into());
        }
        tracked(&raw, shared)?;
    }
    let tree = string(git(root, &["write-tree"], Some(index), None)?)?;
    let tree = tree.trim_end();
    if !valid_oid(tree) {
        return Err("Cannot validate staged changes.".into());
    }
    Ok(tree.to_owned())
}

fn check_extra(root: &Path, tree: &str, extra: &[(String, Vec<u8>)]) -> Result<(), String> {
    if extra.is_empty() {
        return Ok(());
    }
    let lower = extra
        .iter()
        .map(|(file, _)| file.to_lowercase())
        .collect::<BTreeSet<_>>();
    let mut parents = BTreeSet::new();
    for name in &lower {
        for (at, _) in name.match_indices('/') {
            parents.insert(&name[..at]);
        }
    }
    let paths = read(root, &["ls-tree", "-r", "--name-only", "-z", tree])?;
    for name in paths.split_terminator('\0') {
        let path = name.to_lowercase();
        if lower.contains(&path)
            || parents.contains(path.as_str())
            || path
                .match_indices('/')
                .any(|(i, _)| lower.contains(&path[..i]))
        {
            return Err("An incoming file overlaps a tracked path.".into());
        }
    }
    Ok(())
}

pub(super) fn prepare(
    root: &Path,
    bundle: &PeerHandoffGitBundle,
    shared: &[String],
) -> Result<Staged, String> {
    if !valid_oid(&bundle.head_sha) || bundle.head_sha != check_root(root)? {
        return Err("Select a checkout at the same base commit on this host.".into());
    }
    let extra = extra_files(bundle, shared)?;
    let dir = tempfile::tempdir().map_err(|_| "Cannot prepare a temporary index.")?;
    let index = dir.path().join("index");
    git(
        root,
        &["read-tree", "--no-sparse-checkout", &bundle.head_sha],
        Some(&index),
        None,
    )?;
    let index_tree = step(root, &index, &bundle.head_sha, &bundle.staged_patch, shared)?;
    let working_tree = step(root, &index, &index_tree, &bundle.unstaged_patch, shared)?;
    check_extra(root, &working_tree, &extra)?;
    Ok(Staged {
        index_tree,
        working_tree,
        extra,
    })
}
