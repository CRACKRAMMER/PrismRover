//! Cross-thread `Needs you` triage aggregator (permissions, `!grill-me`
//! questions, 429 quota blocks, failed Verification Gates).

use rover_agent::AgentManager;
use rover_protocol::NeedsYouItem;

pub fn aggregate_needs_you(agent: &AgentManager) -> Vec<NeedsYouItem> {
    let mut items = Vec::new();

    if let Ok(perms) = agent.store.list_permissions("", "pending") {
        for p in perms {
            let repo_id = agent
                .store
                .get_thread(&p.thread_id)
                .map(|t| t.repo_id)
                .unwrap_or_default();
            items.push(NeedsYouItem {
                id: p.id,
                kind: "permission".to_string(),
                thread_id: p.thread_id,
                worktree_id: p.worktree_id,
                repo_id,
                title: p.title,
                detail: if !p.command.is_empty() {
                    p.command
                } else if !p.file_path.is_empty() {
                    p.file_path
                } else {
                    p.description
                },
                severity: if p.risk_level == "high" {
                    "high".to_string()
                } else {
                    "warning".to_string()
                },
                created_at: p.created_at,
            });
        }
    }

    for q in agent.list_pending_questions() {
        let repo_id = agent
            .store
            .get_thread(&q.thread_id)
            .map(|t| t.repo_id)
            .unwrap_or_default();
        items.push(NeedsYouItem {
            id: q.id,
            kind: "question".to_string(),
            thread_id: q.thread_id,
            worktree_id: q.worktree_id,
            repo_id,
            title: if q.title.is_empty() {
                "Agent has a question".to_string()
            } else {
                q.title
            },
            detail: q
                .questions
                .first()
                .map(|item| item.prompt.clone())
                .unwrap_or_default(),
            severity: "info".to_string(),
            created_at: q.created_at,
        });
    }

    if let Ok(threads) = agent.store.list_threads("", "") {
        for th in threads {
            if th.status == "blocked"
                && !items.iter().any(|i| i.thread_id == th.id)
            {
                items.push(NeedsYouItem {
                    id: format!("blk_{}", th.id),
                    kind: "quota_429".to_string(),
                    thread_id: th.id.clone(),
                    worktree_id: th.worktree_id.clone(),
                    repo_id: th.repo_id.clone(),
                    title: format!("{} blocked — handoff or resume needed", th.title),
                    detail: format!("Provider {} paused/rate-limited", th.provider),
                    severity: "warning".to_string(),
                    created_at: th.updated_at,
                });
            }
            if let Ok(reports) = agent.store.list_verification_reports(&th.id) {
                if let Some(latest) = reports.first() {
                    if !latest.passed {
                        items.push(NeedsYouItem {
                            id: latest.id.clone(),
                            kind: "verification_failed".to_string(),
                            thread_id: th.id.clone(),
                            worktree_id: th.worktree_id.clone(),
                            repo_id: th.repo_id.clone(),
                            title: format!("Verification failed on {}", th.title),
                            detail: latest
                                .checks
                                .iter()
                                .filter(|c| !c.passed)
                                .map(|c| c.name.clone())
                                .collect::<Vec<_>>()
                                .join(", "),
                            severity: "high".to_string(),
                            created_at: latest.created_at.clone(),
                        });
                    }
                }
            }
        }
    }

    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    items
}
