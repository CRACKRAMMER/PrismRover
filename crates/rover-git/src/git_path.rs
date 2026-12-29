//! Convert only host-owned absolute paths passed to Git. Keep canonical paths
//! intact in the store and for all checkout identity and confinement checks.
use crate::{GitError, GitResult};
use std::path::Path;

pub(crate) fn argument(path: &Path) -> GitResult<&str> {
    // Git for Windows turns a verbatim drive prefix into //?/C:/..., which
    // its worktree implementation treats as an invalid UNC path. Do not
    // remove the prefix when Win32 would reinterpret the filename.
    #[cfg(windows)]
    let path = dunce::simplified(path);
    #[cfg(windows)]
    if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
        if matches!(p.kind(), std::path::Prefix::Disk(_)))
    {
        return Err(GitError::InvalidParams(
            "Git requires a local path representable as a Windows drive path.".into(),
        ));
    }
    path.to_str()
        .filter(|_| path.is_absolute())
        .ok_or_else(|| GitError::InvalidParams("Git requires an absolute UTF-8 path.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_receives_the_same_local_directory_without_changing_checkout_identity() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path().canonicalize().unwrap();
        let new_path = root.join("worktree 甲");
        let arg = argument(&new_path).unwrap();
        assert!(!arg.starts_with(r"\\?\"));
        std::fs::create_dir(arg).unwrap();
        assert_eq!(Path::new(arg).canonicalize().unwrap(), new_path);
        assert!(argument(Path::new("relative/path")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_drive_only_when_both_windows_spellings_have_the_same_meaning() {
        let input = Path::new(r"\\?\C:\repo\work trees\分支");
        assert_eq!(argument(input).unwrap(), r"C:\repo\work trees\分支");
        for path in [
            r"\\?\C:\repo\trailing.",
            r"\\?\C:\repo\NUL",
            r"\\?\UNC\server\repo",
            r"\\.\C:\repo",
            r"C:relative",
        ] {
            assert!(argument(Path::new(path)).is_err(), "{path}");
        }
    }
}
