//! Destructive operations compare the whole directory, not the preview
//! catalogue. That catalogue deliberately skips dot files, truncates long lists
//! and follows confined links, none of which is safe for a recursive deletion.
use super::*;

pub(super) const CHANGED: &str =
    "Skill files changed. Back up local edits and refresh before replacing or removing the skill.";

pub(super) fn verify_contents(
    root: &Path,
    expected: &BTreeMap<String, String>,
) -> Result<(), String> {
    if expected.is_empty()
        || !expected.contains_key(SKILL_MD_FILE)
        || expected.len() > MAX_SKILL_FILES
    {
        return Err(CHANGED.into());
    }
    let mut pending = vec![root.to_path_buf()];
    let mut remaining = MAX_SKILL_TOTAL_BYTES;
    let mut seen = HashSet::new();
    while let Some(dir) = pending.pop() {
        if !plain_skill_entry(&dir, true)? {
            return Err(CHANGED.into());
        }
        for entry in std::fs::read_dir(&dir).map_err(|_| CHANGED)? {
            let entry = entry.map_err(|_| CHANGED)?;
            let path = entry.path();
            let relative = path.strip_prefix(root).map_err(|_| CHANGED)?;
            let key = relative.to_str().ok_or(CHANGED)?.to_owned();
            #[cfg(windows)]
            let key = key.replace('\\', "/");
            if entry.file_type().map_err(|_| CHANGED)?.is_dir() {
                let prefix = format!("{key}/");
                if !expected.keys().any(|p| p.starts_with(&prefix)) {
                    return Err(CHANGED.into());
                }
                pending.push(path);
                continue;
            }
            let Some(hash) = expected.get(&key) else {
                return Err(CHANGED.into());
            };
            if !seen.insert(key) || !plain_skill_entry(&path, false)? {
                return Err(CHANGED.into());
            }
            let bytes = read_bytes_bounded(&path, remaining).map_err(|_| CHANGED)?;
            if *hash != sha256_hex(&bytes) {
                return Err(CHANGED.into());
            }
            remaining -= bytes.len();
        }
    }
    if seen.len() != expected.len() {
        return Err(CHANGED.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[tokio::test]
    async fn replacement_and_removal_preserve_unreviewed_local_assets() {
        for changed in [".git/HEAD", ".DS_Store", "notes.txt", "SKILL.md"] {
            let dir = tempdir().unwrap();
            let hub = SkillHub::open(dir.path());
            let input = InstallSkillInput {
                source_kind: "inline".into(),
                id: "review".into(),
                content: "Initial".into(),
                ..Default::default()
            };
            let first = hub.install_skill(input.clone(), None).await.unwrap();
            let path = Path::new(&first.path).join(changed);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "My draft").unwrap();
            assert!(hub.install_skill(input, None).await.is_err());
            assert!(hub.remove_skill("review", "global", None).is_err());
            assert_eq!(std::fs::read_to_string(path).unwrap(), "My draft");
            assert_eq!(hub.try_list_skills("", None).unwrap().len(), 1);
        }
    }

    #[tokio::test]
    async fn approval_cannot_remove_a_newer_skill_with_the_same_id() {
        let dir = tempdir().unwrap();
        let hub = SkillHub::open(dir.path());
        let input = InstallSkillInput {
            source_kind: "inline".into(),
            id: "review".into(),
            content: "First".into(),
            installed_by: "agent:test".into(),
            ..Default::default()
        };
        let original = hub.install_skill(input.clone(), None).await.unwrap();
        let replacement = InstallSkillInput {
            content: "Second".into(),
            installed_by: "user".into(),
            ..input
        };
        hub.install_skill(replacement, None).await.unwrap();
        assert!(hub
            .remove_skill_at(
                "review",
                "global",
                None,
                Some(&original.updated_at),
                Some(&original.files_sha256)
            )
            .is_err());
        assert!(hub
            .read_skill("review", None, None)
            .unwrap()
            .content
            .contains("Second"));
    }
}
