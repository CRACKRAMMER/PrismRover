//! PrismRover unified CLI (`prover`) for humans and autonomous agents.
//!
//! Subcommands: `version`, `status`, `up`, `worktree`, `ssh`, `forward`, `pty`,
//! `race`, `wol`, and `mcp` (reverse local MCP 2025-06-18 stdio server).

use clap::{Parser, Subcommand};
use futures_util::{SinkExt, StreamExt};
use rover_agent::{serve_local_mcp_stdio, McpHostBridge};
use rover_git::default_data_dir;
use rover_protocol::PROTOCOL_VERSION;
use rover_ssh::wake_and_wait;
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const COMMIT: &str = match option_env!("PROVER_COMMIT") {
    Some(c) => c,
    None => "rust-v2",
};

#[derive(Debug, Parser)]
#[command(name = "prover", about = "PrismRover CLI & Reverse MCP Server (Rust v2)")]
struct Cli {
    #[arg(long, global = true, default_value = "")]
    data_dir: String,
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    cmd: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Print CLI and protocol version metadata
    Version,
    /// Show running proverd daemon status, node info & telemetry
    Status,
    /// Launch sibling proverd daemon
    Up {
        #[arg(long, default_value = "127.0.0.1:7420")]
        listen: String,
        #[arg(long, default_value = "local")]
        bind: String,
        #[arg(long)]
        tls: bool,
        #[arg(long, default_value = "")]
        coord: String,
        #[arg(long)]
        direct_only: bool,
        #[arg(long)]
        no_auth: bool,
    },
    /// Manage isolated Git worktrees
    Worktree {
        #[command(subcommand)]
        action: WorktreeCmd,
    },
    /// Manage SSH hosts & Auto-Bootstrap
    Ssh {
        #[command(subcommand)]
        action: SshCmd,
    },
    /// Forward a local or remote dev-server port into the Preview panel
    Forward {
        port: u16,
        #[arg(long, default_value = "local")]
        target: String,
        #[arg(long, default_value = "")]
        worktree: String,
        #[arg(long, default_value = "")]
        label: String,
    },
    /// List active persistent PTY sessions
    Pty,
    /// Start parallel multi-agent racing across isolated worktrees
    Race {
        #[arg(long)]
        repo: String,
        #[arg(long, default_value = "codex,claude_code")]
        providers: String,
        prompt: String,
    },
    /// Send a Wake-on-LAN magic packet and optionally poll TCP reachability
    Wol {
        mac: String,
        #[arg(long)]
        broadcast: Option<String>,
        #[arg(long, default_value_t = 9)]
        port: u16,
        #[arg(long, default_value = "")]
        probe: String,
        #[arg(long, default_value_t = 30)]
        timeout: u64,
    },
    /// Run PrismRover's reverse local MCP Server (stdio) for Claude Code / Codex / ACP
    Mcp,
}

#[derive(Debug, Subcommand)]
enum WorktreeCmd {
    List {
        #[arg(long, default_value = "")]
        repo: String,
    },
    Create {
        #[arg(long)]
        repo: String,
        #[arg(long)]
        name: String,
        #[arg(long, default_value = "")]
        branch: String,
        #[arg(long, default_value = "")]
        base: String,
    },
    Remove {
        id: String,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        delete_branch: bool,
    },
}

#[derive(Debug, Subcommand)]
enum SshCmd {
    List,
    Connect { target: String },
    Bootstrap { target: String },
}

#[derive(Debug, Clone)]
struct DaemonEndpoint {
    ws_url: String,
    token: String,
}

fn resolve_daemon(data_dir_override: &str) -> Result<DaemonEndpoint, String> {
    let dir = if !data_dir_override.is_empty() {
        PathBuf::from(data_dir_override)
    } else {
        default_data_dir("prism-rover")?
    };
    let path = dir.join("daemon.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("proverd not running (read {}): {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw).map_err(|e| format!("parse daemon.json: {e}"))?;
    let ws_url = val
        .get("localWsUrl")
        .and_then(Value::as_str)
        .ok_or_else(|| "daemon.json missing localWsUrl".to_string())?
        .to_string();
    let token = val
        .get("authToken")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    Ok(DaemonEndpoint { ws_url, token })
}

async fn daemon_rpc(ep: &DaemonEndpoint, method: &str, params: Value) -> Result<Value, String> {
    daemon_rpc_timeout(ep, method, params, Duration::from_secs(30)).await
}

async fn daemon_rpc_timeout(
    ep: &DaemonEndpoint,
    method: &str,
    params: Value,
    read_timeout: Duration,
) -> Result<Value, String> {
    let url = if ep.token.is_empty() {
        ep.ws_url.clone()
    } else {
        format!("{}?token={}", ep.ws_url, ep.token)
    };
    let (mut ws, _) = tokio::time::timeout(
        Duration::from_secs(5),
        tokio_tungstenite::connect_async(&url),
    )
    .await
    .map_err(|_| "connect to proverd timed out".to_string())?
    .map_err(|e| format!("connect to proverd: {e}"))?;

    let req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    })
    .to_string();
    ws.send(Message::Text(req.into()))
        .await
        .map_err(|e| format!("send rpc: {e}"))?;

    while let Some(Ok(msg)) = tokio::time::timeout(read_timeout, ws.next())
        .await
        .map_err(|_| format!("rpc {method} timed out"))?
    {
        if let Message::Text(txt) = msg {
            if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                if val.get("id").and_then(Value::as_u64) == Some(1) {
                    if let Some(err) = val.get("error") {
                        return Err(err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("rpc error")
                            .to_string());
                    }
                    return Ok(val.get("result").cloned().unwrap_or(Value::Null));
                }
            }
        }
    }
    Err("proverd closed connection before replying".into())
}

struct ProverMcpBridge {
    data_dir: String,
}

impl McpHostBridge for ProverMcpBridge {
    fn call_tool<'a>(
        &'a self,
        tool_name: &'a str,
        arguments: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>> {
        Box::pin(async move {
            let ep = resolve_daemon(&self.data_dir)?;
            let env_tid = std::env::var("PRISM_ROVER_THREAD_ID").unwrap_or_default();
            let env_wid = std::env::var("PRISM_ROVER_WORKTREE_ID").unwrap_or_default();
            match tool_name {
                "spawn_worktree_worker" => {
                    let repo = arguments.get("repoId").and_then(Value::as_str).unwrap_or("");
                    let name = arguments.get("name").and_then(Value::as_str).unwrap_or("worker");
                    let prompt = arguments.get("prompt").and_then(Value::as_str).unwrap_or("");
                    let provider = arguments.get("provider").and_then(Value::as_str).unwrap_or("codex");
                    let wt = daemon_rpc(
                        &ep,
                        "worktree.create",
                        json!({ "repoId": repo, "name": name }),
                    )
                    .await?;
                    let wid = wt.pointer("/worktree/id").and_then(Value::as_str).unwrap_or("");
                    let th = daemon_rpc(
                        &ep,
                        "thread.create",
                        json!({
                            "worktreeId": wid,
                            "title": name,
                            "provider": provider,
                            "parentThreadId": env_tid,
                        }),
                    )
                    .await?;
                    let tid = th.pointer("/thread/id").and_then(Value::as_str).unwrap_or("");
                    daemon_rpc(&ep, "thread.prompt", json!({ "threadId": tid, "text": prompt })).await
                }
                "open_preview" => {
                    let port = arguments.get("port").and_then(Value::as_u64).unwrap_or(3000);
                    let label = arguments.get("label").and_then(Value::as_str).unwrap_or("Preview");
                    daemon_rpc(
                        &ep,
                        "port.forward",
                        json!({ "worktreeId": env_wid, "remotePort": port, "label": label }),
                    )
                    .await
                }
                "read_repo_memory" => daemon_rpc(&ep, "memory.list", arguments).await,
                "read_diff_comments" => daemon_rpc(&ep, "needsYou.list", json!({})).await,
                "create_checkpoint" => {
                    let summary = arguments.get("summary").and_then(Value::as_str).unwrap_or("MCP checkpoint");
                    daemon_rpc(
                        &ep,
                        "checkpoint.create",
                        json!({ "threadId": env_tid, "worktreeId": env_wid, "summary": summary }),
                    )
                    .await
                }
                "ask_user_question" => {
                    let title = arguments.get("title").and_then(Value::as_str).unwrap_or("Question");
                    let questions = arguments.get("questions").cloned().unwrap_or_else(|| json!([]));
                    daemon_rpc_timeout(
                        &ep,
                        "question.ask",
                        json!({ "threadId": env_tid, "title": title, "questions": questions }),
                        Duration::from_secs(300),
                    )
                    .await
                }
                "request_approval" => {
                    let tool = arguments.get("tool_name").and_then(Value::as_str).unwrap_or("tool");
                    let input = arguments.get("input").cloned().unwrap_or_else(|| json!({}));
                    let reason = arguments.get("reason").and_then(Value::as_str).unwrap_or("");
                    let res = daemon_rpc_timeout(
                        &ep,
                        "permission.request",
                        json!({
                            "threadId": env_tid,
                            "toolName": tool,
                            "input": input,
                            "reason": reason,
                        }),
                        Duration::from_secs(300),
                    )
                    .await?;
                    let allowed = res.get("allowed").and_then(Value::as_bool).unwrap_or(false);
                    if allowed {
                        Ok(json!({ "behavior": "allow", "updatedInput": input }))
                    } else {
                        Ok(json!({
                            "behavior": "deny",
                            "message": res.get("reason").and_then(Value::as_str).unwrap_or("Denied by user in PrismRover")
                        }))
                    }
                }
                "browser_use" | "computer_use" => {
                    let res = daemon_rpc_timeout(
                        &ep,
                        "automation.agentTool",
                        json!({
                            "threadId": env_tid,
                            "tool": tool_name,
                            "args": arguments,
                        }),
                        Duration::from_secs(120),
                    )
                    .await?;
                    let payload_str = res
                        .get("output")
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    if let Ok(mut parsed) = serde_json::from_str::<Value>(payload_str) {
                        if let Some(img) = parsed
                            .as_object_mut()
                            .and_then(|o| o.remove("imageBase64"))
                            .and_then(|v| v.as_str().map(ToOwned::to_owned))
                        {
                            let mime = match parsed.get("format").and_then(Value::as_str) {
                                Some("jpeg" | "jpg") => "image/jpeg",
                                _ => "image/png",
                            };
                            return Ok(json!({
                                "_mcpContent": [
                                    { "type": "image", "data": img, "mimeType": mime },
                                    { "type": "text", "text": serde_json::to_string_pretty(&parsed).unwrap_or_default() }
                                ]
                            }));
                        }
                        return Ok(parsed);
                    }
                    Ok(json!({ "output": payload_str }))
                }
                "rover_workbench_overview"
                | "rover_list_context"
                | "rover_search_threads"
                | "rover_save_memory"
                | "rover_create_schedule"
                | "rover_upsert_bot"
                | "rover_dispatch_worker" => {
                    let res = daemon_rpc_timeout(
                        &ep,
                        "rover.metaTool",
                        json!({
                            "threadId": env_tid,
                            "tool": tool_name,
                            "args": arguments,
                        }),
                        Duration::from_secs(300),
                    )
                    .await?;
                    let payload_str = res
                        .get("output")
                        .and_then(Value::as_str)
                        .unwrap_or("{}");
                    if let Ok(parsed) = serde_json::from_str::<Value>(payload_str) {
                        return Ok(parsed);
                    }
                    Ok(json!({ "output": payload_str }))
                }
                other => Err(format!("unknown mcp tool: {other}")),
            }
        })
    }
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let res = run(cli).await;
    if let Err(e) = res {
        eprintln!("prover: {e}");
        std::process::exit(1);
    }
}

async fn run(cli: Cli) -> Result<(), String> {
    match cli.cmd {
        Commands::Version => {
            let info = json!({
                "version": VERSION,
                "commit": COMMIT,
                "protocolVersion": PROTOCOL_VERSION,
                "os": std::env::consts::OS,
                "arch": match std::env::consts::ARCH { "x86_64" => "amd64", "aarch64" => "arm64", x => x },
            });
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&info).unwrap());
            } else {
                println!("prover {VERSION} (protocol {PROTOCOL_VERSION}, {COMMIT})");
            }
            Ok(())
        }
        Commands::Status => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let node = daemon_rpc(&ep, "node.info", json!({})).await?;
            let telemetry = daemon_rpc(&ep, "node.telemetry", json!({})).await?;
            let out = json!({
                "endpoint": ep.ws_url,
                "node": node,
                "telemetry": telemetry,
            });
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&out).unwrap());
            } else {
                println!(
                    "PrismRover {} online at {} (active PTYs: {}, active threads: {})",
                    out.pointer("/node/name").and_then(Value::as_str).unwrap_or("node"),
                    ep.ws_url,
                    out.pointer("/telemetry/activePtys").and_then(Value::as_i64).unwrap_or(0),
                    out.pointer("/telemetry/activeThreads").and_then(Value::as_i64).unwrap_or(0),
                );
            }
            Ok(())
        }
        Commands::Up {
            listen,
            bind,
            tls,
            coord,
            direct_only,
            no_auth,
        } => {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let sibling = exe
                .parent()
                .map(|p| {
                    p.join(if cfg!(windows) {
                        "proverd.exe"
                    } else {
                        "proverd"
                    })
                })
                .filter(|p| p.exists())
                .unwrap_or_else(|| PathBuf::from("proverd"));
            let mut cmd = tokio::process::Command::new(sibling);
            cmd.args(["--listen", &listen, "--bind", &bind]);
            if tls {
                cmd.arg("--tls");
            }
            if !coord.is_empty() {
                cmd.args(["--coord", &coord]);
            }
            if direct_only {
                cmd.arg("--direct-only");
            }
            if no_auth {
                cmd.arg("--no-auth");
            }
            if !cli.data_dir.is_empty() {
                cmd.args(["--data-dir", &cli.data_dir]);
            }
            let status = cmd.status().await.map_err(|e| format!("launch proverd: {e}"))?;
            if !status.success() {
                return Err(format!("proverd exited with {}", status.code().unwrap_or(1)));
            }
            Ok(())
        }
        Commands::Worktree { action } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let out = match action {
                WorktreeCmd::List { repo } => {
                    daemon_rpc(&ep, "worktree.list", json!({ "repoId": repo })).await?
                }
                WorktreeCmd::Create {
                    repo,
                    name,
                    branch,
                    base,
                } => {
                    daemon_rpc(
                        &ep,
                        "worktree.create",
                        json!({ "repoId": repo, "name": name, "branch": branch, "baseBranch": base }),
                    )
                    .await?
                }
                WorktreeCmd::Remove {
                    id,
                    force,
                    delete_branch,
                } => {
                    daemon_rpc(
                        &ep,
                        "worktree.remove",
                        json!({ "worktreeId": id, "force": force, "deleteBranch": delete_branch }),
                    )
                    .await?
                }
            };
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
            Ok(())
        }
        Commands::Ssh { action } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let out = match action {
                SshCmd::List => daemon_rpc(&ep, "ssh.listTargets", json!({})).await?,
                SshCmd::Connect { target } => {
                    daemon_rpc(&ep, "ssh.connect", json!({ "targetId": target })).await?
                }
                SshCmd::Bootstrap { target } => {
                    daemon_rpc(&ep, "ssh.bootstrap", json!({ "targetId": target })).await?
                }
            };
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
            Ok(())
        }
        Commands::Forward {
            port,
            target,
            worktree,
            label,
        } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let out = daemon_rpc(
                &ep,
                "port.forward",
                json!({
                    "targetId": target,
                    "worktreeId": worktree,
                    "remotePort": port,
                    "label": label,
                }),
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
            Ok(())
        }
        Commands::Pty => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let out = daemon_rpc(&ep, "pty.list", json!({})).await?;
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
            Ok(())
        }
        Commands::Race {
            repo,
            providers,
            prompt,
        } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let contestants: Vec<Value> = providers
                .split(',')
                .map(|p| json!({ "provider": p.trim() }))
                .collect();
            let out = daemon_rpc(
                &ep,
                "racing.start",
                json!({ "repoId": repo, "prompt": prompt, "contestants": contestants }),
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
            Ok(())
        }
        Commands::Wol {
            mac,
            broadcast,
            port,
            probe,
            timeout,
        } => {
            let ms = wake_and_wait(&mac, broadcast.as_deref(), port, &probe, Duration::from_secs(timeout)).await?;
            if cli.json {
                println!("{}", serde_json::to_string_pretty(&json!({"awake": true, "elapsedMs": ms})).unwrap());
            } else {
                println!("WOL magic packet sent to {mac} (elapsed {ms}ms)");
            }
            Ok(())
        }
        Commands::Mcp => {
            let bridge = ProverMcpBridge {
                data_dir: cli.data_dir,
            };
            serve_local_mcp_stdio(tokio::io::stdin(), tokio::io::stdout(), &bridge)
                .await
                .map_err(|e| e.to_string())
        }
    }
}
