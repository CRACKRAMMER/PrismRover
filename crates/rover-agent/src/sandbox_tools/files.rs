//! Bounded tools for the built-in provider. Project files are data, never
//! streams. All reads use the same descriptor checks as the workbench.
use super::{resolve_confined, Path, Value};
use sha2::{Digest, Sha256};
use std::path::{Component, PathBuf};

const MAX_FILE: usize = rover_git::fs::MAX_READ_FILE_BYTES;
const MAX_OUTPUT: usize = 32 * 1024;
const MAX_VISITS: usize = 20000;
const MAX_SEARCH_BYTES: usize = 64 * 1024 * 1024;
const MAX_HITS: usize = 100;

fn root(path: &Path) -> Result<PathBuf, String> {
    let real = path.canonicalize().map_err(|_| "worktree unavailable")?;
    if !real.is_dir()
        || path
            .symlink_metadata()
            .map_err(|_| "worktree unavailable")?
            .is_symlink()
    {
        return Err("worktree location changed".into());
    }
    #[cfg(unix)]
    if path.is_absolute() && real != path {
        return Err("worktree location changed".into());
    }
    Ok(real)
}

fn relative<'a>(root: &Path, file: &'a Path) -> Result<&'a str, String> {
    file.strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "invalid project file".into())
}

fn utf8(bytes: Vec<u8>) -> Result<String, String> {
    if bytes.contains(&0) {
        return Err("expected a UTF-8 text file".to_owned());
    }
    String::from_utf8(bytes).map_err(|_| "expected a UTF-8 text file".into())
}

fn text(root: &Path, rel: &str, limit: usize) -> Result<String, String> {
    utf8(
        rover_git::read_regular_file(root, rel, limit)
            .map_err(|_| "cannot read ordinary project file within size limit")?,
    )
}

#[derive(Default)]
struct Output {
    data: String,
    hits: usize,
    truncated: bool,
}
impl Output {
    fn append(&mut self, line: &str) {
        let cap = MAX_OUTPUT.saturating_sub(self.data.len());
        if line.len() > cap {
            self.data.push_str(&line[..line.floor_char_boundary(cap)]);
            self.truncated = true;
        } else {
            self.data.push_str(line);
        }
    }
    fn finish(mut self) -> String {
        if self.truncated {
            self.data.push_str("\n...[truncated]\n");
        }
        self.data
    }
}

fn read(root: &Path, path: &Path, args: &Value) -> Result<String, String> {
    let source = text(root, relative(root, path)?, MAX_FILE)?;
    let start = args["startLine"].as_u64().unwrap_or(1).max(1);
    let end = args["endLine"].as_u64().unwrap_or(u64::MAX);
    let mut out = Output::default();
    for (i, line) in source.lines().enumerate() {
        let number = i as u64 + 1;
        if number > end {
            break;
        }
        if number >= start {
            out.append(&format!("{number}: "));
            out.append(line);
            out.append("\n");
            if out.truncated {
                break;
            }
        }
    }
    Ok(out.finish())
}

fn list(dir: &Path) -> Result<String, String> {
    let mut names = Vec::new();
    let mut out = Output::default();
    for entry in dir.read_dir().map_err(|_| "directory unavailable")? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.eq_ignore_ascii_case(".git") {
            continue;
        }
        if names.len() >= 2048 {
            out.truncated = true;
            break;
        }
        let kind = entry.file_type().map_err(|_| "unknown file type")?;
        names.push(if kind.is_dir() {
            format!("{name}/")
        } else {
            name
        });
    }
    names.sort();
    out.append(&names.join("\n"));
    Ok(out.finish())
}

fn search(root: &Path, dir: &Path, query: &str) -> Result<String, String> {
    if query.len() > 2048 || query.is_empty() {
        return Err("a non-empty search up to 2048 bytes is required".into());
    }
    let re = regex::Regex::new(query)
        .or_else(|_| regex::Regex::new(&regex::escape(query)))
        .map_err(|_| "invalid search pattern")?;
    let mut stack = vec![dir.to_path_buf()];
    let mut remaining = MAX_VISITS;
    let mut bytes = MAX_SEARCH_BYTES;
    let mut out = Output::default();
    'walk: while let Some(file) = stack.pop() {
        let Ok(meta) = file.symlink_metadata() else {
            continue;
        };
        if meta.is_dir() {
            let Ok(entries) = file.read_dir() else {
                continue;
            };
            for entry in entries.flatten() {
                if remaining == 0 {
                    out.truncated = true;
                    break 'walk;
                }
                remaining -= 1;
                let name = entry.file_name();
                if name.eq_ignore_ascii_case(".git") || name == "node_modules" || name == "target" {
                    continue;
                }
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_dir() || kind.is_file() {
                    stack.push(entry.path());
                }
            }
        } else if meta.is_file() && meta.len() <= 2 * 1024 * 1024 {
            if meta.len() > bytes as u64 {
                out.truncated = true;
                break;
            }
            let Ok(rel) = relative(root, &file) else {
                continue;
            };
            let Ok(raw) = rover_git::read_regular_file(root, rel, bytes.min(2 * 1024 * 1024))
            else {
                continue;
            };
            bytes -= raw.len();
            let Ok(raw) = utf8(raw) else { continue };
            for (i, line) in raw.lines().enumerate() {
                if re.is_match(line) {
                    if out.hits >= MAX_HITS {
                        out.truncated = true;
                        break 'walk;
                    }
                    if out.hits > 0 {
                        out.append("\n");
                    }
                    out.hits += 1;
                    out.append(&format!("{}:{}: ", rel.replace('\\', "/"), i + 1));
                    out.append(line.trim());
                    if out.truncated {
                        break 'walk;
                    }
                }
            }
        }
    }
    if !out.truncated && out.data.is_empty() {
        Ok("no matches".into())
    } else {
        Ok(out.finish())
    }
}

pub(super) async fn inspect(worktree: &Path, tool: &str, args: &Value) -> Result<String, String> {
    static READS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let permit = READS
        .acquire()
        .await
        .map_err(|_| "file workers unavailable")?;
    let path = worktree.to_owned();
    let name = tool.to_owned();
    let args = args.clone();
    tokio::task::spawn_blocking(move || {
        let _hold = permit;
        let root = root(&path)?;
        let rel = args["path"].as_str().unwrap_or(".");
        let path = resolve_confined(&root, rel)?;
        match name.as_str() {
            "read_file" => read(&root, &path, &args),
            "list_dir" => list(&path),
            "grep_search" => search(
                &root,
                &path,
                args["query"].as_str().ok_or("query is required")?,
            ),
            _ => Err("unknown file tool".into()),
        }
    })
    .await
    .map_err(|_| "file worker unavailable")?
}

/// Bind the read and transformed bytes before a permission wait, not after.
/// Even full replacements compare their original version on publication.
pub(crate) struct Edit {
    root: PathBuf,
    rel: String,
    revision: Option<String>,
    updated: String,
}

impl Edit {
    pub(crate) fn prepare(worktree: &Path, args: &Value) -> Result<Self, String> {
        let root = root(worktree)?;
        let path = args["path"]
            .as_str()
            .ok_or("path is required")?
            .replace('\\', "/");
        let p = Path::new(&path);
        if path.trim() != path
            || path.is_empty()
            || path.ends_with('/')
            || !p
                .components()
                .all(|c| matches!(c, Component::CurDir | Component::Normal(_)))
        {
            return Err("expected a relative file path".into());
        }
        let rel = p
            .components()
            .filter(|c| !matches!(c, Component::CurDir))
            .collect::<PathBuf>();
        let rel = rel
            .to_str()
            .filter(|s| !s.is_empty())
            .ok_or("path is required")?
            .replace('\\', "/");
        let base = match rover_git::read_regular_file(&root, &rel, MAX_FILE) {
            Ok(bytes) => Some(utf8(bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            _ => return Err("edit requires an ordinary text file inside the project".into()),
        };
        let updated = if let Some(content) = args["content"].as_str() {
            if !args["oldText"].is_null() || !args["newText"].is_null() {
                return Err("choose replacement or full content".into());
            }
            content.to_owned()
        } else {
            let old = args["oldText"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("oldText or content is required")?;
            let new = args["newText"].as_str().ok_or("newText is required")?;
            let existing = base.as_ref().ok_or("file not found")?;
            let first = existing.find(old).ok_or("oldText not found")?;
            // match_indices skips overlapping occurrences, such as AAA in AAAA.
            if existing.rfind(old) != Some(first) {
                return Err("ambiguous edit, include more surrounding text".into());
            }
            existing.replacen(old, new, 1)
        };
        if updated.contains('\0') || updated.len() > MAX_FILE {
            return Err("edit exceeds text limit".into());
        }
        let revision = base.map(|text| hex::encode(Sha256::digest(text.as_bytes())));
        Ok(Self {
            root,
            rel,
            revision,
            updated,
        })
    }

    pub(crate) fn publish(self) -> Result<String, String> {
        rover_git::save_regular_file(
            &self.root,
            &self.rel,
            self.updated.as_bytes(),
            self.revision.is_none(),
            self.revision.as_deref(),
        )
        .map_err(|e| e.to_string())?;
        Ok(format!(
            "wrote {} bytes to {}",
            self.updated.len(),
            self.rel
        ))
    }
}
