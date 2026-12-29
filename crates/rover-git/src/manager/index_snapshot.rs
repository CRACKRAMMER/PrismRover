//! Compute the staged tree without refreshing the user's real index.
//!
//! Even GIT_OPTIONAL_LOCKS=0 does not prevent write-tree from rewriting the
//! cache-tree extension. Use the index belonging to this checkout (which can
//! be linked), and hold its private copy through Git's exit.
use super::{GitError, GitManager, GitResult};
use std::{
    fs::File,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};

const LIMIT: u64 = 128 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(15);

fn copy_index(git_dir: &Path) -> io::Result<tempfile::TempDir> {
    crate::shared::plain_directory(git_dir)?;
    let staging = tempfile::Builder::new().prefix("prover-stage-").tempdir()?;
    let input = match crate::confined::open(git_dir, "index") {
        // A new repository may not have an index yet.
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(staging),
        result => result?,
    };
    let len = input.metadata()?.len();
    if len > LIMIT {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    let mut output = File::create_new(staging.path().join("index"))?;
    if io::copy(&mut input.take(LIMIT + 1), &mut output)? != len {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(staging)
}

impl GitManager {
    pub async fn staged_tree(&self, dir: &Path) -> GitResult<String> {
        let path = self
            .run_git(
                dir,
                &["rev-parse", "--absolute-git-dir"],
                None,
                &[("GIT_NO_LAZY_FETCH", "1")],
                TIMEOUT,
            )
            .await?;
        let admin = PathBuf::from(path.trim_end_matches(['\r', '\n']));
        if !admin.is_absolute() {
            return Err(GitError::InvalidParams("index location unavailable".into()));
        }
        let staged = tokio::task::spawn_blocking(move || copy_index(&admin))
            .await
            .map_err(|_| GitError::Fs("could not snapshot index".into()))?
            .map_err(|_| GitError::Fs("cannot read staged files safely".into()))?;
        let index = staged.path().join("index");
        let hash = self
            .run_git(
                dir,
                &[
                    "-c",
                    "core.splitIndex=false",
                    "-c",
                    "core.fsmonitor=false",
                    "write-tree",
                ],
                None,
                &[
                    (
                        "GIT_INDEX_FILE",
                        index
                            .to_str()
                            .ok_or_else(|| GitError::Fs("invalid temporary path".into()))?,
                    ),
                    ("GIT_OPTIONAL_LOCKS", "0"),
                    ("GIT_NO_LAZY_FETCH", "1"),
                ],
                TIMEOUT,
            )
            .await?;
        let id = hash.trim();
        if !matches!(id.len(), 40 | 64) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(GitError::Conflict(
                "could not verify the staged tree".into(),
            ));
        }
        Ok(id.to_owned())
    }
}
