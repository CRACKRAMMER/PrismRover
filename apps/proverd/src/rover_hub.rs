//! Rover Chief-of-Staff Overview, Unified Context Hub, Global Memory Markdown Mirror,
//! and Rover Meta-Tool execution engine.

use crate::rpc::DaemonHandles;
use chrono::Utc;
use rand::RngCore;
use rover_agent::{
    estimate_tokens, list_agent_commands, local_mcp_tool_list, normalize_policy,
    CreateThreadOptions, PromptOptions, POLICY_AUTO,
};
use rover_crypto::atomic;
use rover_git::{load_repo_memories_from_disk, CreateWorktreeOptions};
use rover_orchestrator::aggregate_needs_you;
use rover_protocol::{AutomationTrigger, BotConfig, DiscoveredContextFile, GlobalMemoryEntry};
use rover_store::Store;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::Path;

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

pub fn mirror_global_memory(mem_dir: &Path, entry: &GlobalMemoryEntry) {
    let _ = std::fs::create_dir_all(mem_dir);
    let fname = format!("{}.md", sanitize_id(&entry.id));
    let md = format!(
        "# {}\n\n- id: {}\n- category: {}\n- pinned: {}\n- source: {}\n- updatedAt: {}\n\n{}\n",
        entry.title,
        entry.id,
        entry.category,
        entry.pinned,
        if entry.source.is_empty() {
            "user"
        } else {
            &entry.source
        },
        entry.updated_at,
        entry.content
    );
    let _ = atomic::replace(&mem_dir.join(fname), md.as_bytes());
}

pub fn remove_global_memory_file(mem_dir: &Path, id: &str) {
    let fname = format!("{}.md", sanitize_id(id));
    let _ = std::fs::remove_file(mem_dir.join(fname));
}

pub fn build_rover_overview(h: &DaemonHandles, store: &Store) -> Value {
    let repos = store.list_repositories().unwrap_or_default();
    let worktrees = h.git.list_worktrees("").unwrap_or_default();
    let threads = store.list_threads("", "").unwrap_or_default();
    let needs_you = aggregate_needs_you(&h.agent);
    let bots = store.list_bots().unwrap_or_default();
    let desk_snap = h.desk.snapshot();
    let triggers = store.list_automation_triggers("").unwrap_or_default();
    let global_mems = store.list_global_memories().unwrap_or_default();
    let repo_mems = store.list_repo_memories("").unwrap_or_default();

    let active_threads = threads
        .iter()
        .filter(|t| t.status == "working")
        .count();
    let blocked_threads = threads
        .iter()
        .filter(|t| t.status == "blocked")
        .count();

    let mut sorted_threads = threads.clone();
    sorted_threads.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let recent_threads: Vec<Value> = sorted_threads
        .iter()
        .filter(|t| t.id != "rover_main")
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

    let repo_cards: Vec<Value> = repos
        .iter()
        .map(|r| {
            let main_wt = worktrees
                .iter()
                .find(|w| w.repo_id == r.id && w.is_main)
                .or_else(|| worktrees.iter().find(|w| w.repo_id == r.id));
            json!({
                "id": r.id,
                "name": r.name,
                "path": r.path,
                "branch": main_wt.map(|w| w.branch.as_str()).unwrap_or(&r.default_branch),
                "changes": 0,
            })
        })
        .collect();

    let rover_thread_id = store
        .get_thread("rover_main")
        .ok()
        .map(|t| t.id)
        .unwrap_or_default();

    json!({
        "repoCount": repos.len(),
        "worktreeCount": worktrees.len(),
        "activeThreads": active_threads,
        "blockedThreads": blocked_threads,
        "needsYouCount": needs_you.len(),
        "botCount": bots.len(),
        "scheduleCount": desk_snap.jobs.len() + triggers.len(),
        "globalMemoryCount": global_mems.len(),
        "repoMemoryCount": repo_mems.len(),
        "roverThreadId": rover_thread_id,
        "repos": repo_cards,
        "recentThreads": recent_threads,
    })
}

pub fn build_context_hub(store: &Store) -> Value {
    let repos = store.list_repositories().unwrap_or_default();
    let global_mems = store.list_global_memories().unwrap_or_default();

    let mut repo_mem_items: Vec<Value> = Vec::new();
    let mut discovered_files: Vec<DiscoveredContextFile> = Vec::new();
    let mut skills = Vec::new();
    let mut seen_skills: HashSet<(String, String)> = HashSet::new();
    let mut pinned_tokens: i64 = global_mems
        .iter()
        .filter(|m| m.pinned)
        .map(|m| estimate_tokens(&m.title) + estimate_tokens(&m.content))
        .sum();

    for repo in &repos {
        let root = Path::new(&repo.path);
        // Sync disk `.prover/memory/` into store and aggregate with repoName.
        if let Ok(disk_mems) = load_repo_memories_from_disk(root, &repo.id) {
            for m in &disk_mems {
                let _ = store.upsert_repo_memory(m.clone());
            }
        }
        if let Ok(mems) = store.list_repo_memories(&repo.id) {
            for m in mems {
                if m.pinned {
                    pinned_tokens += estimate_tokens(&m.title) + estimate_tokens(&m.content);
                }
                let mut v = serde_json::to_value(&m).unwrap_or_else(|_| json!({}));
                if let Some(obj) = v.as_object_mut() {
                    obj.insert("repoName".into(), json!(repo.name));
                }
                repo_mem_items.push(v);
            }
        }

        // Auto-discover standard instruction/config files in each repository.
        for (rel, kind) in [
            ("AGENTS.md", "agents_md"),
            ("CLAUDE.md", "claude_md"),
            (".cursorrules", "cursorrules"),
            ("prover.yaml", "prover_yaml"),
        ] {
            let full = root.join(rel);
            if full.is_file() {
                if let Ok(meta) = std::fs::metadata(&full) {
                    let preview = std::fs::read_to_string(&full)
                        .unwrap_or_default()
                        .chars()
                        .take(500)
                        .collect::<String>();
                    discovered_files.push(DiscoveredContextFile {
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        path: rel.to_string(),
                        kind: kind.to_string(),
                        preview,
                        size_bytes: meta.len(),
                    });
                }
            }
        }
        let mem_dir = root.join(".prover").join("memory");
        if let Ok(rd) = std::fs::read_dir(&mem_dir) {
            for dent in rd.flatten() {
                let p = dent.path();
                if p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md") {
                    if let (Some(fname), Ok(meta)) = (p.file_name().and_then(|s| s.to_str()), std::fs::metadata(&p)) {
                        let preview = std::fs::read_to_string(&p)
                            .unwrap_or_default()
                            .chars()
                            .take(400)
                            .collect::<String>();
                        discovered_files.push(DiscoveredContextFile {
                            repo_id: repo.id.clone(),
                            repo_name: repo.name.clone(),
                            path: format!(".prover/memory/{fname}"),
                            kind: "memory".to_string(),
                            preview,
                            size_bytes: meta.len(),
                        });
                    }
                }
            }
        }

        for prov in ["codex", "claude_code"] {
            for cmd in list_agent_commands(root, prov) {
                if seen_skills.insert((cmd.provider.clone(), cmd.name.clone())) {
                    skills.push(cmd);
                }
            }
        }
    }

    if repos.is_empty() {
        let cwd = std::env::current_dir().unwrap_or_else(|_| Path::new(".").to_path_buf());
        for prov in ["codex", "claude_code"] {
            for cmd in list_agent_commands(&cwd, prov) {
                if seen_skills.insert((cmd.provider.clone(), cmd.name.clone())) {
                    skills.push(cmd);
                }
            }
        }
    }

    let mcp_tools: Vec<String> = local_mcp_tool_list()
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    json!({
        "globalMemories": global_mems,
        "repoMemories": repo_mem_items,
        "discoveredFiles": discovered_files,
        "skills": skills,
        "mcpTools": mcp_tools,
        "estimatedPinnedTokens": pinned_tokens,
    })
}

pub async fn execute_rover_meta_tool(
    h: &DaemonHandles,
    store: &Store,
    thread_id: &str,
    tool_name: &str,
    args: Value,
) -> Result<String, String> {
    match tool_name {
        "rover_workbench_overview" => {
            let ov = build_rover_overview(h, store);
            serde_json::to_string_pretty(&ov).map_err(|e| e.to_string())
        }
        "rover_list_context" => {
            let hub = build_context_hub(store);
            serde_json::to_string_pretty(&hub).map_err(|e| e.to_string())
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
            let threads = store.list_threads("", "").map_err(|e| e.to_string())?;
            let matched: Vec<Value> = threads
                .into_iter()
                .filter(|t| {
                    let q_ok = query.is_empty()
                        || t.title.to_lowercase().contains(&query)
                        || t.provider.to_lowercase().contains(&query)
                        || t.id.to_lowercase().contains(&query);
                    let s_ok = status_filter.is_empty()
                        || t.status.to_lowercase() == status_filter;
                    q_ok && s_ok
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
            let title = args
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let content = args
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if title.is_empty() || content.is_empty() {
                return Err("title and content are required".into());
            }
            let id = args
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(sanitize_id)
                .unwrap_or_else(|| format!("gmem_{}", rand_hex(6)));
            let category = args
                .get("category")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("preference")
                .to_string();
            let pinned = args.get("pinned").and_then(Value::as_bool).unwrap_or(true);
            let entry = GlobalMemoryEntry {
                id,
                title: title.to_string(),
                category,
                content: content.to_string(),
                pinned,
                source: "rover".to_string(),
                updated_at: Utc::now().to_rfc3339(),
            };
            store
                .upsert_global_memory(entry.clone())
                .map_err(|e| e.to_string())?;
            mirror_global_memory(&h.agent.rover_memory_dir(), &entry);
            serde_json::to_string_pretty(&json!({ "saved": true, "memory": entry }))
                .map_err(|e| e.to_string())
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
            let owner_id = args
                .get("repoId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let trig = AutomationTrigger {
                id: format!("trg_{}", rand_hex(6)),
                owner_id,
                name: name.to_string(),
                trigger_kind: "cron".to_string(),
                schedule_or_pattern: spec.to_string(),
                prompt: prompt.to_string(),
                enabled: true,
                max_budget_usd: None,
                last_run_at: String::new(),
                last_status: String::new(),
            };
            store
                .upsert_automation_trigger(&trig)
                .map_err(|e| e.to_string())?;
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
                repo_id: args
                    .get("repoId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                base_branch: args
                    .get("baseBranch")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                provider: args
                    .get("provider")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("codex")
                    .to_string(),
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
            store.upsert_bot(bot.clone()).map_err(|e| e.to_string())?;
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
                explicit_wid.to_string()
            } else if !worker_name.is_empty() {
                let wt = h
                    .git
                    .create_worktree(CreateWorktreeOptions {
                        repo_id: repo.id.clone(),
                        name: worker_name.to_string(),
                        branch: String::new(),
                        base_branch: repo.default_branch.clone(),
                        target_id: "local".to_string(),
                        run_setup: true,
                        trust_setup: false,
                    })
                    .await
                    .map_err(|e| e.to_string())?;
                wt.id
            } else {
                let wts = h.git.list_worktrees(&repo.id).map_err(|e| e.to_string())?;
                wts.iter()
                    .find(|w| w.is_main)
                    .or_else(|| wts.first())
                    .map(|w| w.id.clone())
                    .ok_or_else(|| format!("no worktree available for repo {}", repo.name))?
            };

            let provider = args
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("codex")
                .to_string();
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
            let th = h
                .agent
                .create_thread(CreateThreadOptions {
                    worktree_id,
                    title,
                    provider,
                    model,
                    parent_thread_id: thread_id.to_string(),
                    ..Default::default()
                })
                .map_err(|e| e.to_string())?;
            let _ = h
                .agent
                .prompt(PromptOptions {
                    thread_id: th.id.clone(),
                    text: prompt.to_string(),
                    mode: "execute".into(),
                    trigger_provenance: "Dispatched by Rover".into(),
                    attachments: Vec::new(),
                })
                .await
                .map_err(|e| e.to_string())?;
            serde_json::to_string_pretty(&json!({
                "dispatched": true,
                "threadId": th.id,
                "worktreeId": th.worktree_id,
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
        let gmem = GlobalMemoryEntry {
            id: "gmem_pref1".into(),
            title: "Reply Language".into(),
            category: "preference".into(),
            content: "Prefer concise Chinese responses".into(),
            pinned: true,
            source: "user".into(),
            updated_at: Utc::now().to_rfc3339(),
        };
        store.upsert_global_memory(gmem.clone()).unwrap();

        let mem_dir = dir.join("rover-memory");
        mirror_global_memory(&mem_dir, &gmem);
        assert!(mem_dir.join("gmem_pref1.md").is_file());

        let hub = build_context_hub(&store);
        assert_eq!(hub["globalMemories"].as_array().unwrap().len(), 1);
        let discovered = hub["discoveredFiles"].as_array().unwrap();
        assert!(discovered.iter().any(|f| f["kind"] == "agents_md"));
        assert!(discovered.iter().any(|f| f["kind"] == "prover_yaml"));
        assert!(discovered.iter().any(|f| f["kind"] == "memory"));
        assert!(hub["mcpTools"].as_array().unwrap().len() >= 14);
        assert!(hub["estimatedPinnedTokens"].as_i64().unwrap() > 0);

        remove_global_memory_file(&mem_dir, "gmem_pref1");
        assert!(!mem_dir.join("gmem_pref1.md").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
