//! PrismRover unified CLI (`prover`) for humans and autonomous agents.
//!
//! Subcommands: `version`, `status`, `up`, `worktree`, `ssh`, `forward`, `pty`,
//! `race`, `wol`, and `mcp` (reverse local MCP 2025-06-18 stdio server).

use clap::{Parser, Subcommand};
use rover_agent::{serve_local_mcp_stdio, McpHostBridge};
use rover_protocol::PROTOCOL_VERSION;
use rover_ssh::wake_and_wait;
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::time::Duration;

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
    /// Report whether the historical agy adapter can run, without probing credentials or launching it
    AuditAgy,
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
    /// Review and grant or revoke paired access on the host.
    Device {
        #[command(subcommand)]
        action: DeviceCmd,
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
enum DeviceCmd {
    List,
    View { id: String },
    Control { id: String },
    Revoke { id: String },
}

#[derive(Debug, Subcommand)]
enum SshCmd {
    List,
    Connect { target: String, #[arg(long)] verify_host_key:Option<String> },
    Bootstrap { target: String },
}

use rover_agent::local_rpc::{resolve_daemon,daemon_rpc,daemon_rpc_timeout,extension_rpc};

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
                    let mut repo = arguments
                        .get("repoId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    if repo.is_empty() && !env_wid.is_empty() {
                        if let Ok(wts) = daemon_rpc(&ep, "worktree.list", json!({})).await {
                            if let Some(arr) = wts.get("worktrees").and_then(Value::as_array) {
                                if let Some(found) = arr
                                    .iter()
                                    .find(|w| w.get("id").and_then(Value::as_str) == Some(env_wid.as_str()))
                                {
                                    repo = found
                                        .get("repoId")
                                        .and_then(Value::as_str)
                                        .unwrap_or("")
                                        .to_string();
                                }
                            }
                        }
                    }
                    if repo.is_empty() {
                        return Err("spawn_worktree_worker requires repoId (or an active worktree)".into());
                    }
                    let mut meta_args = arguments.clone();
                    if let Some(obj) = meta_args.as_object_mut() {
                        obj.insert("repoId".into(), json!(repo));
                    }
                    daemon_rpc_timeout(
                        &ep,
                        "rover.metaTool",
                        json!({
                            "threadId": env_tid,
                            "tool": "rover_dispatch_worker",
                            "args": meta_args,
                        }),
                        Duration::from_secs(300),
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
                "browser_use" | "browser_read" | "computer_use" => {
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
                "agent_list_available" | "agent_invoke" | "agent_send_message" | "agent_wait"
                | "agent_status" | "agent_cancel" | "swarm_board_read" | "swarm_board_post"
                | "swarm_task_list" | "swarm_task_claim" | "swarm_task_update"
                | "swarm_spawn_member" | "swarm_request_merge"
                | "read_repo_memory"
                | "read_diff_comments"
                | "open_preview"
                | "create_checkpoint"
                | "rover_workbench_overview"
                | "rover_list_context"
                | "rover_search_threads"
                | "rover_save_memory"
                | "rover_create_schedule"
                | "rover_upsert_bot"
                | "rover_dispatch_worker" => {
                    let timeout = arguments.get("timeoutSec").and_then(Value::as_u64)
                        .unwrap_or(300).clamp(10, 600);
                    let res = daemon_rpc_timeout(
                        &ep,
                        "rover.metaTool",
                        json!({
                            "threadId": env_tid,
                            "worktreeId": env_wid,
                            "tool": tool_name,
                            "args": arguments,
                        }),
                        Duration::from_secs(timeout + 15),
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
                "rover_skill_list"
                | "rover_skill_read"
                | "rover_skill_install"
                | "rover_skill_remove"
                | "rover_mcp_list"
                | "rover_mcp_install"
                | "rover_mcp_remove"
                | "rover_mcp_call" => {
                    let res = daemon_rpc_timeout(
                        &ep,
                        "hub.agentTool",
                        json!({
                            "threadId": env_tid,
                            "worktreeId": env_wid,
                            "tool": tool_name,
                            "arguments": arguments,
                        }),
                        Duration::from_secs(300),
                    )
                    .await?;
                    Ok(res.get("output").cloned().unwrap_or(res))
                }
                other if other.starts_with("mcp__") => {
                    let res = daemon_rpc_timeout(
                        &ep,
                        "hub.agentTool",
                        json!({
                            "threadId": env_tid,
                            "worktreeId": env_wid,
                            "tool": other,
                            "arguments": arguments,
                        }),
                        Duration::from_secs(300),
                    )
                    .await?;
                    Ok(res.get("output").cloned().unwrap_or(res))
                }
                other => extension_rpc(&ep,Some((other,arguments))).await,
            }
        })
    }

    fn extra_tools<'a>(&'a self) -> Pin<Box<dyn Future<Output = Vec<Value>> + Send + 'a>> {
        Box::pin(async move {
            let Ok(ep) = resolve_daemon(&self.data_dir) else {
                return Vec::new();
            };
            let env_tid = std::env::var("PRISM_ROVER_THREAD_ID").unwrap_or_default();
            let env_wid = std::env::var("PRISM_ROVER_WORKTREE_ID").unwrap_or_default();
            let mut out=extension_rpc(&ep,None).await.ok().and_then(|v|v.as_array().cloned()).unwrap_or_default();
            let Ok(res) = daemon_rpc_timeout(
                &ep,
                "hub.agentTool",
                json!({
                    "threadId": env_tid,
                    "worktreeId": env_wid,
                    "tool": "rover_mcp_tools",
                    "arguments": {},
                }),
                Duration::from_secs(12),
            )
            .await
            else {
                return out;
            };
            if let Some(arr) = res
                .pointer("/output/tools")
                .and_then(Value::as_array)
            {
                for t in arr {
                    let name = t.get("namespacedName").and_then(Value::as_str).unwrap_or("");
                    if name.is_empty() {
                        continue;
                    }
                    let server_name = t.get("serverName").and_then(Value::as_str).unwrap_or("");
                    let desc = t.get("description").and_then(Value::as_str).unwrap_or("");
                    let read_only = t.get("readOnly").and_then(Value::as_bool).unwrap_or(false);
                    let schema = t
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    out.push(json!({
                        "name": name,
                        "description": format!("[PrismRover MCP · {server_name}] {desc}"),
                        "annotations": { "readOnlyHint": read_only },
                        "inputSchema": schema,
                    }));
                }
            }
            if res.pointer("/output/activeSwarm").and_then(Value::as_bool) == Some(true) {
                out.extend(rover_agent::swarm_mcp_tool_definitions());
            }
            out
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
        Commands::AuditAgy => {
            // No Rust launcher satisfies this adapter's complete safety contract.
            // Never count PATH detection, another provider's budgets or old logs
            // as proof. In particular, do not invoke agy, even with --version.
            if cli.json {
                println!("{}", json!({
                    "adapter":"agy","status":"BLOCK","executable":false,
                    "mode":"offline","runtimeEvidence":"missing","reason":"缺少运行时证据",
                    "checks":{
                        "agy.bin_path":null,"officialVersion":null,"environment":null,
                        "task.timeout_sec":null,"task.max_turns_per_run":null,
                        "retry.max_attempts":null,"slidingWindow":null,
                        "rate_limit.max_concurrency":null,"rate_limit.min_interval_ms":null,
                        "jitter":null,"consecutive429Cooldown":null,
                        "safety.read_only_default":null,"safety.workdir_allowlist":null
                    },
                    "observed":{"exitCodes":null,"retryInterval":null,"peakConcurrency":null,"http429":null}
                }));
            } else {
                println!("BLOCK  agy  缺少运行时证据。当前引擎禁用此适配器，无法核验启动身份、预算、冷却及目录授权。未调用助手或读取登录信息。");
            }
            std::process::exit(2)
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
        Commands::Device { action } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let edit = match action {
                DeviceCmd::List => None,
                DeviceCmd::View{id} => Some((id,"view")),
                DeviceCmd::Control{id} => Some((id,"control")),
                DeviceCmd::Revoke{id} => Some((id,"revoke")),
            };
            let rows = if let Some((id,access))=edit {
                daemon_rpc(&ep,"device.setAccess",json!({"id":id,"access":access})).await?
            } else {
                daemon_rpc(&ep,"device.list",json!({})).await?["devices"].clone()
            };
            println!("{}",serde_json::to_string_pretty(&rows).map_err(|e|e.to_string())?);
            Ok(())
        }
        Commands::Ssh { action } => {
            let ep = resolve_daemon(&cli.data_dir)?;
            let out = match action {
                SshCmd::List => daemon_rpc(&ep, "ssh.listTargets", json!({})).await?,
                SshCmd::Connect { target, verify_host_key } => {
                    let res=daemon_rpc(&ep,"ssh.connect",json!({"targetId":target,
                        "expectedHostKeySha256":verify_host_key})).await?;
                    if let Some(key)=res["verifyHostKey"].as_str(){
                        return Err(format!("Verify the SSH host fingerprint via a trusted channel, then retry with --verify-host-key {key}"));
                    }
                    res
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
