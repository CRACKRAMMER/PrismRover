//! A Git add of an unmerged path replaces every index stage. Require an
//! explicit path and reject leftover conflict markers before doing so.
use super::{GitError, GitManager, GitResult};
use std::{path::Path, time::Duration};
const LOCAL: &[(&str, &str)] = &[("GIT_NO_LAZY_FETCH", "1"), ("GIT_LITERAL_PATHSPECS", "1")];

fn marker_line(line: &[u8], width: usize) -> bool {
    let Some(ch @ (b'<' | b'=' | b'>' | b'|')) = line.first().copied() else {
        return false;
    };
    line.len() >= width
        && line.get(width).is_none_or(u8::is_ascii_whitespace)
        && line[..width].iter().all(|b| *b == ch)
}
fn unresolved() -> GitError {
    GitError::Conflict(
        "cannot verify conflict resolution. Save the file and review it in Git.".into(),
    )
}
impl GitManager {
    pub(super) async fn check_resolution(&self, dir: &Path, paths: &[String]) -> GitResult<()> {
        let mut args = vec!["ls-files", "--unmerged", "-z", "--"];
        args.extend(paths.iter().map(String::as_str));
        let records = self
            .run_git_limited(dir, &args, None, LOCAL, Duration::from_secs(10), 512 * 1024)
            .await?;
        if records.is_empty() {
            return Ok(());
        }
        let [path] = paths else {
            return Err(GitError::Conflict(
                "stage each resolved conflict separately".into(),
            ));
        };
        if records
            .split_terminator('\0')
            .any(|r| r.split_once('\t').is_none_or(|(_, p)| p != path))
        {
            return Err(unresolved());
        }
        let attribute = self
            .run_git(
                dir,
                &["check-attr", "-z", "conflict-marker-size", "--", path],
                None,
                LOCAL,
                Duration::from_secs(10),
            )
            .await?;
        let width = attribute
            .split_terminator('\0')
            .nth(2)
            .ok_or_else(unresolved)?
            .parse::<usize>()
            .ok()
            .filter(|v| *v > 0)
            .unwrap_or(7);
        let root = dir.to_owned();
        let path = path.clone();
        tokio::task::spawn_blocking(move || {
            let bytes = match crate::confined::read(&root, &path, 8 * 1024 * 1024) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()), // user chose deletion
                Err(_) => return Err(unresolved()),
            };
            if !bytes.contains(&0)
                && bytes
                    .split(|&c| c == b'\n')
                    .any(|line| marker_line(line, width))
            {
                return Err(GitError::Conflict(
                    "conflict markers remain. Resolve and save the file before staging.".into(),
                ));
            }
            Ok(())
        })
        .await
        .map_err(|_| unresolved())?
    }
}

#[cfg(test)]
mod tests {
    use super::marker_line;
    #[test]
    fn recognises_diff3_and_custom_width_without_matching_normal_text() {
        for text in ["<<<<<<< HEAD", "||||||| base", "=======\r", ">>>>>>> main"] {
            assert!(marker_line(text.as_bytes(), 7));
        }
        assert!(!marker_line(b"===== heading", 7));
        assert!(!marker_line(b"=======heading", 7));
        assert!(!marker_line(b"=========", 7));
        assert!(marker_line(b"=========", 9));
        assert!(!marker_line(b"=========", usize::MAX));
    }
}
