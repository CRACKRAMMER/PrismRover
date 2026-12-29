//! Token counting, Cached-Input hit-rate estimation, USD cost ledger, and daily budget checks.

use crate::profiles::StoredApiProfile;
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

fn is_o_series_model(low: &str) -> bool {
    low == "o3"
        || low == "o4"
        || low.starts_with("o3-")
        || low.starts_with("o4-")
        || low.contains("/o3")
        || low.contains("/o4")
        || low.contains("-o3")
        || low.contains("-o4")
}

/// Returns default `(input_per_mtok, cached_input_per_mtok, output_per_mtok)` USD rates.
pub fn default_model_rates_per_mtok(model: &str) -> (f64, f64, f64) {
    let low = model.to_ascii_lowercase();
    if low.contains("opus") {
        (15.0, 1.5, 75.0)
    } else if low.contains("haiku") {
        (0.8, 0.08, 4.0)
    } else if low.contains("sonnet") || low.contains("claude") {
        (3.0, 0.3, 15.0)
    } else if low.contains("mini") || low.contains("flash") {
        (0.25, 0.025, 1.0)
    } else if low.contains("gpt-5") || low.contains("codex") {
        (2.5, 0.25, 10.0)
    } else if low.contains("gpt-4.1") || low.contains("gpt-4o") {
        (2.5, 0.625, 10.0)
    } else if is_o_series_model(&low) {
        (2.0, 0.5, 8.0)
    } else if low.contains("gemini") {
        (1.25, 0.125, 5.0)
    } else if low.contains("deepseek") {
        (0.27, 0.07, 1.1)
    } else if low.contains("qwen") {
        (0.4, 0.08, 1.2)
    } else if low.contains("kimi") || low.contains("moonshot") {
        (0.6, 0.15, 2.5)
    } else {
        (2.0, 0.2, 8.0)
    }
}

/// Estimates USD cost for a turn considering cached input token discounts.
pub fn estimate_cost_usd(
    model: &str,
    input_tokens: i64,
    cached_input_tokens: i64,
    output_tokens: i64,
) -> f64 {
    estimate_cost_with_profile(
        model,
        input_tokens,
        cached_input_tokens,
        0,
        output_tokens,
        0,
        None,
    )
}

/// Estimates USD cost considering cached input reads, prompt cache creation writes,
/// reasoning output tokens, and optional custom `StoredApiProfile` pricing overrides/multipliers.
pub fn estimate_cost_with_profile(
    model: &str,
    input_tokens: i64,
    cached_input_tokens: i64,
    cache_creation_tokens: i64,
    output_tokens: i64,
    reasoning_tokens: i64,
    profile: Option<&StoredApiProfile>,
) -> f64 {
    let (base_in, base_cached, base_out) = default_model_rates_per_mtok(model);
    let custom_in = profile
        .and_then(|p| p.input_price_per_mtok)
        .filter(|v| v.is_finite() && *v > 0.0);
    let in_per_m = custom_in.unwrap_or(base_in);
    let cached_per_m = profile
        .and_then(|p| p.cached_input_price_per_mtok)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or_else(|| {
            if custom_in.is_some() {
                in_per_m * 0.1
            } else {
                base_cached
            }
        });
    let out_per_m = profile
        .and_then(|p| p.output_price_per_mtok)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(base_out);
    let multiplier = profile
        .and_then(|p| p.price_multiplier)
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(1.0);

    let cached = cached_input_tokens.max(0);
    let cache_create = cache_creation_tokens.max(0);
    let uncached = input_tokens
        .max(0)
        .saturating_sub(cached)
        .saturating_sub(cache_create) as f64;
    let billable_out = output_tokens.max(reasoning_tokens).max(0) as f64;
    let base_cost = (uncached * in_per_m
        + (cached as f64) * cached_per_m
        + (cache_create as f64) * (in_per_m * 1.25)
        + billable_out * out_per_m)
        / 1_000_000.0;
    base_cost * multiplier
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
        .unwrap_or(true)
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
    make_detailed_usage_entry(
        id,
        thread_id,
        repo_id,
        provider,
        model,
        turn,
        input_tokens,
        cached_input_tokens,
        0,
        output_tokens,
        0,
        None,
        None,
        "turn",
        "",
        "",
        "",
        0,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn make_detailed_usage_entry(
    id: String,
    thread_id: &str,
    repo_id: &str,
    provider: &str,
    model: &str,
    turn: i32,
    input_tokens: i64,
    cached_input_tokens: i64,
    cache_creation_tokens: i64,
    output_tokens: i64,
    reasoning_tokens: i64,
    reported_cost_usd: Option<f64>,
    profile: Option<&StoredApiProfile>,
    source: &str,
    worktree_id: &str,
    profile_id: &str,
    instance_id: &str,
    duration_ms: i64,
) -> UsageEntry {
    let valid_reported = reported_cost_usd.filter(|c| c.is_finite() && *c > 0.0);
    let estimated_cost_usd = valid_reported.unwrap_or_else(|| {
        estimate_cost_with_profile(
            model,
            input_tokens,
            cached_input_tokens,
            cache_creation_tokens,
            output_tokens,
            reasoning_tokens,
            profile,
        )
    });
    UsageEntry {
        id,
        thread_id: thread_id.to_string(),
        repo_id: repo_id.to_string(),
        provider: provider.to_string(),
        model: model.to_string(),
        turn,
        input_tokens: input_tokens.max(0),
        cached_input_tokens: cached_input_tokens.max(0),
        cache_creation_tokens: cache_creation_tokens.max(0),
        output_tokens: output_tokens.max(0),
        reasoning_tokens: reasoning_tokens.max(0),
        estimated_cost_usd,
        reported_cost_usd: valid_reported,
        source: if source.trim().is_empty() {
            "turn".to_string()
        } else {
            source.trim().to_string()
        },
        worktree_id: worktree_id.to_string(),
        profile_id: profile_id.to_string(),
        instance_id: instance_id.to_string(),
        duration_ms: duration_ms.max(0),
        thread_title: String::new(),
        repo_name: String::new(),
        created_at: chrono::Utc::now().to_rfc3339(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pricing_table_and_profile_overrides_calculate_expected_costs() {
        let ds = estimate_cost_usd("deepseek-chat", 1_000_000, 500_000, 1_000_000);
        assert!((ds - (0.5 * 0.27 + 0.5 * 0.07 + 1.1)).abs() < 1e-6);

        let qwen = estimate_cost_usd("qwen3-coder", 1_000_000, 0, 1_000_000);
        assert!((qwen - 1.6).abs() < 1e-6);

        let kimi = estimate_cost_usd("kimi-k2", 1_000_000, 0, 1_000_000);
        assert!((kimi - 3.1).abs() < 1e-6);

        let profile = StoredApiProfile {
            id: "prof_1".into(),
            name: "Relay".into(),
            protocol: "openai_compat".into(),
            base_url: "https://relay.example/v1".into(),
            api_key: String::new(),
            key_in_vault: false,
            secret_slot: String::new(),
            model: "custom".into(),
            max_tokens: 4096,
            context_window: 128_000,
            cli_passthrough: false,
            input_price_per_mtok: Some(10.0),
            cached_input_price_per_mtok: Some(1.0),
            output_price_per_mtok: Some(20.0),
            price_multiplier: Some(0.5),
            created_at: String::new(),
            updated_at: String::new(),
        };
        let custom = estimate_cost_with_profile(
            "custom",
            1_000_000,
            200_000,
            100_000,
            500_000,
            100_000,
            Some(&profile),
        );
        // uncached=700k @ 10 = 7.0, cached=200k @ 1 = 0.2, cache_create=100k @ 12.5 = 1.25, out=500k @ 20 = 10.0 => 18.45 * 0.5 = 9.225
        assert!((custom - 9.225).abs() < 1e-6);

        let detailed = make_detailed_usage_entry(
            "u_1".into(),
            "th_1",
            "repo_1",
            "claude_code",
            "claude-sonnet-4-6",
            1,
            10_000,
            6_000,
            2_000,
            500,
            0,
            Some(0.042),
            None,
            "swarm",
            "wt_1",
            "",
            "inst_1",
            1250,
        );
        assert_eq!(detailed.estimated_cost_usd, 0.042);
        assert_eq!(detailed.reported_cost_usd, Some(0.042));
        assert_eq!(detailed.source, "swarm");
        assert_eq!(detailed.duration_ms, 1250);
    }
}
