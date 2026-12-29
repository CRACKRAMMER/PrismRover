//! Private, explicitly published drafts. Nothing in this module is placed in
//! chat history, event replay, AI Vault, notifications or the coordinator.
use crate::{canonical_json_digest, Store, StoreError, StoreResult};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Access {
    pub thread_id: String,
    pub scope_id: String,
    pub epoch: i64,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Share {
    pub access: Access,
    pub device_id: String,
    pub enabled: bool,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Fetch {
    pub access: Access,
    pub revision: i64,
}
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
pub enum Part {
    Text { value: String },
    Missing {},
}
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(rename_all = "camelCase", tag = "kind", deny_unknown_fields)]
pub enum Target {
    Changes {},
    Files {},
    Terminal {},
    Plan { turn: u32 },
    File { path: String },
}
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
#[serde(
    rename_all = "camelCase",
    tag = "kind",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Snapshot {
    Chat {
        parts: Vec<Part>,
        mode: String,
    },
    Reading {
        event_id: Option<i64>,
        tabs: Vec<Target>,
    },
    // PrismDesign uses canonical zero-based "sheet:row:column" identifiers.
    // Only the changed cells travel. Never include the source workbook.
    Sheet {
        path: String,
        base_revision: String,
        cells: Vec<(String, String)>,
    },
    Document {
        path: String,
        base_revision: String,
        text: String,
    },
}
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Write {
    pub access: Access,
    pub operation_id: String,
    pub parent: i64,
    pub snapshot: Snapshot,
}
#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub revision: i64,
    pub concurrent: bool,
    pub replayed: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    pub revision: i64,
    pub parent: i64,
    pub kind: String,
    pub saved_at: String,
    pub origin: String,
    pub own: bool,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub access: Access,
    pub enabled: bool,
    pub local: bool,
    pub heads: Vec<Head>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub devices: Option<Vec<String>>,
}
fn invalid() -> StoreError {
    StoreError::Invalid("draft or grant no longer available".into())
}
fn check_path(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 1024
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|s| !s.is_empty() && !matches!(s, "." | "..") && !s.eq_ignore_ascii_case(".git"))
}
fn sheet_cells_ok(path: &str, cells: &[(String, String)]) -> bool {
    let Some((_, ext)) = path.rsplit_once('.') else {
        return false;
    };
    let xlsx = ext.eq_ignore_ascii_case("xlsx");
    if !(xlsx || ext.eq_ignore_ascii_case("csv") || ext.eq_ignore_ascii_case("tsv"))
        || !(1..=4096).contains(&cells.len())
    {
        return false;
    }
    let mut keys = std::collections::HashSet::new();
    cells.iter().all(|(key, text)| {
        let mut coordinates = key.split(':');
        for bound in [if xlsx { 256 } else { 1 }, 100_000, 256] {
            let Some(coord) = coordinates.next() else {
                return false;
            };
            if !coord
                .parse::<usize>()
                .is_ok_and(|n| n < bound && n.to_string() == coord)
            {
                return false;
            }
        }
        coordinates.next().is_none()
            && keys.insert(key)
            && text.encode_utf16().count() <= 32_767
            && !text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
    })
}
impl Snapshot {
    fn object(&self) -> StoreResult<String> {
        match self {
            Self::Chat { parts, mode }
                if matches!(mode.as_str(), "plan" | "execute")
                    && parts.len() <= 129
                    && parts
                        .iter()
                        .filter(|p| matches!(p, Part::Missing {}))
                        .count()
                        <= 64
                    && parts.iter().all(|p| match p {
                        Part::Text { value } => !value.contains("[[ref:") && !value.contains('\0'),
                        Part::Missing {} => true,
                    }) =>
            {
                Ok("chat".into())
            }
            Self::Reading { event_id, tabs }
                if event_id.is_none_or(|n| n > 0)
                    && tabs.len() <= 20
                    && tabs.iter().all(|tab| match tab {
                        Target::File { path } => check_path(path),
                        Target::Plan { turn } => *turn > 0,
                        _ => true,
                    }) =>
            {
                Ok("reading".into())
            }
            Self::Sheet {
                path,
                base_revision,
                cells,
            } if check_path(path)
                && !base_revision.is_empty()
                && base_revision.len() <= 160
                && sheet_cells_ok(path, cells) =>
            {
                Ok(format!("sheet:{path}"))
            }
            Self::Document {
                path,
                base_revision,
                text,
            } if check_path(path)
                && !base_revision.is_empty()
                && base_revision.len() <= 160
                && !text.contains('\0') =>
            {
                Ok(format!("document:{path}"))
            }
            _ => Err(invalid()),
        }
    }
}
struct Gate {
    scope: String,
    epoch: i64,
    revision: i64,
    floor: i64,
    peers: Vec<String>,
}
impl Gate {
    fn check(&self, access: &Access) -> StoreResult<()> {
        if self.scope != access.scope_id || self.epoch != access.epoch {
            return Err(invalid());
        }
        Ok(())
    }
}

fn gate(c: &Connection, thread: &str, actor: Option<&str>) -> StoreResult<Gate> {
    let (scope,epoch,revision):(String,i64,i64)=c.query_row(
       "SELECT g.scope_id,COALESCE(a.epoch,0),COALESCE(a.revision,0) FROM threads t CROSS JOIN group_state g
       LEFT JOIN continuity a ON a.thread_id=t.id WHERE t.id=?1 AND t.lifecycle IN ('','active')
       AND t.role_id NOT GLOB 'delegate:*' AND t.role_id NOT GLOB 'consult:*'",
       [thread],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.ok_or_else(invalid)?;
    let mut floor = None;
    let mut peers = Vec::new();
    let mut stmt = c.prepare(
        "SELECT d.id,a.after_revision FROM continuity_access a JOIN paired_devices d
       ON d.id=a.device WHERE a.thread_id=?1 AND d.access='control' ORDER BY d.id",
    )?;
    let mut rows = stmt.query([thread])?;
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if actor == Some(id.as_str()) {
            floor = Some(row.get(1)?);
        }
        peers.push(id);
    }
    let floor = if actor.is_none() {
        0
    } else {
        floor.ok_or_else(invalid)?
    };
    Ok(Gate {
        scope,
        epoch,
        revision,
        floor,
        peers,
    })
}
impl Store {
    pub fn continuity_status(&self, thread: &str, actor: Option<&str>) -> StoreResult<Overview> {
        let mut conn = self.lock_read_conn();
        let tx = conn.transaction()?;
        let g = gate(&tx, thread, actor)?;
        let heads = tx
            .prepare(
                "SELECT revision,parent,object,author,saved_at FROM continuity_versions
        WHERE thread_id=?1 AND revision>?2 AND content IS NOT NULL ORDER BY revision DESC",
            )?
            .query_map(params![thread, g.floor], |r| {
                let name: String = r.get(2)?;
                let author: String = r.get(3)?;
                Ok(Head {
                    revision: r.get(0)?,
                    parent: r.get(1)?,
                    kind: if name.starts_with("document:") {
                        "document".into()
                    } else if name.starts_with("sheet:") {
                        "sheet".into()
                    } else {
                        name
                    },
                    origin: if author.is_empty() {
                        "host".into()
                    } else {
                        "device".into()
                    },
                    own: actor.unwrap_or_default() == author,
                    saved_at: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Overview {
            access: Access {
                thread_id: thread.into(),
                scope_id: g.scope,
                epoch: g.epoch,
            },
            enabled: !g.peers.is_empty(),
            local: actor.is_none(),
            heads,
            devices: actor.is_none().then_some(g.peers),
        })
    }

    pub fn continuity_share(&self, cmd: &Share) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let thread = &cmd.access.thread_id;
        let g = gate(&tx, thread, None)?;
        g.check(&cmd.access)?;
        if cmd.enabled {
            let valid: bool = tx.query_row(
                "SELECT EXISTS (SELECT 1 FROM paired_devices WHERE id=?1 AND access='control')",
                [&cmd.device_id],
                |r| r.get(0),
            )?;
            if !valid || cmd.device_id.is_empty() {
                return Err(invalid());
            }
            tx.execute(
                "INSERT OR IGNORE INTO continuity(thread_id)VALUES(?1)",
                [thread],
            )?;
            tx.execute("INSERT OR IGNORE INTO continuity_access(thread_id,device,after_revision) VALUES(?1,?2,?3)",params![thread,cmd.device_id,g.revision])?;
        } else {
            tx.execute(
                "DELETE FROM continuity_access WHERE thread_id=?1 AND device=?2",
                params![thread, cmd.device_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn continuity_fetch(&self, actor: Option<&str>, cmd: &Fetch) -> StoreResult<Snapshot> {
        let mut conn = self.lock_read_conn();
        let tx = conn.transaction()?;
        let gate = gate(&tx, &cmd.access.thread_id, actor)?;
        gate.check(&cmd.access)?;
        if cmd.revision <= gate.floor {
            return Err(invalid());
        }
        let data:String=tx.query_row("SELECT content FROM continuity_versions WHERE thread_id=?1 AND revision=?2 AND content IS NOT NULL",
           params![cmd.access.thread_id,cmd.revision],|row|row.get(0)).optional()?.ok_or_else(invalid)?;
        Ok(serde_json::from_str(&data)?)
    }

    // Only the author or the local host can explicitly withdraw an exact version.
    // Receipts remain to prevent a delayed retry from recreating it.
    pub fn continuity_dismiss(&self, actor: Option<&str>, cmd: &Fetch) -> StoreResult<()> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let g = gate(&tx, &cmd.access.thread_id, actor)?;
        g.check(&cmd.access)?;
        if cmd.revision <= g.floor || tx.execute(
            "UPDATE continuity_versions SET content=NULL WHERE thread_id=?1 AND revision=?2 AND content IS NOT NULL AND (?3 IS NULL OR author=?3)",
            params![cmd.access.thread_id,cmd.revision,actor]
        )? != 1 { return Err(invalid()); }
        tx.commit()?;
        Ok(())
    }

    pub fn continuity_write(&self, actor: Option<&str>, cmd: &Write) -> StoreResult<Receipt> {
        let thread = &cmd.access.thread_id;
        let content = serde_json::to_string(&cmd.snapshot)?;
        let object = cmd.snapshot.object()?;
        if cmd.operation_id.is_empty()
            || cmd.operation_id.len() > 128
            || !cmd
                .operation_id
                .bytes()
                .all(|x| x.is_ascii_alphanumeric() || matches!(x, b'_' | b'-'))
            || content.len() > 256 * 1024
            || cmd.parent < 0
        {
            return Err(invalid());
        }
        let digest = canonical_json_digest(&serde_json::to_value(cmd)?);
        let mut conn = self.lock_conn();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let g = gate(&tx, thread, actor)?;
        g.check(&cmd.access)?;
        if g.peers.is_empty() {
            return Err(invalid());
        }
        let author = actor.unwrap_or_default();
        let prior:Option<(i64,String)>=tx.query_row("SELECT revision,digest FROM continuity_versions WHERE thread_id=?1 AND author=?2 AND operation_id=?3",
           params![thread,author,cmd.operation_id],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
        if let Some((revision, old)) = prior {
            if digest != old || revision <= g.floor {
                return Err(invalid());
            }
            let concurrent=tx.query_row("SELECT count(*)>1 FROM continuity_versions WHERE thread_id=?1 AND object=?2 AND content IS NOT NULL AND revision>?3",
               params![thread,object,g.floor],|r|r.get(0))?;
            return Ok(Receipt {
                revision,
                concurrent,
                replayed: true,
            });
        }
        if cmd.parent != 0 {
            let signed:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM continuity_versions WHERE thread_id=?1 AND object=?2 AND revision=?3)",
             params![thread,object,cmd.parent],|r|r.get(0))?;
            if !signed || cmd.parent <= g.floor {
                return Err(invalid());
            }
            // Replace only the exact parent still at the head. A stale parent
            // forks, preserving every concurrently edited branch.
            tx.execute("UPDATE continuity_versions SET content=NULL WHERE thread_id=?1 AND revision=?2 AND object=?3 AND author=?4",
              params![thread,cmd.parent,object,author])?;
        }
        let (count,others,bytes):(i64,i64,i64)=tx.query_row("SELECT count(*),COALESCE(sum(object=?2 AND revision>?3),0),COALESCE(sum(length(cast(content as blob))),0)
           FROM continuity_versions WHERE thread_id=?1 AND content IS NOT NULL",
           params![thread,object,g.floor],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        if count >= 64 || bytes + content.len() as i64 > 8 * 1024 * 1024 {
            return Err(StoreError::Invalid("too many draft branches".into()));
        }
        let revision = g.revision.checked_add(1).ok_or_else(invalid)?;
        tx.execute(
            "UPDATE continuity SET revision=?2 WHERE thread_id=?1",
            params![thread, revision],
        )?;
        tx.execute("INSERT INTO continuity_versions(thread_id,revision,object,parent,author,saved_at,operation_id,digest,content)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
         params![thread,revision,object,cmd.parent,author,chrono::Utc::now().to_rfc3339(),cmd.operation_id,digest,content])?;
        tx.commit()?;
        Ok(Receipt {
            revision,
            concurrent: others > 0,
            replayed: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{PairedDevice, Thread};
    fn add(s: &Store, id: &str, access: &str) {
        s.save_device(&PairedDevice {
            id: id.into(),
            name: id.into(),
            digest: id.into(),
            fingerprint: "".into(),
            access: access.into(),
        })
        .unwrap();
    }
    fn fixture() -> (Store, Access) {
        let s = Store::open_in_memory().unwrap();
        s.upsert_thread(Thread {
            id: "chat".into(),
            ..Default::default()
        })
        .unwrap();
        add(&s, "tablet", "control");
        add(&s, "observer", "view");
        add(&s, "other", "control");
        let access = s.continuity_status("chat", None).unwrap().access;
        s.continuity_share(&Share {
            access,
            device_id: "tablet".into(),
            enabled: true,
        })
        .unwrap();
        let access = s.continuity_status("chat", Some("tablet")).unwrap().access;
        (s, access)
    }
    fn draft(access: Access, op: &str, parent: i64) -> Write {
        Write {
            access,
            parent,
            operation_id: op.into(),
            snapshot: Snapshot::Chat {
                mode: "execute".into(),
                parts: vec![
                    Part::Text {
                        value: format!("prefix-{op}"),
                    },
                    Part::Missing {},
                    Part::Text {
                        value: "suffix".into(),
                    },
                ],
            },
        }
    }
    #[test]
    fn two_edits_preserve_two_heads_and_retry_is_idempotent() {
        let (s, access) = fixture();
        let cmd = draft(access.clone(), "first", 0);
        let rev = s.continuity_write(None, &cmd).unwrap().revision;
        let left = draft(access.clone(), "left", rev);
        let right = draft(access.clone(), "right", rev);
        assert!(!s.continuity_write(None, &left).unwrap().concurrent);
        assert!(
            s.continuity_write(Some("tablet"), &right)
                .unwrap()
                .concurrent
        );
        assert!(s.continuity_write(Some("tablet"), &right).unwrap().replayed);
        assert!(s
            .continuity_write(
                Some("tablet"),
                &Write {
                    snapshot: cmd.snapshot,
                    ..right.clone()
                }
            )
            .is_err());
        let heads = s.continuity_status("chat", Some("tablet")).unwrap();
        assert_eq!(heads.heads.len(), 2);
        assert_eq!(
            s.continuity_fetch(
                None,
                &Fetch {
                    access,
                    revision: heads.heads[0].revision
                }
            )
            .unwrap(),
            right.snapshot
        );
        assert!(heads.devices.is_none());
        assert!(s.continuity_status("chat", Some("other")).is_err());
    }

    #[test]
    fn demotion_repair_and_new_members_never_restore_access_to_older_drafts() {
        let (s, access) = fixture();
        let cmd = draft(access.clone(), "v1", 0);
        assert!(s
            .continuity_share(&Share {
                access: access.clone(),
                device_id: "observer".into(),
                enabled: true
            })
            .is_err());
        s.continuity_write(None, &cmd).unwrap();
        add(&s, "tablet", "view");
        add(&s, "tablet", "control");
        assert!(s.continuity_status("chat", Some("tablet")).is_err());
        assert!(s.continuity_write(Some("tablet"), &cmd).is_err());
        let fresh = s.continuity_status("chat", None).unwrap().access;
        assert!(fresh.epoch > access.epoch);
        s.continuity_share(&Share {
            access: fresh,
            device_id: "tablet".into(),
            enabled: true,
        })
        .unwrap();
        let next = s.continuity_status("chat", Some("tablet")).unwrap();
        assert!(next.heads.is_empty());
        assert!(s
            .continuity_fetch(
                Some("tablet"),
                &Fetch {
                    access: next.access,
                    revision: 1
                }
            )
            .is_err());
        assert!(s.continuity_write(Some("tablet"), &cmd).is_err());
        add(&s, "tablet", "revoke");
        assert!(!s.continuity_status("chat", None).unwrap().enabled);
    }
    #[test]
    fn device_cannot_erase_host_version_and_withdrawn_body_cannot_replay() {
        let (s, access) = fixture();
        let cmd = draft(access.clone(), "host", 0);
        let revision = s.continuity_write(None, &cmd).unwrap().revision;
        let fetch = Fetch {
            access: access.clone(),
            revision,
        };
        let other = draft(access, "client", revision);
        assert!(
            s.continuity_write(Some("tablet"), &other)
                .unwrap()
                .concurrent
        );
        assert!(s.continuity_dismiss(Some("tablet"), &fetch).is_err());
        assert_eq!(s.continuity_fetch(None, &fetch).unwrap(), cmd.snapshot);
        s.continuity_dismiss(None, &fetch).unwrap();
        assert!(s.continuity_write(None, &cmd).unwrap().replayed);
        assert!(s.continuity_fetch(None, &fetch).is_err());
        assert_eq!(s.continuity_status("chat", None).unwrap().heads.len(), 1);
    }
    #[test]
    fn sheets_reject_invalid_keys_and_keep_private_paths_out_of_status() {
        let (s, access) = fixture();
        let mut cmd = draft(access.clone(), "cells", 0);
        let sheet = |key: &str| Snapshot::Sheet {
            path: "private.csv".into(),
            base_revision: "base".into(),
            cells: vec![("0:1:1".into(), "one".into()), (key.into(), "two".into())],
        };
        for key in [
            "0:1:1",
            "1:0:0",
            "0:100000:0",
            "0:1:256",
            "0:01:2",
            "0:1:1:1",
            "0:-1:0",
            "+0:0:1",
        ] {
            cmd.snapshot = sheet(key);
            assert!(s.continuity_write(None, &cmd).is_err());
        }
        assert!(!sheet_cells_ok(
            "bad.pdf",
            &[("0:0:0".into(), String::new())]
        ));
        assert!(!sheet_cells_ok(
            "bad.tsv",
            &[("0:0:0".into(), "a\0b".into())]
        ));
        assert!(sheet_cells_ok(
            "book.xlsx",
            &[("2:3:10".into(), "n".into())]
        ));
        cmd.snapshot = sheet("0:1:2");
        let revision = s.continuity_write(None, &cmd).unwrap().revision;
        let status = s.continuity_status("chat", Some("tablet")).unwrap();
        assert_eq!(status.heads[0].kind, "sheet");
        assert!(!serde_json::to_string(&status)
            .unwrap()
            .contains("private.csv"));
        assert_eq!(
            s.continuity_fetch(Some("tablet"), &Fetch { access, revision })
                .unwrap(),
            cmd.snapshot
        );
    }
    #[test]
    fn strictly_typed_no_live_file_grants_or_attachment_bytes() {
        assert!(serde_json::from_value::<Snapshot>(serde_json::json!({"kind":"chat","mode":"execute","parts":[{"kind":"missing","body":"private bytes"}]})).is_err());
        let (s, access) = fixture();
        for path in [
            "../other",
            "/other",
            ".git/HEAD",
            "C:\\outside",
            "ok/.git/config",
        ] {
            let mut cmd = draft(access.clone(), "snapshot", 0);
            cmd.snapshot = Snapshot::Document {
                path: path.into(),
                text: "".into(),
                base_revision: "original".into(),
            };
            assert!(s.continuity_write(None, &cmd).is_err());
        }
    }
}
