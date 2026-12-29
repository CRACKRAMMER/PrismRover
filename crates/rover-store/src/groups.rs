//! Organization only. No thread history, model context, path or remote member
//! identifiers are copied into groups. Membership revisions survive a remove.
mod sources;
use crate::{canonical_json_digest, Store, StoreError, StoreResult};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
pub(crate) use sources::{from_task, from_thread};
pub use sources::{IssueSource, NewThreadSource};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Group {
    pub id: String,
    pub name: String,
    pub revision: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Membership {
    pub thread_id: String,
    pub group_id: Option<String>,
    pub revision: i64,
    pub title: String,
    pub project: String,
    pub updated_at: String,
    pub active: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Directory {
    pub scope_id: String,
    pub revision: i64,
    pub groups: Vec<Group>,
    pub members: Vec<Membership>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Mutation {
    LinkReview {
        thread_id: String,
        worktree_id: String,
        provider: String,
        number: String,
    },
    Move {
        thread_id: String,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        previous_group_id: Option<String>,
        expected_revision: i64,
        #[serde(deserialize_with = "Deserialize::deserialize")]
        target: Option<Group>,
    },
    Rename {
        group_id: String,
        name: String,
        expected_revision: i64,
    },
}
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Change {
    pub operation_id: String,
    pub scope_id: String,
    pub change: Mutation,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResultKind {
    Applied,
    AlreadyApplied,
    Conflict,
    Unavailable,
    HostChanged,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub status: ResultKind,
    pub revision: i64,
}

fn validate_name(group_id: &str, name: &str) -> StoreResult<()> {
    if !valid_id(group_id)
        || name.trim().is_empty()
        || name.trim() != name
        || name.chars().count() > 80
        || name.chars().any(|ch| ch.is_control())
    {
        return Err(StoreError::Invalid("invalid group identity or name".into()));
    }
    Ok(())
}

fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

impl Store {
    pub fn list_groups(&self) -> StoreResult<Directory> {
        let mut conn = self.lock_read_conn();
        let tx = conn.transaction()?;
        let (scope_id, revision) =
            tx.query_row("SELECT scope_id, revision FROM group_state", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let groups = tx
            .prepare("SELECT id,name,revision FROM thread_groups ORDER BY name,id")?
            .query_map([], |row| {
                Ok(Group {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    revision: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let members = tx
            .prepare(
                "SELECT m.thread_id,m.group_id,m.revision,t.title,COALESCE(p.name,''),t.updated_at,
            t.lifecycle IN ('','active') AND m.group_id IS NOT NULL
            FROM group_members m JOIN threads t ON t.id=m.thread_id
            LEFT JOIN repositories p ON t.repo_id=p.id ORDER BY t.updated_at DESC,t.id",
            )?
            .query_map([], |r| {
                let active = r.get(6)?;
                Ok(Membership {
                    thread_id: r.get(0)?,
                    group_id: r.get(1)?,
                    revision: r.get(2)?,
                    title: if active { r.get(3)? } else { String::new() },
                    project: if active { r.get(4)? } else { String::new() },
                    updated_at: if active { r.get(5)? } else { String::new() },
                    active,
                })
            })?
            .collect::<Result<_, _>>()?;
        tx.commit()?;
        Ok(Directory {
            scope_id,
            revision,
            groups,
            members,
        })
    }

    /// Each durable command is scoped to one authenticated actor and database.
    /// An unchanged receipt never applies the change a second time, even if
    /// the member moved on another device in the meantime.
    pub fn change_group(&self, actor: &str, cmd: &Change) -> StoreResult<Receipt> {
        if !valid_id(&cmd.operation_id) || actor.is_empty() {
            return Err(StoreError::Invalid("invalid operation identity".into()));
        }
        let digest = canonical_json_digest(&serde_json::to_value(cmd)?);
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let (scope, revision): (String, i64) =
            tx.query_row("SELECT scope_id,revision FROM group_state", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        let outcome = |status| Ok(Receipt { status, revision });
        if scope != cmd.scope_id {
            return outcome(ResultKind::HostChanged);
        }
        let prior: Option<String> = tx
            .query_row(
                "SELECT digest FROM group_changes WHERE actor=?1 AND operation_id=?2",
                params![actor, cmd.operation_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(prior) = prior {
            return outcome(if prior == digest {
                ResultKind::AlreadyApplied
            } else {
                ResultKind::Conflict
            });
        }
        let get_group = |id: &str| {
            tx.query_row(
                "SELECT name,revision FROM thread_groups WHERE id=?1",
                [id],
                |r| {
                    Ok(Group {
                        id: id.to_owned(),
                        name: r.get(0)?,
                        revision: r.get(1)?,
                    })
                },
            )
            .optional()
        };
        let next = revision + 1;
        match &cmd.change {
            Mutation::LinkReview {
                thread_id,
                worktree_id,
                provider,
                number,
            } => {
                let origin = sources::Origin::review(provider, number)
                    .ok_or_else(|| StoreError::Invalid("invalid review source".into()))?;
                if !tx.query_row("SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND worktree_id=?2
                    AND lifecycle IN ('','active') AND id!='rover_main' AND role_id NOT GLOB 'delegate:*'
                    AND role_id NOT GLOB 'consult:*')",params![thread_id,worktree_id],|r|r.get::<_,bool>(0))? {
                    return outcome(ResultKind::Unavailable);
                }
                if origin.assign(&tx, thread_id, worktree_id)?.is_none() {
                    return outcome(ResultKind::AlreadyApplied);
                }
            }
            Mutation::Rename {
                group_id,
                name,
                expected_revision,
            } => {
                validate_name(group_id, name)?;
                let Some(group) = get_group(group_id)? else {
                    return outcome(ResultKind::Unavailable);
                };
                if group.name == *name {
                    return outcome(ResultKind::AlreadyApplied);
                }
                if group.revision != *expected_revision {
                    return outcome(ResultKind::Conflict);
                }
                tx.execute(
                    "UPDATE thread_groups SET name=?2,revision=?3 WHERE id=?1",
                    params![group_id, name, next],
                )?;
            }
            Mutation::Move {
                thread_id,
                previous_group_id,
                expected_revision,
                target,
            } => {
                let member:Option<(Option<String>,i64)>=tx.query_row(
                    "SELECT m.group_id,COALESCE(m.revision,0) FROM threads t LEFT JOIN group_members m ON t.id=m.thread_id
                    WHERE t.id=?1 AND t.lifecycle IN ('','active') AND t.id!='rover_main'
                    AND t.role_id NOT GLOB 'delegate:*' AND t.role_id NOT GLOB 'consult:*'",
                    [thread_id],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
                let Some((from, version)) = member else {
                    return outcome(ResultKind::Unavailable);
                };
                let to = target.as_ref().map(|g| &g.id);
                if from.as_ref() == to {
                    return outcome(ResultKind::AlreadyApplied);
                }
                if &from != previous_group_id || version != *expected_revision {
                    return outcome(ResultKind::Conflict);
                }
                if let Some(target) = target {
                    validate_name(&target.id, &target.name)?;
                    match get_group(&target.id)? {
                        Some(group) if group == *target => {}
                        // Multiple explicitly selected members may introduce
                        // the same logical group to this host together.
                        Some(group) if target.revision == 0 && group.name == target.name => {}
                        None if target.revision == 0 => {
                            tx.execute(
                                "INSERT INTO thread_groups VALUES(?1,?2,?3)",
                                params![target.id, target.name, next],
                            )?;
                        }
                        _ => return outcome(ResultKind::Conflict),
                    }
                }
                tx.execute("INSERT INTO group_members(thread_id,group_id,revision) VALUES(?1,?2,?3)
                    ON CONFLICT(thread_id) DO UPDATE SET group_id=excluded.group_id,revision=excluded.revision",
                    params![thread_id,to,next])?;
                if let Some(old) = from {
                    tx.execute("DELETE FROM thread_groups WHERE id=?1 AND NOT EXISTS(SELECT 1 FROM group_members WHERE group_id=?1)",[old])?;
                }
            }
        }
        tx.execute("UPDATE group_state SET revision=?1", [next])?;
        tx.execute(
            "INSERT INTO group_changes VALUES(?1,?2,?3,?4)",
            params![actor, cmd.operation_id, digest, next],
        )?;
        tx.execute(
            "DELETE FROM group_changes WHERE rowid<=?1-4096",
            [tx.last_insert_rowid()],
        )?;
        tx.commit()?;
        Ok(Receipt {
            status: ResultKind::Applied,
            revision: next,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::Thread;

    fn store() -> Store {
        let store = Store::open_in_memory().unwrap();
        for id in ["a", "b"] {
            store
                .upsert_thread(Thread {
                    id: id.to_owned(),
                    repo_id: format!("repo-{id}"),
                    title: format!("chat {id}"),
                    ..Thread::default()
                })
                .unwrap();
        }
        store
    }
    fn start(store: &Store, thread: &str) -> Change {
        Change {
            scope_id: store.list_groups().unwrap().scope_id,
            operation_id: format!("op-{thread}"),
            change: Mutation::Move {
                thread_id: thread.into(),
                previous_group_id: None,
                expected_revision: 0,
                target: Some(Group {
                    id: "g".into(),
                    name: "Review".into(),
                    revision: 0,
                }),
            },
        }
    }
    #[test]
    fn independent_histories_host_guards_and_late_writes() {
        let db = store();
        let mut cmd = start(&db, "a");
        let old = db.get_thread("a").unwrap();
        assert_eq!(
            store().change_group("me", &cmd).unwrap().status,
            ResultKind::HostChanged
        );
        let op = |cmd: &Change| db.change_group("me", cmd).unwrap().status;
        assert_eq!(op(&cmd), ResultKind::Applied);
        assert_eq!(op(&start(&db, "b")), ResultKind::Applied);
        assert_eq!(op(&cmd), ResultKind::AlreadyApplied);
        let mut stale = start(&db, "a");
        stale.operation_id = "other".into();
        let Mutation::Move { target, .. } = &mut stale.change else {
            panic!()
        };
        target.as_mut().unwrap().id = "elsewhere".into();
        assert_eq!(op(&stale), ResultKind::Conflict);
        assert_eq!(db.get_thread("a").unwrap(), old);
        let snapshot = db.list_groups().unwrap();
        assert_eq!(snapshot.members.len(), 2);
        assert_eq!(snapshot.groups.len(), 1);
        let mut rename = Change {
            scope_id: cmd.scope_id.clone(),
            operation_id: cmd.operation_id.clone(),
            change: Mutation::Rename {
                group_id: "g".into(),
                name: "Combined".into(),
                expected_revision: 1,
            },
        };
        assert_eq!(op(&rename), ResultKind::Conflict);
        rename.operation_id = "rename".into();
        assert_eq!(op(&rename), ResultKind::Applied);
        assert_eq!(db.list_groups().unwrap().groups[0].name, "Combined");
        let remove = Change {
            scope_id: cmd.scope_id.clone(),
            operation_id: "out".into(),
            change: Mutation::Move {
                thread_id: "a".into(),
                previous_group_id: Some("g".into()),
                expected_revision: 1,
                target: None,
            },
        };
        assert_eq!(op(&remove), ResultKind::Applied);
        assert_eq!(op(&cmd), ResultKind::AlreadyApplied);
        cmd.operation_id = "restore".into();
        assert_eq!(op(&cmd), ResultKind::Conflict);
        assert_eq!(
            db.list_groups()
                .unwrap()
                .members
                .iter()
                .filter(|m| m.active)
                .count(),
            1
        );
        assert_eq!(db.get_thread("a").unwrap(), old);
    }
    #[test]
    fn lifecycle_and_missing_target_do_not_resurrect_or_ungroup() {
        let db = store();
        let cmd = start(&db, "a");
        db.change_group("me", &cmd).unwrap();
        let mut raw = serde_json::to_value(&cmd).unwrap();
        raw["change"].as_object_mut().unwrap().remove("target");
        assert!(serde_json::from_value::<Change>(raw).is_err());
        db.lock_conn()
            .execute("UPDATE threads SET lifecycle='archived'", [])
            .unwrap();
        let members = db.list_groups().unwrap().members;
        assert!(!members[0].active);
        assert_eq!(members[0].title, "");
        assert_eq!(
            db.change_group("other", &cmd).unwrap().status,
            ResultKind::Unavailable
        );
        db.lock_conn()
            .execute("UPDATE threads SET lifecycle='active'", [])
            .unwrap();
        assert_eq!(db.list_groups().unwrap().members[0].title, "chat a");
        db.execute_thread_command(
            "a",
            None,
            crate::ThreadCommand::SetLifecycle {
                target: crate::ThreadLifecycle::Trashed,
                confirm: true,
                now_ts: 1,
            },
        )
        .unwrap();
        db.execute_thread_command("a", None, crate::ThreadCommand::Purge { confirm: true })
            .unwrap();
        let after = db.list_groups().unwrap();
        assert!(after.groups.is_empty() && after.members.is_empty());
    }
}
