//! Token counting, Cached-Input hit-rate estimation, USD cost ledger, and daily budget checks.

use rover_protocol::UsageEntry;
use rover_store::Store;

/// Fast character-based token estimator (~4 chars per token for code/English, ~2 for CJK).
pub fn estimate_tokens(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    let mut units = 0usize;
    for ch in text.chars() {
        units += if ch.is_ascii() { 1 } else { 2 };
    }
    units.div_ceil(4).max(1) as i64
}

/// Estimates USD cost for a turn considering cached input token discounts.
pub fn estimate_cost_usd(
    model: &str,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
) -> f64 {
    let low = model.to_ascii_lowercase();
    let (in_per_m, cached_per_m, out_per_m) = if low.contains("opus") {
        (15.0, 1.5, 75.0)
    } else if low.contains("sonnet") || low.contains("claude") {
        (3.0, 0.3, 15.0)
    } else if low.contains("haiku") {
        (0.8, 0.08, 4.0)
    } else if low.contains("gpt-5") || low.contains("codex") {
        (2.5, 0.25, 10.0)
    } else if low.contains("mini") || low.contains("flash") {
        (0.25, 0.025, 1.0)
    } else if low.contains("gemini") {
        (1.25, 0.125, 5.0)
    } else {
        (2.0, 0.2, 8.0)
    };

    let uncached = (input_tokens - cached_input_tokens).max(0) as f64;
    let cached = cached_input_tokens.max(0) as f64;
    let out = output_tokens.max(0) as f64;
    (uncached * in_per_m + cached * cached_per_m + out * out_per_m) / 1_000_000.0
}

/// Checks whether today's UTC spend exceeds `daily_budget_usd`.
pub fn check_daily_budget_exceeded(store: &Store, daily_budget_usd: Option<f64>) -> bool {
    let Some(limit) = daily_budget_usd else {
        return false;
    };
    if limit <= 0.0 {
        return false;
    }
    let today_start = format!("{}T00:00:00Z", chrono::Utc::now().format("%Y-%m-%d"));
    store
        .usage_summary(&today_start, Some(limit))
        .map(|s| s.budget_exceeded)
        .unwrap_or(false)
}

#[allow(clippy::too_many_arguments)]
pub fn make_usage_entry(
    id: String,
    thread_id: &str,
    repo_id: &str,
    provider: &str,
    model: &str,
    turn: i32,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
) -> UsageEntry {
    UsageEntry {
        id,
        thread_id: thread_id.to_string(),
        repo_id: repo_id.to_string(),
        provider: provider.to_string(),
        model: model.to_string(),
        turn,
        input_tokens,
        cached_input_tokens,
        output_tokens,
        estimated_cost_usd: estimate_cost_usd(
            model,
            input_tokens,
            cached_input_tokens,
            output_tokens,
        ),
        created_at: chrono::Utc::now().to_rfc3339(),
    }
}
