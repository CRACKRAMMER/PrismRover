//! Shared by editor saves and the built-in agent. Compare revisions and
//! publish under the same lock. On Unix every write is relative to a pinned
//! parent so replacing an ancestor with a symlink cannot redirect the save.
use crate::{
    confined,
    fs::{MAX_READ_FILE_BYTES, MAX_WRITE_FILE_BYTES},
    shared, GitError, GitResult,
};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Write},
    path::Path,
    sync::Mutex,
};

static COMMIT: Mutex<()> = Mutex::new(());

fn conflict() -> GitError {
    GitError::Conflict("file revision conflict: destination changed".into())
}

fn fs_error(error: impl Into<io::Error>) -> GitError {
    GitError::Fs(error.into().to_string())
}

fn check_revision(
    mut existing: File,
    revision: Option<&str>,
    limit: u64,
) -> GitResult<std::fs::Metadata> {
    let meta = existing.metadata().map_err(fs_error)?;
    if !meta.is_file() {
        return Err(conflict());
    }
    if let Some(expected) = revision {
        if meta.len() > limit {
            return Err(conflict());
        }
        let mut hash = Sha256::new();
        let count = io::copy(
            &mut Read::by_ref(&mut existing).take(limit.saturating_add(1)),
            &mut hash,
        )
        .map_err(fs_error)?;
        if count != meta.len() || expected != hex::encode(hash.finalize()) {
            return Err(conflict());
        }
    }
    Ok(meta)
}

/// Serialize deletion with normal editor saves and verify the exact bytes
/// the user confirmed, even if a different editor changed the document.
pub(super) fn remove_regular_file(
    root: &Path,
    relative: &str,
    revision: &str,
    limit: u64,
) -> GitResult<()> {
    if !confined::literal(relative) || revision.is_empty() {
        return Err(conflict());
    }
    let path = Path::new(relative);
    let _commit = COMMIT.lock().map_err(|_| conflict())?;
    let parent = shared::descend(root, path.parent().ok_or_else(conflict)?, false)
        .map_err(|_| conflict())?;
    let name = path.file_name().ok_or_else(conflict)?;
    #[cfg(unix)]
    {
        use rustix::fs::{openat, unlinkat, AtFlags, Mode, OFlags};
        use std::os::unix::fs::MetadataExt;
        let read = || {
            openat(
                &parent,
                name,
                OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )
            .map(File::from)
            .map_err(|_| conflict())
        };
        let meta = check_revision(read()?, Some(revision), limit)?;
        let now = read()?.metadata().map_err(|_| conflict())?;
        if now.dev() != meta.dev() || now.ino() != meta.ino() {
            return Err(conflict());
        }
        unlinkat(&parent, name, AtFlags::empty()).map_err(fs_error)
    }
    #[cfg(not(unix))]
    {
        let file = confined::open(root, relative).map_err(|_| conflict())?;
        check_revision(file, Some(revision), limit)?;
        std::fs::remove_file(parent.join(name)).map_err(fs_error)
    }
}

/// Caller supplies a trusted checkout or a previously authorized shared root.
/// No symlink is accepted in the relative path at the point of the write.
pub fn save_regular_file(
    root: &Path,
    relative: &str,
    bytes: &[u8],
    create_only: bool,
    revision: Option<&str>,
) -> GitResult<()> {
    if !confined::literal(relative)
        || bytes.len() > MAX_WRITE_FILE_BYTES
        || create_only && revision.is_some()
    {
        return Err(GitError::InvalidParams(
            "invalid file destination or size".into(),
        ));
    }
    let path = Path::new(relative);
    let dir = path.parent().ok_or_else(conflict)?;
    let name = path.file_name().ok_or_else(conflict)?;
    let parent = shared::descend(root, dir, revision.is_none()).map_err(|e| {
        if revision.is_some() {
            conflict()
        } else {
            fs_error(e)
        }
    })?;
    let check = |existing: File| -> GitResult<std::fs::Permissions> {
        if create_only {
            return Err(conflict());
        }
        check_revision(existing, revision, MAX_READ_FILE_BYTES as u64).map(|m| m.permissions())
    };
    #[cfg(unix)]
    {
        use rustix::fs::{linkat, openat, renameat, unlinkat, AtFlags, Mode, OFlags};
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let tmp = format!(".prism-save-{}", crate::config::rand_hex(16));
        let mut file = File::from(
            openat(
                &parent,
                tmp.as_str(),
                OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL,
                Mode::from_raw_mode(0o600),
            )
            .map_err(fs_error)?,
        );
        let mut publish = || -> GitResult<()> {
            file.write_all(bytes).map_err(fs_error)?;
            file.sync_all().map_err(fs_error)?;
            let _commit = COMMIT.lock().map_err(|_| conflict())?;
            let dir_now = shared::descend(root, dir, false).map_err(|_| conflict())?;
            let same = |a: &File, b: &File| -> GitResult<()> {
                let a = a.metadata().map_err(fs_error)?;
                let b = b.metadata().map_err(fs_error)?;
                if a.dev() != b.dev() || a.ino() != b.ino() {
                    return Err(conflict());
                }
                Ok(())
            };
            same(&dir_now, &parent)?;
            let read = |name: &std::ffi::OsStr| {
                openat(
                    &parent,
                    name,
                    OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .map(File::from)
            };
            same(&file, &read(tmp.as_ref()).map_err(fs_error)?)?;
            match read(name) {
                Ok(existing) => {
                    let mode = check(existing)?.mode() & 0o777;
                    file.set_permissions(std::fs::Permissions::from_mode(mode))
                        .map_err(fs_error)?;
                    renameat(&parent, tmp.as_str(), &parent, name).map_err(fs_error)?;
                }
                Err(rustix::io::Errno::NOENT) if revision.is_none() => {
                    // linkat is atomic no-replace, including on concurrent creation.
                    linkat(&parent, tmp.as_str(), &parent, name, AtFlags::empty())
                        .map_err(|_| conflict())?;
                }
                Err(_) => return Err(conflict()),
            }
            Ok(())
        };
        let result = publish();
        let _ = unlinkat(&parent, tmp.as_str(), AtFlags::empty());
        result
    }
    #[cfg(not(unix))]
    {
        let target = parent.join(name);
        let mut temp = tempfile::NamedTempFile::new_in(&parent).map_err(fs_error)?;
        temp.write_all(bytes).map_err(fs_error)?;
        temp.as_file().sync_all().map_err(fs_error)?;
        let _commit = COMMIT.lock().map_err(|_| conflict())?;
        if shared::descend(root, dir, false).map_err(|_| conflict())? != parent {
            return Err(conflict());
        }
        match confined::open(root, relative) {
            Ok(existing) => {
                check(existing)?;
                temp.persist(target).map_err(|e| fs_error(e.error))?;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && revision.is_none() => {
                temp.persist_noclobber(target).map_err(|_| conflict())?;
            }
            _ => return Err(conflict()),
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checked_edit_create_and_recovery_use_one_file_contract() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let name = "dir/notes.txt";
        save_regular_file(root, name, b"hello", true, None).unwrap();
        assert!(save_regular_file(root, name, b"duplicate", true, None).is_err());
        let rev = hex::encode(Sha256::digest(b"hello"));
        save_regular_file(root, name, b"saved", false, Some(&rev)).unwrap();
        assert!(save_regular_file(root, name, b"lost", false, Some(&rev)).is_err());
        assert_eq!(std::fs::read(root.join(name)).unwrap(), b"saved");
        assert_eq!(std::fs::read_dir(root.join("dir")).unwrap().count(), 1);
        #[cfg(unix)]
        {
            let old = root.join("old");
            std::fs::rename(root.join("dir"), &old).unwrap();
            std::os::unix::fs::symlink(&old, root.join("dir")).unwrap();
            assert!(save_regular_file(root, name, b"wrong", false, None).is_err());
            assert_eq!(std::fs::read(old.join("notes.txt")).unwrap(), b"saved");
        }
    }
}
