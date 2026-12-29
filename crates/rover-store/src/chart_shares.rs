//! Per-device, temporary two-column projections. No tool invocation, file path,
//! original table, SQL, durable event, draft, notification body or replay entry.
use crate::{Store, StoreError, StoreResult};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const TTL: i64 = 30 * 60 * 1000;
const LIMIT: usize = 100;
const MAX_BYTES: usize = 16 * 1024;
fn denied() -> StoreError {
    StoreError::Invalid("chart share unavailable".into())
}

// Store::open configures temp_store=MEMORY. Changing that setting elsewhere
// drops the temporary tables, which fails closed. No main DB schema changes.
pub(crate) fn initialize(c: &Connection) -> StoreResult<()> {
    if c.query_row("PRAGMA temp_store", [], |r| r.get::<_, i64>(0))? != 2 {
        return Err(denied());
    }
    c.execute_batch(r#"
    CREATE TEMP TABLE chart_shares (
        id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
        device TEXT NOT NULL, thread TEXT NOT NULL, tree TEXT NOT NULL,
        granted INTEGER NOT NULL, content TEXT NOT NULL
    );
    CREATE TEMP TABLE chart_version(value TEXT NOT NULL);
    INSERT INTO chart_version VALUES(lower(hex(randomblob(16))));
    CREATE TEMP TRIGGER charts_device_change AFTER UPDATE OF access,digest,fingerprint ON main.paired_devices
    WHEN OLD.access!=NEW.access OR OLD.digest!=NEW.digest OR OLD.fingerprint!=NEW.fingerprint BEGIN
        DELETE FROM chart_shares WHERE device=OLD.id;
        UPDATE chart_version SET value=lower(hex(randomblob(16)));
    END;
    CREATE TEMP TRIGGER charts_revoke AFTER DELETE ON main.paired_devices BEGIN
        DELETE FROM chart_shares WHERE device=OLD.id;
        UPDATE chart_version SET value=lower(hex(randomblob(16)));
    END;
    CREATE TEMP TRIGGER charts_hide AFTER UPDATE OF lifecycle,worktree_id,repo_id,role_id ON main.threads
    WHEN OLD.lifecycle!=NEW.lifecycle OR OLD.worktree_id!=NEW.worktree_id OR OLD.repo_id!=NEW.repo_id OR OLD.role_id!=NEW.role_id BEGIN
        DELETE FROM chart_shares WHERE thread=OLD.id;
        UPDATE chart_version SET value=lower(hex(randomblob(16)));
    END;
    CREATE TEMP TRIGGER charts_delete AFTER DELETE ON main.threads BEGIN
        DELETE FROM chart_shares WHERE thread=OLD.id;
        UPDATE chart_version SET value=lower(hex(randomblob(16)));
    END;
    CREATE TEMP TRIGGER charts_tree AFTER DELETE ON main.worktrees BEGIN
        DELETE FROM chart_shares WHERE tree=OLD.id;
        UPDATE chart_version SET value=lower(hex(randomblob(16)));
    END;
    "#)?;
    Ok(())
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Chart {
    board: String,
    title: String,
    revision: String,
    category: String,
    measure: String,
    rows: Vec<Point>,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Point {
    label: String,
    value: serde_json::Number,
}
impl Chart {
    fn checked(&self) -> StoreResult<String> {
        let valid =
            |s: &str| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control);
        if ![
            &self.board,
            &self.title,
            &self.revision,
            &self.category,
            &self.measure,
        ]
        .iter()
        .all(|s| valid(s))
            || self.rows.is_empty()
            || self.rows.len() > LIMIT
            || self.rows.iter().any(|r| {
                !valid(&r.label)
                    || !r
                        .value
                        .as_f64()
                        .is_some_and(|v| v.abs() <= 9_007_199_254_740_991.0)
            })
        {
            return Err(denied());
        }
        let body = serde_json::to_string(self)?;
        if body.len() > MAX_BYTES {
            return Err(denied());
        }
        Ok(body)
    }
}
#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "action",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Manage {
    List {
        thread_id: String,
        worktree_id: String,
    },
    Publish {
        thread_id: String,
        worktree_id: String,
        generation: String,
        device_id: String,
        chart: Chart,
    },
    Withdraw {
        thread_id: String,
        worktree_id: String,
        generation: String,
        snapshot_id: String,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct View {
    pub thread_id: String,
    pub worktree_id: String,
    pub snapshot_id: Option<String>,
}

fn check_scope(c: &Connection, thread: &str, tree: &str) -> StoreResult<()> {
    let valid:bool=c.query_row(
        "SELECT EXISTS(SELECT 1 FROM threads t JOIN worktrees w ON t.worktree_id=w.id AND t.repo_id=w.repo_id
        WHERE t.id=?1 AND w.id=?2 AND t.lifecycle IN ('','active')
        AND t.role_id NOT GLOB 'delegate:*' AND t.role_id NOT GLOB 'consult:*')",
        params![thread,tree],|r|r.get(0))?;
    if !valid {
        return Err(denied());
    }
    Ok(())
}
fn prune(c: &Connection, now: i64) -> StoreResult<()> {
    c.execute(
        "DELETE FROM chart_shares WHERE granted <= ?1 OR granted > ?2",
        params![now - TTL, now],
    )?;
    Ok(())
}
fn list(c: &Connection, thread: &str, tree: &str, device: Option<&str>) -> StoreResult<Vec<Value>> {
    let mut stmt=c.prepare(
        "SELECT id,granted,device,json_extract(content,'$.board'),json_extract(content,'$.title'),json_array_length(content,'$.rows')
        FROM chart_shares WHERE thread=?1 AND tree=?2 AND (?3 IS NULL OR device=?3) ORDER BY granted DESC, rowid DESC")?;
    let rows=stmt.query_map(params![thread,tree,device],|r|{
        let granted=r.get::<_,i64>(1)?;
        let mut item=json!({"id":r.get::<_,String>(0)?,"createdAt":granted,"expiresAt":granted+TTL,
            "board":r.get::<_,String>(3)?,"title":r.get::<_,String>(4)?,"count":r.get::<_,usize>(5)?});
        if device.is_none(){item["deviceId"]=json!(r.get::<_,String>(2)?);}
        Ok(item)
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}
fn generation(c: &Connection) -> StoreResult<String> {
    Ok(c.query_row("SELECT value FROM chart_version", [], |r| r.get(0))?)
}

impl Store {
    pub fn manage_charts(&self, cmd: Manage) -> StoreResult<(Value, Option<String>)> {
        let mut conn = self.lock_conn();
        let tx = conn.transaction()?;
        let now = chrono::Utc::now().timestamp_millis();
        prune(&tx, now)?;
        let (thread, tree, expected) = match &cmd {
            Manage::List {
                thread_id,
                worktree_id,
            } => (thread_id, worktree_id, None),
            Manage::Publish {
                thread_id,
                worktree_id,
                generation,
                ..
            }
            | Manage::Withdraw {
                thread_id,
                worktree_id,
                generation,
                ..
            } => (thread_id, worktree_id, Some(generation)),
        };
        check_scope(&tx, thread, tree)?;
        let current = generation(&tx)?;
        if expected.is_some_and(|s| *s != current) {
            return Err(denied());
        }
        let changed = match &cmd {
            Manage::List { .. } => None,
            Manage::Publish {
                device_id, chart, ..
            } => {
                let body = chart.checked()?;
                let inserted=tx.execute("INSERT INTO chart_shares(device,thread,tree,granted,content)
                   SELECT id,?2,?3,?4,?5 FROM paired_devices WHERE id=?1 AND access IN ('view','control')
                   AND (SELECT COUNT(*) FROM chart_shares WHERE thread=?2)<24
                   AND (SELECT COUNT(*) FROM chart_shares)<128",
                   params![device_id,thread,tree,now,body])?;
                if inserted != 1 {
                    return Err(denied());
                }
                Some(device_id.clone())
            }
            Manage::Withdraw { snapshot_id, .. } => Some(tx.query_row(
                "DELETE FROM chart_shares WHERE id=?1 AND thread=?2 AND tree=?3 RETURNING device",
                params![snapshot_id, thread, tree],
                |r| r.get::<_, String>(0),
            )?),
        };
        if changed.is_some() {
            tx.execute(
                "UPDATE chart_version SET value=lower(hex(randomblob(16)))",
                [],
            )?;
        }
        let devices = {
            let mut stmt=tx.prepare("SELECT id,name,access FROM paired_devices WHERE access IN ('control','view') ORDER BY name,id")?;
            let rows=stmt.query_map([],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"access":r.get::<_,String>(2)?})))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        let result = json!({"items":list(&tx,thread,tree,None)?,"devices":devices,"generation":generation(&tx)?,"now":now});
        tx.commit()?;
        Ok((result, changed))
    }

    pub fn chart_snapshots(&self, device: &str, cmd: View) -> StoreResult<Value> {
        let c = self.lock_conn();
        let now = chrono::Utc::now().timestamp_millis();
        prune(&c, now)?;
        let allowed:bool=c.query_row("SELECT EXISTS(SELECT 1 FROM paired_devices WHERE id=?1 AND access IN ('control','view'))",[device],|r|r.get(0))?;
        if !allowed {
            return Err(denied());
        }
        check_scope(&c, &cmd.thread_id, &cmd.worktree_id)?;
        let mut reply =
            json!({"items":list(&c,&cmd.thread_id,&cmd.worktree_id,Some(device))?,"now":now});
        if let Some(id) = cmd.snapshot_id {
            let content:String=c.query_row(
                 "SELECT content FROM chart_shares WHERE id=?1 AND device=?2 AND thread=?3 AND tree=?4",
                 params![id,device,cmd.thread_id,cmd.worktree_id],|r|r.get(0))?;
            reply["chart"] = serde_json::from_str(&content)?;
        }
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::{PairedDevice, Thread};
    #[test]
    fn snapshots_expire_and_hiding_a_chat_revokes_even_after_restore() -> StoreResult<()> {
        let s = Store::open_in_memory()?;
        s.lock_conn().execute_batch(
       "INSERT INTO repositories(id,name,path,added_at) VALUES('r','repo','/fixture','');
        INSERT INTO worktrees(id,repo_id,name,branch,path,created_at) VALUES('w','r','demo','main','/fixture','');")?;
        s.upsert_thread(Thread {
            id: "t".into(),
            worktree_id: "w".into(),
            repo_id: "r".into(),
            ..Default::default()
        })?;
        s.save_device(&PairedDevice {
            id: "phone".into(),
            name: "phone".into(),
            digest: "x".into(),
            fingerprint: "".into(),
            access: "view".into(),
        })?;
        let add = || -> StoreResult<String> {
            let stamp = generation(&s.lock_conn())?;
            let (view,changed)=s.manage_charts(serde_json::from_value(json!({
          "action":"publish","deviceId":"phone","threadId":"t","worktreeId":"w","generation":stamp,
          "chart":{"board":"Overview","title":"Revenue","revision":"v1","category":"City","measure":"Value",
             "rows":[{"label":"B","value":-5}]}
       }))?)?;
            assert_eq!(changed.as_deref(), Some("phone"));
            Ok(view["items"][0]["id"]
                .as_str()
                .ok_or_else(denied)?
                .to_string())
        };
        let read = |id| {
            s.chart_snapshots(
                "phone",
                View {
                    thread_id: "t".into(),
                    worktree_id: "w".into(),
                    snapshot_id: Some(id),
                },
            )
        };
        for sql in [
            "UPDATE chart_shares SET granted=granted-1800000",
            "UPDATE chart_shares SET granted=granted+3600000",
            "UPDATE threads SET lifecycle='archived'; UPDATE threads SET lifecycle='active';",
            "UPDATE paired_devices SET access='control'; UPDATE paired_devices SET access='view';",
        ] {
            let id = add()?;
            assert_eq!(read(id.clone())?["chart"]["rows"][0]["value"], -5);
            s.lock_conn().execute_batch(sql)?;
            assert!(read(id).is_err());
        }
        assert_eq!(
            s.lock_conn().query_row(
                "SELECT count(*) FROM main.sqlite_schema WHERE name LIKE 'chart_%'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            0
        );
        Ok(())
    }
}
