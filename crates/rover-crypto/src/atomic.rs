//! Publish complete files from a private temporary sibling. A failed write or
//! flush cannot leave a partially written file at the target path.

use std::{
    fs::File,
    io::{self, Read, Write},
    path::Path,
};

/// Only newly created directories are chmod'ed. An override may point to an
/// existing directory owned by the user. Never change the mode of its contents
/// recursively or of a directory reached through a symlink.
pub fn prepare_private_dir(path: &Path) -> io::Result<()> {
    if path.as_os_str().is_empty() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)?;
    check_private_dir(path)
}

pub fn check_private_dir(path: &Path) -> io::Result<()> {
    // Strip trailing slashes and '/.' before lstat so a linked directory
    // cannot be coerced into being followed by the filesystem.
    let directory: std::path::PathBuf = path.components().collect();
    let metadata = directory.symlink_metadata()?;
    if !metadata.is_dir() || is_link(&metadata) {
        return Err(unsafe_entry());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Android may give the application-private group the same uid as
        // the app and grant it access to the internal files directory.
        let app_group = cfg!(target_os = "android") && metadata.gid() == metadata.uid();
        if metadata.uid() != rustix::process::geteuid().as_raw()
            || metadata.mode() & 0o002 != 0
            || (!app_group && metadata.mode() & 0o020 != 0)
        {
            return Err(unsafe_entry());
        }
    }
    Ok(())
}

fn unsafe_entry() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "unsafe private storage entry")
}

fn is_link(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

fn validate_entry(metadata: &std::fs::Metadata) -> io::Result<()> {
    if !metadata.is_file() || is_link(metadata) {
        return Err(unsafe_entry());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.nlink() != 1 || metadata.uid() != rustix::process::geteuid().as_raw() {
            return Err(unsafe_entry());
        }
    }
    Ok(())
}

/// Only an absent directory entry is missing. Never reinterpret an unreadable
/// or linked identity, even a dangling link, as permission to generate one.
pub fn private_entry_exists(path: &Path) -> io::Result<bool> {
    match path.symlink_metadata() {
        Ok(metadata) => {
            validate_entry(&metadata)?;
            #[cfg(windows)]
            open_private_file(path, Access::Read)?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

enum Access {
    Read,
    Lock,
    Append,
}

fn open_private_file(path: &Path, access: Access) -> io::Result<File> {
    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .write(matches!(access, Access::Lock))
        .append(matches!(access, Access::Append))
        .create(!matches!(access, Access::Read))
        .truncate(false);
    #[cfg(unix)]
    {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::NOCTTY).bits() as i32);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    validate_entry(&metadata)?;
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: the file keeps its handle alive. The output structure is
        // exclusively borrowed for this synchronous call.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.nNumberOfLinks != 1 {
            return Err(unsafe_entry());
        }
    }
    Ok(file)
}

/// Open a bounded, owner-only log without redirecting an append through links.
pub fn open_private_log(path: &Path) -> io::Result<File> {
    check_private_dir(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    private_entry_exists(path)?;
    let file = open_private_file(path, Access::Append)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if file.metadata()?.permissions().mode() & 0o077 != 0 {
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
    }
    Ok(file)
}

pub fn open_private_lock(path: &Path) -> io::Result<File> {
    private_entry_exists(path)?;
    open_private_file(path, Access::Lock)
}

/// Read a bounded private record, checking the open handle too. Use the
/// author's private directory as the trust boundary, never a working tree.
pub fn read_private(path: impl AsRef<Path>, limit: u64) -> io::Result<String> {
    read_record(path.as_ref(), limit, true)
}

/// A runtime file gives access to a live owner's connection. Never accept a
/// previously exposed endpoint by merely tightening its permissions.
pub fn read_runtime(path: &Path) -> io::Result<String> {
    let parent = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    check_private_dir(parent)?;
    read_record(path, 256 * 1024, false)
}

fn read_record(path: &Path, limit: u64, allow_legacy: bool) -> io::Result<String> {
    #[cfg(not(unix))]
    let _ = allow_legacy;
    if !private_entry_exists(path)? {
        return Err(io::ErrorKind::NotFound.into());
    }
    let file = open_private_file(path, Access::Read)?;
    let too_large = || io::Error::new(io::ErrorKind::InvalidData, "private record exceeds limit");
    let metadata = file.metadata()?;
    if metadata.len() > limit {
        return Err(too_large());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Tighten legacy records on the verified handle only.
        if metadata.permissions().mode() & 0o077 != 0 {
            if !allow_legacy {
                return Err(unsafe_entry());
            }
            file.set_permissions(std::fs::Permissions::from_mode(metadata.permissions().mode() & 0o600))?;
        }
    }
    let mut raw = String::new();
    file.take(limit.saturating_add(1)).read_to_string(&mut raw)?;
    if raw.len() as u64 > limit {
        return Err(too_large());
    }
    Ok(raw)
}

pub fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    replace_with(path, false, |f| f.write_all(bytes))
}

/// Atomically writes a file with owner-only `0600` permissions on Unix.
pub fn replace_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    replace_with(path, true, |f| f.write_all(bytes))
}

fn replace_with(
    path: &Path,
    private_mode: bool,
    write: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    if private_mode {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    let _ = private_mode;
    write(tmp.as_file_mut())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn runtime_reads_require_private_unlinked_bounded_regular_files() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let runtime = dir.path().join("daemon.json");
        let other = dir.path().join("alias");
        replace_private(&runtime, b"{}").unwrap();
        assert_eq!(read_runtime(&runtime).unwrap(), "{}");
        std::fs::hard_link(&runtime, &other).unwrap();
        assert!(read_runtime(&runtime).is_err());
        std::fs::remove_file(&other).unwrap();
        std::fs::set_permissions(&runtime, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_runtime(&runtime).is_err());
        assert_eq!(runtime.metadata().unwrap().permissions().mode() & 0o777, 0o644);
        replace_private(&runtime, &vec![b' '; 256 * 1024 + 1]).unwrap();
        assert!(read_runtime(&runtime).is_err());
        symlink(dir.path(), &other).unwrap();
        assert!(check_private_dir(&other.join(".")).is_err());
        replace_private(&runtime, b"{}").unwrap();
        assert!(read_runtime(&other.join("daemon.json")).is_err());
    }

    #[test]
    fn failure_keeps_previous_file_and_cleans_temporary_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文 文件.txt");
        replace(&path, b"original").unwrap();
        assert!(replace_with(&path, true, |file| {
            file.write_all(b"partial")?;
            Err(io::Error::other("write interrupted"))
        })
        .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        replace_private(&path, b"short").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"short");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
