//! Publish complete files from a private temporary sibling. A failed write or
//! flush cannot leave a partially written file at the user's chosen path.
use std::{
    fs::File,
    io::{self, Write},
    path::Path,
};

pub fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    replace_with(path, |f| f.write_all(bytes))
}

fn replace_with(path: &Path, write: impl FnOnce(&mut File) -> io::Result<()>) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    write(tmp.as_file_mut())?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_keeps_previous_file_and_cleans_temporary_sibling() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("中文 文件.txt");
        replace(&path, b"original").unwrap();
        assert!(replace_with(&path, |file| {
            file.write_all(b"partial")?;
            Err(io::Error::other("write interrupted"))
        })
        .is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
        replace(&path, b"short").unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"short");
    }
}
