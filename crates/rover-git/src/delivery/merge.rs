use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Choice {
    pub worktree_id: String,
    pub hunks: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    pub id: String,
    pub path: String,
    pub kind: &'static str,
    pub line: usize,
    pub removed: String,
    pub inserted: String,
    pub additions: usize,
    pub deletions: usize,
    #[serde(skip)]
    end: usize,
    #[serde(skip)]
    executable: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    pub worktree_id: String,
    pub revision: String,
    pub head: String,
    pub hunks: Vec<Hunk>,
    pub skipped: usize,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Composition {
    pub target_id: String,
    pub target_branch: String,
    #[serde(skip)]
    pub(super) binding: baseline::Binding,
    pub revision: String,
    pub conflicts: Vec<String>,
    pub hunks: Vec<Hunk>,
    pub checks: Vec<String>,
    #[serde(skip)]
    pub(super) updates: Vec<Update>,
    #[serde(skip)]
    pub sources: BTreeMap<String, (String, usize)>,
}
#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Update {
    pub path: String,
    pub before: Option<Image>,
    pub after: Option<Image>,
}

#[derive(Debug, PartialEq, Eq)]
struct Block(usize, usize, usize, usize);

// Minimal line edits on a bounded LCS matrix. Large replacements stay as one
// selectable hunk. Never reconstruct the file from normalized newlines.
fn blocks(before: &[&str], after: &[&str]) -> Vec<Block> {
    let start = before.iter().zip(after).take_while(|(x, y)| x == y).count();
    let tail = before[start..]
        .iter()
        .rev()
        .zip(after[start..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let m = before.len() - tail - start;
    let n = after.len() - tail - start;
    if m == 0 && n == 0 {
        return Vec::new();
    }
    if m == 0 || n == 0 || (m + 1).saturating_mul(n + 1) > 1_500_000 {
        return vec![Block(start, start + m, start, start + n)];
    }
    let mut matrix = vec![0u32; (m + 1) * (n + 1)];
    let at = |i: usize, j: usize| i * (n + 1) + j;
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            matrix[at(i, j)] = if before[start + i] == after[start + j] {
                1 + matrix[at(i + 1, j + 1)]
            } else {
                matrix[at(i + 1, j)].max(matrix[at(i, j + 1)])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::new();
    while i < m || j < n {
        if i < m && j < n && before[start + i] == after[start + j] {
            i += 1;
            j += 1;
            continue;
        }
        let (a, b) = (i, j);
        while (i < m || j < n) && !(i < m && j < n && before[start + i] == after[start + j]) {
            if j == n || i < m && matrix[at(i + 1, j)] >= matrix[at(i, j + 1)] {
                i += 1
            } else {
                j += 1
            }
        }
        out.push(Block(start + a, start + i, start + b, start + j));
    }
    out
}

pub(super) fn diff(
    wt: &str,
    path: &str,
    left: &Option<Image>,
    right: &Option<Image>,
) -> GitResult<Vec<Hunk>> {
    if left == right {
        return Ok(vec![]);
    }
    let id = digest(&(wt, path, left, right))?;
    let old = left
        .as_ref()
        .map(|i| i.text.as_str())
        .unwrap_or_default()
        .split_inclusive('\n')
        .collect::<Vec<_>>();
    let new = right
        .as_ref()
        .map(|i| i.text.as_str())
        .unwrap_or_default()
        .split_inclusive('\n')
        .collect::<Vec<_>>();
    let kind = match (left, right) {
        (None, _) => "add",
        (_, None) => "delete",
        (Some(a), Some(b)) if a.executable != b.executable => "mode",
        _ => "edit",
    };
    let changes = if kind == "edit" {
        blocks(&old, &new)
    } else {
        vec![Block(0, old.len(), 0, new.len())]
    };
    if changes.len() > 512 {
        return Err(limit());
    }
    changes
        .into_iter()
        .map(|Block(a, b, c, d)| {
            Ok(Hunk {
                id: digest(&(&id, a, b, c, d))?,
                path: path.into(),
                kind,
                line: a + 1,
                end: b,
                removed: old[a..b].concat(),
                inserted: new[c..d].concat(),
                additions: d - c,
                deletions: b - a,
                executable: right.as_ref().is_some_and(|i| i.executable),
            })
        })
        .collect()
}
pub(super) fn combine(base: &Option<Image>, edits: &mut [Hunk]) -> Option<Option<Image>> {
    if edits.is_empty() {
        return Some(base.clone());
    }
    if edits.iter().any(|h| h.kind != "edit") {
        let h = &edits[0];
        return if edits.len() > 1 {
            None
        } else if h.kind == "delete" {
            Some(None)
        } else {
            Some(Some(Image {
                text: h.inserted.clone(),
                executable: h.executable,
            }))
        };
    }
    let image = base.as_ref()?;
    let lines = image.text.split_inclusive('\n').collect::<Vec<_>>();
    edits.sort_by_key(|h| h.line);
    let mut text = String::new();
    let mut offset = 0;
    let mut last = 0;
    for h in edits {
        let start = h.line - 1;
        if start < offset
            || h.line == last
            || h.end > lines.len()
            || lines[start..h.end].concat() != h.removed
        {
            return None;
        }
        text.push_str(&lines[offset..start].concat());
        text.push_str(&h.inserted);
        offset = h.end;
        last = h.line;
        if text.len() > MAX_FILE {
            return None;
        }
    }
    text.push_str(&lines[offset..].concat());
    if text.len() > MAX_FILE {
        return None;
    }
    Some(Some(Image {
        text,
        executable: image.executable,
    }))
}

impl GitManager {
    pub async fn compare_candidate(&self, b: &Baseline, wt: &Worktree) -> GitResult<Comparison> {
        let scan = self.delivery_scan(wt, Some(b)).await?;
        let revision = scan.stamp(wt)?;
        let mut hunks = Vec::new();
        let mut bytes = 0;
        let mut skipped = scan.skipped;
        for (path, now) in scan.files {
            let old = match self.original(b, &path).await {
                Err(GitError::PermissionDenied(_)) => {
                    skipped += 1;
                    continue;
                }
                other => other?,
            };
            let next = diff(&wt.id, &path, &old, &now)?;
            bytes += next
                .iter()
                .map(|h| h.removed.len() + h.inserted.len())
                .sum::<usize>();
            if bytes > MAX_BATCH || hunks.len() + next.len() > 2048 {
                return Err(limit());
            }
            hunks.extend(next);
        }
        Ok(Comparison {
            worktree_id: wt.id.clone(),
            head: scan.binding.head,
            revision,
            hunks,
            skipped,
        })
    }

    /// No app-supplied patches. Rebuild the exact selected hunks and recheck
    /// the target as well as every participating source and index on apply.
    pub async fn compose_delivery(
        &self,
        b: &Baseline,
        target: &Worktree,
        choices: &[Choice],
    ) -> GitResult<Composition> {
        if choices.is_empty() || choices.len() > 8 {
            return Err(changed());
        }
        let current = self.delivery_scan(target, Some(b)).await?;
        let target_stamp = current.stamp(target)?;
        let mut selected: BTreeMap<String, Vec<Hunk>> = BTreeMap::new();
        let mut stamps = BTreeMap::new();
        let mut seen = BTreeSet::new();
        let mut size = 0;
        for choice in choices {
            let id = &choice.worktree_id;
            if &target.id == id
                || choice.hunks.is_empty()
                || choice.hunks.len() > 2048
                || stamps.contains_key(id)
            {
                return Err(changed());
            }
            let wt = self.delivery_source(&b.repo_id, id)?;
            let comparison = self.compare_candidate(b, &wt).await?;
            stamps.insert(id.clone(), (comparison.revision, comparison.skipped));
            let mut requested = choice.hunks.iter().collect::<BTreeSet<_>>();
            if requested.len() != choice.hunks.len() {
                return Err(changed());
            }
            for h in comparison.hunks {
                if requested.remove(&h.id) {
                    size += h.removed.len() + h.inserted.len();
                    if size > MAX_BATCH || !seen.insert(h.id.clone()) {
                        return Err(limit());
                    }
                    selected.entry(h.path.clone()).or_default().push(h);
                }
            }
            if !requested.is_empty() {
                return Err(changed());
            }
        }
        let mut updates = Vec::new();
        let mut hunks = Vec::new();
        let mut conflicts = Vec::new();
        let mut checks = vec!["source".into(), "index".into(), "text".into()];
        let mut bytes = 0;
        for (path, mut edits) in selected {
            if excluded(&path, &current.shared) {
                return Err(unsafe_file());
            }
            let original = self.original(b, &path).await?;
            let before = read_image(Path::new(&target.path), &path)?;
            // Never approximate a match in a moving file. Other files, and the
            // target's existing index, remain untouched.
            let Some(after) = combine(&original, &mut edits) else {
                conflicts.push(path);
                continue;
            };
            if before == after {
                continue;
            }
            if before != original
                || after.as_ref().is_some_and(|v| {
                    v.text
                        .lines()
                        .any(|ln| ln.starts_with("<<<<<<< ") || ln.starts_with(">>>>>>> "))
                })
            {
                conflicts.push(path);
                continue;
            }
            if let Some(post) = &after {
                if path.to_ascii_lowercase().ends_with(".json") {
                    if serde_json::from_str::<serde_json::Value>(&post.text).is_err() {
                        conflicts.push(path);
                        continue;
                    }
                    if !checks.iter().any(|s| s == "json") {
                        checks.push("json".into())
                    }
                }
            }
            bytes += before.as_ref().map_or(0, |i| i.text.len())
                + after.as_ref().map_or(0, |i| i.text.len());
            if bytes > MAX_BATCH {
                return Err(limit());
            }
            hunks.extend(diff(&target.id, &path, &before, &after)?);
            updates.push(Update {
                path,
                before,
                after,
            });
        }
        let revision = digest(&(
            &b.stamp,
            &target.id,
            &target_stamp,
            &stamps,
            seen,
            &updates,
            &conflicts,
        ))?;
        Ok(Composition {
            sources: stamps,
            target_id: target.id.clone(),
            target_branch: current.binding.checkout.1.clone(),
            binding: current.binding,
            revision,
            conflicts,
            hunks,
            updates,
            checks,
        })
    }
}
