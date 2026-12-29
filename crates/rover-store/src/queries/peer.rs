use super::*;

/// Persistent source-side lease. Reserve inside the same transaction as
/// the active-turn and queue checks, including paused/blocked queue entries.
impl Store {
    pub fn peer_lease(&self, id: &str) -> StoreResult<Option<String>> {
        self.lock_read_conn()
            .query_row(
                "SELECT value FROM kv_meta WHERE key='peer.handoff:'||?1",
                [id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn change_peer_lease(
        &self,
        id: &str,
        previous: Option<&str>,
        next: Option<&str>,
        reserve: bool,
    ) -> StoreResult<()> {
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        let key = format!("peer.handoff:{id}");
        let actual = tx
            .query_row("SELECT value FROM kv_meta WHERE key=?1", [&key], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        if actual.as_deref() != previous {
            return Err(StoreError::Invalid(
                "The handoff changed. Refresh its status.".into(),
            ));
        }
        if let Some(next) = next {
            if reserve {
                let available:bool=tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM threads WHERE id=?1 AND lifecycle IN ('active','')
                    AND status NOT IN ('working','blocked') AND pty_session_id='' AND queue_json='[]'
                    AND NOT EXISTS(SELECT 1 FROM permissions WHERE thread_id=?1 AND status='pending')
                    AND NOT EXISTS(SELECT 1 FROM threads WHERE parent_thread_id=?1
                     AND status IN ('working','blocked') AND (role_id LIKE 'delegate:%' OR role_id LIKE 'consult:%')))",
                    [id], |r|r.get(0))?;
                if !available {
                    return Err(StoreError::Invalid(
                        "Finish active work and send or withdraw queued messages before handoff."
                            .into(),
                    ));
                }
            } else {
                Self::read_thread(&tx, id)?;
            }
            tx.execute("INSERT INTO kv_meta(key,value,updated_at) VALUES (?1,?2,?3)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                params![key,next,now_utc()])?;
        } else {
            tx.execute("DELETE FROM kv_meta WHERE key=?1", [key])?;
        }
        tx.commit()?;
        Ok(())
    }
}

pub(crate) fn writable(tx: &Transaction<'_>, id: &str) -> StoreResult<()> {
    let locked: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM kv_meta WHERE key='peer.handoff:'||?1)",
        [id],
        |r| r.get(0),
    )?;
    if locked {
        return Err(StoreError::Invalid(
            "Session locked for handoff. Release it at the source before writing.".into(),
        ));
    }
    Ok(())
}
