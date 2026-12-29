//! Source links are organizational metadata. They never read transcript,
//! credentials or comments, start a turn or infer intent from a path/title.
use super::*;
use rover_protocol::{Thread, Worktree};
use rusqlite::Transaction;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IssueSource {
    pub provider: String,
    pub key: String,
}

pub enum NewThreadSource<'a> {
    Checkout,
    Recurring { job_id: &'a str, name: &'a str },
}

pub(super) struct Origin {
    key: String,
    name: String,
}

fn number(raw: &str) -> Option<&str> {
    let raw = raw.strip_prefix('#').unwrap_or(raw);
    if raw.is_empty()
        || raw.len() > 18
        || raw.starts_with('0')
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        None
    } else {
        Some(raw)
    }
}

impl IssueSource {
    fn origin(&self) -> Option<Origin> {
        let key = self.key.as_str();
        let (label, id) = match self.provider.as_str() {
            "github" => ("GitHub", format!("#{}", number(&self.key)?)),
            "gitlab" => ("GitLab", format!("#{}", number(&self.key)?)),
            "linear" | "jira"
                if key.split_once('-').is_some_and(|(prefix, id)| {
                    prefix.len() <= 30
                        && prefix.starts_with(|ch: char| ch.is_ascii_alphabetic())
                        && prefix.bytes().all(|b| b.is_ascii_alphanumeric())
                        && id.bytes().all(|b| b.is_ascii_digit())
                        && number(id).is_some()
                }) =>
            {
                (
                    if self.provider == "linear" {
                        "Linear"
                    } else {
                        "Jira"
                    },
                    key.to_ascii_uppercase(),
                )
            }
            _ => return None,
        };
        Some(Origin {
            key: format!("issue:{}:{id}", self.provider),
            name: format!("{label} {id}"),
        })
    }

    pub fn valid(&self) -> bool {
        self.origin().is_some()
    }
}

impl Origin {
    pub(super) fn review(provider: &str, raw: &str) -> Option<Self> {
        let num = number(raw)?;
        let label = match provider {
            "github" => "GitHub PR",
            "gitlab" => "GitLab MR",
            _ => return None,
        };
        Some(Self {
            key: format!("review:{provider}:{num}"),
            name: format!("{label} #{num}"),
        })
    }

    // Only the structured sourceRef field is interpreted. Never expose the
    // whole string, its query parameters, free-form text or an unknown URL.
    fn task(value: &str) -> Option<Self> {
        if value.len() > 80 {
            return None;
        }
        let value = value.to_ascii_lowercase();
        let parts = value.split(':').collect::<Vec<_>>();
        match parts.as_slice() {
            ["pr", raw] | ["github", "pr", raw] => Self::review("github", raw),
            ["mr", raw] | ["gitlab", "mr", raw] => Self::review("gitlab", raw),
            [provider, "issue", raw] | [provider, raw] => IssueSource {
                provider: if *provider == "issue" {
                    "github".into()
                } else {
                    (*provider).into()
                },
                key: (*raw).into(),
            }
            .origin(),
            _ => None,
        }
    }

    /// insert only. A member with a null group ID explicitly opted out.
    pub(super) fn assign(
        &self,
        tx: &Transaction<'_>,
        thread_id: &str,
        expected_tree: &str,
    ) -> StoreResult<Option<i64>> {
        let candidate:Option<(String,String,i64)>=tx.query_row(
            "SELECT t.repo_id,g.scope_id,g.revision FROM threads t CROSS JOIN group_state g
             WHERE t.id=?1 AND t.worktree_id=?2 AND t.repo_id<>'' AND t.lifecycle IN ('','active')
             AND t.id!='rover_main' AND t.role_id NOT GLOB 'delegate:*' AND t.role_id NOT GLOB 'consult:*'
             AND NOT EXISTS(SELECT 1 FROM group_members m WHERE m.thread_id=t.id)",
            params![thread_id,expected_tree],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        let Some((repo, scope, revision)) = candidate else {
            return Ok(None);
        };
        let digest = canonical_json_digest(&serde_json::json!([scope, repo, self.key]));
        let id = format!("source-{digest}");
        validate_name(&id, &self.name)?;
        let next = revision
            .checked_add(1)
            .ok_or_else(|| StoreError::Invalid("group revision exhausted".into()))?;
        // Existing groups can have been renamed by their users.
        tx.execute(
            "INSERT INTO thread_groups(id,name,revision) VALUES(?1,?2,?3)
            ON CONFLICT(id) DO NOTHING",
            params![id, self.name, next],
        )?;
        tx.execute(
            "INSERT INTO group_members(thread_id,group_id,revision) VALUES(?1,?2,?3)",
            params![thread_id, id, next],
        )?;
        tx.execute("UPDATE group_state SET revision=?1", [next])?;
        Ok(Some(next))
    }
}

pub(crate) fn from_task(
    tx: &Transaction<'_>,
    thread_id: &str,
    tree: &str,
    source: &str,
) -> StoreResult<Option<i64>> {
    if thread_id.is_empty() {
        return Ok(None);
    }
    match Origin::task(source) {
        Some(origin) => origin.assign(tx, thread_id, tree),
        None => Ok(None),
    }
}

pub(crate) fn from_thread(
    tx: &Transaction<'_>,
    thread: &Thread,
    source: NewThreadSource<'_>,
) -> StoreResult<Option<i64>> {
    let origin = match source {
        NewThreadSource::Checkout => {
            let data =tx.query_row(
                "SELECT i.provider,i.issue_key FROM issue_checkouts i JOIN worktrees t ON i.worktree_id=t.id
                 WHERE t.id=?1 AND t.repo_id=?2 AND t.repo_id=i.repo_id AND t.branch=i.branch
                 AND t.created_at=i.created_at AND t.is_main=0",
                params![thread.worktree_id,thread.repo_id], |r|Ok(IssueSource{provider:r.get(0)?,key:r.get(1)?})).optional()?;
            let Some(origin) = data.and_then(|s| s.origin()) else {
                return Ok(None);
            };
            origin
        }
        NewThreadSource::Recurring { job_id, name } => {
            if job_id.trim().is_empty() {
                return Ok(None);
            }
            let label: String = name
                .trim()
                .chars()
                .filter(|ch| !ch.is_control())
                .take(80)
                .collect();
            Origin {
                key: format!("schedule:{job_id}"),
                name: if label.trim().is_empty() {
                    "Schedule".into()
                } else {
                    label.trim().into()
                },
            }
        }
    };
    origin.assign(tx, &thread.id, &thread.worktree_id)
}

impl Store {
    /// Bind only after the worktree exists. Removing it cascades to the
    /// binding. Reusing the same branch name is never sufficient.
    pub fn bind_issue_checkout(&self, tree: &Worktree, issue: &IssueSource) -> StoreResult<()> {
        if !issue.valid() {
            return Err(StoreError::Invalid("invalid issue key".into()));
        }
        let rows=self.lock_conn().execute(
            "INSERT INTO issue_checkouts(worktree_id,repo_id,branch,created_at,provider,issue_key)
            SELECT id,repo_id,branch,created_at,?4,?5 FROM worktrees WHERE id=?1 AND repo_id=?2 AND branch=?3 AND is_main=0",
            params![tree.id,tree.repo_id,tree.branch,issue.provider,issue.key])?;
        if rows != 1 {
            return Err(StoreError::Invalid("worktree changed".into()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_canonical_explicit_source_ids_are_grouped() {
        for s in [
            "PR #42",
            "github:pr:",
            "https://example.invalid/pull/42",
            "github:pr:42?key=abc",
            "jira:APP-4/notes",
            "pr:01",
            "mr:0",
            "linear:notes",
            "linear:123",
            "jira:4-1",
            "jira:#DEV-1",
            "jira:DEV-#1",
            "jira:AA-BB-1",
            "plain text",
        ] {
            assert!(Origin::task(s).is_none(), "{s}");
        }
        for (s, n) in [
            ("pr:42", "GitHub PR #42"),
            ("github:issue:#17", "GitHub #17"),
            ("jira:app-22", "Jira APP-22"),
            ("linear:APP-123", "Linear APP-123"),
            ("gitlab:mr:2", "GitLab MR #2"),
        ] {
            assert_eq!(Origin::task(s).unwrap().name, n);
        }
    }
}
