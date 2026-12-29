//! Owner-configured stdin/stdout assistants and Pi's JSONL protocol.
//! Scope each child process to one admitted turn. History remains in the host
//! store, never in a recipient's ambient "last session" or process arguments.
use super::*;
use std::time::Duration;
use tokio::io::AsyncReadExt;

mod pi;

const MAX_ANSWER: usize = 2 * 1024 * 1024;
const HISTORY_LIMIT: usize = 64 * 1024;
const ENV: &[&str] = &[
    "HOME",
    "USER",
    "USERPROFILE",
    "LOGNAME",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "SystemRoot",
    "WINDIR",
    "PATHEXT",
    "COMSPEC",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "SHELL",
    "PI_CODING_AGENT_DIR",
];

// Catalog probes may read their own configured home. Do not copy the
// daemon's auth/IPC variables or a different assistant's overrides.
pub(super) fn catalog_command(bin: &str, provider: &str, env: &HashMap<String, String>) -> Command {
    let mut cmd = Command::new(bin);
    cmd.env_clear();
    let keys: &[&str] = match provider {
        "codex" => &["CODEX_HOME", "CODEX_MODEL"],
        "opencode" => &["OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG"],
        "pi" => &["PI_CODING_AGENT_DIR"],
        _ => &[],
    };
    for key in ENV.iter().filter(|s| **s != "PI_CODING_AGENT_DIR").chain(
        keys.iter()
            .filter(|_| !keys.first().is_some_and(|k| env.contains_key(*k))),
    ) {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    cmd.env(
        "PATH",
        rover_platform::cli_env::child_path_for_binary(Some(bin), false),
    )
    .envs(env)
    .env("NO_COLOR", "1")
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .kill_on_drop(true);
    cmd
}

fn parse_pi_catalog(raw: &str) -> Vec<ModelInfo> {
    let mut models = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in raw.lines() {
        let mut parts = line.split_whitespace();
        let (Some(vendor), Some(model)) = (parts.next(), parts.next()) else {
            continue;
        };
        let Some(thinking) = parts.nth(2) else {
            continue;
        };
        if !matches!(thinking, "yes" | "no")
            || !matches!(parts.next(), Some("yes" | "no"))
            || [vendor, model]
                .iter()
                .any(|s| s.starts_with('-') || s.chars().any(char::is_control))
            || vendor.len() + model.len() > 511
        {
            continue;
        }
        let id = format!("{vendor}/{model}");
        if seen.insert(id.clone()) {
            models.push(ModelInfo {
                id: id.clone(),
                name: id,
                provider: "pi".into(),
                protocol: "pi-rpc".into(),
                reasoning_efforts: if thinking == "yes" {
                    ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
                        .into_iter()
                        .map(String::from)
                        .collect()
                } else {
                    Vec::new()
                },
                ..Default::default()
            });
            if models.len() >= 500 {
                break;
            }
        }
    }
    models
}

pub(super) async fn pi_models(
    cli_overrides: &HashMap<String, String>,
    env: &HashMap<String, String>,
) -> ModelCatalogResult {
    let Some(bin) = resolve_provider_binary("pi", "pi", cli_overrides).path else {
        return ModelCatalogResult::default();
    };
    let mut cmd = catalog_command(&bin, "pi", env);
    cmd.args(["--no-extensions", "--no-mcp", "--list-models"]);
    let Ok(Ok(output)) =
        tokio::time::timeout(Duration::from_secs(4), ProcessTree::output(cmd, MAX_ANSWER)).await
    else {
        return ModelCatalogResult::default();
    };
    if !output.status.success() {
        return ModelCatalogResult::default();
    }
    ModelCatalogResult {
        models: parse_pi_catalog(&String::from_utf8_lossy(&output.stdout)),
        source: "pi_cli".into(),
        ..Default::default()
    }
}

/// The first and last rows are the current host instruction and request.
/// Retain only complete prior text messages, newest first up to the bound.
pub(crate) fn with_history(history: &[ChatMessage], hub: &str) -> String {
    let mut text = String::new();
    if !hub.trim().is_empty() {
        text.push_str(hub.trim());
        text.push_str("\n\n");
    }
    let mut prior = Vec::new();
    let mut budget = HISTORY_LIMIT;
    if history.len() > 2 {
        for entry in history[1..history.len() - 1].iter().rev() {
            if !matches!(entry.role.as_str(), "user" | "assistant" | "system") {
                continue;
            }
            if entry.content.len() > budget {
                break;
            }
            let row = json!({"role":entry.role,"text":entry.content}).to_string();
            if row.len() + 1 > budget {
                break;
            }
            budget -= row.len() + 1;
            prior.push(row);
        }
    }
    if !prior.is_empty() {
        text.push_str("[Earlier messages in this session, for context only]\n");
        for row in prior.iter().rev() {
            text.push_str(row);
            text.push('\n');
        }
        text.push_str("[Current request]\n");
    }
    if let Some(last) = history.last() {
        text.push_str(&last.content);
    }
    text
}

pub(crate) struct Request<'a> {
    pub thread: &'a rover_protocol::Thread,
    pub custom: Option<&'a crate::CustomProviderConfig>,
    pub cwd: &'a Path,
    pub policy: &'a str,
    pub env: &'a HashMap<String, String>,
    pub override_path: Option<&'a str>,
    pub prompt: String,
    pub delta: EmitDeltaFn,
    pub tool: EmitToolFn,
    pub approval: ApprovalGateFn,
    pub question: AskQuestionFn,
}

fn one_shot_args(cfg: &crate::CustomProviderConfig, model: &str) -> Result<Vec<String>, String> {
    let mut args = cfg.args.clone();
    if !model.is_empty() {
        if cfg.model_flag.is_empty()
            || model.starts_with('-')
            || model.chars().any(char::is_control)
        {
            return Err(
                "Set a valid model flag in assistant settings or use the CLI default".into(),
            );
        }
        args.push(cfg.model_flag.clone());
        args.push(model.into());
    }
    Ok(args)
}

pub(crate) async fn run(request: Request<'_>) -> Result<TurnOutcome, String> {
    let provider = &request.thread.provider;
    let model = &request.thread.model;
    let readonly = request.policy == crate::policy::POLICY_READ_ONLY;
    let (name, args, pi) = match request.custom {
        Some(c) => {
            c.validate()?;
            if readonly {
                return Err("This external command cannot enforce a read-only turn".into());
            }
            match c.protocol.as_str() {
                "pi-rpc" => (
                    c.command.as_str(),
                    pi::arguments(&c.args, model, &c.model_flag, "", false)?,
                    true,
                ),
                "cli" => (c.command.as_str(), one_shot_args(c, model)?, false),
                _ => return Err("Unsupported standard I/O assistant".into()),
            }
        }
        None if provider == "pi" => (
            "pi",
            pi::arguments(
                &[],
                model,
                "--model",
                &request.thread.reasoning_effort,
                readonly,
            )?,
            true,
        ),
        None => return Err("No standard I/O assistant configured".into()),
    };
    let binding =
        rover_platform::cli_env::resolve_assistant_binary(name, request.override_path, false);
    let bin = binding
        .path
        .ok_or("No matching assistant executable. Check its configured path.")?;
    rover_platform::adapter_guard::check_command(&bin, &args)?;
    if !readonly && request.policy != POLICY_TURBO {
        (request.approval)(
            ACTION_SHELL.into(),format!("Run {provider} for this turn?"),provider.clone(),String::new(),
            "This external program manages its own tools and may change files or run commands. Approve this turn only.".into(),
        ).await?;
    }
    // Re-check the executable after any human wait, before opening the pipes.
    rover_platform::adapter_guard::check_command(&bin, &args)?;
    let mut cmd = Command::new(&bin);
    cmd.env_clear();
    for key in ENV {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    cmd.args(&args)
        .current_dir(request.cwd)
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(Some(&bin), false),
        )
        .env("PRISM_ROVER_THREAD_ID", &request.thread.id)
        .env("PRISM_ROVER_WORKTREE_ID", &request.thread.worktree_id)
        .env("NO_COLOR", "1")
        .envs(request.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    detach_codex_desktop_env(&mut cmd);
    let mut tree =
        ProcessTree::spawn(cmd).map_err(|e| format!("Assistant launch failed ({})", e.kind()))?;
    let child = tree.leader().map_err(|_| "Assistant process unavailable")?;
    let stdin = child.stdin.take().ok_or("missing stdin")?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;
    let run = async {
        if pi {
            pi::exchange(&request, stdin, stdout).await
        } else {
            text_turn(&request, stdin, stdout, &mut tree).await
        }
    };
    // Dropping the future on timeout, permission failure or cancellation also
    // closes descriptors and tears down the entire child process group.
    let mut outcome = tokio::time::timeout(Duration::from_secs(1800), run)
        .await
        .map_err(|_| "Assistant turn timed out")??;
    if pi
        && tokio::time::timeout(Duration::from_millis(500), tree.finish())
            .await
            .is_err()
    {
        tree.kill_and_wait().await;
    }
    if outcome.assistant_text.trim().is_empty() {
        return Err("Assistant exited without a reply".into());
    }
    if outcome.input_tokens == 0 && outcome.output_tokens == 0 {
        outcome.input_tokens = estimate_tokens(&request.prompt);
        outcome.output_tokens = estimate_tokens(&outcome.assistant_text);
    }
    Ok(outcome)
}

async fn text_turn(
    request: &Request<'_>,
    mut stdin: tokio::process::ChildStdin,
    stdout: tokio::process::ChildStdout,
    tree: &mut ProcessTree,
) -> Result<TurnOutcome, String> {
    let write = async {
        stdin
            .write_all(request.prompt.as_bytes())
            .await
            .map_err(|_| "CLI input closed")?;
        stdin
            .write_all(b"\n")
            .await
            .map_err(|_| "CLI input closed")?;
        drop(stdin);
        Ok::<(), String>(())
    };
    let read = async {
        let mut reader = BufReader::new(stdout);
        let mut result = String::new();
        loop {
            let mut line = String::new();
            let n = (&mut reader)
                .take((MAX_ANSWER - result.len() + 1) as u64)
                .read_line(&mut line)
                .await
                .map_err(|_| "CLI returned non-text output")?;
            if n == 0 {
                break;
            }
            if n > MAX_ANSWER - result.len() {
                return Err("CLI reply exceeds limit".to_string());
            }
            if line
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
            {
                return Err("Interactive terminal output detected. Use a plain-text CLI or open a terminal.".to_string());
            }
            (request.delta)(&line);
            result.push_str(&line);
        }
        Ok(result)
    };
    let wait = async {
        tree.finish()
            .await
            .map_err(|_| "CLI wait failed".to_string())
    };
    let (_, answer, status) = tokio::try_join!(write, read, wait)?;
    if !status.success() {
        return Err(format!(
            "CLI failed (exit code {})",
            status.code().unwrap_or(-1)
        ));
    }
    Ok(TurnOutcome {
        assistant_text: answer.trim_end_matches(['\r', '\n']).to_string(),
        ..TurnOutcome::default()
    })
}
