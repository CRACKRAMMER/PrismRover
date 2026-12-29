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
    #[serde(default, alias = "base")]
    pub base_branch: String,
    #[serde(default)]
    pub draft: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrReviewComment {
    pub id: String,
    pub author: String,
    pub path: String,
    pub line: i32,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrCheckItem {
    pub name: String,
    pub status: String,
    pub conclusion: String,
    pub state: String, // "passing" | "failing" | "pending" | "neutral"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PrStatusSnapshot {
    pub provider: String, // "github" | "gitlab"
    pub number: String,
    pub title: String,
    pub url: String,
    pub state: String,
    pub is_draft: bool,
    pub head_ref_name: String,
    pub base_ref_name: String,
    pub mergeable: String,
    pub review_decision: String,
    pub checks: Vec<PrCheckItem>,
    pub comments: Vec<PrReviewComment>,
}

const MAX_CONNECTOR_BYTES: usize = 8 * 1024 * 1024;
const MAX_CI_LOG_BYTES: usize = 16 * 1024;
const MAX_REPLY_BODY_BYTES: usize = 8 * 1024;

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
                &[
                    "issue",
                    "list",
                    "--per-page",
                    &lim.to_string(),
                    "-F",
                    "json",
                ],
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
                        .map(|ls| {
                            ls.iter()
                                .filter_map(|l| l.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default(),
                    body: v["description"].as_str().unwrap_or_default().to_string(),
                })
                .collect())
        }
        "linear" => {
            let api_key = std::env::var("LINEAR_API_KEY").map_err(|_| {
                "LINEAR_API_KEY environment variable is not set on host".to_string()
            })?;
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(15))
                .build()
                .map_err(|e| e.to_string())?;
            let query = format!(
                "{{ issues(first: {lim}, filter: {{ state: {{ type: {{ nin: [\"completed\", \"canceled\"] }} }} }}) {{ nodes {{ identifier title url description state {{ name }} labels {{ nodes {{ name }} }} }} }} }}"
            );
            let mut resp = client
                .post("https://api.linear.app/graphql")
                .header("Authorization", api_key)
                .json(&json!({ "query": query }))
                .send()
                .await
                .map_err(|_| "Linear request failed")?;
            if !resp.status().is_success() {
                return Err(format!("Linear returned HTTP {}", resp.status().as_u16()));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = resp.chunk().await.map_err(|_| "Linear read failed")? {
                if bytes.len().saturating_add(chunk.len()) > MAX_CONNECTOR_BYTES {
                    return Err("Linear response exceeds limit".into());
                }
                bytes.extend_from_slice(&chunk);
            }
            let nodes = linear_issues(&bytes)?;
            Ok(nodes
                .into_iter()
                .map(|v| ExternalIssue {
                    provider: "linear".into(),
                    key: v["identifier"].as_str().unwrap_or_default().to_string(),
                    title: v["title"].as_str().unwrap_or_default().to_string(),
                    url: v["url"].as_str().unwrap_or_default().to_string(),
                    state: v
                        .pointer("/state/name")
                        .and_then(Value::as_str)
                        .unwrap_or("Todo")
                        .to_string(),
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

fn linear_issues(bytes: &[u8]) -> Result<Vec<Value>, String> {
    let mut val: Value = serde_json::from_slice(bytes).map_err(|_| "Invalid Linear response")?;
    if val["errors"]
        .as_array()
        .is_some_and(|errors| !errors.is_empty())
    {
        return Err("Linear query failed".into());
    }
    match val.pointer_mut("/data/issues/nodes").map(Value::take) {
        Some(Value::Array(nodes)) => Ok(nodes),
        _ => Err("Linear response is missing issues".into()),
    }
}

fn validate_cli_ref_arg(label: &str, value: &str) -> Result<(), String> {
    let trimmed = value.trim();
    if value.is_empty() {
        return Ok(());
    }
    if trimmed != value
        || value.len() > 255
        || trimmed.starts_with('-')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(format!("invalid {label}"));
    }
    Ok(())
}

fn validate_numeric_id(label: &str, raw: &str) -> Result<u64, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!("invalid {label}"));
    }
    let num: u64 = trimmed.parse().map_err(|_| format!("invalid {label}"))?;
    if num == 0 || num > 999_999_999_999 {
        return Err(format!("{label} out of range: {num}"));
    }
    Ok(num)
}

fn validate_pr_number(pr_number: &str) -> Result<u64, String> {
    let num = validate_numeric_id("PR number", pr_number)?;
    if num > 9_999_999 {
        return Err(format!("PR number out of range: {num}"));
    }
    Ok(num)
}

pub fn extract_run_id_from_url(url: &str) -> Option<String> {
    let url = reqwest::Url::parse(url).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    let mut path = url.path_segments()?;
    let (_, _, "actions", "runs", id) = (
        path.next()?,
        path.next()?,
        path.next()?,
        path.next()?,
        path.next()?,
    ) else {
        return None;
    };
    validate_numeric_id("run ID", id)
        .ok()
        .map(|id| id.to_string())
}

pub fn truncate_utf8_tail(input: &str, max_bytes: usize) -> (String, bool) {
    if input.len() <= max_bytes {
        return (input.to_string(), false);
    }
    let mut start = input.len() - max_bytes;
    while start < input.len() && !input.is_char_boundary(start) {
        start += 1;
    }
    (input[start..].to_string(), true)
}

fn normalize_check_state(status: &str, conclusion: &str) -> &'static str {
    let c = conclusion.trim().to_ascii_uppercase();
    let s = status.trim().to_ascii_uppercase();
    match c.as_str() {
        "SUCCESS" | "SKIPPED" => return "passing",
        "FAILURE" | "TIMED_OUT" | "ACTION_REQUIRED" | "ERROR" | "CANCELLED" | "STARTUP_FAILURE" => {
            return "failing"
        }
        "NEUTRAL" => return "neutral",
        _ => {}
    }
    match s.as_str() {
        "SUCCESS" => "passing",
        "FAILURE" | "ERROR" => "failing",
        "PENDING" | "IN_PROGRESS" | "QUEUED" | "EXPECTED" | "WAITING" | "REQUESTED" => "pending",
        _ => "neutral",
    }
}

pub fn parse_gh_pr_status_json(raw: &str) -> Result<PrStatusSnapshot, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let checks = v
        .get("statusCheckRollup")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|c| {
                    let name = c
                        .get("name")
                        .or_else(|| c.get("context"))
                        .and_then(Value::as_str)
                        .unwrap_or("check")
                        .to_string();
                    let status = c
                        .get("status")
                        .or_else(|| c.get("state"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let conclusion = c
                        .get("conclusion")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let url = c
                        .get("detailsUrl")
                        .or_else(|| c.get("targetUrl"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let run_id = url.as_deref().and_then(|details| {
                        let pr = reqwest::Url::parse(v["url"].as_str()?).ok()?;
                        let link = reqwest::Url::parse(details).ok()?;
                        if pr.origin() != link.origin()
                            || !pr
                                .path_segments()?
                                .take(2)
                                .eq(link.path_segments()?.take(2))
                        {
                            return None;
                        }
                        extract_run_id_from_url(details)
                    });
                    let workflow_name = c
                        .get("workflowName")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    let state = normalize_check_state(&status, &conclusion).to_string();
                    PrCheckItem {
                        name,
                        status,
                        conclusion,
                        state,
                        url,
                        run_id,
                        workflow_name,
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(PrStatusSnapshot {
        provider: "github".into(),
        number: v
            .get("number")
            .and_then(Value::as_u64)
            .map(|n| n.to_string())
            .unwrap_or_default(),
        title: v["title"].as_str().unwrap_or_default().to_string(),
        url: v["url"].as_str().unwrap_or_default().to_string(),
        state: v["state"].as_str().unwrap_or("OPEN").to_string(),
        is_draft: v["isDraft"].as_bool().unwrap_or(false),
        head_ref_name: v["headRefName"].as_str().unwrap_or_default().to_string(),
        base_ref_name: v["baseRefName"].as_str().unwrap_or_default().to_string(),
        mergeable: v["mergeable"].as_str().unwrap_or("UNKNOWN").to_string(),
        review_decision: v["reviewDecision"].as_str().unwrap_or_default().to_string(),
        checks,
        comments: Vec::new(),
    })
}

pub fn parse_glab_mr_status_json(raw: &str) -> Result<PrStatusSnapshot, String> {
    let v: Value = serde_json::from_str(raw).map_err(|e| e.to_string())?;
    let mut checks = Vec::new();
    if let Some(pipeline) = v.get("head_pipeline").filter(|p| p.is_object()) {
        let raw_status = pipeline["status"].as_str().unwrap_or("");
        let state = match raw_status.to_ascii_lowercase().as_str() {
            "success" | "skipped" => "passing",
            "failed" | "canceled" => "failing",
            "running" | "pending" | "created" | "preparing" => "pending",
            _ => "neutral",
        };
        checks.push(PrCheckItem {
            name: "pipeline".into(),
            status: raw_status.to_string(),
            conclusion: raw_status.to_string(),
            state: state.to_string(),
            url: pipeline["web_url"].as_str().map(str::to_string),
            run_id: pipeline["id"].as_u64().map(|n| n.to_string()),
            workflow_name: Some("GitLab CI".into()),
        });
    }
    Ok(PrStatusSnapshot {
        provider: "gitlab".into(),
        number: v
            .get("iid")
            .and_then(Value::as_u64)
            .map(|n| n.to_string())
            .unwrap_or_default(),
        title: v["title"].as_str().unwrap_or_default().to_string(),
        url: v["web_url"].as_str().unwrap_or_default().to_string(),
        state: v["state"].as_str().unwrap_or("opened").to_string(),
        is_draft: v["draft"].as_bool().unwrap_or(false),
        head_ref_name: v["source_branch"].as_str().unwrap_or_default().to_string(),
        base_ref_name: v["target_branch"].as_str().unwrap_or_default().to_string(),
        mergeable: v["merge_status"].as_str().unwrap_or("unknown").to_string(),
        review_decision: String::new(),
        checks,
        comments: Vec::new(),
    })
}

pub async fn fetch_pr_status(
    provider: &str,
    worktree_root: &Path,
    pr_number_opt: Option<&str>,
) -> Result<Option<PrStatusSnapshot>, String> {
    let pr_num_owned = match pr_number_opt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_pr_number(raw)?.to_string()),
        None => None,
    };

    match provider.trim().to_ascii_lowercase().as_str() {
        "gitlab" | "glab" => {
            let mut args = vec!["mr", "view", "-F", "json"];
            if let Some(ref num) = pr_num_owned {
                args.push("--");
                args.push(num.as_str());
            }
            let out = match run_cli(worktree_root, "glab", &args, Duration::from_secs(20)).await {
                Ok(s) => s,
                Err(e) => {
                    let lower = e.to_ascii_lowercase();
                    if lower.contains("no merge request") || lower.contains("no open merge request")
                    {
                        return Ok(None);
                    }
                    return Err(e);
                }
            };
            let snap = parse_glab_mr_status_json(&out)?;
            verify_pr_response(&snap.number, pr_num_owned.as_deref())?;
            Ok(Some(snap))
        }
        "github" | "gh" => {
            let mut args = vec!["pr", "view"];
            if let Some(ref num) = pr_num_owned {
                args.push(num.as_str());
            }
            args.push("--json");
            args.push(
                "number,title,url,state,isDraft,headRefName,baseRefName,mergeable,reviewDecision,statusCheckRollup",
            );
            let out = match run_cli(worktree_root, "gh", &args, Duration::from_secs(20)).await {
                Ok(s) => s,
                Err(e) => {
                    let lower = e.to_ascii_lowercase();
                    if lower.contains("no pull requests found for branch")
                        || lower.contains("no pull request found")
                    {
                        return Ok(None);
                    }
                    return Err(e);
                }
            };
            let mut snap = parse_gh_pr_status_json(&out)?;
            verify_pr_response(&snap.number, pr_num_owned.as_deref())?;
            if !snap.number.is_empty() {
                if let Ok(comments) = fetch_pr_review_comments(worktree_root, &snap.number).await {
                    snap.comments = comments;
                }
            }
            Ok(Some(snap))
        }
        _ => Err("Unsupported code host".into()),
    }
}

fn verify_pr_response(actual: &str, expected: Option<&str>) -> Result<(), String> {
    validate_pr_number(actual)?;
    if expected.is_some_and(|expected| expected != actual) {
        return Err("Unexpected pull request in response".into());
    }
    Ok(())
}

pub async fn fetch_ci_failure_logs(
    provider: &str,
    worktree_root: &Path,
    run_id_opt: Option<&str>,
    _check_name_opt: Option<&str>,
) -> Result<(String, String, bool), String> {
    // A check name is not a unique run. Looking up the latest failure may
    // accidentally attach a log from another PR or a private branch.
    let id = validate_numeric_id("run ID", run_id_opt.ok_or("Select a check with a run ID")?)?
        .to_string();
    let out = match provider.trim().to_ascii_lowercase().as_str() {
        "gitlab" | "glab" => {
            let endpoint = format!("projects/:id/pipelines/{id}/jobs?scope[]=failed&per_page=100");
            let raw = run_cli(
                worktree_root,
                "glab",
                &["api", &endpoint],
                Duration::from_secs(20),
            )
            .await?;
            let job = failed_job_in_pipeline(&raw, &id)?;
            let endpoint = format!("projects/:id/jobs/{job}/trace");
            run_cli(
                worktree_root,
                "glab",
                &["api", &endpoint],
                Duration::from_secs(25),
            )
            .await?
        }
        "github" | "gh" => {
            run_cli(
                worktree_root,
                "gh",
                &["run", "view", &id, "--log-failed"],
                Duration::from_secs(25),
            )
            .await?
        }
        _ => return Err("Unsupported code host".into()),
    };
    let (logs, truncated) = clean_ci_logs(&out);
    Ok((id, logs, truncated))
}

fn failed_job_in_pipeline(raw: &str, pipeline: &str) -> Result<String, String> {
    let jobs: Vec<Value> = serde_json::from_str(raw).map_err(|_| "Invalid GitLab jobs response")?;
    let pipeline = validate_numeric_id("pipeline", pipeline)?;
    let job = jobs
        .iter()
        .filter(|job| job["status"] == "failed" && job["pipeline"]["id"].as_u64() == Some(pipeline))
        .filter_map(|job| job["id"].as_u64())
        .max()
        .ok_or("No failed job on this GitLab pipeline")?;
    validate_numeric_id("job ID", &job.to_string()).map(|n| n.to_string())
}

fn clean_ci_logs(raw: &str) -> (String, bool) {
    use std::sync::LazyLock;
    static CREDENTIAL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
        r#"(?i)(?:bearer\s+[^\s]+|(?:token|password|passwd|api[_-]?key|secret|authorization|cookie|access[_-]?key)["']?\s*[:=]|://[^\s/]*:[^\s/]*@|glpat-)"#
    ).expect("static regex")
    });
    static CSI: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]").expect("static regex"));
    let cleaned: String = CSI
        .replace_all(raw, "")
        .chars()
        .filter(|&c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    // Inspect before truncating, including a key header that may precede
    // the retained tail. Do not expose any part of a private key block.
    if !rover_agent::policy::scan_for_secrets(&cleaned).is_empty() {
        return ("[CI output hidden: possible credential]".into(), true);
    }
    let mut redacted = false;
    let safe = cleaned
        .split('\n')
        .map(|line| {
            if CREDENTIAL.is_match(line) {
                redacted = true;
                "[redacted]"
            } else {
                line
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let (logs, truncated) = truncate_utf8_tail(&safe, MAX_CI_LOG_BYTES);
    (logs, truncated || redacted)
}

pub async fn reply_pr_comment(
    provider: &str,
    worktree_root: &Path,
    pr_number: &str,
    comment_id_opt: Option<&str>,
    body: &str,
) -> Result<Option<String>, String> {
    let pr_num = validate_pr_number(pr_number)?;
    let trimmed_body = body.trim();
    if trimmed_body.is_empty() {
        return Err("reply body cannot be empty".into());
    }
    if trimmed_body.len() > MAX_REPLY_BODY_BYTES {
        return Err(format!(
            "reply body exceeds {MAX_REPLY_BODY_BYTES} byte limit"
        ));
    }
    let cid_opt = match comment_id_opt.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_numeric_id("comment ID", raw)?),
        None => None,
    };

    match provider.trim().to_ascii_lowercase().as_str() {
        "gitlab" | "glab" => {
            if cid_opt.is_some() {
                return Err("A GitLab discussion ID is required for an inline reply".into());
            }
            let endpoint = format!("projects/:id/merge_requests/{pr_num}/notes");
            let out = run_cli_input(
                worktree_root,
                "glab",
                &[
                    "api",
                    "-X",
                    "POST",
                    "-H",
                    "Content-Type: application/json",
                    "--input",
                    "-",
                    &endpoint,
                ],
                Some(json!({"body": trimmed_body}).to_string().as_bytes()),
                Duration::from_secs(25),
            )
            .await?;
            Ok(serde_json::from_str::<Value>(&out)
                .ok()
                .and_then(|v| v["web_url"].as_str().map(str::to_string)))
        }
        "github" | "gh" => {
            let endpoint = if let Some(cid) = cid_opt {
                format!("repos/{{owner}}/{{repo}}/pulls/{pr_num}/comments/{cid}/replies")
            } else {
                format!("repos/{{owner}}/{{repo}}/issues/{pr_num}/comments")
            };
            let body = json!({"body": trimmed_body}).to_string();
            let out = run_cli_input(
                worktree_root,
                "gh",
                &["api", "-X", "POST", "--input", "-", "--", &endpoint],
                Some(body.as_bytes()),
                Duration::from_secs(25),
            )
            .await?;
            Ok(serde_json::from_str::<Value>(&out)
                .ok()
                .and_then(|v| v["html_url"].as_str().map(str::to_string)))
        }
        _ => Err("Unsupported code host".into()),
    }
}

pub async fn create_pull_request(
    provider: &str,
    worktree_root: &Path,
    opts: &CreatePrOptions,
) -> Result<String, String> {
    validate_cli_ref_arg("baseBranch", &opts.base_branch)?;
    if opts.title.trim().is_empty()
        || opts.title.len() > 512
        || opts.title.chars().any(char::is_control)
        || opts.body.len() > 64 * 1024
    {
        return Err("Invalid pull request title or body".into());
    }
    let output = match provider.trim().to_ascii_lowercase().as_str() {
        "gitlab" | "glab" => {
            let mut args = vec![
                "mr",
                "create",
                "--title",
                &opts.title,
                "--description",
                &opts.body,
                "--yes",
            ];
            if !opts.base_branch.is_empty() {
                args.push("--target-branch");
                args.push(&opts.base_branch);
            }
            if opts.draft {
                args.push("--draft");
            }
            run_cli(worktree_root, "glab", &args, Duration::from_secs(30)).await
        }
        "github" | "gh" => {
            let mut args = vec!["pr", "create", "--title", &opts.title, "--body-file", "-"];
            if !opts.base_branch.is_empty() {
                args.push("--base");
                args.push(&opts.base_branch);
            }
            if opts.draft {
                args.push("--draft");
            }
            run_cli_input(
                worktree_root,
                "gh",
                &args,
                Some(opts.body.as_bytes()),
                Duration::from_secs(30),
            )
            .await
        }
        _ => Err("Unsupported code host".into()),
    }?;
    Ok(output
        .lines()
        .map(str::trim)
        .rev()
        .find(|s| {
            reqwest::Url::parse(s).is_ok_and(|u| {
                matches!(u.scheme(), "https" | "http")
                    && u.username().is_empty()
                    && u.password().is_none()
                    && u.query().is_none()
            })
        })
        .unwrap_or_default()
        .to_string())
}

pub async fn fetch_pr_review_comments(
    worktree_root: &Path,
    pr_number: &str,
) -> Result<Vec<PrReviewComment>, String> {
    let pr_num = validate_pr_number(pr_number)?;
    let endpoint = format!("repos/{{owner}}/{{repo}}/pulls/{pr_num}/comments");
    let out = run_cli(
        worktree_root,
        "gh",
        &["api", "--", &endpoint],
        Duration::from_secs(20),
    )
    .await?;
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
            line: v["line"]
                .as_i64()
                .or_else(|| v["original_line"].as_i64())
                .unwrap_or(1) as i32,
            body: v["body"].as_str().unwrap_or_default().to_string(),
            created_at: v["created_at"].as_str().unwrap_or_default().to_string(),
        })
        .collect())
}

async fn run_cli(
    cwd: &Path,
    bin: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    run_cli_input(cwd, bin, args, None, timeout).await
}

async fn run_cli_input(
    cwd: &Path,
    bin: &str,
    args: &[&str],
    input: Option<&[u8]>,
    timeout: Duration,
) -> Result<String, String> {
    let directories: Vec<_> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    let exe = directories
        .iter()
        .map(|dir| dir.join(format!("{bin}{}", std::env::consts::EXE_SUFFIX)))
        .find(|path| rover_platform::cli_env::is_executable_file(path))
        .ok_or_else(|| format!("{bin} is unavailable on this host"))?;
    let mut cmd = Command::new(exe);
    cmd.current_dir(cwd)
        .args(args)
        .env(
            "PATH",
            std::env::join_paths(directories).map_err(|_| "Invalid executable path")?,
        )
        .env_remove("GH_REPO")
        .env_remove("GLAB_REPO")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GH_DEBUG")
        .env_remove("DEBUG")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GLAB_CHECK_UPDATE", "false")
        .env("NO_COLOR", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = tokio::time::timeout(
        timeout,
        rover_platform::process::ProcessTree::output_with_input(cmd, MAX_CONNECTOR_BYTES, input),
    )
    .await
    .map_err(|_| format!("{bin} timed out"))?
    .map_err(|_| format!("{bin} could not complete within its output limit"))?;
    if !output.status.success() {
        let e = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        return Err(match bin {
            "gh" if e.contains("no pull requests found for branch")
                || e.contains("no pull request found") =>
            {
                "no pull request found".into()
            }
            "glab" if e.contains("no merge request") || e.contains("no open merge request") => {
                "no merge request found".into()
            }
            _ => format!(
                "{bin} failed ({}). Check repository and sign-in on host.",
                output.status
            ),
        });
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

    #[tokio::test]
    async fn connector_rejects_pr_traversal_and_flag_injection() {
        let dir = std::path::Path::new(".");
        for bad in [
            "1/../../user/keys",
            "--method=DELETE",
            "0",
            "abc",
            "12?foo=bar",
        ] {
            assert!(
                super::fetch_pr_review_comments(dir, bad).await.is_err(),
                "expected rejection for pr_number={bad}"
            );
        }
        assert!(super::create_pull_request(
            "github",
            dir,
            &super::CreatePrOptions {
                title: "demo".into(),
                body: "body".into(),
                base_branch: "--repo=evil/repo".into(),
                draft: false,
            }
        )
        .await
        .is_err());

        for bad_id in ["", "0", "-1", "12/replies", "--hostname=evil"] {
            assert!(
                super::validate_numeric_id("run ID", bad_id).is_err(),
                "expected rejection for numeric id={bad_id}"
            );
            assert!(
                super::reply_pr_comment("github", dir, "42", Some(bad_id), "ok")
                    .await
                    .is_err()
            );
        }
        assert!(super::reply_pr_comment("github", dir, "42", None, "   ")
            .await
            .is_err());
        let huge = "x".repeat(super::MAX_REPLY_BODY_BYTES + 1);
        assert!(super::reply_pr_comment("github", dir, "42", None, &huge)
            .await
            .is_err());
        assert!(
            super::fetch_ci_failure_logs("github", dir, Some("--bad"), None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn reject_ambiguous_delivery_and_run_lookup() {
        let p = tempfile::tempdir().unwrap();
        let opts: super::CreatePrOptions =
            serde_json::from_value(serde_json::json!({"title":"good","body":"","base":"stable"}))
                .unwrap();
        assert_eq!(opts.base_branch, "stable");
        for invalid in ["", "linear", "typo"] {
            assert!(super::create_pull_request(invalid, p.path(), &opts)
                .await
                .is_err());
            assert!(super::reply_pr_comment(invalid, p.path(), "42", None, "x")
                .await
                .is_err());
            assert!(super::fetch_pr_status(invalid, p.path(), None)
                .await
                .is_err());
            assert!(
                super::fetch_ci_failure_logs(invalid, p.path(), Some("1"), None)
                    .await
                    .is_err()
            );
        }
        assert!(
            super::fetch_ci_failure_logs("github", p.path(), None, Some("check"))
                .await
                .is_err()
        );
        assert!(super::verify_pr_response("41", Some("42")).is_err());
        assert!(super::verify_pr_response("", None).is_err());
        assert!(super::linear_issues(
            br#"{"errors":[{"message":"secret"}],"data":{"issues":{"nodes":[]}}}"#
        )
        .is_err());
        assert!(super::linear_issues(br#"{"data":{"issues":{"nodes":[]}}}"#)
            .unwrap()
            .is_empty());
        let json = r#"[{"id":15,"pipeline":{"id":7},"status":"failed"},{"id":42,"pipeline":{"id":8},"status":"failed"},{"id":54,"pipeline":{"id":7},"status":"success"}]"#;
        assert_eq!(super::failed_job_in_pipeline(json, "7").unwrap(), "15");
        assert!(super::failed_job_in_pipeline(json, "9").is_err());
        let pr = super::parse_gh_pr_status_json(r#"{"number":7,"url":"https://github.com/o/r/pull/7","statusCheckRollup":[{"detailsUrl":"https://github.com/o/other/actions/runs/17"}]}"#).unwrap();
        assert!(pr.checks[0].run_id.is_none());
    }

    #[test]
    fn sanitize_ci_before_truncation() {
        let raw = format!(
            "-----BEGIN PRIVATE KEY-----\n{}\nkey material",
            "x".repeat(super::MAX_CI_LOG_BYTES)
        );
        assert!(!super::clean_ci_logs(&raw).0.contains("key material"));
        let (out, redacted) = super::clean_ci_logs(
            "steps\nTOKEN=foo\nAuthori\x1b[0mzation: bearer anything\n🔴 failure\n",
        );
        assert!(redacted);
        assert_eq!(out, "steps\n[redacted]\n[redacted]\n🔴 failure\n");
    }

    #[test]
    fn pr_status_parser_run_id_and_utf8_tail_truncation() {
        assert_eq!(
            super::extract_run_id_from_url(
                "https://github.com/org/repo/actions/runs/987654321/job/11"
            ),
            Some("987654321".to_string())
        );
        assert_eq!(
            super::extract_run_id_from_url("https://example.com/build/12"),
            None
        );

        let raw_gh = r#"{
            "number": 42,
            "title": "Add virtualization",
            "url": "https://github.com/org/repo/pull/42",
            "state": "OPEN",
            "isDraft": false,
            "headRefName": "feat/virt",
            "baseRefName": "main",
            "mergeable": "MERGEABLE",
            "reviewDecision": "CHANGES_REQUESTED",
            "statusCheckRollup": [
                {
                    "name": "ci / test",
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "detailsUrl": "https://github.com/org/repo/actions/runs/12345/job/99",
                    "workflowName": "CI"
                },
                {
                    "name": "lint",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS"
                },
                {
                    "context": "deploy-preview",
                    "state": "PENDING"
                }
            ]
        }"#;
        let snap = super::parse_gh_pr_status_json(raw_gh).unwrap();
        assert_eq!(snap.number, "42");
        assert_eq!(snap.checks.len(), 3);
        assert_eq!(snap.checks[0].state, "failing");
        assert_eq!(snap.checks[0].run_id.as_deref(), Some("12345"));
        assert_eq!(snap.checks[1].state, "passing");
        assert_eq!(snap.checks[2].state, "pending");

        let (tail, truncated) = super::truncate_utf8_tail("前缀你好世界abc", 7);
        assert!(truncated);
        assert!(tail.ends_with("abc"));
        assert!(tail.len() <= 7);
        let (full, not_trunc) = super::truncate_utf8_tail("ok", 10);
        assert!(!not_trunc);
        assert_eq!(full, "ok");
    }
}
