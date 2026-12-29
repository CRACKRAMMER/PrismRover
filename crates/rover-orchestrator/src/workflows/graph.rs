//! Versioned workflow graphs use the durable sequential journal as their
//! topological order. No node may refer to a future step, arbitrary context
//! field, shell interpolation or output belonging to another workflow.
use super::{StepExecutionOutput, WorkflowStepSpec as Step};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Links {
    pub needs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<Branch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_attempts: Option<u8>,
}
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Branch {
    pub step: String,
    pub outcome: Outcome,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    True,
    False,
    Missing,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Operator {
    Gt,
    Gte,
    Lt,
    Lte,
    Eq,
    Ne,
    IsMissing,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Action {
    /// Integers in one declared unit. Missing baseline and zero are distinct.
    Measure {
        baseline: Option<i64>,
        current: Option<i64>,
        unit: String,
        baseline_unit: String,
        channel: String,
    },
    /// Read two labelled rows of one pinned, local BI chart. Only these
    /// aggregates leave the extension boundary. Never include a SQL string.
    BiRead {
        path: String,
        document_id: String,
        revision: String,
        widget_id: String,
        baseline_label: String,
        current_label: String,
        dimension: String,
        metric: String,
        unit: String,
        channel: String,
    },
    Test {
        source: String,
        field: String,
        op: Operator,
        #[serde(default)]
        value: Value,
    },
    Join {
        mode: JoinMode,
    },
    /// Deliberately different from an interactive agent: single API request,
    /// no tools, no memory and no implicit input from the rest of the graph.
    Analyze {
        source: String,
    },
    BiExport {
        source: String,
        filename: String,
    },
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum JoinMode {
    All,
    Selected,
}
pub fn action(s: &Step) -> Option<&Action> {
    s.flow.as_ref()?.action.as_ref()
}
pub fn pinned(s: &Step) -> bool {
    matches!(
        action(s),
        Some(Action::BiRead { .. } | Action::BiExport { .. })
    )
}
pub fn pure_read(s: &Step) -> bool {
    matches!(
        action(s),
        Some(
            Action::Measure { .. }
                | Action::BiRead { .. }
                | Action::Test { .. }
                | Action::Join { .. }
        )
    )
}
fn short(s: &str, n: usize) -> bool {
    !s.trim().is_empty() && s.trim() == s && s.len() <= n && !s.chars().any(char::is_control)
}
fn flat_file(s: &str, suffix: &str) -> bool {
    short(s, 180)
        && s.len() > suffix.len()
        && !s.starts_with('.')
        && !s.contains(['/', '\\', ':'])
        && s.to_ascii_lowercase().ends_with(suffix)
}
fn bounded(n: i64) -> bool {
    n.unsigned_abs() <= 1_000_000_000_000
}
fn check_action(s: &Step, a: &Action) -> bool {
    match a {
        Action::Measure {
            baseline,
            current,
            unit,
            baseline_unit,
            channel,
        } => {
            s.kind == "local_artifact"
                && short(unit, 32)
                && short(baseline_unit, 32)
                && short(channel, 96)
                && baseline.is_none_or(bounded)
                && current.is_none_or(bounded)
        }
        Action::BiRead {
            path,
            document_id,
            revision,
            widget_id,
            baseline_label,
            current_label,
            metric,
            dimension,
            channel,
            unit,
        } => {
            s.kind == "plugin_tool"
                && flat_file(path, ".bihx")
                && metric != dimension
                && baseline_label != current_label
                && short(channel, 96)
                && short(unit, 32)
                && [
                    document_id,
                    revision,
                    widget_id,
                    baseline_label,
                    current_label,
                    metric,
                    dimension,
                ]
                .into_iter()
                .all(|v| short(v, 192))
        }
        Action::BiExport { filename, .. } => {
            s.kind == "plugin_tool" && flat_file(filename, ".html")
        }
        Action::Analyze { .. } => {
            s.kind == "agent_prompt"
                && s.provider == "api"
                && short(&s.profile_id, 192)
                && s.instance_id.is_empty()
                && short(&s.model, 192)
                && short(&s.prompt, 2048)
        }
        Action::Test {
            field, op, value, ..
        } => {
            if s.kind != "condition" {
                return false;
            }
            let equality = matches!(op, Operator::Eq | Operator::Ne);
            let missing = *op == Operator::IsMissing;
            if missing && !value.is_null() {
                return false;
            }
            match field.as_str() {
                "dropPercent" | "baseline" | "current" => {
                    missing
                        || value
                            .as_f64()
                            .is_some_and(|n| n.is_finite() && n.abs() <= 1e12)
                }
                "unit" | "channel" => {
                    missing || equality && value.as_str().is_some_and(|s| short(s, 96))
                }
                "comparable" => missing || equality && value.is_boolean(),
                _ => false,
            }
        }
        Action::Join { .. } => s.kind == "join",
    }
}
pub(super) fn validate(steps: &[Step]) -> Result<(), String> {
    // Sequential and visual definitions share the runtime context and
    // signal receipt keys. Neither may shadow counters or a previous answer.
    let mut waits = HashSet::new();
    for s in steps {
        let fail = |msg: &str| format!("{} · {}", s.id, msg);
        if s.id.starts_with("signal_")
            || s.id.starts_with("__")
            || matches!(s.id.as_str(), "constructor" | "prototype")
        {
            return Err(fail("reserved key"));
        }
        if s.kind == "human_signal" {
            let key = if s.signal_name.is_empty() {
                &s.id
            } else {
                &s.signal_name
            };
            if !short(key, 128) || !waits.insert(key.clone()) {
                return Err(fail("duplicate decision name"));
            }
        }
    }
    if !steps.iter().any(|s| s.flow.is_some()) {
        return Ok(());
    }
    if steps.len() > 32 || steps.iter().filter(|s| s.kind == "agent_prompt").count() > 12 {
        return Err("a graph permits at most 32 steps and 12 model steps".into());
    }
    let mut earlier: HashMap<&str, &Step> = HashMap::new();
    let mut depth: HashMap<&str, usize> = HashMap::new();
    for (i, s) in steps.iter().enumerate() {
        let fail = |msg: &str| format!("{} · {}", s.id, msg);
        let f = s
            .flow
            .as_ref()
            .ok_or_else(|| fail("all graph nodes need explicit links"))?;
        if !(1..=600).contains(&f.timeout_sec.unwrap_or(120))
            || !(1..=3).contains(&f.max_attempts.unwrap_or(1))
            || f.max_attempts.unwrap_or(1) > 1 && !matches!(action(s), Some(Action::BiRead { .. }))
        {
            return Err(fail("only a bounded read can be retried"));
        }
        if f.needs.len() > 12
            || f.needs.iter().collect::<HashSet<_>>().len() != f.needs.len()
            || f.needs.iter().any(|k| !earlier.contains_key(k.as_str()))
        {
            return Err(fail("duplicate, missing or cyclic dependency"));
        }
        let d = f
            .needs
            .iter()
            .filter_map(|id| depth.get(id.as_str()))
            .max()
            .copied()
            .unwrap_or(0)
            + 1;
        if d > 24 {
            return Err(fail("graph depth exceeds 24"));
        }
        depth.insert(&s.id, d);
        if let Some(branch) = &f.when {
            if !f.needs.contains(&branch.step) || earlier[branch.step.as_str()].kind != "condition"
            {
                return Err(fail("branch must use an incoming condition"));
            }
        }
        let mut guarded = s.kind == "git_commit";
        match &f.action {
            None if matches!(
                s.kind.as_str(),
                "agent_prompt" | "worktree_create" | "git_commit" | "shell_verify" | "human_signal"
            ) => {}
            Some(a) if check_action(s, a) => match a {
                Action::Test { source, .. }
                | Action::Analyze { source }
                | Action::BiExport { source, .. } => {
                    if !f.needs.contains(source) {
                        return Err(fail("connect the input to its source"));
                    }
                    let input = action(earlier[source.as_str()]);
                    if !matches!(input, Some(Action::Measure { .. } | Action::BiRead { .. }))
                        || matches!(a, Action::BiExport { .. })
                            && !matches!(input, Some(Action::BiRead { .. }))
                    {
                        return Err(fail("source does not provide the required data"));
                    }
                    guarded = !matches!(a, Action::Test { .. });
                }
                Action::Join { .. } if f.needs.is_empty() => {
                    return Err(fail("join has no inputs"))
                }
                _ => (),
            },
            _ => return Err(fail("incomplete node or incompatible field type")),
        }
        if guarded {
            let prev = i
                .checked_sub(1)
                .map(|k| &steps[k])
                .filter(|v| v.kind == "human_signal")
                .ok_or_else(|| fail("add a review immediately before this action"))?;
            let review = prev.flow.as_ref().ok_or_else(|| fail("missing review"))?;
            if !f.needs.contains(&prev.id)
                || f.when != review.when
                || f.needs
                    .iter()
                    .any(|k| k != &prev.id && !review.needs.contains(k))
            {
                return Err(fail(
                    "connect the review and action to the same inputs and branch",
                ));
            }
        }
        earlier.insert(&s.id, s);
    }
    Ok(())
}

// Do not pass arbitrary context or tool replies through the graph boundary.
pub fn measurement(
    baseline: Option<i64>,
    current: Option<i64>,
    baseline_unit: &str,
    unit: &str,
    channel: &str,
) -> Result<Value, String> {
    if !baseline.is_none_or(bounded)
        || !current.is_none_or(bounded)
        || !short(unit, 32)
        || !short(baseline_unit, 32)
        || !short(channel, 96)
    {
        return Err("invalid or out-of-range input".into());
    }
    let comparable = baseline.is_some_and(|n| n > 0) && current.is_some() && unit == baseline_unit;
    // Multiply the integer difference before division. 100 → 90 is exactly
    // 10%, not 9.999999 or 10.000001, and zero never becomes infinity.
    let drop = match (baseline, current) {
        (Some(b), Some(c)) if comparable => Some(((b - c) * 100) as f64 / b as f64),
        _ => None,
    };
    Ok(
        json!({"baseline":baseline,"current":current,"baselineUnit":baseline_unit,"unit":unit,
            "channel":channel,"comparable":comparable,"dropPercent":drop}),
    )
}
fn comparison(v: &Value, op: Operator, value: &Value) -> Result<Outcome, String> {
    if matches!(op, Operator::IsMissing) {
        return Ok(if v.is_null() {
            Outcome::True
        } else {
            Outcome::False
        });
    }
    if v.is_null() {
        return Ok(Outcome::Missing);
    }
    let order = match (v, value) {
        (Value::Number(a), Value::Number(b)) => a
            .as_f64()
            .zip(b.as_f64())
            .and_then(|(a, b)| a.partial_cmp(&b)),
        (Value::String(a), Value::String(b)) => Some(a.cmp(b)),
        (Value::Bool(a), Value::Bool(b)) => Some(a.cmp(b)),
        _ => None,
    }
    .ok_or("wrong input type")?;
    let yes = match op {
        Operator::Eq => order.is_eq(),
        Operator::Ne => order.is_ne(),
        Operator::Gt => order.is_gt(),
        Operator::Gte => order.is_ge(),
        Operator::Lt => order.is_lt(),
        Operator::Lte => order.is_le(),
        Operator::IsMissing => false,
    };
    Ok(if yes { Outcome::True } else { Outcome::False })
}
pub fn selected(s: &Step, context: &Value) -> Result<bool, String> {
    let Some(links) = &s.flow else {
        return Ok(true);
    };
    let mut active = 0;
    for k in &links.needs {
        let entry = context.get(k).ok_or("missing predecessor receipt")?;
        if entry.get("skipped") != Some(&Value::Bool(true)) {
            active += 1;
        }
    }
    if matches!(
        links.action,
        Some(Action::Join {
            mode: JoinMode::Selected
        })
    ) {
        if active == 0 {
            return Ok(false);
        }
    } else if active != links.needs.len() {
        return Ok(false);
    }
    if let Some(branch) = &links.when {
        if context[&branch.step]["skipped"] == true {
            return Ok(false);
        }
        let result = serde_json::from_value::<Outcome>(context[&branch.step]["outcome"].clone())
            .map_err(|_| "invalid branch receipt")?;
        return Ok(result == branch.outcome);
    }
    Ok(true)
}

pub fn local(s: &Step, context: &Value) -> Option<Result<StepExecutionOutput, String>> {
    let output = match action(s)? {
        Action::Measure {
            baseline,
            current,
            unit,
            baseline_unit,
            channel,
        } => measurement(*baseline, *current, baseline_unit, unit, channel),
        Action::Test {
            source,
            field,
            op,
            value,
        } => comparison(&context[source][field], *op, value)
            .map(|v| json!({"outcome":v,"field":field})),
        Action::Join { .. } => {
            let selected: Vec<_> = s
                .flow
                .as_ref()?
                .needs
                .iter()
                .filter(|k| context[*k]["skipped"] != true)
                .collect();
            Ok(json!({"received":selected}))
        }
        _ => return None,
    };
    Some(output.map(|output| StepExecutionOutput {
        output,
        worktree_id: None,
    }))
}
/// Sensitive model steps can only release these two fields from an approved
/// summary. No original rows, path, review response or baseline are forwarded.
pub fn projection(context: &Value, source: &str) -> Result<Value, String> {
    let row = &context[source];
    if row["comparable"] != true
        || !row["channel"].as_str().is_some_and(|s| short(s, 96))
        || !row["current"].as_i64().is_some_and(bounded)
    {
        return Err("a comparable summary is required".into());
    }
    Ok(json!({"channel":row["channel"],"sales":row["current"]}))
}
/// Keep the legacy text for older hosts. The waiting journal also carries a
/// typed projection so a client need not interpret arbitrary prompt text.
pub(super) fn review(
    step: &Step, next: Option<&Step>, context: &Value,
) -> Result<(String, Option<Value>), String> {
    let label = if step.prompt.trim().is_empty() { &step.title } else { &step.prompt };
    let Some(next) = next else {
        return Ok((label.clone(), None));
    };
    match action(next) {
        Some(Action::Analyze { source }) => {
            let data = projection(context, source)?;
            let text = format!(
                "{label}\n{} / {} · {}\n{}\n{}",
                next.profile_id, next.model, next.provider, next.prompt, data
            );
            Ok((text, Some(json!({
                "kind":"model", "stepId":next.id, "label":label,
                "profileId":next.profile_id,"provider":next.provider,"model":next.model,
                "profileUpdatedAt":next.target_revision.strip_prefix('/'),
                "prompt":next.prompt,"fields":data,
            }))))
        }
        Some(Action::BiExport { source, filename }) => {
            let id = &context[source]["chart"];
            let path = id["path"].as_str().ok_or("missing pinned board")?;
            let revision = id["revision"].as_str().ok_or("missing pinned board")?;
            let text = format!("{label}\n整张看板，可能含敏感数据 · Whole board, may contain sensitive data\n{path} · {revision} → {filename}");
            Ok((text, Some(json!({
                "kind":"export", "stepId":next.id, "label":label,
                "path":path, "revision":revision, "filename":filename,
            }))))
        }
        _ => Ok((label.clone(), None)),
    }
}
/// Preview is a pure walk over the published schema. A chart sample is
/// explicitly typed and never treated as a real read, save or approval.
pub fn preview(steps: &[Step], samples: &Value) -> Result<Value, String> {
    super::validate_steps(steps)?;
    if samples.as_object().is_none_or(|v| {
        v.len() > 32
            || v.keys().any(|key| {
                !steps
                    .iter()
                    .any(|s| s.id == *key && matches!(action(s), Some(Action::BiRead { .. })))
            })
    }) {
        return Err("invalid preview samples".into());
    }
    let mut context = json!({});
    let mut plan = vec![];
    for s in steps {
        let mut status = "local";
        let entry = if !selected(s, &context)? {
            status = "skipped";
            json!({"skipped":true})
        } else if let Some(out) = local(s, &context) {
            out?.output
        } else if let Some(Action::BiRead { unit, channel, .. }) = action(s) {
            status = "sample";
            let sample = &samples[&s.id];
            if !sample.is_null()
                && sample.as_object().is_none_or(|m| {
                    m.iter().any(|(k, v)| {
                        !matches!(k.as_str(), "baseline" | "current")
                            || (!v.is_null() && !v.is_i64())
                    })
                })
            {
                return Err("a sample accepts only integer baseline and current".into());
            }
            measurement(
                sample["baseline"].as_i64(),
                sample["current"].as_i64(),
                unit,
                unit,
                channel,
            )?
        } else if s.kind == "human_signal" {
            status = "review";
            json!({"simulated":true})
        } else if s.kind == "agent_prompt" {
            status = "model";
            let fields = if let Some(Action::Analyze { source }) = action(s) {
                projection(&context, source)?
            } else {
                json!({"prompt":s.prompt})
            };
            json!({"provider":s.provider,"model":s.model,"profile":s.profile_id,"fields":fields})
        } else if let Some(Action::BiExport { filename, .. }) = action(s) {
            status = "write";
            json!({"filename":filename,"scope":"whole_board"})
        } else {
            status = if s.kind == "shell_verify" {
                "command"
            } else {
                "write"
            };
            json!({"simulated":true})
        };
        plan.push(json!({"id":s.id,"status":status,"result":entry}));
        context[&s.id] = entry;
    }
    Ok(json!({"plan":plan}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflows::{DurableWorkflowEngine, StepExecutorFn, UpsertWorkflowInput};
    use std::sync::{
        atomic::{AtomicUsize, Ordering::SeqCst},
        Arc,
    };
    fn fixture(base: i64, now: i64) -> Vec<Step> {
        serde_json::from_value(json!([
        {"id":"report","title":"Local summary","kind":"local_artifact","flow":{"needs":[],"action":{"type":"measure","baseline":base,"current":now,"channel":"Online","unit":"EUR","baselineUnit":"EUR"}}},
        {"id":"decline","title":"Change","kind":"condition","flow":{"needs":["report"],"action":{"type":"test","source":"report","field":"dropPercent","op":"gt","value":10}}},
        {"id":"consent","title":"Share","kind":"human_signal","flow":{"needs":["report","decline"],"when":{"step":"decline","outcome":"true"}}},
        {"id":"explain","title":"Explain","kind":"agent_prompt","model":"model","provider":"api","profileId":"profile","prompt":"Explain","flow":{"needs":["report","decline","consent"],"action":{"type":"analyze","source":"report"},"when":{"step":"decline","outcome":"true"}}},
        {"id":"meet","title":"Join","kind":"join","flow":{"needs":["report","explain"],"action":{"type":"join","mode":"selected"}}}
    ])).unwrap()
    }
    fn engine(calls: &Arc<AtomicUsize>) -> Arc<DurableWorkflowEngine> {
        let execute: StepExecutorFn = {
            let calls = calls.clone();
            Arc::new(move |_, s, ctx| {
                assert_eq!(s.id, "explain");
                calls.fetch_add(1, SeqCst);
                assert_eq!(
                    projection(&ctx, "report").unwrap(),
                    json!({"channel":"Online","sales":88})
                );
                Box::pin(async {
                    Ok(StepExecutionOutput {
                        worktree_id: None,
                        output: json!({"approved":true}),
                    })
                })
            })
        };
        DurableWorkflowEngine::new(
            Arc::new(rover_store::Store::open_in_memory().unwrap()),
            execute,
        )
    }
    fn input(s: Vec<Step>) -> UpsertWorkflowInput {
        serde_json::from_value(json!({"name":"Weekly","steps":s})).unwrap()
    }
    #[tokio::test]
    async fn scheduled_receipt_is_durable_and_never_shared_with_manual_execution() {
        use rover_store::schedules::{Clock, Fire};
        let count = Arc::new(AtomicUsize::new(0));
        let engine = engine(&count);
        let mut wf = input(fixture(100, 88));
        wf.repo_id = "repo".into();
        let id = engine.upsert_workflow(wf).unwrap().id;
        let def = engine.store.get_durable_workflow(&id).unwrap().unwrap();
        let clock=Clock{workflow_id:id.clone(),version:def.version,worktree_id:"wt".into(),
            revision:1,state:"active".into(),scope:"pinned".into(),
            settings:json!({"source":{"kind":"head"},"maxRunsPerHour":4,"maxModelCallsPerHour":1,"missed":"skip","releases":["explain"]}).to_string(),
            ..Default::default()};
        engine.store.save_clock(&clock, 0).unwrap();
        let fire = Fire {
            clock,
            now: 10000,
            source_key: "commit.01".into(),
            note: "change".into(),
            next_due: 0,
            cursor: "hash".into(),
            state: "active".into(),
            max_per_hour: 4,
        };
        let run = engine.begin_triggered(&def, &fire).unwrap();
        let result = engine.advance_run(&run.id).await.unwrap();
        assert_eq!(result.run.status, "completed");
        let receipt: Value = serde_json::from_str(&result.steps[2].output_json).unwrap();
        assert_eq!(receipt["actor"], "schedule");
        assert_eq!(receipt["decisionId"], result.run.last_decision_id);
        assert_eq!(count.load(SeqCst), 1);
        assert!(engine.begin_triggered(&def, &fire).is_err());
        let manual = engine
            .start_run(&id, Some("wt".into()), None)
            .await
            .unwrap();
        assert_eq!(manual.run.status, "waiting_signal");
        assert!(manual.run.last_decision_id.is_empty());
        assert_eq!(count.load(SeqCst), 1);
    }

    #[test]
    fn sequential_steps_cannot_shadow_the_journal_or_drop_a_branch() {
        let gate = json!({"id":"first","kind":"human_signal","title":"Review"});
        for name in [
            "__activeMs",
            "__trigger",
            "signal_a",
            "constructor",
            "prototype",
        ] {
            let mut node = gate.clone();
            node["id"] = json!(name);
            assert!(validate(&[serde_json::from_value(node).unwrap()]).is_err());
        }
        let mut other = gate.clone();
        other["id"] = json!("second");
        other["signalName"] = json!("first");
        let steps: Vec<Step> = serde_json::from_value(json!([gate, other])).unwrap();
        assert!(validate(&steps).is_err());
        other["when"] = json!({"step":"first","outcome":"true"});
        assert!(serde_json::from_value::<Step>(other).is_err());
        let mut valid = fixture(100, 88);
        valid[1].flow.as_mut().unwrap().action = Some(Action::Test {
            source: "report".into(),
            field: "current".into(),
            op: Operator::IsMissing,
            value: Value::Null,
        });
        assert!(validate(&valid).is_ok());
    }

    #[test]
    fn malformed_graph_is_not_published() {
        let valid = fixture(100, 88);
        validate(&valid).unwrap();
        for (i, field, x) in [
            (3, "needs", json!(["report", "decline"])),
            (1, "needs", json!(["explain"])),
            (1, "needs", json!([])),
            (
                1,
                "action",
                json!({"type":"test","source":"report","field":"price","op":"gt","value":2}),
            ),
            (
                1,
                "action",
                json!({"type":"test","source":"report","field":"current","op":"gt","value":"2"}),
            ),
            (
                1,
                "action",
                json!({"type":"test","source":"report","field":"current","op":"isMissing","value":42}),
            ),
            (3, "maxAttempts", json!(2)),
            (3, "when", json!(null)),
            (0, "timeoutSec", json!(1201)),
        ] {
            let mut v = serde_json::to_value(&valid).unwrap();
            v[i]["flow"][field] = x.clone();
            assert!(
                validate(&serde_json::from_value::<Vec<Step>>(v).unwrap()).is_err(),
                "{i}/{field}/{x}"
            );
        }
    }
    #[tokio::test]
    async fn pure_preview_and_journal_agree_at_threshold_missing_rejection_and_restart() {
        let calls = Arc::new(AtomicUsize::new(0));
        let e = engine(&calls);
        for (base, now, branch) in [
            (100, 97, "false"),
            (100, 90, "false"),
            (0, 88, "missing"),
            (100, 88, "true"),
        ] {
            let v = fixture(base, now);
            let plan = preview(&v, &json!({})).unwrap();
            assert_eq!(plan["plan"][1]["result"]["outcome"], branch);
            let def = e.upsert_workflow(input(v)).unwrap();
            let r = e.start_run(&def.id, None, None).await.unwrap();
            assert_eq!(calls.load(SeqCst), 0);
            if branch != "true" {
                assert_eq!(r.run.status, "completed");
                assert_eq!(r.steps[3].status, "skipped");
                assert_eq!(r.steps[4].status, "completed");
            } else {
                assert_eq!(r.run.status, "waiting_signal");
                assert!(e.start_run(&def.id, None, None).await.is_err());
                assert!(r.run.signal_prompt.contains("Online"));
                assert!(!r.run.signal_prompt.contains("baseline"));
                let receipt: Value = serde_json::from_str(&r.steps[2].output_json).unwrap();
                assert_eq!(receipt["review"]["kind"], "model");
                assert_eq!(receipt["review"]["prompt"], "Explain");
                assert_eq!(receipt["review"]["fields"], json!({"channel":"Online","sales":88}));
                assert_eq!(
                    e.deliver_signal(&r.run.id, false, "")
                        .await
                        .unwrap()
                        .run
                        .status,
                    "cancelled"
                );
                assert_eq!(calls.load(SeqCst), 0);
                let next = e.start_run(&def.id, None, None).await.unwrap();
                let reopened = DurableWorkflowEngine::new(e.store.clone(), e.executor.clone());
                assert_eq!(reopened.recover_unfinished_runs().await, 0);
                let done = reopened
                    .deliver_signal(&next.run.id, true, "")
                    .await
                    .unwrap();
                assert_eq!(done.run.status, "completed");
                assert_eq!(calls.load(SeqCst), 1);
            }
        }
    }
    #[tokio::test]
    async fn read_pair_starts_concurrently_and_cannot_release_a_failed_pair() {
        let shared = Arc::new(tokio::sync::Barrier::new(2));
        let run: StepExecutorFn = Arc::new(move |_, s, _| {
            let barrier = shared.clone();
            Box::pin(async move {
                barrier.wait().await;
                if s.id == "left" {
                    return Err("unavailable".into());
                }
                Ok(StepExecutionOutput {
                    output: json!({"ok":true}),
                    worktree_id: None,
                })
            })
        });
        let e = DurableWorkflowEngine::new(
            Arc::new(rover_store::Store::open_in_memory().unwrap()),
            run,
        );
        let mut steps:Vec<Step>=["left","right"].into_iter().map(|id|serde_json::from_value(json!({
        "id":id,"title":"Inspect","kind":"plugin_tool","flow":{"needs":[],"timeoutSec":2,
        "action":{"type":"biRead","path":"sales.bihx","documentId":"sales","widgetId":"amount","revision":"v1",
        "baselineLabel":"Jan","currentLabel":"Feb","metric":"Sales","dimension":"Month","channel":"All","unit":"CNY"}}})).unwrap()).collect();
        steps.push(serde_json::from_value(json!({"id":"gate","title":"Review","kind":"human_signal","flow":{"needs":["left","right"]}})).unwrap());
        let def = e.upsert_workflow(input(steps)).unwrap();
        let view = e.start_run(&def.id, None, None).await.unwrap();
        assert_eq!(view.run.status, "failed");
        assert_eq!(view.steps[0].error_text, "unavailable");
        assert_eq!(view.steps[1].status, "completed");
        assert_eq!(view.steps[2].status, "pending");
    }
}
