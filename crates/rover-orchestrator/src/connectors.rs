//! Local-only Issue & PR Connectors via host `gh`, `glab`, and `LINEAR_API_KEY`
//! (zero cloud relay or server-stored tokens).

use rover_protocol::ExternalIssue;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatePrOptions {
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub base_branch: String,
    #[serde(default)]
    pub draft: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewComment {
    pub id: String,
    pub author: String,
    pub path: String,
    pub line: i32,
    pub body: String,
    pub created_at: String,
}

pub async fn fetch_external_issues(
    provider: &str,
    repo_root: &Path,
    limit: usize,
) -> Result<Vec<ExternalIssue>, String> {
    let lim = limit.clamp(1, 50);
    match provider.trim().to_ascii_lowercase().as_str() {
        "github" | "gh" => {
            let out = run_cli(
                repo_root,
                "gh",
                &[
                    "issue",
                    "list",
                    "--limit",
                    &lim.to_string(),
                    "--json",
                    "number,title,url,state,labels,body",
                ],
                Duration::from_secs(20),
            )
            .await?;
            let arr: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
            Ok(arr
                .into_iter()
                .map(|v| ExternalIssue {
                    provider: "github".into(),
                    key: format!("#{}", v["number"].as_i64().unwrap_or(0)),
                    title: v["title"].as_str().unwrap_or_default().to_string(),
                    url: v["url"].as_str().unwrap_or_default().to_string(),
                    state: v["state"].as_str().unwrap_or("OPEN").to_string(),
                    labels: v["labels"]
                        .as_array()
                        .map(|ls| {
                            ls.iter()
                                .filter_map(|l| l["name"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    body: v["body"].as_str().unwrap_or_default().to_string(),
                })
                .collect())
        }
        "gitlab" | "glab" => {
            let out = run_cli(
                repo_root,
                "glab",
                &["issue", "list", "--per-page", &lim.to_string(), "-F", "json"],
                Duration::from_secs(20),
            )
            .await?;
            let arr: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
            Ok(arr
                .into_iter()
                .map(|v| ExternalIssue {
                    provider: "gitlab".into(),
                    key: format!("!{}", v["iid"].as_i64().unwrap_or(0)),
                    title: v["title"].as_str().unwrap_or_default().to_string(),
                    url: v["web_url"].as_str().unwrap_or_default().to_string(),
                    state: v["state"].as_str().unwrap_or("opened").to_string(),
                    labels: v["labels"]
                        .as_array()
                        .map(|ls| ls.iter().filter_map(|l| l.as_str().map(str::to_string)).collect())
                        .unwrap_or_default(),
                    body: v["description"].as_str().unwrap_or_default().to_string(),
                })
                .collect())
        }
        "linear" => {
            let api_key = std::env::var("LINEAR_API_KEY")
                .map_err(|_| "LINEAR_API_KEY environment variable is not set on host".to_string())?;
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())?;
            let query = format!(
                "{{ issues(first: {lim}, filter: {{ state: {{ type: {{ nin: [\"completed\", \"canceled\"] }} }} }}) {{ nodes {{ identifier title url description state {{ name }} labels {{ nodes {{ name }} }} }} }} }}"
            );
            let resp = client
                .post("https://api.linear.app/graphql")
                .header("Authorization", api_key)
                .json(&json!({ "query": query }))
                .send()
                .await
                .map_err(|e| format!("linear graphql: {e}"))?;
            let val: Value = resp.json().await.map_err(|e| e.to_string())?;
            let nodes = val
                .pointer("/data/issues/nodes")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            Ok(nodes
                .into_iter()
                .map(|v| ExternalIssue {
                    provider: "linear".into(),
                    key: v["identifier"].as_str().unwrap_or_default().to_string(),
                    title: v["title"].as_str().unwrap_or_default().to_string(),
                    url: v["url"].as_str().unwrap_or_default().to_string(),
                    state: v.pointer("/state/name").and_then(Value::as_str).unwrap_or("Todo").to_string(),
                    labels: v
                        .pointer("/labels/nodes")
                        .and_then(Value::as_array)
                        .map(|ls| {
                            ls.iter()
                                .filter_map(|l| l["name"].as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    body: v["description"].as_str().unwrap_or_default().to_string(),
                })
                .collect())
        }
        other => Err(format!("unsupported connector provider: {other}")),
    }
}

pub async fn create_pull_request(
    provider: &str,
    worktree_root: &Path,
    opts: &CreatePrOptions,
) -> Result<String, String> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "gitlab" | "glab" => {
            let mut args = vec!["mr", "create", "--title", &opts.title, "--description", &opts.body, "--yes"];
            if !opts.base_branch.is_empty() {
                args.push("--target-branch");
                args.push(&opts.base_branch);
            }
            if opts.draft {
                args.push("--draft");
            }
            run_cli(worktree_root, "glab", &args, Duration::from_secs(30)).await
        }
        _ => {
            let mut args = vec!["pr", "create", "--title", &opts.title, "--body", &opts.body];
            if !opts.base_branch.is_empty() {
                args.push("--base");
                args.push(&opts.base_branch);
            }
            if opts.draft {
                args.push("--draft");
            }
            run_cli(worktree_root, "gh", &args, Duration::from_secs(30)).await
        }
    }
}

pub async fn fetch_pr_review_comments(
    worktree_root: &Path,
    pr_number: &str,
) -> Result<Vec<PrReviewComment>, String> {
    let endpoint = format!("repos/{{owner}}/{{repo}}/pulls/{pr_number}/comments");
    let out = run_cli(worktree_root, "gh", &["api", &endpoint], Duration::from_secs(20)).await?;
    let arr: Vec<Value> = serde_json::from_str(&out).map_err(|e| e.to_string())?;
    Ok(arr
        .into_iter()
        .map(|v| PrReviewComment {
            id: v["id"].to_string(),
            author: v
                .pointer("/user/login")
                .and_then(Value::as_str)
                .unwrap_or("reviewer")
                .to_string(),
            path: v["path"].as_str().unwrap_or_default().to_string(),
            line: v["line"].as_i64().or_else(|| v["original_line"].as_i64()).unwrap_or(1) as i32,
            body: v["body"].as_str().unwrap_or_default().to_string(),
            created_at: v["created_at"].as_str().unwrap_or_default().to_string(),
        })
        .collect())
}

async fn run_cli(cwd: &Path, bin: &str, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut cmd = Command::new(bin);
    cmd.current_dir(cwd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| format!("{bin} timed out"))?
        .map_err(|e| format!("failed to run {bin}: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(test)]
mod tests {
    use crate::automations::{cron_matches_now, DeskEditRequest, DeskSchedule, OrchestratorDesk};
    use crate::dag::build_session_dag;
    use chrono::{TimeZone, Utc};
    use rover_protocol::{DagEdge, Thread};
    use rover_store::Store;
    use std::sync::Arc;

    #[test]
    fn cron_matcher_desk_schedules_and_session_dag() {
        let dt = Utc.with_ymd_and_hms(2026, 12, 21, 9, 30, 0).unwrap(); // Monday (dow=1)
        assert!(cron_matches_now("30 9 * * 1-5", dt));
        assert!(cron_matches_now("*/15 * * * *", dt));
        assert!(!cron_matches_now("0 9 * * 1-5", dt));

        let store = Arc::new(Store::open_in_memory().unwrap());
        let desk = OrchestratorDesk::load(store.clone());
        assert!(!desk.has_enabled_schedules());
        let saved = desk
            .edit(DeskEditRequest {
                action: "job.save".into(),
                job: Some(DeskSchedule {
                    name: "Morning digest".into(),
                    thread_id: "th_1".into(),
                    text: "Summarize overnight commits".into(),
                    every: "daily".into(),
                    mode: "session".into(),
                    next: Utc::now().timestamp() + 3600,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(saved.jobs.len(), 1);
        assert!(desk.has_enabled_schedules());
        let job_id = saved.jobs[0].id.clone();
        desk.edit(DeskEditRequest {
            action: "job.delete".into(),
            id: job_id,
            ..Default::default()
        })
        .unwrap();
        assert!(!desk.has_enabled_schedules());

        // Session DAG builds parent -> child graph cleanly.
        for (id, parent) in [("root", ""), ("child_a", "root"), ("grandchild", "child_a")] {
            store
                .upsert_thread(Thread {
                    id: id.into(),
                    parent_thread_id: parent.into(),
                    worktree_id: "wt1".into(),
                    repo_id: "r1".into(),
                    title: id.into(),
                    provider: "codex".into(),
                    ..Default::default()
                })
                .unwrap();
        }
        store
            .add_dag_edge(DagEdge {
                id: "e1".into(),
                parent_thread_id: "root".into(),
                parent_turn: 2,
                child_thread_id: "child_a".into(),
                checkpoint_id: "cp_1".into(),
                label: "Fork A".into(),
                created_at: String::new(),
            })
            .unwrap();
        let dag = build_session_dag(&store, "grandchild").unwrap();
        assert_eq!(dag.root_thread_id, "root");
        assert_eq!(dag.nodes.len(), 3);
        assert_eq!(dag.edges.len(), 1);
    }
}
