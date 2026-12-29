//! Bound Git previews to ordinary files in this checkout, including untracked paths.
use std::{
    fs::File,
    io::{self, Read},
    path::{Component, Path},
};

pub(super) fn literal(path: &str) -> bool {
    !path.is_empty()
        && (!cfg!(windows)
            || !path.contains(':')
                && !path
                    .split(['/', '\\'])
                    .any(|part| part.ends_with(['.', ' '])))
        && !path.contains(['\n', '\r', '\0'])
        && path != "."
        && Path::new(path).components().all(|c| {
            matches!(c,Component::Normal(name)
        if !name.eq_ignore_ascii_case(".git"))
        })
}

pub fn open(root: &Path, rel: &str) -> io::Result<File> {
    if !literal(rel) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    open_relative(root, rel)
}

// Only the Git metadata reader can request this one fixed exception. It
// remains impossible to read .git or a descendant via the stage/file API.
pub(super) fn git_pointer(root: &Path) -> io::Result<File> {
    open_relative(root, ".git")
}

fn open_relative(root: &Path, rel: &str) -> io::Result<File> {
    crate::shared::plain_directory(root)?;
    let root = root.canonicalize()?;
    #[cfg(unix)]
    let file = {
        use rustix::fs::{openat, Mode, OFlags};
        let mut handle = File::open(&root)?;
        let mut parts = Path::new(rel).components().peekable();
        while let Some(segment) = parts.next() {
            let mut flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
            if parts.peek().is_some() {
                flags |= OFlags::DIRECTORY;
            }
            handle = File::from(openat(&handle, segment.as_os_str(), flags, Mode::empty())?);
        }
        handle
    };
    #[cfg(not(unix))]
    let file = {
        let mut path = root.clone();
        for segment in Path::new(rel).components() {
            path.push(segment);
            let meta = path.symlink_metadata()?;
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 {
                    return Err(io::ErrorKind::PermissionDenied.into());
                }
            }
            if meta.is_symlink() {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        if !path.canonicalize()?.starts_with(&root) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let file = File::open(&path)?;
        if !path.canonicalize()?.starts_with(&root) {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        file
    };
    if !file.metadata()?.is_file() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    Ok(file)
}

pub fn read(root: &Path, rel: &str, max: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let file = open(root, rel)?;
    if file.metadata()?.len() > max as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    file.take((max as u64).saturating_add(1))
        .read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn preview_reads_are_bounded_and_confined() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().join("tree");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("note"), "abc").unwrap();
        assert_eq!(super::read(&root, "note", 3).unwrap(), b"abc");
        assert!(super::read(&root, "note", 2).is_err());
        for name in [
            "",
            ".",
            "..",
            "a/../b",
            ".git/index",
            "/outside",
            "foo\nbar",
        ] {
            assert!(!super::literal(name));
        }
        #[cfg(unix)]
        {
            let external = d.path().join("outside");
            std::fs::write(&external, "unrelated").unwrap();
            std::os::unix::fs::symlink(&external, root.join("linked.png")).unwrap();
            std::os::unix::fs::symlink(d.path(), root.join("other")).unwrap();
            assert!(super::read(&root, "linked.png", 64).is_err());
            assert!(super::read(&root, "other/outside", 64).is_err());
        }
    }
}
