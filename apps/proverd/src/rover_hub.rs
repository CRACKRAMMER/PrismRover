//! Rover Chief-of-Staff Overview, Unified Context Hub, Global Memory Markdown Mirror,
//! and Rover Meta-Tool execution engine.

use crate::rpc::DaemonHandles;
use chrono::Utc;
use rand::RngCore;
use rover_agent::{
    estimate_tokens, scoped_skill_inventory, local_mcp_tool_list, normalize_policy, SkillHub,
    AgentInvokeInput, POLICY_AUTO,
};
use rover_git::{memory::match_memories_for_paths, CreateWorktreeOptions};
use rover_protocol::{AutomationTrigger, BotConfig, DiscoveredContextFile};
use rover_store::Store;
use serde_json::{json, Value};
use std::io::Read;
use std::path::{Path, PathBuf};

fn rand_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn sanitize_id(id: &str) -> String {
    let clean: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(64)
        .collect();
    if clean.is_empty() {
        format!("gmem_{}", rand_hex(6))
    } else {
        clean
    }
}

pub fn build_rover_overview(h: &DaemonHandles, store: &Store) -> Result<Value, &'static str> {
    let repos = store.list_repositories().map_err(|_| "projects unavailable")?;
    let worktrees = h.git.list_worktrees("").map_err(|_| "worktrees unavailable")?;
    let (needs_you, threads) = h.agent.attention_with_threads().map_err(|_| "conversations unavailable")?;
    let counts = store.workbench_counts().map_err(|_| "counts unavailable")?;
    let jobs = h.desk.job_count()?;

    let active_threads = threads
        .iter()
        .filter(|t| t.status == "working")
        .count();
    let blocked_threads = threads
        .iter()
        .filter(|t| t.status == "blocked")
        .count();

    // list_threads already orders by the latest activity. Exclude inactive
    // rows before truncation, including for the Rover workspace tool.
    let recent_threads: Vec<Value> = threads
        .iter()
        .filter(|t| t.id != "rover_main" && matches!(t.lifecycle.as_str(), "" | "active"))
        .take(12)
        .map(|t| {
            json!({
                "id": t.id,
                "title": t.title,
                "status": t.status,
                "provider": t.provider,
                "updatedAt": t.updated_at,
            })
        })
        .collect();

    let mut primary = std::collections::HashMap::new();
    for w in &worktrees {
        if w.is_main {
            primary.insert(w.repo_id.as_str(), w);
        } else {
            primary.entry(w.repo_id.as_str()).or_insert(w);
        }
    }
    let repo_cards: Vec<Value> = repos
        .iter()
        .map(|r| {
            let main_wt = primary.get(r.id.as_str());
            json!({
                "id": r.id,
                "name": r.name,
                "path": r.path,
                "branch": main_wt.map(|w| w.branch.as_str()).unwrap_or(&r.default_branch),
            })
        })
        .collect();

    let rover_thread_id = if threads.iter().any(|t| t.id == "rover_main") { "rover_main" } else { "" };

    Ok(json!({
        "repoCount": repos.len(),
        "worktreeCount": worktrees.len(),
        "activeThreads": active_threads,
        "blockedThreads": blocked_threads,
        "needsYouCount": needs_you.len(),
        "botCount": counts.bots,
        "scheduleCount": jobs + counts.triggers,
        "globalMemoryCount": counts.global_memories,
        "repoMemoryCount": counts.repo_memories,
        "roverThreadId": rover_thread_id,
        "repos": repo_cards,
        "recentThreads": recent_threads,
    }))
}

/// This result can be read by a companion or by the dedicated Rover tool.
/// Neither should receive arbitrary host paths or project configuration values.
pub fn build_context_hub(
    store: &Store, skill_hub: &SkillHub, extra_homes: &[(String, PathBuf)], for_agent: bool,
) -> Result<Value, String> {
    let repos = store.list_repositories().map_err(|_| "project list unavailable")?;
    let global_mems = store.list_global_memories().map_err(|_| "global memory unavailable")?;
    let mut unavailable_memories = Vec::new();

    let mut repo_mem_items: Vec<Value> = Vec::new();
    let mut discovered_files: Vec<DiscoveredContextFile> = Vec::new();
    let mut skills = Vec::new();
    let mut partial = false;
    let mut add_scope = |project: Option<(&rover_protocol::Repository, &Path)>| {
        let managed = skill_hub.list_scope(project.map(|(repo, root)| (repo.id.as_str(), root)))
            .unwrap_or_else(|_| { partial = true; Vec::new() });
        let entries = scoped_skill_inventory(project.map(|(_, root)| root), extra_homes, &managed);
        for skill in entries {
            if skills.len() >= 4096 {
                partial = true;
                break;
            }
            let mut item = json!(skill);
            if let Some((repo, _)) = project {
                item["repoId"] = json!(repo.id);
                item["repoName"] = json!(repo.name);
            }
            skills.push(item);
        }
    };
    add_scope(None);
    let mut pinned_tokens: i64 = global_mems
        .iter()
        .filter(|m| m.pinned)
        .map(|m| estimate_tokens(&m.title) + estimate_tokens(&m.content))
        .sum();

    for repo in &repos {
        let root = Path::new(&repo.path);
        if let Ok(mems) = crate::repo_memory::list(store, &repo.id) {
            for m in mems {
                if for_agent && !m.enabled { continue; }
                if !m.revision.is_empty() {
                    discovered_files.push(DiscoveredContextFile {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        path: format!(".prover/memory/{}", m.file_name),
                        kind: "memory".to_string(),
                        preview: m.content.chars().take(400).collect(),
                        size_bytes: m.content.len() as u64,
                    });
                }
                if m.enabled && m.pinned {
                    pinned_tokens += estimate_tokens(&m.title) + estimate_tokens(&m.content);
                }
                let mut v = serde_json::to_value(&m).unwrap_or_else(|_| json!({}));
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("repoName".into(), json!(repo.name));
                }
                repo_mem_items.push(v);
            }
        } else {
            unavailable_memories.push(&repo.name);
        }

        // Auto-discover standard instruction/config files in each repository.
        for (rel, kind) in [
            ("AGENTS.md", "agents_md"),
            ("CLAUDE.md", "claude_md"),
            (".cursorrules", "cursorrules"),
            ("prover.yaml", "prover_yaml"),
        ] {
            let Ok(file) = rover_git::open_regular_file(root, rel) else { continue };
            let Ok(meta) = file.metadata() else { continue };
            let mut bytes = Vec::new();
            // Config files can hold private environment, hook or endpoint values.
            if kind != "prover_yaml" && file.take(2048).read_to_end(&mut bytes).is_err() { continue; }
            discovered_files.push(DiscoveredContextFile {
                repo_id: repo.id.clone(),
                repo_name: repo.name.clone(),
                path: rel.to_string(),
                kind: kind.to_string(),
                preview: String::from_utf8_lossy(&bytes).chars().take(500).collect(),
                size_bytes: meta.len(),
            });
        }

        add_scope(Some((repo, root)));
    }

    let mcp_tools: Vec<String> = local_mcp_tool_list()
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let mut hub = json!({
        "globalMemories": global_mems,
        "repoMemories": repo_mem_items,
        "unavailableMemories": unavailable_memories,
        "discoveredFiles": discovered_files,
        "skills": skills,
        "mcpTools": mcp_tools,
        "estimatedPinnedTokens": pinned_tokens,
        "skillInventoryPartial": partial,
    });
    // Keep the static catalog out of the model context and its token budget.
    if !for_agent {
        hub["toolCatalog"] = json!(rover_agent::tool_catalog());
    }
    Ok(hub)
}

pub async fn execute_rover_meta_tool(
    h: &DaemonHandles,
    server: &rover_net::RpcServer,
    thread_id: &str,
    tool_name: &str,
    args: Value,
) -> Result<String, String> {
    let store = server.store.as_ref();
    let caller = store.get_thread(thread_id).map_err(|_| "tool requires a bound session")?;
    if matches!(caller.lifecycle.as_str(), "archived" | "trashed") {
        return Err("inactive session".into());
    }
    // A role, title, fork or parent link does not grant the singleton's privileges.
    let global = caller.id == "rover_main" && caller.worktree_id == "wt_rover_main";
    if (h.agent.turn_is_read_only(thread_id) || caller.role_id.starts_with("consult:"))
        && !rover_agent::read_only_tool(tool_name) {
        return Err("this turn is read-only".into());
    }
    if !global && matches!(tool_name, "rover_save_memory" | "rover_upsert_bot") {
        return Err("global changes require the Rover workspace".into());
    }
    let requested = args["repoId"].as_str().unwrap_or_default().trim();
    let requested_wt = args["worktreeId"].as_str().unwrap_or_default().trim();
    if !global {
        let wt = store.get_worktree(&caller.worktree_id, false).map_err(|_| "session checkout unavailable")?;
        if caller.repo_id.is_empty() || wt.repo_id != caller.repo_id
            || (!requested.is_empty() && requested != caller.repo_id)
            || (!requested_wt.is_empty() && requested_wt != wt.id) {
            return Err("tool scope does not match the active session".into());
        }
    }
    let repo_id = if global { requested } else { &caller.repo_id };
    let provider = args["provider"].as_str().map(str::trim).filter(|s| !s.is_empty())
        .unwrap_or(&caller.provider);
    match tool_name {
        "read_diff_comments" => {
            if args.get("threadId").is_some_and(|requested| requested != thread_id) {
                return Err("comments are scoped to the active conversation".into());
            }
            let comments = store.latest_diff_comments(thread_id)
                .map_err(|_| "could not read review comments")?;
            Ok(json!({"threadId":thread_id, "comments":comments}).to_string())
        }
        "open_preview" | "create_checkpoint" => {
            if global || caller.worktree_id.is_empty()
                || args.get("threadId").is_some_and(|requested| requested != thread_id) {
                return Err("select a project conversation before using this tool".into());
            }
            if tool_name == "open_preview" {
                return crate::port_rpc::preview(h, server, &caller.worktree_id, &args).await;
            }
            let summary = args["summary"].as_str().unwrap_or("Manual checkpoint");
            if summary.len() > 512 || summary.chars().any(char::is_control) {
                return Err("invalid checkpoint description".into());
            }
            let cp = h.git.create_checkpoint(thread_id, &caller.worktree_id, 0, summary)
                .await.map_err(|_| "could not create a checkpoint")?;
            if cp.id.is_empty() {return Err("Git checkout required".into())}
            Ok(json!({"checkpoint":cp}).to_string())
        }
        "rover_workbench_overview" => {
            let ov = if global {
                let mut overview = build_rover_overview(h, store)?;
                if let Some(repos) = overview["repos"].as_array_mut() {
                    for row in repos.iter_mut().filter_map(Value::as_object_mut) {
                        row.remove("path");
                    }
                }
                overview
            } else {
                let repo = store.get_repository(repo_id).map_err(|_| "project unavailable")?;
                json!({
                    "repoCount": 1, "repos": [{ "id": repo.id, "name": repo.name }],
                    "threadId": thread_id, "worktreeId": caller.worktree_id,
                    "status": caller.status
                })
            };
            serde_json::to_string(&ov).map_err(|e| e.to_string())
        }
        "rover_list_context" if global => {
            let agent = h.agent.clone();
            let hub = tokio::task::spawn_blocking(move || {
                build_context_hub(&agent.store, &agent.skill_hub, &agent.list_extra_config_homes(), true)
            })
                .await.map_err(|e| e.to_string())??;
            serde_json::to_string(&hub).map_err(|e| e.to_string())
        }
        "read_repo_memory" | "rover_list_context" => {
            if repo_id.is_empty() {
                return Err("select a project before reading repository memory".into());
            }
            let paths: Vec<String> = args.get("paths").cloned().map(serde_json::from_value)
                .transpose().map_err(|_| "paths must be a list of strings")?.unwrap_or_default();
            if paths.len() > 128 || paths.iter().any(|p| p.len() > 4096) {
                return Err("too many or oversized memory paths".into());
            }
            let st = h.agent.store.clone();
            let scope = repo_id.to_owned();
            let key = if tool_name == "read_repo_memory" { "memories" } else { "repoMemories" };
            tokio::task::spawn_blocking(move || {
                let entries = crate::repo_memory::list(&st, &scope)?;
                let active = if paths.is_empty() {
                    entries.iter().filter(|m| m.enabled && !m.metadata_invalid).collect()
                } else {
                    match_memories_for_paths(&entries, &paths)
                };
                Ok(json!({ (key): active }).to_string())
            }).await.map_err(|e| e.to_string())?
        }
        "rover_search_threads" => {
            let query = args
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_lowercase();
            let status_filter = args
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_lowercase();
            let threads = store.list_threads("", repo_id).map_err(|e| e.to_string())?;
            let matched: Vec<Value> = threads
                .into_iter()
                .filter(|t| {
                    let q_ok = query.is_empty()
                        || t.title.to_lowercase().contains(&query)
                        || t.provider.to_lowercase().contains(&query)
                        || t.id.to_lowercase().contains(&query);
                    let s_ok = status_filter.is_empty()
                        || t.status.to_lowercase() == status_filter;
                    q_ok && s_ok && !matches!(t.lifecycle.as_str(), "archived" | "trashed")
                })
                .take(30)
                .map(|t| {
                    json!({
                        "id": t.id,
                        "title": t.title,
                        "repoId": t.repo_id,
                        "worktreeId": t.worktree_id,
                        "provider": t.provider,
                        "model": t.model,
                        "status": t.status,
                        "updatedAt": t.updated_at,
                    })
                })
                .collect();
            serde_json::to_string_pretty(&json!({ "threads": matched }))
                .map_err(|e| e.to_string())
        }
        "rover_save_memory" => {
            let mut output = crate::global_memory::save(
                h.agent.clone(),server.store.clone(),args,"rover"
            ).await.map_err(|error|error.message)?;
            output["saved"]=json!(true);
            serde_json::to_string_pretty(&output).map_err(|e|e.to_string())
        }
        "rover_create_schedule" => {
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let spec = args
                .get("spec")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let prompt = args
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if name.is_empty() || spec.is_empty() || prompt.is_empty() {
                return Err("name, spec (5-field cron), and prompt are required".into());
            }
            if !rover_orchestrator::automations::valid_cron(spec) {
                return Err("invalid 5-field UTC cron schedule".into());
            }
            let worktree = if global {
                store.list_worktrees(repo_id, false).map_err(|e| e.to_string())?.into_iter()
                    .find(|w| w.repo_id == repo_id && if requested_wt.is_empty() { w.is_main } else { w.id == requested_wt })
            } else {
                store.get_worktree(&caller.worktree_id, false).ok()
            }.ok_or("select a valid project checkout before scheduling")?;
            let mut trig = AutomationTrigger {
                instance_id:if provider==caller.provider {caller.instance_id.clone()}else{String::new()},
                reasoning_effort:if provider==caller.provider {caller.reasoning_effort.clone()}else{String::new()},
                receiver_digest:String::new(),source_cursor:String::new(),next_due:0,created_at:Utc::now().to_rfc3339(),
                revision:String::new(),
                id: format!("trg_{}", rand_hex(6)),
                owner_id: repo_id.to_string(),
                repo_id: repo_id.to_string(),
                worktree_id: worktree.id,
                provider: provider.to_string(),
                thread_id: String::new(),
                model: if provider == caller.provider { caller.model.clone() } else { String::new() },
                profile_id: if provider == caller.provider { caller.profile_id.clone() } else { String::new() },
                mode: "session".into(),
                missed_policy: "skip".into(),
                target_status: "bound".into(),
                name: name.to_string(),
                trigger_kind: "cron".to_string(),
                schedule_or_pattern: spec.to_string(),
                prompt: prompt.to_string(),
                enabled: true,
                max_budget_usd: None,
                last_run_at: String::new(),
                last_status: String::new(),
            };
            rover_orchestrator::bind_trigger(&h.agent,&mut trig,Utc::now().timestamp()).await?;
            let (ok,reason)=h.agent.request_external_approval(thread_id,"host_automation",
                "Rover · Create scheduled automation",tool_name,"",
                &serde_json::to_string_pretty(&trig).map_err(|_|"schedule preview unavailable")?).await;
            if !ok {return Err(reason);}
            let _lease=h.git.try_checkout_activity(&worktree.path,"enable automation").map_err(|e|e.to_string())?;
            let fresh=store.get_worktree(&trig.worktree_id,false).map_err(|_|"schedule workspace missing")?;
            if fresh.repo_id!=worktree.repo_id || fresh.path!=worktree.path || fresh.created_at!=worktree.created_at {
                return Err("workspace changed. Review the schedule again".into());
            }
            let approved=trig.receiver_digest.clone();
            rover_orchestrator::bind_trigger(&h.agent,&mut trig,Utc::now().timestamp()).await?;
            if approved!=trig.receiver_digest{return Err("scheduled target changed. Request approval again".into());}
            trig=store
                .save_automation_trigger(&trig,Some(""))
                .map_err(|e| e.to_string())?;
            h.agent.bus.publish_ephemeral(rover_protocol::EVENT_AUTOMATION_CHANGED,&json!({"scope":"trigger"}));
            serde_json::to_string_pretty(&json!({ "created": true, "trigger": trig }))
                .map_err(|e| e.to_string())
        }
        "rover_upsert_bot" => {
            let name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if name.is_empty() {
                return Err("bot name is required".into());
            }
            let now = Utc::now().to_rfc3339();
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(sanitize_id)
                .unwrap_or_else(|| format!("bot_{}", rand_hex(6)));
            let existing = store.get_bot(&id).ok();
            if !global && existing.as_ref().is_some_and(|b| b.repo_id != caller.repo_id) {
                return Err("bot belongs to another scope".into());
            }
            let bot = BotConfig {
                id,
                name: name.to_string(),
                description: args
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                icon: args
                    .get("icon")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("bot")
                    .to_string(),
                system_prompt: args
                    .get("systemPrompt")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                repo_id: repo_id.to_string(),
                base_branch: args
                    .get("baseBranch")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                provider: provider.to_string(),
                model: args
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                profile_id: args
                    .get("profileId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                policy: normalize_policy(
                    args.get("policy")
                        .and_then(Value::as_str)
                        .unwrap_or(POLICY_AUTO),
                )
                .to_string(),
                schedule_every: args
                    .get("scheduleEvery")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                trigger_kind: args
                    .get("triggerKind")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                enabled: args.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                thread_id: existing
                    .as_ref()
                    .map(|b| b.thread_id.clone())
                    .unwrap_or_default(),
                created_at: existing
                    .as_ref()
                    .map(|b| b.created_at.clone())
                    .unwrap_or_else(|| now.clone()),
                updated_at: now,
            };
            if bot.policy == rover_agent::POLICY_TURBO && h.agent.effective_policy_ceiling(&caller) != rover_agent::POLICY_TURBO {
                return Err("cannot raise bot policy above the caller".into());
            }
            let (ok,reason)=h.agent.request_external_approval(thread_id,"host_automation",
                "Rover · Save reusable bot",tool_name,"",
                &serde_json::to_string_pretty(&bot).map_err(|_|"bot preview unavailable")?).await;
            if !ok {return Err(reason);}
            let bot=h.agent.save_bot(bot,existing.as_ref()).map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&json!({ "saved": true, "bot": bot }))
                .map_err(|e| e.to_string())
        }
        "rover_dispatch_worker" => {
            let repo_key = args
                .get("repoId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let prompt = args
                .get("prompt")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if repo_key.is_empty() || prompt.is_empty() {
                return Err("repoId and prompt are required".into());
            }
            let repos = store.list_repositories().map_err(|e| e.to_string())?;
            let repo = repos
                .into_iter()
                .find(|r| r.id == repo_key || r.name.eq_ignore_ascii_case(repo_key))
                .ok_or_else(|| format!("repository '{repo_key}' not found"))?;

            let explicit_wid = args
                .get("worktreeId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let worker_name = args
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let worktree_id = if !explicit_wid.is_empty() {
                let wt = store.get_worktree(explicit_wid, false).map_err(|_| "requested checkout unavailable")?;
                if wt.repo_id != repo.id { return Err("checkout belongs to another project".into()); }
                wt.id
            } else if !worker_name.is_empty() {
                let wt = h
                    .git
                    .create_worktree(CreateWorktreeOptions {
                        repo_id: repo.id.clone(),
                        name: worker_name.to_string(),
                        branch: String::new(),
                        base_branch: repo.default_branch.clone(),
                        target_id: "local".to_string(),
                        run_setup: false,
                        trust_setup: false,
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                wt.id
            } else if !global {
                caller.worktree_id.clone()
            } else {
                let wts = h.git.list_worktrees(&repo.id).map_err(|e| e.to_string())?;
                wts.iter()
                    .find(|w| w.is_main)
                    .map(|w| w.id.clone())
                    .ok_or_else(|| format!("no worktree available for repo {}", repo.name))?
            };

            let model = args
                .get("model")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let title = if worker_name.is_empty() {
                format!("Rover → {}", repo.name)
            } else {
                worker_name.to_string()
            };
            let child = h.agent.invoke_delegation(AgentInvokeInput {
                parent_thread_id: thread_id.to_string(),
                mode: "delegate".into(),
                worktree_id,
                role: title,
                provider: provider.to_string(),
                profile_id: if caller.provider == provider { caller.profile_id.clone() } else { String::new() },
                model,
                prompt: prompt.to_string(),
                ..Default::default()
            }).await?;
            serde_json::to_string_pretty(&json!({
                "dispatched": true,
                "threadId": child.thread_id,
                "worktreeId": child.worktree_id,
                "repoName": repo.name,
            }))
            .map_err(|e| e.to_string())
        }
        other => Err(format!("unknown rover meta tool: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rover_protocol::Repository;

    #[test]
    fn context_hub_discovers_repo_context_files_and_mirrors_global_memories() {
        let dir = std::env::temp_dir().join(format!("prover-hub-test-{}", rand_hex(6)));
        let repo_dir = dir.join("demo-repo");
        std::fs::create_dir_all(repo_dir.join(".prover/memory")).unwrap();
        std::fs::write(repo_dir.join("AGENTS.md"), "# Agent Rules\nUse Rust.").unwrap();
        std::fs::write(repo_dir.join("prover.yaml"), "worktree: {}\n").unwrap();
        std::fs::write(
            repo_dir.join(".prover/memory/arch.md"),
            "---\ntitle: Architecture\npinned: true\n---\nAlways keep zero-relay.\n",
        )
        .unwrap();

        let store = Store::open(dir.join("test.db")).unwrap();
        store
            .upsert_repository(Repository {
                id: "repo_1".into(),
                name: "demo-repo".into(),
                path: repo_dir.to_string_lossy().into_owned(),
                default_branch: "main".into(),
                added_at: Utc::now().to_rfc3339(),
                ..Default::default()
            })
            .unwrap();
        let gmem = rover_protocol::GlobalMemoryEntry {
            id: "gmem_pref1".into(),
            title: "Reply Language".into(),
            category: "preference".into(),
            content: "Prefer concise Chinese responses".into(),
            pinned: true,
            source: "user".into(),
            updated_at: Utc::now().to_rfc3339(),
        };
        let gmem = store.save_global_memory(gmem, None).unwrap();

        let mem_dir = dir.join("rover-memory");
        crate::global_memory::mirror(&mem_dir, &gmem).unwrap();
        assert!(mem_dir.join("gmem_pref1.md").is_file());

        let hub = build_context_hub(&store, &SkillHub::open(&dir), &[], false).unwrap();
        assert_eq!(hub["globalMemories"].as_array().unwrap().len(), 1);
        let discovered = hub["discoveredFiles"].as_array().unwrap();
        assert!(discovered.iter().any(|f| f["kind"] == "agents_md"));
        assert!(discovered.iter().any(|f| f["kind"] == "prover_yaml"));
        assert!(discovered.iter().any(|f| f["kind"] == "memory"));
        assert!(hub["mcpTools"].as_array().unwrap().len() >= 14);
        assert!(hub["estimatedPinnedTokens"].as_i64().unwrap() > 0);

        crate::global_memory::remove_mirror(&mem_dir, "gmem_pref1").unwrap();
        assert!(!mem_dir.join("gmem_pref1.md").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
