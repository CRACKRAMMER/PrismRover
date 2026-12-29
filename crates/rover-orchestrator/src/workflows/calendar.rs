//! The host clock is the only execution clock. A web view supplies civil time
//! and an IANA name, never an offset from today's date or a TZ environment.
//! Reuse Desk's five-field syntax and its AND semantics for day fields.
use crate::automations::{cron_field_matches as fits, valid_cron};
use chrono::{Datelike, NaiveDate, NaiveDateTime, Timelike};
use jiff::{tz::TimeZone, Timestamp};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Source {
    Once { at: String, zone: String },
    Cron { expression: String, zone: String },
    Head,
    File { path: String },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Missed {
    Skip,
    Latest,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Slot {
    pub utc: i64,
    pub label: String,
    pub skipped: usize,
}

struct Calendar<'a> {
    zone: TimeZone,
    fields: Vec<&'a str>,
}

fn zone(name: &str) -> Result<TimeZone, String> {
    if name.is_empty() || name.len() > 80 || !name.is_ascii() {
        return Err("invalid time zone".into());
    }
    let (id, data) = jiff_tzdb::get(name).ok_or("choose an IANA time zone")?;
    TimeZone::tzif(id, data).map_err(|_| "missing time zone rules".into())
}
fn local(zone: &TimeZone, when: i64) -> Result<NaiveDateTime, String> {
    let utc = Timestamp::from_second(when).map_err(|_| "time out of range")?;
    let offset = i64::from(zone.to_offset(utc).seconds());
    chrono::DateTime::from_timestamp(when + offset, 0)
        .map(|x| x.naive_utc())
        .ok_or("time out of range".into())
}
fn resolve(zone: &TimeZone, dt: NaiveDateTime) -> Result<Option<Slot>, String> {
    let date = jiff::civil::DateTime::new(
        dt.year().try_into().map_err(|_| "invalid year")?,
        dt.month() as i8,
        dt.day() as i8,
        dt.hour() as i8,
        dt.minute() as i8,
        dt.second() as i8,
        0,
    )
    .map_err(|_| "invalid civil time")?;
    // Earlier mapping for a fold, no execution for a gap.
    let ts = zone
        .to_ambiguous_timestamp(date)
        .earlier()
        .map_err(|_| "time out of range")?;
    if zone.to_datetime(ts) != date {
        return Ok(None);
    }
    Ok(Some(Slot {
        utc: ts.as_second(),
        label: format!("{date} {}", zone.to_offset(ts)),
        skipped: 0,
    }))
}
impl<'a> Calendar<'a> {
    fn from(expression: &'a str, name: &str) -> Result<Self, String> {
        if expression.len() > 100 || !valid_cron(expression) {
            return Err("use five cron fields".into());
        }
        Ok(Self {
            zone: zone(name)?,
            fields: expression.split_whitespace().collect(),
        })
    }
    fn matches(&self, date: NaiveDate) -> bool {
        fits(self.fields[2], date.day())
            && fits(self.fields[3], date.month())
            && fits(self.fields[4], date.weekday().num_days_from_sunday())
    }
    /// Never iterate over a backlog of missed minutes. Seek by date and
    /// use the same predicate in either direction. At most 8 years to
    /// find a leap day across a non-leap century.
    fn slots(&self, pivot: i64, forward: bool, take: usize) -> Result<Vec<Slot>, String> {
        let wall = local(&self.zone, pivot)?;
        let mut day = wall.date();
        let mut hours: Vec<_> = (0..24).filter(|h| fits(self.fields[1], *h)).collect();
        let mut minutes: Vec<_> = (0..60).filter(|m| fits(self.fields[0], *m)).collect();
        if !forward {
            hours.reverse();
            minutes.reverse();
        }
        let mut out = Vec::new();
        let mut skipped = 0;
        for _ in 0..=366 * 8 {
            if self.matches(day) {
                for &h in &hours {
                    for &m in &minutes {
                        let dt = day.and_hms_opt(h, m, 0).ok_or("invalid time")?;
                        // For a repeated hour our only run is the first;
                        // when searching backwards from the second hour,
                        // later wall minutes in the first can still be due.
                        if forward && dt <= wall {
                            continue;
                        }
                        let Some(mut point) = resolve(&self.zone, dt)? else {
                            skipped += 1;
                            continue;
                        };
                        if (point.utc > pivot) == forward {
                            point.skipped = skipped;
                            skipped = 0;
                            out.push(point);
                            if out.len() == take {
                                return Ok(out);
                            }
                        }
                    }
                }
            }
            day = if forward {
                day.succ_opt()
            } else {
                day.pred_opt()
            }
            .ok_or("date out of range")?;
        }
        if out.is_empty() {
            return Err("no matching date within eight years".into());
        }
        Ok(out)
    }
}
impl Source {
    pub fn event(&self) -> bool {
        matches!(self, Self::Head | Self::File { .. })
    }
    fn first(&self) -> Result<Slot, String> {
        let Self::Once { at, zone: name } = self else {
            return Err("missing time".into());
        };
        if !matches!(at.len(), 16 | 19) {
            return Err("enter a local date and time".into());
        }
        let d = NaiveDateTime::parse_from_str(
            at,
            if at.len() == 16 {
                "%Y-%m-%dT%H:%M"
            } else {
                "%Y-%m-%dT%H:%M:%S"
            },
        )
        .map_err(|_| "enter a local date and time")?;
        resolve(&zone(name)?, d)?.ok_or("this time is skipped by daylight saving".into())
    }
    pub fn upcoming(&self, after: i64) -> Result<Vec<Slot>, String> {
        match self {
            Self::Once { .. } => Ok(vec![self.first()?]
                .into_iter()
                .filter(|slot| slot.utc > after)
                .collect()),
            Self::Cron { expression, zone } => {
                Calendar::from(expression, zone)?.slots(after, true, 3)
            }
            _ => Ok(Vec::new()),
        }
    }
    pub fn due(&self, first: i64, now: i64, missed: Missed) -> Result<Due, String> {
        if now < first || first <= 0 {
            return Err("occurrence is not due".into());
        }
        let (latest, next) = match self {
            Self::Once { .. } if self.first()?.utc == first => (first, None),
            Self::Cron { expression, zone } => {
                let calendar = Calendar::from(expression, zone)?;
                let last = if now - first < 60 {
                    first
                } else {
                    calendar.slots(now, false, 1)?[0].utc
                };
                if last < first {
                    return Err("time zone rules changed; rebind schedule".into());
                }
                (last, Some(calendar.slots(now, true, 1)?[0].clone()))
            }
            _ => return Err("schedule changed".into()),
        };
        Ok(Due {
            slot: latest,
            run: now - latest < 60 || missed == Missed::Latest,
            missed: now - first >= 60,
            next,
        })
    }
}
#[derive(Debug)]
pub struct Due {
    pub slot: i64,
    pub run: bool,
    pub missed: bool,
    pub next: Option<Slot>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Plan {
    pub source: Source,
    pub missed: Missed,
    pub max_runs_per_hour: i64,
    pub max_model_calls_per_hour: i64,
    pub releases: Vec<String>,
}
impl Plan {
    pub fn validate(&self, steps: &[super::WorkflowStepSpec]) -> Result<(), String> {
        use super::graph::{action, Action};
        if !(1..=60).contains(&self.max_runs_per_hour)
            || !(1..=12).contains(&self.max_model_calls_per_hour)
            || self.releases.len() > 12
        {
            return Err("invalid hourly workflow limits".into());
        }
        if steps.is_empty()
            || steps
                .iter()
                .any(|s| s.flow.is_none() || (action(s).is_none() && s.kind != "human_signal"))
        {
            return Err("only bounded, typed graphs can run on a schedule".into());
        }
        for (i, id) in self.releases.iter().enumerate() {
            if matches!(self.source, Source::Once { .. })
                || self.releases[..i].contains(id)
                || !steps
                    .iter()
                    .any(|s| s.id == *id && matches!(action(s), Some(Action::Analyze { .. })))
            {
                return Err("periodic consent requires a specific recurring analysis step".into());
            }
        }
        Ok(())
    }
}
pub fn approval(
    store: &rover_store::Store,
    r: &super::DurableWorkflowRunRecord,
) -> Result<Option<(i64, Plan)>, String> {
    let Some(c) = store
        .clock_for_run(&r.id)
        .map_err(|_| "schedule changed or paused")?
    else {
        if r.context_json.contains("\"__trigger\"")
            && serde_json::from_str::<serde_json::Value>(&r.context_json)
                .map_or(true, |v| v.get("__trigger").is_some())
        {
            return Err("scheduled grant missing".into());
        }
        return Ok(None);
    };
    if c.worktree_id != r.worktree_id
        || c.version != r.definition_version
        || c.workflow_id != r.workflow_id
    {
        return Err("workflow schedule binding changed".into());
    }
    let plan: Plan = serde_json::from_str(&c.settings).map_err(|_| "invalid workflow consent")?;
    let steps = serde_json::from_str::<Vec<super::WorkflowStepSpec>>(&r.frozen_steps_json)
        .map_err(|_| "missing workflow snapshot")?;
    plan.validate(&steps)?;
    Ok(Some((c.revision, plan)))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn utc(s: &str) -> i64 {
        s.parse::<chrono::DateTime<chrono::Utc>>()
            .unwrap()
            .timestamp()
    }
    fn clock(cron: &str) -> Source {
        Source::Cron {
            expression: cron.into(),
            zone: "America/New_York".into(),
        }
    }
    #[test]
    fn wall_time_survives_dst_and_reboot() {
        let spring = clock("30 2 * * *")
            .upcoming(utc("2026-03-07T09:00:00Z"))
            .unwrap();
        assert_eq!(spring[0].skipped, 1);
        assert_eq!(spring[0].utc, utc("2026-03-09T06:30:00Z"));
        assert!(Source::Once {
            at: "2026-03-08T02:30".into(),
            zone: "America/New_York".into()
        }
        .upcoming(0)
        .is_err());
        let fall = clock("30 1 * * *");
        let first = utc("2026-11-01T05:30:00Z");
        let later = utc("2026-11-01T06:15:00Z");
        assert_eq!(fall.upcoming(first - 60).unwrap()[0].utc, first);
        assert_eq!(
            fall.upcoming(later).unwrap()[0].utc,
            utc("2026-11-02T06:30:00Z")
        );
        assert_eq!(
            fall.due(first - 86400, later, Missed::Latest).unwrap().slot,
            first
        );
    }
    #[test]
    fn no_backlog_or_invalid_calendar() {
        let src = clock("0 6 * * 1");
        let first = utc("2026-02-02T11:00:00Z");
        let now = utc("2026-12-17T05:00:00Z");
        assert!(!src.due(first, now, Missed::Skip).unwrap().run);
        let catch = src.due(first, now, Missed::Latest).unwrap();
        assert!(catch.run && catch.missed);
        assert_eq!(catch.slot, utc("2026-12-14T11:00:00Z"));
        assert_eq!(catch.next.unwrap().utc, utc("2026-12-21T11:00:00Z"));
        assert!(clock("60 * * * *").upcoming(0).is_err());
        assert!(clock("5 * 31 2 *").upcoming(0).is_err());
        assert!(zone("../../etc/passwd").is_err());
        assert!(zone("UTC").is_ok());
    }
}
