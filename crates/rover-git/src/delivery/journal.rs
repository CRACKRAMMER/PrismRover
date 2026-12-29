use super::merge::Update;
use super::*;
use crate::manager::CheckoutExclusiveGuard;
use rover_store::StoreError;
#[cfg(unix)]
use std::io::Read;
use std::io::Write;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    id: String,
    revision: String,
    root: String,
    workspace: String,
    // Pre-binding receipts remain inspectable, but cannot prove which
    // physical checkout or branch was authorized for a reverse write.
    #[serde(default)]
    binding: Option<baseline::Binding>,
    status: String,
    entries: Vec<Update>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryReceipt {
    pub id: String,
    pub revision: String,
    pub target_id: String,
    pub status: String,
    pub files: Vec<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub receipt: DeliveryReceipt,
    pub original: Vec<String>,
    pub written: Vec<String>,
    pub conflicts: Vec<String>,
    pub blocked: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorePreview {
    pub revision: String,
    pub receipt_id: String,
    pub target_id: String,
    pub target_branch: String,
    pub head: String,
    pub hunks: Vec<merge::Hunk>,
    pub unchanged: Vec<String>,
}
impl Journal {
    fn receipt(&self) -> DeliveryReceipt {
        DeliveryReceipt {
            id: self.id.clone(),
            revision: self.revision.clone(),
            target_id: self.workspace.clone(),
            status: self.status.clone(),
            files: self.entries.iter().map(|v| v.path.clone()).collect(),
        }
    }
    fn reverse_revision(&self, session: &str, current: &Recovery) -> GitResult<String> {
        digest(&("delivery.reverse.v1", session, self, current))
    }
    fn inspect(&self, root: &Path) -> Recovery {
        let mut view = Recovery {
            receipt: self.receipt(),
            original: Vec::new(),
            written: Vec::new(),
            conflicts: Vec::new(),
            blocked: None,
        };
        for u in &self.entries {
            let group = match read_image(root, &u.path) {
                Ok(ref v) if v == &u.before => &mut view.original,
                Ok(ref v) if v == &u.after => &mut view.written,
                _ => &mut view.conflicts,
            };
            group.push(u.path.clone());
        }
        view
    }
}

fn io_error(_: std::io::Error) -> GitError {
    GitError::Fs("Failed to publish file. Check the delivery log.".into())
}
#[cfg(unix)]
fn unix_error(_: rustix::io::Errno) -> GitError {
    changed()
}

/// Hold an open handle to the destination directory throughout. Never follow
/// a substituted parent link, never replace a file another writer just created.
#[cfg(unix)]
fn commit(root: &Path, path: &str, before: &Option<Image>, after: &Option<Image>) -> GitResult<()> {
    use rustix::fs::{linkat, mkdirat, openat, renameat, unlinkat, AtFlags, Mode, OFlags};
    use std::{
        fs::File,
        os::unix::fs::{MetadataExt, PermissionsExt},
    };
    let mut parent = File::open(root).map_err(io_error)?;
    let mut parts = path.split('/');
    let name = parts.next_back().ok_or_else(unsafe_file)?;
    let open = |dir: &File, part: &str| {
        openat(
            dir,
            part,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
    };
    for part in parts {
        let fd = match open(&parent, part) {
            Err(rustix::io::Errno::NOENT) if before.is_none() => {
                mkdirat(&parent, part, Mode::from_bits_truncate(0o700)).map_err(unix_error)?;
                open(&parent, part).map_err(unix_error)?
            }
            other => other.map_err(unix_error)?,
        };
        parent = File::from(fd);
    }
    let tmp = format!(".prism-delivery-{}", rand_hex(16));
    let saved = format!("{tmp}-old");
    let flags = AtFlags::empty();
    let discard = |p: &str| unlinkat(&parent, p, flags);
    let link = |p: &str| linkat(&parent, p, &parent, name, flags);
    let mut file = if after.is_some() {
        Some(File::from(
            openat(
                &parent,
                tmp.as_str(),
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::from_bits_truncate(0o600),
            )
            .map_err(unix_error)?,
        ))
    } else {
        None
    };
    let mut operation = || -> GitResult<()> {
        let mut mode = 0o600;
        if before.is_some() {
            let old = File::from(
                openat(
                    &parent,
                    name,
                    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK,
                    Mode::empty(),
                )
                .map_err(unix_error)?,
            );
            mode = old.metadata().map_err(io_error)?.mode() & 0o777;
        }
        if let (Some(data), Some(out)) = (after, file.as_mut()) {
            out.write_all(data.text.as_bytes()).map_err(io_error)?;
            if !data.executable {
                mode &= !0o111;
            } else if mode & 0o111 == 0 {
                mode |= 0o100;
            }
            out.set_permissions(std::fs::Permissions::from_mode(mode))
                .map_err(io_error)?;
            out.sync_all().map_err(io_error)?;
        }
        if let Some(expected) = before {
            renameat(&parent, name, &parent, saved.as_str()).map_err(unix_error)?;
            let valid = (|| {
                let orig = File::from(
                    openat(
                        &parent,
                        saved.as_str(),
                        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                        Mode::empty(),
                    )
                    .ok()?,
                );
                let m = orig.metadata().ok()?;
                if !m.is_file()
                    || m.nlink() != 1
                    || m.len() != expected.text.len() as u64
                    || ((m.mode() & 0o111 != 0) != expected.executable)
                {
                    return None;
                }
                let mut bytes = Vec::new();
                orig.take(MAX_FILE as u64 + 1)
                    .read_to_end(&mut bytes)
                    .ok()?;
                (bytes == expected.text.as_bytes()).then_some(())
            })()
            .is_some();
            if !valid {
                if link(&saved).is_ok() {
                    let _ = discard(&saved);
                }
                return Err(changed());
            }
        }
        if after.is_some() && link(&tmp).is_err() {
            if before.is_some() && link(&saved).is_ok() {
                let _ = discard(&saved);
            }
            return Err(changed());
        }
        if before.is_some() {
            discard(&saved).map_err(unix_error)?;
        }
        Ok(())
    };
    let result = operation();
    if file.is_some() {
        discard(&tmp).map_err(unix_error)?;
    }
    result?;
    parent.sync_all().map_err(io_error)
}

#[cfg(not(unix))]
fn commit(root: &Path, path: &str, before: &Option<Image>, after: &Option<Image>) -> GitResult<()> {
    use std::fs;
    let target = root.join(path);
    let parent = target.parent().ok_or_else(unsafe_file)?;
    fs::create_dir_all(parent).map_err(io_error)?;
    if parent.canonicalize().map_err(io_error)? != parent {
        return Err(unsafe_file());
    }
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(io_error)?;
    if let Some(data) = after {
        tmp.write_all(data.text.as_bytes()).map_err(io_error)?;
        tmp.as_file().sync_all().map_err(io_error)?;
    }
    let parked = format!(".prism-delivery-{}", rand_hex(16));
    let backup = parent.join(&parked);
    if before.is_some() {
        fs::rename(&target, &backup).map_err(io_error)?;
        if read_image(parent, &parked).as_ref().ok() != Some(before) {
            if fs::hard_link(&backup, &target).is_ok() {
                let _ = fs::remove_file(backup);
            }
            return Err(changed());
        }
    }
    if after.is_some() && tmp.persist_noclobber(&target).is_err() {
        if before.is_some() && fs::hard_link(&backup, &target).is_ok() {
            let _ = fs::remove_file(backup);
        }
        return Err(changed());
    }
    if before.is_some() {
        fs::remove_file(&backup).map_err(io_error)?;
    }
    Ok(())
}
pub(super) fn publish(
    root: &Path,
    path: &str,
    before: &Option<Image>,
    after: &Option<Image>,
) -> GitResult<()> {
    if &read_image(root, path)? != before {
        return Err(changed());
    }
    commit(root, path, before, after)?;
    if &read_image(root, path)? != after {
        return Err(changed());
    }
    #[cfg(test)]
    super::delivery_tests::stop_after_publish_if_armed();
    Ok(())
}

impl GitManager {
    fn delivery_log(&self, session: &str) -> GitResult<Option<(String, Journal)>> {
        match self.store.get_meta(&format!("delivery.latest:{session}")) {
            Err(StoreError::NotFound) => Ok(None),
            Err(e) => Err(e.into()),
            Ok(data) => {
                let log = serde_json::from_str(&data).map_err(|_| changed())?;
                Ok(Some((data, log)))
            }
        }
    }
    fn save_delivery_log(
        &self,
        session: &str,
        previous: Option<&str>,
        log: &Journal,
    ) -> GitResult<String> {
        let value = serde_json::to_string(log).map_err(|_| changed())?;
        if !self.store.compare_and_set_meta(
            &format!("delivery.latest:{session}"),
            previous,
            &value,
        )? {
            return Err(changed());
        }
        Ok(value)
    }
    async fn recovery_state(&self, log: &Journal, wt: &Worktree) -> GitResult<Recovery> {
        let blocked = |why| Recovery {
            receipt: log.receipt(),
            original: Vec::new(),
            written: Vec::new(),
            conflicts: Vec::new(),
            blocked: Some(why),
        };
        let Some(expected) = &log.binding else {
            return Ok(blocked("legacy"));
        };
        if digest(&wt.path)? != log.root || self.delivery_checkout(wt)? != expected.checkout {
            return Ok(blocked("checkout"));
        }
        let rules = self.delivery_rules(wt)?;
        if log
            .entries
            .iter()
            .any(|entry| excluded(&entry.path, &rules))
        {
            return Ok(blocked("protected"));
        }
        let binding = self.delivery_binding(wt).await?;
        if &binding != expected {
            return Ok(blocked(if binding.checkout != expected.checkout {
                "checkout"
            } else if binding.head != expected.head {
                "head"
            } else {
                "index"
            }));
        }
        Ok(log.inspect(Path::new(&wt.path)))
    }
    pub async fn inspect_delivery(&self, session: &str) -> GitResult<Option<Recovery>> {
        let Some((_, log)) = self.delivery_log(session)? else {
            return Ok(None);
        };
        // Later work is not a conflict with an already completed restore.
        if log.status == "recovered" {
            return Ok(Some(Recovery {
                receipt: log.receipt(),
                original: Vec::new(),
                written: Vec::new(),
                conflicts: Vec::new(),
                blocked: None,
            }));
        }
        // Losing the target or a busy Git index must not hide the candidates.
        let result = match self.get_worktree(&log.workspace) {
            Ok(wt) => self.recovery_state(&log, &wt).await.ok(),
            Err(_) => None,
        };
        Ok(Some(result.unwrap_or_else(|| Recovery {
            receipt: log.receipt(),
            original: Vec::new(),
            written: Vec::new(),
            conflicts: Vec::new(),
            blocked: Some("unavailable"),
        })))
    }
    pub async fn preview_restore(
        &self,
        session: &str,
        id: &str,
        guard: &CheckoutExclusiveGuard,
    ) -> GitResult<RestorePreview> {
        let (_, log) = self.delivery_log(session)?.ok_or_else(changed)?;
        let wt = self.get_worktree(&log.workspace)?;
        let binding = log.binding.as_ref().ok_or_else(changed)?;
        self.verify_or_acquire_checkout_lease(&wt.id, "delivery recovery preview", Some(guard))?;
        if guard.canonical_path() != Path::new(&wt.path)
            || log.id != id
            || !matches!(
                log.status.as_str(),
                "applied" | "prepared" | "interrupted" | "recovering"
            )
        {
            return Err(changed());
        }
        let view = self.recovery_state(&log, &wt).await?;
        if view.blocked.is_some() || !view.conflicts.is_empty() {
            return Err(changed());
        }
        let mut hunks = Vec::new();
        for entry in &log.entries {
            if view.written.contains(&entry.path) {
                hunks.extend(merge::diff(
                    &wt.id,
                    &entry.path,
                    &entry.after,
                    &entry.before,
                )?);
            }
        }
        Ok(RestorePreview {
            revision: log.reverse_revision(session, &view)?,
            receipt_id: log.id,
            target_id: wt.id,
            target_branch: binding.checkout.1.clone(),
            head: binding.head.clone(),
            hunks,
            unchanged: view.original,
        })
    }
    pub fn last_delivery(&self, session: &str) -> GitResult<Option<DeliveryReceipt>> {
        Ok(self.delivery_log(session)?.map(|(_, log)| log.receipt()))
    }
    // Re-read Git state in the mutation boundary itself: a preview can be
    // retained for minutes, even by another internal caller. Consume its grant
    // only after the final await and before recording intent or writing files.
    pub async fn publish_delivery(
        &self,
        session: &str,
        plan: Composition,
        expected: &str,
        guard: &CheckoutExclusiveGuard,
        consume: impl FnOnce(&Composition) -> bool,
    ) -> GitResult<DeliveryReceipt> {
        let wt = self.get_worktree(&plan.target_id)?;
        self.check_delivery_root(&wt)?;
        self.verify_or_acquire_checkout_lease(&wt.id, "delivery", Some(guard))?;
        if guard.canonical_path() != Path::new(&wt.path)
            || self.delivery_binding(&wt).await? != plan.binding
            || expected != plan.revision
            || !plan.conflicts.is_empty()
            || plan.updates.is_empty()
        {
            return Err(changed());
        }
        let prior = self.delivery_log(session)?;
        if let Some((_, last)) = &prior {
            if last.status != "recovered" && last.status != "applied" {
                return Err(GitError::Conflict(
                    "Review the interrupted delivery first".into(),
                ));
            }
        }
        let root = Path::new(&wt.path);
        let rules = self.delivery_rules(&wt)?;
        for entry in &plan.updates {
            if excluded(&entry.path, &rules) || read_image(root, &entry.path)? != entry.before {
                return Err(changed());
            }
        }
        if !consume(&plan) {
            return Err(changed());
        }
        if let Some((raw, last)) = &prior {
            // Keep the previous receipt and preimages even after a later plan.
            self.store
                .set_meta(&format!("delivery.history:{}", last.id), raw)?;
        }
        let mut log = Journal {
            id: rand_hex(16),
            revision: plan.revision,
            root: digest(&wt.path)?,
            workspace: wt.id,
            binding: Some(plan.binding),
            status: "prepared".into(),
            entries: plan.updates,
        };
        let previous =
            self.save_delivery_log(session, prior.as_ref().map(|p| p.0.as_str()), &log)?;
        // No await between intent and publish. A crash leaves an inspectable
        // intent, never an instruction to retry a side effect.
        let complete = log
            .entries
            .iter()
            .all(|u| publish(root, &u.path, &u.before, &u.after).is_ok());
        log.status = if complete && log.inspect(root).written.len() == log.entries.len() {
            "applied"
        } else {
            "interrupted"
        }
        .into();
        self.save_delivery_log(session, Some(&previous), &log)?;
        Ok(log.receipt())
    }
    pub async fn recover_delivery(
        &self,
        session: &str,
        receipt: &str,
        revision: &str,
        guard: &CheckoutExclusiveGuard,
        consume: impl FnOnce() -> bool,
    ) -> GitResult<Recovery> {
        let (previous, mut log) = self.delivery_log(session)?.ok_or_else(changed)?;
        let wt = self.get_worktree(&log.workspace)?;
        self.check_delivery_root(&wt)?;
        self.verify_or_acquire_checkout_lease(&wt.id, "delivery recovery", Some(guard))?;
        let root = Path::new(&wt.path);
        if digest(&wt.path)? != log.root
            || guard.canonical_path() != root
            || receipt != log.id
            || !matches!(
                log.status.as_str(),
                "applied" | "prepared" | "interrupted" | "recovering"
            )
        {
            return Err(changed());
        }
        let mut busy = self.recovery_state(&log, &wt).await?;
        let rules = self.delivery_rules(&wt)?;
        if busy.blocked.is_some()
            || !busy.conflicts.is_empty()
            || revision != log.reverse_revision(session, &busy)?
            || log
                .entries
                .iter()
                .any(|entry| excluded(&entry.path, &rules))
            || !consume()
        {
            return Err(changed());
        }
        log.status = "recovering".into();
        let intent = self.save_delivery_log(session, Some(&previous), &log)?;
        for entry in log.entries.iter().rev() {
            if !busy.written.contains(&entry.path) {
                continue;
            }
            if excluded(&entry.path, &rules)
                || publish(root, &entry.path, &entry.after, &entry.before).is_err()
            {
                break;
            }
        }
        busy = log.inspect(root);
        log.status = if busy.original.len() == log.entries.len() {
            "recovered"
        } else {
            "interrupted"
        }
        .into();
        self.save_delivery_log(session, Some(&intent), &log)?;
        busy.receipt = log.receipt();
        Ok(busy)
    }
}
