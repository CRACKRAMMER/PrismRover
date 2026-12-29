//! Pin delayed work to a physical checkout and a branch. A stored worktree
//! id is not sufficient: git switch and replacing a directory are invisible
//! to that record. Normal commits on the same branch must keep working.
use super::{GitError, GitManager, GitResult, Worktree};
use crate::{confined, shared::plain_directory};
use rover_store::canonical_json_digest;
use serde_json::json;
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

fn changed() -> GitError {
    GitError::Conflict(
        "Workspace unavailable or changed. Check the checkout before sending.".into(),
    )
}

fn stamp(path: &Path) -> io::Result<String> {
    plain_directory(path)?;
    if !path.is_absolute() || path.canonicalize()? != path {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(not(windows))]
    let meta = fs::symlink_metadata(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(format!(
            "{}:{}:{:?}",
            meta.dev(),
            meta.ino(),
            meta.created().ok()
        ))
    }
    #[cfg(windows)]
    {
        windows_directory_id(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Ok(format!("{:?}", meta.created()?))
    }
}

// Timestamps are not directory identities. Some filesystems change the
// reported creation time when a child changes, and a replacement can have
// the same timestamp. Pin the volume and the complete file ID. A pending
// receipt bearing an older timestamp-only fingerprint requires re-review.
#[cfg(windows)]
fn windows_directory_id(path: &Path) -> io::Result<String> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandleEx, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO, FILE_READ_ATTRIBUTES,
    };
    let dir = fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = dir.metadata()?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut info = FILE_ID_INFO::default();
    // SAFETY: dir holds the handle open and info is a writable FILE_ID_INFO.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            dir.as_raw_handle(),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            std::mem::size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let id = u128::from_le_bytes(info.FileId.Identifier);
    if id == 0 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(format!("win:{:016x}:{id:032x}", info.VolumeSerialNumber))
}

fn line(reader: impl Read) -> Option<String> {
    let mut text = String::new();
    reader.take(8193).read_to_string(&mut text).ok()?;
    let value = text.strip_suffix('\n').unwrap_or(&text);
    let value = value.strip_suffix('\r').unwrap_or(value);
    (text.len() <= 8192 && !value.is_empty() && !value.contains(['\0', '\r', '\n']))
        .then(|| value.to_owned())
}

fn resolve(base: &Path, text: &str) -> Option<PathBuf> {
    if text.is_empty() || text.starts_with("//") {
        return None;
    }
    #[cfg(windows)]
    if Path::new(text).components().any(|p| {
        matches!(p, std::path::Component::Prefix(prefix)
        if !matches!(prefix.kind(),std::path::Prefix::Disk(_)|std::path::Prefix::VerbatimDisk(_)))
    }) {
        return None;
    }
    base.join(text).canonicalize().ok()
}

fn admin_dir(root: &Path, original: &Path) -> Option<PathBuf> {
    let common = original.join(".git");
    plain_directory(&common).ok()?;
    if root == original {
        return Some(common);
    }
    let raw = line(confined::git_pointer(root).ok()?)?;
    let linked = resolve(root, raw.strip_prefix("gitdir: ")?)?;
    let trees = common.join("worktrees");
    plain_directory(&trees).ok()?;
    if linked.parent()? != trees {
        return None;
    }
    let backlink = line(confined::open(&linked, "gitdir").ok()?)?;
    let parent = line(confined::open(&linked, "commondir").ok()?)?;
    if resolve(&linked, &backlink)? != root.join(".git") || resolve(&linked, &parent)? != common {
        return None;
    }
    Some(linked)
}

impl GitManager {
    /// A clean index does not imply that it is safe to start another Git operation.
    /// Resolve the per-worktree administrative directory, including linked worktrees.
    pub fn check_git_idle(&self, wt: &Worktree) -> GitResult<()> {
        if !wt.git_enabled() {
            return Ok(());
        }
        let repo = self.store.get_repository(&wt.repo_id)?;
        let dir = admin_dir(Path::new(&wt.path), Path::new(&repo.path)).ok_or_else(changed)?;
        for name in [
            "index.lock",
            "HEAD.lock",
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-apply",
            "rebase-merge",
            "sequencer",
            "BISECT_START",
        ] {
            match fs::symlink_metadata(dir.join(name)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                _ => {
                    return Err(GitError::Conflict(
                        "A Git operation may be in progress. Check the selected checkout first."
                            .into(),
                    ))
                }
            }
        }
        Ok(())
    }

    /// The opaque value is for host-side comparisons only. The branch is
    /// independently surfaced for a fresh queue confirmation.
    pub fn delivery_checkout(&self, wt: &Worktree) -> GitResult<(String, String)> {
        let repo = self.store.get_repository(&wt.repo_id)?;
        let root = Path::new(&wt.path);
        let original = Path::new(&repo.path);
        if wt.status != "ready"
            || !matches!(wt.target_id.as_str(), "local" | "")
            || wt.is_main != (root == original)
        {
            return Err(changed());
        }
        let workspace = stamp(root).map_err(|_| changed())?;
        let (branch, admin) = if wt.git_enabled() {
            let dir = admin_dir(root, original).ok_or_else(changed)?;
            let head =
                line(confined::open(&dir, "HEAD").map_err(|_| changed())?).ok_or_else(changed)?;
            let branch = if let Some(name) = head.strip_prefix("ref: refs/heads/") {
                super::validate_git_ref_arg("branch", name, true).map_err(|_| changed())?;
                name.to_owned()
            } else if matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()) {
                format!("HEAD @ {head}")
            } else {
                return Err(changed());
            };
            (
                branch,
                Some((
                    stamp(original).map_err(|_| changed())?,
                    stamp(&dir).map_err(|_| changed())?,
                )),
            )
        } else {
            (String::new(), None)
        };
        let revision = canonical_json_digest(&json!([
            wt.id,
            wt.created_at,
            wt.kind,
            wt.path,
            workspace,
            admin
        ]));
        Ok((revision, branch))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stamp_survives_child_changes_but_not_replacement_at_the_same_path() {
        let temp = tempfile::tempdir().unwrap();
        let parent = temp.path().canonicalize().unwrap();
        let path = parent.join("checkout");
        fs::create_dir(&path).unwrap();
        let original = stamp(&path).unwrap();
        fs::write(path.join("added"), b"changed").unwrap();
        assert_eq!(stamp(&path).unwrap(), original);
        fs::remove_file(path.join("added")).unwrap();
        assert_eq!(stamp(&path).unwrap(), original);
        fs::rename(&path, parent.join("old")).unwrap();
        fs::create_dir(&path).unwrap();
        assert_ne!(stamp(&path).unwrap(), original);
    }
}
