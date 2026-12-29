//! Shared directories belong to the original checkout. Neither setup nor
//! teardown may follow a checked-in link in another checkout's parent chain.
use crate::config::protected_directory;
use rover_protocol::SharedDirectoryLink;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "shared directory or its link has changed",
    )
}

fn relative(raw: &str) -> io::Result<String> {
    protected_directory(raw).map_err(|_| invalid())
}

pub(crate) fn plain_directory(path: &Path) -> io::Result<()> {
    let info = path.symlink_metadata()?;
    if !info.is_dir() || info.is_symlink() {
        return Err(invalid());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return Err(invalid());
        }
    }
    Ok(())
}

#[cfg(unix)]
type Directory = fs::File;
#[cfg(not(unix))]
type Directory = PathBuf;

pub(super) fn descend(root: &Path, rel: &Path, create: bool) -> io::Result<Directory> {
    plain_directory(root)?;
    #[cfg(unix)]
    {
        use rustix::fs::{mkdirat, open, openat, Mode, OFlags};
        let flags = OFlags::DIRECTORY | OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let mut dir = open(root, flags, Mode::empty())?;
        for part in rel {
            if create {
                match mkdirat(&dir, part, Mode::from_raw_mode(0o755)) {
                    Ok(()) | Err(rustix::io::Errno::EXIST) => {}
                    Err(e) => return Err(e.into()),
                }
            }
            dir = openat(&dir, part, flags, Mode::empty())?;
        }
        Ok(dir.into())
    }
    #[cfg(not(unix))]
    {
        let mut path = root.to_path_buf();
        for part in rel {
            path.push(part);
            if create {
                if let Err(e) = fs::create_dir(&path) {
                    if e.kind() != io::ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
            }
            plain_directory(&path)?;
        }
        Ok(path)
    }
}

/// A checked-in config may locate copies under this repo or the private
/// workspace root. It cannot grant itself permission to create arbitrary
/// directories elsewhere on the machine.
pub(super) fn checkout_base(repo: &Path, managed: &Path, raw: &str) -> io::Result<PathBuf> {
    let selected = Path::new(raw.trim());
    if raw.trim().is_empty() || selected.starts_with(managed) {
        fs::create_dir_all(managed)?;
        let managed_root = managed.canonicalize()?;
        let tail = selected.strip_prefix(managed).unwrap_or(Path::new(""));
        if tail.as_os_str().is_empty() {
            return Ok(managed_root);
        }
        return create_relative_base(&managed_root, tail);
    }
    let tail = if selected.is_absolute() {
        selected.strip_prefix(repo).map_err(|_| invalid())?
    } else {
        selected
    };
    create_relative_base(repo, tail)
}

fn create_relative_base(root: &Path, tail: &Path) -> io::Result<PathBuf> {
    let rel = relative(tail.to_str().ok_or_else(invalid)?)?;
    descend(root, Path::new(&rel), true)?;
    let expected = root.join(&rel);
    let resolved = expected.canonicalize()?;
    if resolved != expected {
        return Err(invalid());
    }
    Ok(resolved)
}

pub(super) fn install(repo: &Path, wt: &Path, raw: &str) -> io::Result<SharedDirectoryLink> {
    let rel = relative(raw)?;
    descend(repo, Path::new(&rel), false)?;
    let source = repo.join(&rel);
    let destination = wt.join(&rel);
    let link = SharedDirectoryLink {
        source_path: source.to_str().ok_or_else(invalid)?.to_owned(),
        link_path: destination.to_str().ok_or_else(invalid)?.to_owned(),
        relative_path: rel,
        kind: String::new(),
    };
    let kind = attach(wt, &link)?;
    Ok(SharedDirectoryLink {
        kind: kind.into(),
        ..link
    })
}

fn parent<'a>(
    root: &Path,
    link: &'a SharedDirectoryLink,
    create: bool,
) -> io::Result<(Directory, &'a std::ffi::OsStr)> {
    let rel = Path::new(&link.relative_path);
    if relative(&link.relative_path)? != link.relative_path
        || root.join(rel) != Path::new(&link.link_path)
    {
        return Err(invalid());
    }
    Ok((
        descend(root, rel.parent().ok_or_else(invalid)?, create)?,
        rel.file_name().ok_or_else(invalid)?,
    ))
}

fn attach(wt: &Path, link: &SharedDirectoryLink) -> io::Result<&'static str> {
    let (dir, name) = parent(wt, link, true)?;
    let src = Path::new(&link.source_path);
    #[cfg(unix)]
    {
        rustix::fs::symlinkat(src, &dir, name)?;
        Ok("symlink")
    }
    #[cfg(windows)]
    {
        // Use only a fixed command string. Passing repository-supplied file
        // names as cmd arguments lets the shell parse control characters.
        use std::os::windows::process::CommandExt;
        let dst = dir.join(name);
        if std::os::windows::fs::symlink_dir(src, &dst).is_ok() {
            return Ok("symlink");
        }
        if !matches!(dst.symlink_metadata(),Err(e) if e.kind()==io::ErrorKind::NotFound)
            || [&dst.as_path(), &src]
                .iter()
                .any(|p| p.to_string_lossy().contains(['"', '\r', '\n']))
        {
            return Err(invalid());
        }
        let sys = std::env::var_os("SystemRoot").ok_or_else(invalid)?;
        let status = std::process::Command::new(PathBuf::from(sys).join("System32/cmd.exe"))
            .env("ROVER_JUNCTION_TARGET", src)
            .env("ROVER_JUNCTION_LINK", &dst)
            .raw_arg(r#"/D /V:OFF /C mklink /J "%ROVER_JUNCTION_LINK%" "%ROVER_JUNCTION_TARGET%""#)
            .creation_flags(0x08000000)
            .output()?;
        if !status.status.success() {
            return Err(invalid());
        }
        Ok("junction")
    }
}

pub(super) fn restore(repo: &Path, wt: &Path, link: &SharedDirectoryLink) -> io::Result<()> {
    let rel = relative(&link.relative_path)?;
    let source = repo.join(&rel);
    if source != Path::new(&link.source_path) {
        return Err(invalid());
    }
    descend(repo, Path::new(&rel), false)?;
    attach(wt, link).map(|_| ())
}

pub(super) fn detach(wt: &Path, link: &SharedDirectoryLink) -> io::Result<bool> {
    let (dir, name) = match parent(wt, link, false) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    #[cfg(unix)]
    {
        use rustix::fs::{readlinkat, unlinkat, AtFlags};
        use std::os::unix::ffi::OsStrExt;
        match readlinkat(&dir, name, Vec::new()) {
            Ok(target)
                if target.to_bytes() == Path::new(&link.source_path).as_os_str().as_bytes() => {}
            Err(rustix::io::Errno::NOENT) => return Ok(false),
            _ => return Err(invalid()),
        }
        unlinkat(&dir, name, AtFlags::empty())?;
    }
    #[cfg(windows)]
    {
        let dst = dir.join(name);
        match fs::read_link(&dst) {
            // Windows can return either a verbatim or an ordinary drive
            // path for the same link. Compare the stored targets lexically:
            // never follow a substituted link to decide whether to delete it.
            Ok(target)
                if dunce::simplified(&target)
                    == dunce::simplified(Path::new(&link.source_path)) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
            _ => return Err(invalid()),
        }
        fs::remove_dir(dst)?;
    }
    Ok(true)
}
