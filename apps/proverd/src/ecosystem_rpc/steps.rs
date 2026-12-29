//! Workflow adapters. Only typed input, frozen recipients and the current
//! journal generation reach an effect. No browser/chat approvals are reused.
use super::{workflow_target, StepExecutionOutput, WorkflowStepSpec as Step};
use rover_agent::AgentManager;
use rover_orchestrator::workflows::graph::{self, Action};
use rover_store::DurableWorkflowRunRecord as Run;
use serde_json::{json, Value};

fn checked_command(command: &str) -> Result<&'static str, String> {
    if command.trim() != command
        || command.is_empty()
        || command.len() > 2048
        || command
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        || super::is_catastrophic_workflow_shell(command)
        || !rover_agent::policy::is_safe_readonly_shell(command)
            && rover_git::delivery::script_environment(command) != Some("files")
    {
        return Err("choose a permitted read-only project check".into());
    }
    if matches!(
        command,
        "git status" | "git status --short" | "git status --porcelain"
    ) {
        return Ok("git-status");
    }
    rover_git::delivery::script_environment(command)
        .ok_or_else(|| "an isolated command environment is not available on this host".into())
}
pub(super) fn prepare(agent: &AgentManager, specs: &mut [Step]) -> Result<(), String> {
    for s in specs {
        s.target_revision = match s.kind.as_str() {
            "agent_prompt" => workflow_target(agent, s)?,
            "plugin_tool" => agent
                .workflow_bi_revision(matches!(graph::action(s), Some(Action::BiExport { .. })))
                .map_err(|_| "BI workflow permission is not installed or is disabled")?,
            "shell_verify" if s.flow.is_some() => checked_command(&s.command)?.to_string(),
            _ => String::new(),
        };
    }
    Ok(())
}
fn validate_approval(agent: &AgentManager, r: &Run) -> Result<(), String> {
    let locked = agent
        .store
        .get_durable_workflow_run(&r.id)
        .map_err(|_| "missing workflow")?
        .ok_or("workflow not found")?;
    if locked.status != "running"
        || locked.run_revision != r.run_revision
        || locked.cancel_generation != r.cancel_generation
        || locked.current_step != r.current_step
        || locked.last_decision_id.is_empty()
        || locked.last_decision_id != r.last_decision_id
    {
        return Err("workflow authorization changed".into());
    }
    let record = agent
        .store
        .list_durable_workflow_steps(&r.id)
        .map_err(|_| "decision unavailable")?
        .into_iter()
        .find(|s| {
            s.step_index + 1 == r.current_step
                && s.step_kind == "human_signal"
                && s.status == "completed"
        })
        .ok_or("approval not found")?;
    let receipt: Value =
        serde_json::from_str(&record.output_json).map_err(|_| "decision unavailable")?;
    if receipt["approved"] != true || receipt["decisionId"] != r.last_decision_id {
        return Err("invalid approval receipt".into());
    }
    Ok(())
}
fn row(rows: &[Value], dimension: &str, metric: &str, label: &str) -> Result<Option<i64>, String> {
    let mut found = rows.iter().filter(|r| r[dimension] == label);
    let Some(item) = found.next() else {
        return Ok(None);
    };
    if found.next().is_some() {
        return Err("ambiguous chart label".into());
    }
    match &item[metric] {
        Value::Null => Ok(None),
        raw => raw
            .as_i64()
            .or_else(|| {
                raw.as_f64()
                    .filter(|n| n.fract() == 0.0 && n.abs() <= 1e12)
                    .map(|n| n as i64)
            })
            .map(Some)
            .ok_or_else(|| "expected a whole amount in the configured unit".into()),
    }
}

fn aggregate(chart: &Value, a: &Action, selection: &Value) -> Result<Value, String> {
    let Action::BiRead {
        dimension,
        metric,
        baseline_label,
        current_label,
        channel,
        unit,
        ..
    } = a
    else {
        return Err("missing read definition".into());
    };
    let data = &chart["data"];
    let rows = data["rows"].as_array().ok_or("no chart rows")?;
    if chart["label"] != *dimension
        || chart["value"] != *metric
        || data["applied_filters"] != json!({})
        || rows.len() > 50
        || data["row_count"].as_u64() != Some(rows.len() as u64)
        || !data["columns"].as_array().is_some_and(|columns| {
            [dimension, metric]
                .iter()
                .all(|x| columns.iter().filter(|v| **v == x.as_str()).count() == 1)
        })
    {
        return Err("incomplete, filtered or changed chart".into());
    }
    let mut stats = graph::measurement(
        row(rows, dimension, metric, baseline_label)?,
        row(rows, dimension, metric, current_label)?,
        unit,
        unit,
        channel,
    )?;
    stats["chart"] = selection.clone();
    Ok(stats)
}
async fn analyze(agent: &AgentManager, r: &Run, s: &Step, ctx: &Value, source: &str) -> Result<Value, String> {
    let fields = graph::projection(ctx, source)?;
    let profile = agent
        .profiles
        .get_raw(&s.profile_id)
        .ok_or("model configuration removed")?;
    if s.provider != "api"
        || workflow_target(agent, s)? != s.target_revision
        || s.target_revision != format!("/{}", profile.updated_at)
    {
        return Err("model configuration changed; review and publish again".into());
    }
    if agent
        .rate_limits
        .is_target_cooled_down(&format!("profile:{}", s.profile_id))
    {
        return Err("model is cooling down; no retry or fallback".into());
    }
    validate_approval(agent, r)?;
    let max = rover_orchestrator::workflows::calendar::approval(&agent.store, r)?
        .map_or(12, |(_, p)| p.max_model_calls_per_hour);
    let delay = agent
        .store
        .reserve_workflow_model(
            r,
            &s.id,
            &s.profile_id,
            chrono::Utc::now().timestamp_millis(),
            max,
        )
        .map_err(|_| "workflow model busy or hourly budget exhausted")?;
    struct Lease<'a>(&'a rover_store::Store, &'a str, &'a str);
    impl Drop for Lease<'_> {
        fn drop(&mut self) {
            let _ = self.0.release_workflow_model(self.1, self.2);
        }
    }
    let _lease = Lease(&agent.store, &r.id, &s.id);
    if delay > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        // The user's authorization applied to the original branch. Quota
        // reservation is not permission to proceed if it changed meanwhile.
        super::schedule::recheck(agent, r, ctx).await?;
    }
    validate_approval(agent, r)?;
    rover_orchestrator::workflows::calendar::approval(&agent.store, r)?;
    if workflow_target(agent, s)? != s.target_revision
        || agent
            .rate_limits
            .is_target_cooled_down(&format!("profile:{}", s.profile_id))
    {
        return Err("workflow recipient changed or cooling down".into());
    }
    let result = rover_agent::providers::run_llm_utility_json(
        &profile,
        Some(&s.model),
        &s.prompt,
        &fields.to_string(),
    )
    .await;
    let result = match result {
        Ok(r) => r,
        Err(msg) => {
            if msg.starts_with("HTTP 429") {
                let retry = rover_agent::rate_limit_guard::parse_retry_after_secs(&msg)
                    .map(|v| ("retry-after".into(), v.to_string()))
                    .into_iter()
                    .collect();
                agent.rate_limits.observe_http_response(
                    &s.profile_id,
                    &profile.protocol,
                    429,
                    &retry,
                );
                return Err("model quota exhausted; no retry or fallback".into());
            }
            return Err("model request failed; verify usage before restarting".into());
        }
    };
    agent.rate_limits.observe_http_response(
        &s.profile_id,
        &profile.protocol,
        200,
        &result.rate_limit_headers.into_iter().collect(),
    );
    if result.text.trim().is_empty() {
        return Err("empty model response".into());
    }
    Ok(
        json!({"text":result.text.chars().take(4096).collect::<String>(),"model":result.model,"profileId":s.profile_id,
      "fields":["channel","sales"],"inputTokens":result.input_tokens,"outputTokens":result.output_tokens}),
    )
}
pub(super) async fn execute(
    agent: &AgentManager,
    r: &Run,
    s: &Step,
    ctx: &Value,
) -> Result<StepExecutionOutput, String> {
    let action = graph::action(s).ok_or("missing step operation")?;
    let output = match action {
        Action::BiRead {
            path,
            document_id,
            revision,
            widget_id,
            ..
        } => {
            let selection = json!({"path":path,"revision":revision,"documentId":document_id,"widgetId":widget_id,"filters":{}});
            let chart = agent
                .workflow_bi(r, &s.target_revision, &selection, None)
                .await
                .map_err(|e| match e {
                    rover_platform::PlatformError::ServiceTransport(_)
                    | rover_platform::PlatformError::Timeout => "retryable read",
                    _ => "chart changed or BI workflow permission unavailable",
                })?;
            aggregate(&chart, action, &selection)?
        }
        Action::Analyze { source } => analyze(agent, r, s, ctx, source).await?,
        Action::BiExport { source, filename } => {
            validate_approval(agent, r)?;
            agent
                .workflow_bi(r, &s.target_revision, &ctx[source]["chart"], Some(filename))
                .await
                .map_err(|_| "export not confirmed. Verify the file before restarting")?
        }
        _ => return Err("unknown external operation".into()),
    };
    Ok(StepExecutionOutput {
        output,
        worktree_id: None,
    })
}
pub(super) async fn verify(
    agent: &AgentManager,
    git: &rover_git::GitManager,
    s: &Step,
    id: &str,
) -> Result<StepExecutionOutput, String> {
    let env = checked_command(&s.command)?;
    if s.target_revision != env {
        return Err("check environment changed".into());
    }
    let wt = git.get_worktree(id).map_err(|_| "worktree unavailable")?;
    let rules = agent.effective_policy_for_worktree(std::path::Path::new(&wt.path))?;
    let policy = rover_agent::evaluate_policy(
        rover_agent::POLICY_AUTO,
        rover_agent::ACTION_SHELL,
        &s.command,
        "",
        &s.command,
        Some(&rules),
    );
    if matches!(policy, rover_agent::PolicyDecision::Deny { .. })
        || env != "files" && !matches!(policy, rover_agent::PolicyDecision::Allow)
    {
        return Err("check denied by policy".into());
    }
    if env == "git-status" {
        let status = git
            .status_with_index_tree(id, false)
            .await
            .map_err(|_| "Git status unavailable")?;
        return Ok(StepExecutionOutput {
            output: json!({"exitCode":0,"changes":status.files.len(),"environment":env}),
            worktree_id: None,
        });
    }
    let code = git
        .check_workflow_command(&wt, &s.command, std::time::Duration::from_secs(90))
        .await
        .map_err(|_| "isolated check unavailable")?;
    if code != 0 {
        return Err(format!("isolated check exited {code}"));
    }
    Ok(StepExecutionOutput {
        output: json!({"exitCode":code,"environment":env}),
        worktree_id: None,
    })
}

pub(super) async fn verify_legacy(
    agent: &AgentManager,
    git: &rover_git::GitManager,
    spec: &Step,
    worktree: &str,
) -> Result<StepExecutionOutput, String> {
    if worktree.is_empty() {
        return Err("shell_verify step requires an active worktreeId".into());
    }
    let wt = git.get_worktree(worktree).map_err(|e| e.to_string())?;
    let cmd = spec.command.trim().to_string();
    if cmd.is_empty() {
        return Err("shell_verify step requires non-empty command".into());
    }
    let wt_path = std::path::PathBuf::from(&wt.path);
    let rules = agent.effective_policy_for_worktree(&wt_path)?;
    // Unattended `shell_verify` NEVER runs under POLICY_TURBO: only strictly
    // safe read-only commands or commands explicitly allowlisted by host/repo
    // policy may execute without interactive human approval.
    match rover_agent::evaluate_policy(
        rover_agent::POLICY_AUTO,
        rover_agent::ACTION_SHELL,
        &cmd,
        "",
        &cmd,
        Some(&rules),
    ) {
        rover_agent::PolicyDecision::Deny { reason } => {
            return Err(format!("shell_verify denied by host policy: {reason}"));
        }
        rover_agent::PolicyDecision::RequireApproval { reason, .. } => {
            return Err(format!(
                "shell_verify blocked because unattended workflow cannot approve: {reason}"
            ));
        }
        rover_agent::PolicyDecision::Allow => {}
    }
    if super::is_catastrophic_workflow_shell(&cmd) {
        return Err("shell_verify blocked destructive shell pattern in unattended workflow".into());
    }
    if matches!(
        cmd.as_str(),
        "git status" | "git status --short" | "git status --porcelain"
    ) {
        let status = git
            .status_with_index_tree(worktree, false)
            .await
            .map_err(|_| "Git status unavailable")?;
        return Ok(StepExecutionOutput {
            output: json!({"exitCode":0,"changes":status.files.len(),"environment":"git-status"}),
            worktree_id: None,
        });
    }
    let timeout = std::time::Duration::from_secs(120);
    let (stdout, _, status) = if rover_agent::policy::explicitly_allowed_shell(&cmd, &rules) {
        rover_git::shell::run_unattended(&wt_path, &cmd, timeout)
            .await
            .map_err(|e| format!("verification failed ({})", e.kind()))?
    } else {
        rover_git::shell::run_read_only(&wt_path, &cmd, timeout)
            .await
            .map_err(|e| format!("isolated verification failed ({})", e.kind()))?
            .ok_or("read-only isolation is unavailable for this command")?
    };
    if !status.success() {
        return Err(format!("verification exited {:?}", status.code()));
    }
    Ok(StepExecutionOutput {
        output: json!({
            "exitCode":status.code().unwrap_or(0),
            "outputBytesCaptured": stdout.len(),
        }),
        worktree_id: None,
    })
}
