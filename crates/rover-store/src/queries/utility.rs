//! Utility calls only need short text excerpts. They must obey the exact
//! same restart/compaction boundary as the next turn and cannot own a title
//! after a manual edit or after a newer turn has started.
use super::*;
use crate::ThreadCommand;

#[derive(Default, Debug)]
pub struct UtilityDialogue {
    pub user: String,
    pub assistant: String,
    pub plan: bool,
    pub failed: bool,
    pub stamp: String,
}

fn stamp(tx: &Transaction<'_>, current: &Thread) -> StoreResult<String> {
    let seq = tx
        .query_row(
            "SELECT rowid FROM thread_events WHERE thread_id=?1 AND kind IN
        ('user_message','assistant_message','handoff','context_rebuilt','context_compacted',
         'error','verification_failed','tool_result')
        ORDER BY event_id DESC, rowid DESC LIMIT 1",
            [&current.id],
            |r| r.get::<_, i64>(0),
        )
        .optional()?;
    Ok(crate::canonical_json_digest(&json!([
        current.id,
        current.turn_count,
        current.state_version,
        current.title_locked,
        current.title,
        current.lifecycle,
        current.provider,
        current.profile_id,
        current.model,
        current.instance_id,
        seq
    ])))
}

impl Store {
    pub fn utility_dialogue(&self, th: &Thread, for_title: bool) -> StoreResult<UtilityDialogue> {
        let mut db = self.lock_read_conn();
        let tx = db.transaction()?;
        let current = Self::read_thread(&tx, &th.id)?;
        if !matches!(current.lifecycle.as_str(), "" | "active")
            || current.state_version != th.state_version
            || current.turn_count != th.turn_count
            || current.provider != th.provider
            || current.profile_id != th.profile_id
            || current.model != th.model
            || current.instance_id != th.instance_id
        {
            return Ok(UtilityDialogue::default());
        }
        let before = th.turn_count.saturating_add(1);
        let (event, row) = Self::context_boundary(&tx, &th.id, before)?
            .map(|(e, r, _)| (e, r))
            .unwrap_or((-1, -1));
        let order = if for_title { "ASC" } else { "DESC" };
        let sql = format!(
            "SELECT turn, kind, substr(json_extract(payload_json,'$.text'),1,600),
                json_type(payload_json,'$.isPlan')='true'
             FROM thread_events WHERE thread_id=?1 AND turn<?2 AND (event_id,rowid)>(?3,?4)
             AND kind IN ('assistant_message','user_message') AND json_valid(payload_json)
             AND json_type(payload_json,'$.text')='text'
             ORDER BY event_id {order}, rowid {order} LIMIT 8"
        );
        let mut stmt = tx.prepare_cached(&sql)?;
        let mut rows = stmt.query(params![th.id, before, event, row])?;
        let mut result = UtilityDialogue {
            stamp: stamp(&tx, &current)?,
            ..Default::default()
        };
        let mut first_turn = None;
        while let Some(r) = rows.next()? {
            let turn: i32 = r.get(0)?;
            if turn != *first_turn.get_or_insert(turn) {
                break;
            }
            let kind: String = r.get(1)?;
            if kind == "user_message" && result.user.is_empty() {
                result.user = r.get(2)?
            }
            if kind == "assistant_message" && result.assistant.is_empty() {
                result.assistant = r.get(2)?;
                result.plan = r.get::<_, Option<bool>>(3)?.unwrap_or(false);
            }
        }
        if !for_title && first_turn.is_some() {
            result.failed=tx.query_row("SELECT EXISTS(SELECT 1 FROM thread_events WHERE thread_id=?1
               AND turn=?2 AND (event_id,rowid)>(?3,?4) AND (kind IN ('error','verification_failed')
               OR (kind='tool_result' AND json_valid(payload_json) AND json_type(payload_json,'$.ok')='false')))",
               params![th.id,first_turn,event,row],|r|r.get(0))?;
        }
        Ok(result)
    }

    pub fn utility_still_current(&self, id: &str, expected: &str) -> StoreResult<bool> {
        let mut db = self.lock_read_conn();
        let tx = db.transaction()?;
        Ok(stamp(&tx, &Self::read_thread(&tx, id)?)? == expected)
    }

    pub fn apply_utility_title(
        &self,
        id: &str,
        expected: &str,
        title: String,
        force: bool,
    ) -> StoreResult<bool> {
        let mut db = self.lock_conn();
        let tx = db.transaction()?;
        let th = Self::read_thread(&tx, id)?;
        if (th.title_locked && !force)
            || stamp(&tx, &th)? != expected
            || super::peer::writable(&tx, id).is_err()
        {
            return Ok(false);
        }
        let cmd = if th.title_locked {
            ThreadCommand::Rename {
                title,
                manual: true,
            }
        } else {
            ThreadCommand::AutoTitle {
                prompt_text: String::new(),
                proposed_title: Some(title),
            }
        };
        let outcome =
            Self::execute_thread_command_tx(&tx, id, None, cmd).map_err(StoreError::Invalid)?;
        tx.commit()?;
        Ok(!outcome.appended_events.is_empty())
    }
}
