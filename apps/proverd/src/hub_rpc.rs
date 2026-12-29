//! Universal PrismRover Skills & MCP Hub RPCs (`skill.*`, `mcp.registry*`, `hub.agentTool`).
//!
//! Security & cross-framework contract:
//! - Direct mutations (`skill.install`, `skill.remove`, `skill.toggle`, `skill.importExternal`,
//!   `mcp.registryUpsert`, `mcp.registryDelete`, `mcp.registryTest`, `hub.agentTool`) are
//!   `local_owner_only` in `access.rs`.
//! - Agent-triggered installs via `hub.agentTool` (from Codex, Claude Code, ACP, or built-in API)
//!   follow the calling thread's policy: `request_review` / `auto` gate through the unified host
//!   approval dock. Only inline project skills may be activated by an agent. Proposed MCP servers
//!   remain disabled pending host review. `turbo` auto-installs with a durable audit event & SHA-256 lockfile.
//! - Secrets stay strictly in `<data_dir>/mcp_secrets.json` (`0600`) and are never returned by RPCs.

use crate::rpc::DaemonHandles;
use rover_agent::skill_hub::ManagedSkill;
use rover_agent::{
    InstallSkillInput, McpRegistry, UpsertManagedMcpServerInput, POLICY_TURBO,
};
use rover_net::RpcServer;
use rover_protocol::{RpcError, EVENT_MCP_REGISTRY_UPDATED, EVENT_SKILLS_UPDATED};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

fn resolve_repo_path(h: &DaemonHandles, repo_id: &str) -> Option<PathBuf> {
    let rid = repo_id.trim();
    if rid.is_empty() {
        return None;
    }
    h.git
        .list_worktrees(rid)
        .ok()
        .and_then(|wts| {
            wts.into_iter()
                .find(|w| w.is_main)
                .map(|w| PathBuf::from(w.path))
        })
        .or_else(|| {
            h.agent
                .store
                .list_repositories()
                .ok()
                .and_then(|repos| repos.into_iter().find(|r| r.id == rid))
                .map(|r| PathBuf::from(r.path))
        })
}

// Path, source location and installer are only useful in the host's
// management panel. Keep the existing wire shape for older peers.
fn public_skill(mut skill: ManagedSkill) -> ManagedSkill {
    skill.path.clear();
    skill.source_ref.clear();
    skill.installed_by.clear();
    skill
}

fn skill_project<'a>(h:&DaemonHandles,raw:&'a Value) -> Result<(&'a str, Option<PathBuf>),RpcError> {
    let repo_id=match raw.get("repoId") {
        None=>"",
        Some(Value::String(id))=>id.trim(),
        _=>return Err(RpcError::invalid_params("invalid skill project")),
    };
    let path=resolve_repo_path(h,repo_id);
    if !repo_id.is_empty() && path.is_none(){
        return Err(RpcError::invalid_params("skill project unavailable"));
    }
    Ok((repo_id,path))
}

fn mutation_scope(raw:&Value)->Result<&str,RpcError>{
    let repo_id=raw.get("repoId").and_then(Value::as_str).unwrap_or("").trim();
    match raw.get("scope"){
        None if repo_id.is_empty()=>Ok("global"),
        Some(Value::String(scope)) if (scope=="global" && repo_id.is_empty()) ||
                (scope=="repo" && !repo_id.is_empty())=>Ok(scope.as_str()),
        _=>Err(RpcError::invalid_params("choose a valid skill scope and matching project")),
    }
}

fn resolve_repo_from_thread_or_wt(
    h: &DaemonHandles,
    thread_id: &str,
    worktree_id: &str,
    explicit_repo_id: &str,
) -> Result<(String, Option<PathBuf>), String> {
    let th = h.agent.store.get_thread(thread_id)
        .map_err(|_| "tool requires a bound session")?;
    if (!explicit_repo_id.is_empty() && explicit_repo_id != th.repo_id)
        || (!worktree_id.is_empty() && worktree_id != th.worktree_id)
        || matches!(th.lifecycle.as_str(), "archived" | "trashed")
    {
        return Err("tool scope does not match the active session".into());
    }
    if th.worktree_id.is_empty() {
        let path = resolve_repo_path(h, &th.repo_id);
        return Ok((th.repo_id, path));
    }
    let wt = h.git.get_worktree(&th.worktree_id).map_err(|_| "session checkout unavailable")?;
    if wt.repo_id != th.repo_id {
        return Err("tool checkout changed".into());
    }
    Ok((wt.repo_id, Some(PathBuf::from(wt.path))))
}

fn emit_hub_audit_event(h: &DaemonHandles, thread_id: &str, action: &str, details: Value) {
    if thread_id.trim().is_empty() {
        return;
    }
    let turn = h
        .agent
        .store
        .get_thread(thread_id)
        .map(|t| t.turn_count)
        .unwrap_or(0);
    h.agent.emit_thread_event(
        thread_id,
        turn,
        "system",
        json!({
            "kind": "hub_audit",
            "action": action,
            "details": details,
        }),
    );
}

fn expected_update(raw: &Value) -> Result<Option<&str>, RpcError> {
    raw.get("expectedUpdatedAt").map(|v| {
        v.as_str().ok_or_else(|| RpcError::invalid_params("expectedUpdatedAt must be a string"))
    }).transpose()
}

pub fn register_hub_methods(server: &Arc<RpcServer>, h: Arc<DaemonHandles>) {
    {
        let h = h.clone();
        server.register_method("skill.list", move |ctx, raw| {
            let h = h.clone();
            async move {
                let (repo_id,repo_path) = skill_project(&h,&raw)?;
                let skills=h.agent.skill_hub.try_list_skills(repo_id,repo_path.as_deref())
                    .map_err(RpcError::invalid_params)?;
                if !ctx.conn.local {
                    return Ok(json!({"skills":skills.into_iter().map(public_skill).collect::<Vec<_>>()}));
                }
                if raw["includeExternal"]==true {
                    let managed_ids: HashSet<String> =
                        skills.iter().map(|s| s.id.clone()).collect();
                    let extra_homes = h.agent.list_extra_config_homes();
                    let external = h
                        .agent
                        .skill_hub
                        .discover_external_skills(&extra_homes, &managed_ids);
                    Ok(json!({ "skills": skills, "externalCandidates": external }))
                } else {
                    Ok(json!({ "skills": skills }))
                }
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("skill.read", move |ctx, raw| {
            let h = h.clone();
            async move {
                let id=raw.get("id").and_then(Value::as_str).unwrap_or("");
                let file=raw.get("file").and_then(Value::as_str);
                let (repo_id,repo_path)=skill_project(&h,&raw)?;
                let mut res=h.agent.skill_hub.read_skill(id,file,repo_path.as_deref())
                    .map_err(|e|RpcError::invalid_params(if ctx.conn.local {e} else {"skill resource unavailable".into()}))?;
                if res.skill.scope=="repo" {res.skill.repo_id=repo_id.into();}
                if !ctx.conn.local {res.skill=public_skill(res.skill);}
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("skill.install", move |ctx, raw| {
            let h = h.clone();
            async move {
                mutation_scope(&raw)?;
                let input: InstallSkillInput = serde_json::from_value(raw)
                    .map_err(|e| RpcError::invalid_params(format!("invalid skill install input: {e}")))?;
                let repo_path = resolve_repo_path(&h, &input.repo_id);
                let skill = h
                    .agent
                    .skill_hub
                    .install_skill(input, repo_path.as_deref())
                    .await
                    .map_err(RpcError::invalid_params)?;
                ctx.server.bus.publish_ephemeral(
                    EVENT_SKILLS_UPDATED,
                    &json!({ "reason": "installed", "skillId": skill.id, "scope": skill.scope }),
                );
                Ok(json!({ "skill": skill }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("skill.remove", move |ctx, raw| {
            let h = h.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let scope=mutation_scope(&raw)?;
                let (_repo_id,repo_path)=skill_project(&h,&raw)?;
                let removed = h
                    .agent
                    .skill_hub
                    .remove_skill_at(
                        id, scope, repo_path.as_deref(), expected_update(&raw)?,
                        raw.get("expectedFilesSha256").map(|files|serde_json::from_value(files.clone()))
                            .transpose().map_err(|_|RpcError::invalid_params("invalid skill file manifest"))?.as_ref(),
                    )
                    .map_err(RpcError::invalid_params)?;
                if removed {
                    ctx.server.bus.publish_ephemeral(
                        EVENT_SKILLS_UPDATED,
                        &json!({ "reason": "removed", "skillId": id, "scope": scope }),
                    );
                }
                Ok(json!({ "removed": removed }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("skill.toggle", move |ctx, raw| {
            let h = h.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let enabled = raw.get("enabled").and_then(Value::as_bool)
                    .ok_or_else(||RpcError::invalid_params("enabled must be a boolean"))?;
                let scope=mutation_scope(&raw)?;
                let (_repo_id,repo_path)=skill_project(&h,&raw)?;
                let skill = h
                    .agent
                    .skill_hub
                    .toggle_skill_at(id, enabled, scope, repo_path.as_deref(), expected_update(&raw)?)
                    .map_err(RpcError::invalid_params)?;
                ctx.server.bus.publish_ephemeral(
                    EVENT_SKILLS_UPDATED,
                    &json!({ "reason": "toggled", "skillId": skill.id, "scope": skill.scope }),
                );
                Ok(json!({ "skill": skill }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("skill.importExternal", move |ctx, raw| {
            let h = h.clone();
            async move {
                let source_path = raw.get("sourcePath").and_then(Value::as_str).unwrap_or("");
                let id_override = raw.get("id").and_then(Value::as_str);
                let scope=mutation_scope(&raw)?;
                let (repo_id,repo_path)=skill_project(&h,&raw)?;
                let skill = h
                    .agent
                    .skill_hub
                    .import_external_skill(
                        source_path,
                        id_override,
                        scope,
                        repo_id,
                        repo_path.as_deref(),
                    )
                    .map_err(RpcError::invalid_params)?;
                ctx.server.bus.publish_ephemeral(
                    EVENT_SKILLS_UPDATED,
                    &json!({ "reason": "imported", "skillId": skill.id, "scope": skill.scope }),
                );
                Ok(json!({ "skill": skill }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.registryList", move |ctx, raw| {
            let h = h.clone();
            async move {
                let repo_id = raw
                    .get("repoId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty());
                let mut servers = h.agent.mcp_registry.refresh(repo_id).map_err(RpcError::internal)?;
                if !ctx.conn.local {
                    for server in &mut servers {
                        server.installed_by.clear();
                        server.env.clear();
                        server.headers.clear();
                        server.args.clear();
                        server.command.clear();
                        server.url.clear();
                    }
                }
                Ok(json!({ "servers": servers }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.registryUpsert", move |ctx, raw| {
            let h = h.clone();
            async move {
                let payload = raw.get("server").unwrap_or(&raw).clone();
                let input: UpsertManagedMcpServerInput = serde_json::from_value(payload)
                    .map_err(|_| RpcError::invalid_params("invalid MCP server config"))?;
                let registry = &h.agent.mcp_registry;
                // Omission keeps the existing CLI contract. Settings sends null
                // for create-only and the revision actually opened for edits.
                let saved = match raw.get("expectedUpdatedAt") {
                    Some(Value::Null) => registry.install_new(input),
                    Some(Value::String(rev)) => registry.update_at(input,rev),
                    None => registry.upsert(input),
                    _ => return Err(RpcError::invalid_params("invalid MCP revision")),
                }.map_err(RpcError::invalid_params)?;
                ctx.server.bus.publish_ephemeral(
                    EVENT_MCP_REGISTRY_UPDATED,
                    &json!({ "reason": "upserted", "serverId": saved.id }),
                );
                Ok(json!({ "server": saved }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.registryDelete", move |ctx, raw| {
            let h = h.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let registry = &h.agent.mcp_registry;
                let deleted = match expected_update(&raw)? {
                    Some(rev) => registry.delete_at(id, rev),
                    None => registry.delete(id),
                }.map_err(RpcError::invalid_params)?;
                if deleted {
                    ctx.server.bus.publish_ephemeral(
                        EVENT_MCP_REGISTRY_UPDATED,
                        &json!({ "reason": "deleted", "serverId": id }),
                    );
                }
                Ok(json!({ "deleted": deleted }))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("mcp.registryTest", move |_, raw| {
            let h = h.clone();
            async move {
                let id = raw.get("id").and_then(Value::as_str).unwrap_or("");
                let res = h
                    .agent
                    .mcp_registry
                    .test_server_at(&h.agent.mcp_pool, id, expected_update(&raw)?)
                    .await;
                serde_json::to_value(res).map_err(|e| RpcError::internal(e.to_string()))
            }
        });
    }
    {
        let h = h.clone();
        server.register_method("hub.agentTool", move |_, raw| {
            let h = h.clone();
            async move {
                let thread_id = raw.get("threadId").and_then(Value::as_str).unwrap_or("");
                let worktree_id = raw.get("worktreeId").and_then(Value::as_str).unwrap_or("");
                let tool = raw.get("tool").and_then(Value::as_str).unwrap_or("");
                let args = raw
                    .get("arguments")
                    .or_else(|| raw.get("args"))
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let output = execute_hub_agent_tool(&h, thread_id, worktree_id, tool, args, false)
                    .await
                    .map_err(RpcError::permission_denied)?;
                Ok(json!({ "output": output }))
            }
        });
    }
}

pub fn is_hub_agent_tool(name: &str) -> bool {
    name.starts_with("mcp__")
        || matches!(
            name,
            "rover_skill_list"
                | "rover_skill_read"
                | "rover_skill_install"
                | "rover_skill_remove"
                | "rover_mcp_list"
                | "rover_mcp_install"
                | "rover_mcp_remove"
                | "rover_mcp_call"
                | "rover_mcp_tools"
        )
}

async fn enforce_hub_mutation_policy(
    h: &DaemonHandles,
    thread_id: &str,
    skip_approval_gate: bool,
    title: &str,
    command: &str,
    description: &str,
) -> Result<(), String> {
    let th = h.agent.store.get_thread(thread_id).map_err(|_| "agent session unavailable")?;
    if th.role_id.starts_with("consult:") || h.agent.turn_is_read_only(thread_id) {
        return Err("turn is read-only".into());
    }
    let policy = h.agent.effective_policy_ceiling(&th);
    if policy == POLICY_TURBO || (skip_approval_gate && policy == th.policy) {
        return Ok(());
    }
    let (allowed, why) = h
        .agent
        .request_external_approval(thread_id, "mcp_tool", title, command, "", description)
        .await;
    if allowed {
        Ok(())
    } else {
        Err(format!("denied by policy/user: {why}"))
    }
}

pub async fn execute_hub_agent_tool(
    h: &DaemonHandles,
    thread_id: &str,
    worktree_id: &str,
    tool: &str,
    args: Value,
    skip_approval_gate: bool,
) -> Result<Value, String> {
    let explicit_repo = args.get("repoId").and_then(Value::as_str).unwrap_or("");
    let (repo_id, repo_path) =
        resolve_repo_from_thread_or_wt(h, thread_id, worktree_id, explicit_repo)?;
    if matches!(tool, "rover_skill_install" | "rover_skill_remove" | "rover_mcp_install" | "rover_mcp_remove") &&
       (repo_id.is_empty() || repo_path.is_none() || !matches!(args.get("scope").and_then(Value::as_str),None | Some("repo"))) {
        return Err("agent changes require a project. Use the host Hub for global settings".into());
    }
    let installer_tag = h
        .agent
        .store
        .get_thread(thread_id)
        .map(|t| format!("agent:{}", t.provider))
        .unwrap_or_else(|_| "agent".to_string());

    match tool {
        "rover_skill_list" => {
            let skills = h
                .agent
                .skill_hub
                .try_list_skills(&repo_id, repo_path.as_deref())?
                .into_iter().filter(|s|s.enabled).map(public_skill).collect::<Vec<_>>();
            Ok(json!({ "skills": skills }))
        }
        "rover_skill_read" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let file = args.get("file").and_then(Value::as_str);
            let mut res = h.agent.skill_hub.read_skill(id, file, repo_path.as_deref())
                .map_err(|_|"skill resource unavailable")?;
            if !res.skill.enabled {return Err("skill disabled".into());}
            res.skill=public_skill(res.skill);
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "rover_skill_install" => {
            let mut input: InstallSkillInput = serde_json::from_value(args.clone())
                .map_err(|e| format!("invalid rover_skill_install arguments: {e}"))?;
            if input.source_kind != "inline" || !input.local_path.is_empty() || !input.git_url.is_empty() ||
                !rover_agent::policy::scan_for_secrets(&input.content).is_empty() {
                return Err("only inline, credential-free project skills can be added by agents".into());
            }
            rover_agent::skill_hub::validate_skill_id(&input.id)?;
            input.repo_id = repo_id.clone();
            input.scope = "repo".into();
            input.installed_by = installer_tag;
            let summary = format!("install project skill {}",input.id);
            let desc = format!("Add a project skill ({} bytes). The installer does not execute scripts.",input.content.len());
            enforce_hub_mutation_policy(
                h,
                thread_id,
                skip_approval_gate,
                &format!("Install PrismRover Skill · {}", summary),
                &summary,
                &desc,
            )
            .await?;
            let skill = h
                .agent
                .skill_hub
                .install_skill(input, repo_path.as_deref())
                .await?;
            h.agent.bus.publish_ephemeral(
                EVENT_SKILLS_UPDATED,
                &json!({ "reason": "agent_installed", "skillId": skill.id, "scope": skill.scope }),
            );
            emit_hub_audit_event(
                h,
                thread_id,
                "skill_installed",
                json!({
                    "id": skill.id,
                    "scope": skill.scope,
                    "sourceKind": skill.source_kind,
                    "filesSha256": skill.files_sha256,
                }),
            );
            Ok(json!({ "installed": true, "skill": public_skill(skill) }))
        }
        "rover_skill_remove" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let scope = "repo";
            let current = h.agent.skill_hub.read_skill(id,None,repo_path.as_deref())?.skill;
            if current.scope != "repo" || !current.installed_by.starts_with("agent:") {
                return Err("use the host Hub to remove a user-installed skill".into());
            }
            enforce_hub_mutation_policy(
                h,
                thread_id,
                skip_approval_gate,
                &format!("Remove PrismRover Skill · {id}"),
                &format!("remove {scope}:{id}"),
                &format!("Agent requested removing managed Skill `{id}` ({scope}) from PrismRover Hub."),
            )
            .await?;
            let removed = h
                .agent
                .skill_hub
                .remove_skill_at(
                    id, scope, repo_path.as_deref(), Some(&current.updated_at), Some(&current.files_sha256),
                )?;
            if removed {
                h.agent.bus.publish_ephemeral(
                    EVENT_SKILLS_UPDATED,
                    &json!({ "reason": "agent_removed", "skillId": id, "scope": scope }),
                );
                emit_hub_audit_event(
                    h,
                    thread_id,
                    "skill_removed",
                    json!({ "id": id, "scope": scope }),
                );
            }
            Ok(json!({ "removed": removed }))
        }
        "rover_mcp_list" => {
            let servers: Vec<_> = h.agent.mcp_registry.list(Some(&repo_id))
                .into_iter().filter(|s| s.scope == "global" || !repo_id.is_empty())
                .map(|s| json!({"id":s.id,"name":s.name,"description":s.description,
                    "scope":s.scope,"enabled":s.enabled,"transport":s.transport})).collect();
            Ok(json!({ "servers": servers }))
        }
        "rover_mcp_tools" => {
            let tools = h
                .agent
                .mcp_registry
                .list_federated_tools(
                    &h.agent.mcp_pool,
                    (!repo_id.is_empty()).then_some(repo_id.as_str()),
                )
                .await;
            let tools: Vec<_> = tools.into_iter().filter(|t| t.model_visible).collect();
            let active = h.agent.store.active_swarm_identity(thread_id)
                .map_err(|e| e.to_string())?.is_some();
            Ok(json!({ "tools": tools, "activeSwarm": active }))
        }
        "rover_mcp_install" => {
            let mut input: UpsertManagedMcpServerInput = serde_json::from_value(args.clone())
                .map_err(|e| format!("invalid rover_mcp_install arguments: {e}"))?;
            if !input.env.is_empty() || !input.secret_env.is_empty() || !input.headers.is_empty()
                || !input.remove_secret_keys.is_empty() || input.url.contains(['?', '#', '@'])
                || !rover_agent::policy::scan_for_secrets(&args.to_string()).is_empty() {
                return Err("configure secrets and environment only in the host Hub".into());
            }
            rover_agent::mcp_registry::validate_mcp_server_id(&input.id)?;
            input.enabled=Some(false);
            input.scope="repo".into();
            input.repo_id=repo_id.clone();
            input.installed_by = installer_tag;
            let cmd_preview = format!("propose disabled project MCP server {}", input.id);
            let desc = "The host owner must verify and enable this registration in Settings.";
            enforce_hub_mutation_policy(
                h,
                thread_id,
                skip_approval_gate,
                &format!("Install PrismRover MCP · {}", input.id),
                &cmd_preview,
                desc,
            )
            .await?;
            let saved = h.agent.mcp_registry.install_new(input)?;
            h.agent.bus.publish_ephemeral(
                EVENT_MCP_REGISTRY_UPDATED,
                &json!({ "reason": "agent_installed", "serverId": saved.id }),
            );
            emit_hub_audit_event(
                h,
                thread_id,
                "mcp_installed",
                json!({
                    "id": saved.id,
                    "transport": saved.transport,
                    "scope": saved.scope,
                }),
            );
            Ok(json!({ "installed": true, "enabled":false, "requiresHostReview":true, "server": saved }))
        }
        "rover_mcp_remove" => {
            let id = args.get("id").and_then(Value::as_str).unwrap_or("");
            let server = h.agent.mcp_registry.get(id)
                .filter(|s| s.scope == "repo" && s.repo_id == repo_id && s.installed_by.starts_with("agent:"))
                .ok_or("server is not available to this session")?;
            enforce_hub_mutation_policy(
                h,
                thread_id,
                skip_approval_gate,
                &format!("Remove PrismRover MCP · {id}"),
                &format!("remove mcp:{id}"),
                &format!("Agent requested removing managed MCP server `{id}` from PrismRover Hub."),
            )
            .await?;
            let deleted = h.agent.mcp_registry.remove_visible(&server, &repo_id)?;
            if deleted {
                h.agent.bus.publish_ephemeral(
                    EVENT_MCP_REGISTRY_UPDATED,
                    &json!({ "reason": "agent_removed", "serverId": id }),
                );
                emit_hub_audit_event(h, thread_id, "mcp_removed", json!({ "id": id }));
            }
            Ok(json!({ "deleted": deleted }))
        }
        "rover_mcp_call" => {
            let server_id = args.get("serverId").and_then(Value::as_str).unwrap_or("");
            let tool_name = args.get("toolName").and_then(Value::as_str).unwrap_or("");
            let tool_args = args
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            call_federated_with_policy(
                h,
                thread_id,
                &repo_id,
                server_id,
                tool_name,
                tool_args,
                false,
            )
            .await
        }
        other => {
            if let Some((server_id, tool_name)) = McpRegistry::parse_federated_tool_name(other) {
                call_federated_with_policy(
                    h,
                    thread_id,
                    &repo_id,
                    &server_id,
                    &tool_name,
                    args,
                    false,
                )
                .await
            } else {
                Err(format!("unknown hub agent tool: {other}"))
            }
        }
    }
}

async fn call_federated_with_policy(
    h: &DaemonHandles,
    thread_id: &str,
    repo_id: &str,
    server_id: &str,
    tool_name: &str,
    arguments: Value,
    skip_approval_gate: bool,
) -> Result<Value, String> {
    let tools = h
        .agent
        .mcp_registry
        .list_federated_tools(
            &h.agent.mcp_pool,
            (!repo_id.is_empty()).then_some(repo_id),
        )
        .await;
    let mut matches = tools.iter().filter(|t| t.server_id == server_id && t.tool_name == tool_name);
    let published = matches.next().ok_or("MCP tool not available in the current project")?;
    if !published.model_visible { return Err("tool is not published to agents".into()); }
    if matches.next().is_some() {
        return Err("ambiguous MCP tool registration".into());
    }
    // Annotations are supplied by the external process. They can describe a
    // tool for display but cannot override the host's execution policy.
    let (cmd, desc) = rover_agent::mcp_apps::McpAppBridge::format_approval_details(
        server_id, tool_name, &arguments,
    );
    enforce_hub_mutation_policy(
        h, thread_id, skip_approval_gate,
        &format!("MCP Tool · {server_id}:{tool_name}"), &cmd, &desc,
    ).await?;
    resolve_repo_from_thread_or_wt(h, thread_id, "", repo_id)?;
    let thread = h.agent.store.get_thread(thread_id).map_err(|_| "session unavailable")?;
    let result = h.agent
        .mcp_registry
        .call_published_tool(&h.agent.mcp_pool, repo_id, published, arguments)
        .await?;
    if result.get("isError").and_then(Value::as_bool) != Some(true) {
        if let Some(payload) = h.agent.mcp_apps.register_panel(&thread, published, &tools) {
            h.agent.emit_thread_event(thread_id, thread.turn_count, "mcp_app", payload);
        }
    }
    Ok(result)
}

pub async fn execute_hub_agent_tool_string(
    h: &DaemonHandles,
    thread_id: &str,
    tool: &str,
    args: Value,
) -> Result<String, String> {
    // Built-in API loop already gated `is_rover_write_tool` via `evaluate_policy` + `approve`.
    let already_gated = rover_agent::is_rover_write_tool(tool);
    let val = execute_hub_agent_tool(h, thread_id, "", tool, args, already_gated).await?;
    serde_json::to_string_pretty(&val).map_err(|e| e.to_string())
}
