//! A scan is a conservative preview, never authority to delete by name alone.
use super::{shared_overlap, ArtifactDirBreakdown, ARTIFACT_DIR_NAMES};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::Path,
    time::UNIX_EPOCH,
};

#[derive(Default)]
pub(super) struct Scan {
    pub bytes: u64,
    pub count: u64,
    pub nested: bool,
    pub physical_shared: bool,
    pub skipped: Vec<String>,
    pub hash: Sha256,
    pub artifacts: HashMap<String, ArtifactDirBreakdown>,
    protected: HashSet<String>,
    #[cfg(unix)]
    device: u64,
}

fn unsafe_path() -> io::Error {
    io::Error::other("cannot verify cleanup path")
}

impl Scan {
    pub fn record(&mut self, bytes: &[u8]) {
        self.hash.update((bytes.len() as u64).to_le_bytes());
        self.hash.update(bytes);
    }

    pub fn walk(&mut self, root: &Path, shared: &HashSet<String>) -> io::Result<()> {
        crate::shared::plain_directory(root)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            self.device = root.metadata()?.dev();
        }
        let mut dirs: Vec<_> = shared.iter().collect();
        dirs.sort();
        for dir in dirs {
            self.record(dir.as_bytes());
        }
        self.walk_dir(root, root, shared, None, 0)?;
        if !self.artifacts.is_empty() {
            // Files removed only from the index still belong to the checkout.
            // A staged addition or a gitlink is just as protected as a HEAD path.
            for args in [
                &["ls-files", "--cached", "--stage", "-z"][..],
                &["ls-tree", "-r", "--name-only", "-z", "HEAD"],
            ] {
                let listed = super::probe::read(root, args).map_err(|_| unsafe_path())?;
                self.record(&listed);
                for path in listed.split(|c| *c == 0).filter(|p| !p.is_empty()) {
                    let raw = std::str::from_utf8(path).map_err(|_| unsafe_path())?;
                    let rel = if args[0] == "ls-files" {
                        raw.split_once('\t').ok_or_else(unsafe_path)?.1
                    } else {
                        raw
                    };
                    if let Some(bucket) = artifact_parent(rel) {
                        self.protected.insert(bucket.into());
                    }
                }
            }
        }
        self.artifacts.retain(|name, bucket| {
            bucket.bytes > 0 && !self.protected.contains(name) && !shared_overlap(shared, name)
        });
        Ok(())
    }

    fn walk_dir(
        &mut self,
        root: &Path,
        dir: &Path,
        shared: &HashSet<String>,
        bucket: Option<&str>,
        depth: usize,
    ) -> io::Result<()> {
        if depth > 48 {
            return Err(unsafe_path());
        }
        let mut entries = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
        if depth > 0
            && entries
                .iter()
                .any(|e| e.file_name().eq_ignore_ascii_case(".git"))
        {
            self.nested = true;
            if let Some(key) = bucket {
                self.protected.insert(key.into());
            }
            return Ok(());
        }
        entries.sort_by_key(|a| a.file_name());
        for ent in entries {
            if ent.file_name().eq_ignore_ascii_case(".git") {
                continue;
            }
            let path = ent.path();
            let rel = path
                .strip_prefix(root)
                .map_err(|_| unsafe_path())?
                .to_str()
                .ok_or_else(unsafe_path)?;
            #[cfg(windows)]
            let portable = rel.replace('\\', "/");
            #[cfg(windows)]
            let rel = portable.as_str();
            // On Unix '\' is legal in a filename. Mapping it to '/' could
            // make the preview point to an entirely different directory.
            if rel.contains(['\\', '\r', '\n']) {
                return Err(unsafe_path());
            }
            let meta = path.symlink_metadata()?;
            self.record(rel.as_bytes());
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.dev() != self.device {
                    return Err(unsafe_path());
                }
                self.record(&meta.ino().to_le_bytes());
                self.record(&meta.mode().to_le_bytes());
                self.record(&meta.ctime().to_le_bytes());
                self.record(&meta.ctime_nsec().to_le_bytes());
            }
            #[cfg(windows)]
            let link = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0
            };
            #[cfg(not(windows))]
            let link = meta.is_symlink();
            if shared.contains(rel) {
                self.skipped.push(rel.into());
                if !link {
                    self.physical_shared = true;
                }
                continue;
            }
            if link {
                // Don't remove an enclosing directory containing links either.
                // Package managers often create links in node_modules. They are
                // not followed, so their external targets never count as bytes.
                self.record(b"link");
                if let Some(key) = bucket {
                    self.protected.insert(key.into());
                }
                continue;
            }
            if meta.is_file() {
                self.record(b"file");
                self.record(&meta.len().to_le_bytes());
                self.record(
                    &meta
                        .modified()?
                        .duration_since(UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_nanos()
                        .to_le_bytes(),
                );
                self.bytes = self.bytes.saturating_add(meta.len());
                self.count = self.count.saturating_add(1);
                if let Some(art) = bucket.and_then(|key| self.artifacts.get_mut(key)) {
                    art.bytes = art.bytes.saturating_add(meta.len());
                    art.file_count = art.file_count.saturating_add(1);
                }
            } else if meta.is_dir() {
                self.record(b"dir");
                let next = if bucket.is_none()
                    && ARTIFACT_DIR_NAMES.contains(&rel.rsplit('/').next().unwrap_or(""))
                {
                    self.artifacts.insert(
                        rel.into(),
                        ArtifactDirBreakdown {
                            rel_path: rel.into(),
                            bytes: 0,
                            file_count: 0,
                        },
                    );
                    Some(rel)
                } else {
                    bucket
                };
                self.walk_dir(root, &path, shared, next, depth + 1)?;
            } else {
                return Err(unsafe_path());
            }
        }
        Ok(())
    }
}

fn artifact_parent(rel: &str) -> Option<&str> {
    let mut index = 0;
    for part in rel.split('/') {
        index += part.len();
        if ARTIFACT_DIR_NAMES.contains(&part) {
            return rel.get(..index);
        }
        index += 1;
    }
    None
}
