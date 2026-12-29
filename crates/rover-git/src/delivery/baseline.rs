use super::*;
use std::fs;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Baseline {
    pub source_id: String,
    pub repo_id: String,
    pub head: String,
    pub stamp: String,
    pub(super) shared: Vec<String>,
    pub(super) overlay: Contents,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotProposal {
    pub source_id: String,
    pub stamp: String,
    pub head: String,
    pub branch: String,
    pub paths: Vec<Entry>,
    pub skipped: usize,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub path: String,
    pub tracked: bool,
    pub deleted: bool,
    pub bytes: usize,
}
// The Git tree alone cannot distinguish two branches on the same commit,
// or a directory replaced at the same path. Keep this identity host-side.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Binding {
    pub checkout: (String, String),
    pub head: String,
    pub index: String,
}
pub(super) struct Scan {
    pub binding: Binding,
    pub shared: Vec<String>,
    pub files: Contents,
    pub tracked: BTreeSet<String>,
    pub skipped: usize,
}
impl Scan {
    pub fn stamp(&self, wt: &Worktree) -> GitResult<String> {
        digest(&(
            &wt.id,
            &wt.repo_id,
            &wt.path,
            &self.binding,
            &self.shared,
            &self.tracked,
            &self.files,
        ))
    }
}

pub(super) fn folder_paths(root: &Path, shared: &[String]) -> GitResult<(BTreeSet<String>, usize)> {
    let mut stack = vec![root.to_owned()];
    let mut paths = BTreeSet::new();
    let mut skipped = 0;
    let mut visited = 0;
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(dir).map_err(|_| unsafe_file())? {
            visited += 1;
            if visited > 20_000 {
                return Err(limit());
            }
            let entry = entry.map_err(|_| unsafe_file())?;
            let p = entry.path();
            let rel = p
                .strip_prefix(root)
                .map_err(|_| unsafe_file())?
                .to_str()
                .ok_or_else(unsafe_file)?
                .replace(std::path::MAIN_SEPARATOR, "/");
            let ty = entry.file_type().map_err(|_| unsafe_file())?;
            if ty.is_symlink()
                || excluded(&rel, shared)
                || rel.split('/').any(|p| p.starts_with('.'))
            {
                skipped += 1;
            } else if ty.is_dir() {
                if rel.split('/').count() > 48 {
                    return Err(limit());
                }
                stack.push(p);
            } else if ty.is_file() {
                paths.insert(rel);
            }
        }
    }
    Ok((paths, skipped))
}

pub(super) fn git_paths(output: &[u8]) -> GitResult<BTreeSet<String>> {
    if output.len() > 8 * MAX_FILE {
        return Err(limit());
    }
    std::str::from_utf8(output)
        .map_err(|_| unsafe_file())?
        .split_terminator('\0')
        .map(|p| {
            if p.is_empty() {
                return Err(unsafe_file());
            }
            Ok(p.to_owned())
        })
        .collect()
}

impl GitManager {
    pub async fn source_snapshot(&self, wt: &Worktree) -> GitResult<SnapshotProposal> {
        let scan = self.delivery_scan(wt, None).await?;
        let stamp = scan.stamp(wt)?;
        Ok(SnapshotProposal {
            source_id: wt.id.clone(),
            stamp,
            head: scan.binding.head,
            branch: scan.binding.checkout.1,
            skipped: scan.skipped,
            paths: scan
                .files
                .into_iter()
                .map(|(path, image)| Entry {
                    tracked: scan.tracked.contains(&path),
                    deleted: image.is_none(),
                    bytes: image.map_or(0, |v| v.text.len()),
                    path,
                })
                .collect(),
        })
    }
    pub async fn freeze_delivery(
        &self,
        session: &str,
        wt: &Worktree,
        expected: &str,
        include: Option<&[String]>,
    ) -> GitResult<Baseline> {
        let mut scan = self.delivery_scan(wt, None).await?;
        let stamp = scan.stamp(wt)?;
        if (!expected.is_empty() && expected != stamp) || (include.is_some() && expected.is_empty())
        {
            return Err(changed());
        }
        if let Some(paths) = include {
            let keep = paths.iter().collect::<BTreeSet<_>>();
            if keep.len() != paths.len() || keep.iter().any(|p| !scan.files.contains_key(*p)) {
                return Err(changed());
            }
            scan.files.retain(|path, _| keep.contains(path));
        } else {
            scan.files.retain(|p, _| scan.tracked.contains(p));
        }
        if scan.binding.head.is_empty() && scan.files.is_empty() {
            return Err(GitError::InvalidParams(
                "Select the files to copy from this folder".into(),
            ));
        }
        let baseline = Baseline {
            source_id: wt.id.clone(),
            repo_id: wt.repo_id.clone(),
            head: scan.binding.head,
            stamp,
            shared: scan.shared,
            overlay: scan.files,
        };
        let serialized = serde_json::to_string(&baseline).map_err(|_| changed())?;
        if !self.store.compare_and_set_meta(
            &format!("delivery.base:{session}"),
            None,
            &serialized,
        )? {
            return Err(changed());
        }
        Ok(baseline)
    }
    pub fn delivery_base(&self, session: &str) -> GitResult<Baseline> {
        let raw = self.store.get_meta(&format!("delivery.base:{session}"))?;
        serde_json::from_str(&raw).map_err(|_| changed())
    }
    pub fn delivery_source(&self, repo: &str, workspace: &str) -> GitResult<Worktree> {
        let wt = if workspace.is_empty() {
            self.list_worktrees(repo)?
                .into_iter()
                .find(|w| w.is_main)
                .ok_or_else(changed)?
        } else {
            self.get_worktree(workspace)?
        };
        if wt.repo_id != repo {
            return Err(changed());
        }
        self.check_delivery_root(&wt)?;
        Ok(wt)
    }
    pub(super) async fn delivery_binding(&self, wt: &Worktree) -> GitResult<Binding> {
        self.check_delivery_root(wt)?;
        let checkout = self.delivery_checkout(wt)?;
        let root = Path::new(&wt.path);
        let mut head = String::new();
        let mut index = String::new();
        if wt.git_enabled() {
            head = String::from_utf8(
                self.delivery_git(root, &["rev-parse", "--verify", "HEAD^{commit}"])
                    .await?,
            )
            .map_err(|_| changed())?
            .trim()
            .to_owned();
            if !matches!(head.len(), 40 | 64) || !head.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(changed());
            }
            let entries = self.delivery_git(root, &["ls-files", "-s", "-z"]).await?;
            if entries
                .split(|b| *b == 0)
                .filter(|v| !v.is_empty())
                .any(|entry| {
                    !entry
                        .split(|x| *x == b'\t')
                        .next()
                        .is_some_and(|f| f.ends_with(b" 0"))
                })
            {
                return Err(GitError::Conflict(
                    "Resolve Git index conflicts first".into(),
                ));
            }
            index = hex::encode(Sha256::digest(entries));
        }
        if checkout != self.delivery_checkout(wt)? {
            return Err(changed());
        }
        Ok(Binding {
            checkout,
            head,
            index,
        })
    }

    pub(super) async fn delivery_scan(
        &self,
        wt: &Worktree,
        base: Option<&Baseline>,
    ) -> GitResult<Scan> {
        self.check_delivery_root(wt)?;
        let root = Path::new(&wt.path);
        let mut shared = self.delivery_rules(wt)?;
        if let Some(b) = base {
            if wt.repo_id != b.repo_id || wt.git_enabled() == b.head.is_empty() {
                return Err(changed());
            }
            shared.extend_from_slice(&b.shared);
            shared.sort();
            shared.dedup();
        }
        let binding = self.delivery_binding(wt).await?;
        let mut tracked = BTreeSet::new();
        let (mut paths, mut skipped) = if wt.git_enabled() {
            let origin = base.map_or(binding.head.as_str(), |b| b.head.as_str());
            tracked = git_paths(
                &self
                    .delivery_git(
                        root,
                        &[
                            "diff",
                            "--no-ext-diff",
                            "--no-textconv",
                            "--no-renames",
                            "--name-only",
                            "-z",
                            origin,
                            "--",
                        ],
                    )
                    .await?,
            )?;
            let untracked = git_paths(
                &self
                    .delivery_git(root, &["ls-files", "--others", "--exclude-standard", "-z"])
                    .await?,
            )?;
            (tracked.union(&untracked).cloned().collect(), 0)
        } else {
            let root = root.to_owned();
            let rules = shared.clone();
            tokio::task::spawn_blocking(move || folder_paths(&root, &rules))
                .await
                .map_err(|_| changed())??
        };
        if let Some(b) = base {
            paths.extend(b.overlay.keys().cloned());
        }
        if paths.len() > MAX_PATHS {
            return Err(limit());
        }
        let root = root.to_owned();
        let required = base
            .map(|b| b.overlay.keys().cloned().collect::<BTreeSet<_>>())
            .unwrap_or_default();
        let (files, shared, skipped) = tokio::task::spawn_blocking(move || {
            let mut files = BTreeMap::new();
            let mut bytes = 0;
            for p in paths {
                if excluded(&p, &shared) {
                    if required.contains(&p) {
                        return Err(unsafe_file());
                    }
                    skipped += 1;
                    continue;
                }
                let img = match read_image(&root, &p) {
                    Err(_) if !required.contains(&p) => {
                        skipped += 1;
                        continue;
                    }
                    other => other?,
                };
                bytes += img.as_ref().map_or(0, |i| i.text.len());
                if bytes > MAX_BATCH {
                    return Err(limit());
                }
                files.insert(p, img);
            }
            Ok((files, shared, skipped))
        })
        .await
        .map_err(|_| changed())??;
        if self.delivery_checkout(wt)? != binding.checkout {
            return Err(changed());
        }
        Ok(Scan {
            binding,
            files,
            shared,
            tracked,
            skipped,
        })
    }
    pub async fn verify_source(&self, b: &Baseline) -> GitResult<()> {
        let wt = self.delivery_source(&b.repo_id, &b.source_id)?;
        if self.delivery_scan(&wt, None).await?.stamp(&wt)? != b.stamp {
            return Err(changed());
        }
        Ok(())
    }
    pub(super) async fn original(&self, b: &Baseline, path: &str) -> GitResult<Option<Image>> {
        if excluded(path, &b.shared) {
            return Err(unsafe_file());
        }
        if let Some(img) = b.overlay.get(path) {
            return Ok(img.clone());
        }
        if b.head.is_empty() {
            return Ok(None);
        }
        let wt = self.delivery_source(&b.repo_id, &b.source_id)?;
        let root = Path::new(&wt.path);
        let tree = self
            .delivery_git(root, &["ls-tree", "-l", "-z", &b.head, "--", path])
            .await?;
        if tree.is_empty() {
            return Ok(None);
        }
        let text = std::str::from_utf8(&tree).map_err(|_| unsafe_file())?;
        let (desc, p) = text.split_once('\t').ok_or_else(unsafe_file)?;
        let fields: Vec<_> = desc.split_whitespace().collect();
        if fields.len() != 4
            || fields[1] != "blob"
            || !matches!(fields[0], "100644" | "100755")
            || p.strip_suffix('\0') != Some(path)
            || !fields[3].parse::<usize>().is_ok_and(|n| n <= MAX_FILE)
        {
            return Err(unsafe_file());
        }
        let bytes = self
            .delivery_git(root, &["cat-file", "blob", fields[2]])
            .await?;
        if bytes.len() > MAX_FILE || bytes.contains(&0) {
            return Err(unsafe_file());
        }
        Ok(Some(Image {
            text: String::from_utf8(bytes).map_err(|_| unsafe_file())?,
            executable: cfg!(unix) && fields[0] == "100755",
        }))
    }

    /// An isolated candidate never runs setup hooks or links shared directories.
    /// Worktrees are registered before populating so a partial set stays visible.
    pub async fn copy_baseline(
        &self,
        b: &Baseline,
        branch: &str,
        label: &str,
    ) -> GitResult<Worktree> {
        self.verify_source(b).await?;
        if branch.len() > 120
            || branch.starts_with('-')
            || !safe_path(branch)
            || !branch
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'/' | b'.'))
        {
            return Err(GitError::InvalidParams("Choose a new branch name".into()));
        }
        let source = self.delivery_source(&b.repo_id, &b.source_id)?;
        let dir = Path::new(&self.cfg.data_dir).join("candidates");
        fs::create_dir_all(&dir).map_err(|_| unsafe_file())?;
        let dir = dir.canonicalize().map_err(|_| unsafe_file())?;
        let root = dir.join(rand_hex(12));
        if crate::manager::checkout_paths_overlap(Path::new(&source.path), &root) {
            return Err(unsafe_file());
        }
        let location = root.to_str().ok_or_else(unsafe_file)?;
        if source.git_enabled() {
            self.delivery_git(
                Path::new(&source.path),
                &[
                    "worktree",
                    "add",
                    "--no-checkout",
                    "-b",
                    branch,
                    crate::git_path::argument(&root)?,
                    &b.head,
                ],
            )
            .await?;
        } else {
            fs::create_dir(&root).map_err(|_| unsafe_file())?;
        }
        let mut wt = Worktree {
            id: format!("wt_{}", rand_hex(6)),
            repo_id: b.repo_id.clone(),
            name: label.to_owned(),
            path: location.to_owned(),
            kind: if source.git_enabled() {
                "worktree".into()
            } else {
                "folder".into()
            },
            branch: if source.git_enabled() {
                branch.into()
            } else {
                String::new()
            },
            base_branch: b.head.clone(),
            target_id: "local".into(),
            status: "preparing".into(),
            created_at: crate::manager::now_utc(),
            ..Default::default()
        };
        self.store.upsert_worktree(wt.clone())?;
        if source.git_enabled() {
            self.delivery_git(&root, &["read-tree", &b.head]).await?;
            let list = self
                .delivery_git(&root, &["ls-files", "--stage", "-z"])
                .await?;
            let mut checkout = Vec::new();
            let mut exclude = Vec::new();
            for entry in std::str::from_utf8(&list)
                .map_err(|_| unsafe_file())?
                .split_terminator('\0')
            {
                let (mode, path) = entry.split_once('\t').ok_or_else(unsafe_file)?;
                // Do not materialize submodules, links or shared/secrets in
                // the candidate. Keep their existing index entries intact.
                let buf = if (!mode.starts_with("100644 ") && !mode.starts_with("100755 "))
                    || excluded(path, &b.shared)
                {
                    &mut exclude
                } else {
                    &mut checkout
                };
                buf.extend_from_slice(path.as_bytes());
                buf.push(0);
            }
            if !exclude.is_empty() {
                self.run_git(
                    &root,
                    &[
                        "--literal-pathspecs",
                        "-c",
                        "core.hooksPath=/dev/null",
                        "update-index",
                        "--skip-worktree",
                        "-z",
                        "--stdin",
                    ],
                    Some(&exclude),
                    &[],
                    Duration::from_secs(60),
                )
                .await?;
            }
            if !checkout.is_empty() {
                self.run_git(
                    &root,
                    &[
                        "--literal-pathspecs",
                        "-c",
                        "core.hooksPath=/dev/null",
                        "checkout-index",
                        "-z",
                        "--stdin",
                    ],
                    Some(&checkout),
                    &[],
                    Duration::from_secs(60),
                )
                .await?;
            }
        }
        for (path, image) in &b.overlay {
            if excluded(path, &b.shared) {
                return Err(unsafe_file());
            }
            // Fresh host-owned checkout only, before any agent starts.
            let before = read_image(&root, path)?;
            if before != *image {
                journal::publish(&root, path, &before, image)?;
            }
        }
        // Only the local copy is marked ready for identity checks. The store
        // must not show this checkout until every copied byte is verified.
        wt.status = "ready".into();
        let scan = self.delivery_scan(&wt, Some(b)).await?;
        if scan.binding.head != b.head || scan.files != b.overlay {
            return Err(changed());
        }
        self.store.upsert_worktree(wt.clone())?;
        self.get_worktree(&wt.id)
    }
}
