//! A trigger cursor moves atomically with its immutable run + step journal.
//! Configuration revisions track user consent. Cursor ticks only advance seq.
use crate::{DurableWorkflowRunRecord as Run, Store, StoreError, StoreResult};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Clock {
    pub workflow_id: String,
    pub version: i64,
    pub worktree_id: String,
    pub revision: i64,
    pub seq: i64,
    pub state: String,
    pub scope: String,
    pub settings: String,
    pub due: i64,
    pub cursor: String,
    pub note: String,
    pub touched: i64,
    pub last_run: String,
}
fn parse(r: &Row<'_>) -> rusqlite::Result<Clock> {
    Ok(Clock {
        workflow_id: r.get(0)?,
        version: r.get(1)?,
        worktree_id: r.get(2)?,
        revision: r.get(3)?,
        seq: r.get(4)?,
        state: r.get(5)?,
        scope: r.get(6)?,
        settings: r.get(7)?,
        due: r.get(8)?,
        cursor: r.get(9)?,
        note: r.get(10)?,
        touched: r.get(11)?,
        last_run: r.get(12)?,
    })
}
const SELECT:&str="SELECT workflow_id,version,worktree_id,revision,seq,state,scope,settings,due,cursor,note,touched,last_run FROM workflow_clocks";
fn bad(s: &str) -> StoreError {
    StoreError::Invalid(s.into())
}
fn one(changed: usize) -> StoreResult<()> {
    if changed != 1 {
        return Err(bad("schedule changed; review the current revision"));
    }
    Ok(())
}
pub struct Fire {
    pub clock: Clock,
    pub now: i64,
    pub source_key: String,
    pub note: String,
    pub next_due: i64,
    pub cursor: String,
    pub state: String,
    pub max_per_hour: i64,
}
impl Fire {
    fn advance(&self, db: &Connection, run: &str) -> StoreResult<()> {
        let c = &self.clock;
        one(db.execute("UPDATE workflow_clocks SET seq=seq+1,touched=?1,note=?2,due=?3,cursor=?4,state=?5,
            last_run=CASE WHEN ?6='' THEN last_run ELSE ?6 END WHERE workflow_id=?7 AND revision=?8
            AND seq=?9 AND state='active' AND version=?10 AND scope=?11 AND settings=?12 AND worktree_id=?13
            AND due=?14 AND cursor=?15 AND touched<=?1",params![self.now,self.note,self.next_due,self.cursor,self.state,
                run,c.workflow_id,c.revision,c.seq,c.version,c.scope,c.settings,c.worktree_id,c.due,c.cursor])?)
    }
    pub(crate) fn admit(&self, db: &Connection, r: &Run) -> StoreResult<()> {
        let c = &self.clock;
        if c.workflow_id != r.workflow_id
            || c.worktree_id != r.worktree_id
            || c.version != r.definition_version
            || self.now < c.due
            || !(1..=60).contains(&self.max_per_hour)
            || self.source_key.is_empty()
        {
            return Err(bad("workflow trigger scope mismatch"));
        }
        let (count, recent, total): (i64, bool, i64) = db.query_row(
            "SELECT COUNT(*),COALESCE(MAX(started),0)>?2-15,
                (SELECT COUNT(*) FROM durable_workflow_runs WHERE status='running')
             FROM workflow_fires WHERE workflow_id=?1 AND started>?2-3600",
            params![c.workflow_id, self.now],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        if count >= self.max_per_hour || recent || total > 8 {
            return Err(bad("workflow trigger budget exhausted"));
        }
        self.advance(db, &r.id)?;
        db.execute(
            "INSERT INTO workflow_fires(run_id,workflow_id,revision,seq,source_key,started,scope)
            VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                r.id,
                c.workflow_id,
                c.revision,
                c.seq,
                self.source_key,
                self.now,
                c.scope
            ],
        )?;
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnconfirmedWrite {
    pub run_id: String,
    pub step_id: String,
    pub worktree_id: String,
    pub output: String,
    pub created: i64,
}

impl Store {
    pub fn has_live_workflow_clock(&self) -> StoreResult<bool> {
        Ok(self.lock_conn().query_row("SELECT EXISTS(SELECT 1 FROM workflow_clocks WHERE state='active') OR EXISTS(SELECT 1 FROM durable_workflow_runs WHERE status IN ('running','waiting_signal'))",[],|r|r.get(0))?)
    }
    pub fn save_clock(&self, c: &Clock, expected: i64) -> StoreResult<()> {
        if expected < 0 || expected.checked_add(1) != Some(c.revision) || c.settings.len() > 8192 {
            return Err(bad("invalid workflow schedule"));
        }
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        let exists:bool=tx.query_row("SELECT EXISTS(SELECT 1 FROM durable_workflows WHERE id=?1 AND enabled=1 AND version=?2)
            AND (SELECT COUNT(*) FROM workflow_clocks WHERE state='active' AND workflow_id!=?1)<128",
            params![c.workflow_id,c.version],|r|r.get(0))?;
        if !exists {
            return Err(bad("definition changed or active schedule limit reached"));
        }
        one(tx.execute("INSERT INTO workflow_clocks
            (workflow_id,version,worktree_id,revision,seq,state,scope,settings,due,cursor,note,touched)
            SELECT ?1,?2,?3,?4,0,'active',?5,?6,?7,?8,'armed',?9
            WHERE ?10=COALESCE((SELECT revision FROM workflow_clocks WHERE workflow_id=?1),0)
            ON CONFLICT(workflow_id) DO UPDATE SET version=excluded.version,worktree_id=excluded.worktree_id,revision=excluded.revision,
            seq=0,state='active',scope=excluded.scope,settings=excluded.settings,due=excluded.due,cursor=excluded.cursor,
            note=excluded.note,touched=excluded.touched",params![c.workflow_id,c.version,c.worktree_id,c.revision,c.scope,c.settings,c.due,c.cursor,c.touched,expected])?)?;
        tx.commit()?;
        Ok(())
    }
    pub fn pause_clock(&self, id: &str, revision: i64, reason: &str) -> StoreResult<()> {
        let state = if reason == "paused" {
            "paused"
        } else {
            "needsReview"
        };
        one(self.lock_conn().execute(
            "UPDATE workflow_clocks SET revision=revision+1, state=?1,note=?2
             WHERE workflow_id=?3 AND revision=?4 AND state IN ('active','completed')",
            params![state, reason, id, revision],
        )?)
    }
    pub fn workflow_clocks(&self, due: Option<i64>) -> StoreResult<Vec<Clock>> {
        let db = self.lock_conn();
        let mut stmt = db.prepare(&format!(
            "{SELECT} WHERE ?1 IS NULL OR (state='active' AND due<=?1)
            ORDER BY due,workflow_id"
        ))?;
        let rows = stmt
            .query_map([due], parse)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }
    pub fn skip_fire(&self, f: &Fire) -> StoreResult<()> {
        f.advance(&self.lock_conn(), "")
    }
    /// None = manual run. A previously scheduled run with a revoked grant
    /// must never fall back to manual authorization.
    pub fn clock_for_run(&self, id: &str) -> StoreResult<Option<Clock>> {
        let db = self.lock_conn();
        let Some((wf, revision, scope)) = db
            .query_row(
                "SELECT workflow_id,revision,scope FROM workflow_fires WHERE run_id=?1",
                [id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .optional()?
        else {
            return Ok(None);
        };
        db.query_row(
            &format!(
                "{SELECT} WHERE workflow_id=?1 AND revision=?2 AND scope=?3 AND state IN ('active','completed')"
            ),
            params![wf, revision,scope],
            parse,
        )
        .optional()?
        .map(Some)
        .ok_or_else(|| bad("schedule paused or invalidated"))
    }
    /// A per-profile sliding window survives crash recovery. Missing releases
    /// conservatively occupy their lease for the maximum step duration.
    pub fn reserve_workflow_model(
        &self,
        run: &Run,
        step: &str,
        account: &str,
        now: i64,
        limit: i64,
    ) -> StoreResult<u64> {
        if account.is_empty() || !(1..=12).contains(&limit) {
            return Err(bad("model budget missing"));
        }
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        tx.execute(
            "DELETE FROM workflow_calls WHERE started<=?1-3600000 AND lease<=?1",
            [now],
        )?;
        let (blocked, last): (bool, i64) = tx.query_row(
            "SELECT COUNT(*)>=?3 OR COALESCE(MAX(lease),0)>?2,COALESCE(MAX(started),0)
          FROM workflow_calls WHERE account=?1",
            params![account, now, limit],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if blocked || now < last {
            return Err(bad(
                "model busy, too soon, or hourly workflow budget exhausted",
            ));
        }
        let slot = now.max(last.saturating_add(1000));
        one(tx.execute("INSERT OR IGNORE INTO workflow_calls(run_id,step_id,account,started,lease)
          SELECT ?1,?2,?3,?4,?4+610000 WHERE EXISTS(SELECT 1 FROM durable_workflow_runs WHERE id=?1 AND status='running' AND run_revision=?5)",
          params![run.id,step,account,slot,run.run_revision])?)?;
        tx.commit()?;
        Ok((slot - now) as u64)
    }
    pub fn release_workflow_model(&self, id: &str, step: &str) -> StoreResult<()> {
        self.lock_conn().execute(
            "UPDATE workflow_calls SET lease=0 WHERE run_id=?1 AND step_id=?2",
            params![id, step],
        )?;
        Ok(())
    }
    pub fn reserve_workflow_write(
        &self,
        run: &Run,
        step: &str,
        output: &str,
        now: i64,
    ) -> StoreResult<()> {
        one(self.lock_conn().execute("INSERT OR IGNORE INTO workflow_writes
            (run_id,step_id,worktree_id,output,status,created)
            SELECT ?1,?2,?3,?4,'unknown',?5 WHERE EXISTS(SELECT 1 FROM durable_workflow_runs WHERE id=?1 AND status='running' AND run_revision=?6)",
            params![run.id,step,run.worktree_id,output,now,run.run_revision])?)
    }
    pub fn pending_workflow_writes(&self) -> StoreResult<Vec<UnconfirmedWrite>> {
        let db = self.lock_conn();
        let mut stmt = db.prepare(
            "SELECT run_id,step_id,worktree_id,output,created FROM workflow_writes
            WHERE status='unknown' ORDER BY created DESC",
        )?;
        let writes = stmt
            .query_map([], |r| {
                Ok(UnconfirmedWrite {
                    run_id: r.get(0)?,
                    step_id: r.get(1)?,
                    worktree_id: r.get(2)?,
                    output: r.get(3)?,
                    created: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(writes)
    }
    pub fn settle_workflow_write(
        &self,
        id: &str,
        step: &str,
        output: &str,
        result: &str,
    ) -> StoreResult<()> {
        if !matches!(result, "confirmed" | "seen" | "absent") {
            return Err(bad("unknown verification outcome"));
        }
        one(self.lock_conn().execute("UPDATE workflow_writes SET status=?4
            WHERE run_id=?1 AND step_id=?2 AND output=?3 AND status='unknown' AND
            (?4='confirmed' OR NOT EXISTS(SELECT 1 FROM durable_workflow_runs WHERE id=?1 AND status='running'))",
            params![id,step,output,result])?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DurableWorkflowDef as Def, DurableWorkflowStepRecord as Step};
    fn setup(db: &Store) -> (Def, Run, Step, Fire) {
        let def = Def {
            id: "wf1".into(),
            name: "Weekly".into(),
            repo_id: "repo".into(),
            steps_json: "[]".into(),
            enabled: true,
            version: 1,
            ..Default::default()
        };
        db.upsert_durable_workflow(&def).unwrap();
        let run = Run {
            id: "run1".into(),
            workflow_id: def.id.clone(),
            worktree_id: "tree".into(),
            repo_id: def.repo_id.clone(),
            run_revision: 1,
            status: "running".into(),
            definition_version: 1,
            ..Default::default()
        };
        let entry = Step {
            run_id: run.id.clone(),
            step_index: 0,
            step_id: "measure".into(),
            step_kind: "local_artifact".into(),
            title: "data".into(),
            status: "pending".into(),
            output_json: "{}".into(),
            error_text: String::new(),
            started_at: String::new(),
            completed_at: String::new(),
        };
        let clock = Clock {
            workflow_id: def.id.clone(),
            version: def.version,
            worktree_id: run.worktree_id.clone(),
            revision: 1,
            scope: "profile-v1".into(),
            state: "active".into(),
            due: 10000,
            ..Default::default()
        };
        db.save_clock(&clock, 0).unwrap();
        assert!(db.save_clock(&clock, 0).is_err());
        let fire = Fire {
            clock,
            now: 10010,
            next_due: 15000,
            source_key: "10000".into(),
            note: "onTime".into(),
            state: "active".into(),
            cursor: String::new(),
            max_per_hour: 4,
        };
        (def, run, entry, fire)
    }
    #[test]
    fn trigger_and_journal_are_atomic_and_config_changes_revoke() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("state.db");
        let db = Store::open(&file).unwrap();
        let (mut def, run, mut step, f) = setup(&db);
        step.status = "running".into();
        assert!(db
            .admit_workflow(&def, &run, &[step.clone()], Some(&f))
            .is_err());
        assert_eq!(db.workflow_clocks(Some(10010)).unwrap().len(), 1);
        assert!(db.get_durable_workflow_run(&run.id).unwrap().is_none());
        step.status = "pending".into();
        db.admit_workflow(&def, &run, &[step], Some(&f)).unwrap();
        drop(db);
        let db = Store::open(file).unwrap();
        assert!(db.workflow_clocks(Some(10010)).unwrap().is_empty());
        assert!(db.skip_fire(&f).is_err());
        let c = db.clock_for_run(&run.id).unwrap().unwrap();
        assert_eq!(c.last_run, run.id);
        assert_eq!(c.seq, 1);
        assert!(db.clock_for_run("manual").unwrap().is_none());
        def.version += 1;
        db.upsert_durable_workflow(&def).unwrap();
        assert!(db.clock_for_run(&run.id).is_err());
        assert_eq!(db.workflow_clocks(None).unwrap()[0].state, "needsReview");
    }
    #[test]
    fn slot_limits_and_uncertain_effects_survive_cancellation() {
        let db = Store::open_in_memory().unwrap();
        let (def, run, step, f) = setup(&db);
        db.admit_workflow(&def, &run, &[step], Some(&f)).unwrap();
        let admit = |id, ts| db.reserve_workflow_model(&run, id, "account", ts, 2);
        assert_eq!(admit("1", 100000).unwrap(), 0);
        assert!(admit("2", 102000).is_err());
        db.release_workflow_model(&run.id, "1").unwrap();
        assert_eq!(admit("2", 100450).unwrap(), 550);
        db.release_workflow_model(&run.id, "2").unwrap();
        assert!(admit("3", 102000).is_err());
        assert_eq!(admit("3", 3700000).unwrap(), 0);
        assert!(admit("4", 90000).is_err());
        db.reserve_workflow_write(&run, "a", "r.html", 2200)
            .unwrap();
        assert!(db
            .reserve_workflow_write(&run, "b", "r.html", 2201)
            .is_err());
        assert!(db
            .settle_workflow_write(&run.id, "a", "r.html", "absent")
            .is_err());
        db.pause_clock(&def.id, 1, "paused").unwrap();
        assert!(db.clock_for_run(&run.id).is_err());
        db.cancel_workflow_run_atomic(&run.id, "2026-05-01T00:00:00Z")
            .unwrap();
        assert!(db
            .reserve_workflow_write(&run, "c", "other.html", 2203)
            .is_err());
        assert_eq!(db.pending_workflow_writes().unwrap().len(), 1);
        db.settle_workflow_write(&run.id, "a", "r.html", "seen")
            .unwrap();
        assert!(db.pending_workflow_writes().unwrap().is_empty());
    }
}
