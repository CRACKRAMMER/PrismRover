//! Passive, short-lived provider telemetry. No token discovery, account polling
//! or inference from costs, context size, or the local cooldown policy.
use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LimitWindow {
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minutes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotaSnapshot {
    pub target_key: String,
    pub provider: String,
    pub model: String,
    pub observed_at: String,
    pub expires_at: String,
    pub windows: Vec<LimitWindow>,
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

// Accept a strict sequence such as "1m2.5s", never parse a prefix of
// malformed data. Unlike a cooldown, this reset must not round up to 5 s.
fn parse_reset(value: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let mut tail = value.trim();
    if let Ok(absolute) = DateTime::parse_from_rfc3339(tail) {
        return Some(absolute.with_timezone(&Utc));
    }
    if tail.is_empty() || tail.len() > 64 {
        return None;
    }
    let mut ms = 0.0;
    while !tail.is_empty() {
        let n = tail
            .find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(tail.len());
        let amount = tail[..n].parse::<f64>().ok()?;
        let unit = &tail[n..];
        let (scale, rest) = if let Some(r) = unit.strip_prefix("ms") {
            (1., r)
        } else if let Some(r) = unit.strip_prefix('s') {
            (1000., r)
        } else if let Some(r) = unit.strip_prefix('m') {
            (60_000., r)
        } else if let Some(r) = unit.strip_prefix('h') {
            (3_600_000., r)
        } else if let Some(r) = unit.strip_prefix('d') {
            (86_400_000., r)
        } else if unit.is_empty() && n == value.trim().len() {
            (1000., "")
        } else {
            return None;
        };
        ms += amount * scale;
        if !ms.is_finite() || ms > 32. * 86_400_000. {
            return None;
        }
        tail = rest;
    }
    now.checked_add_signed(chrono::Duration::milliseconds(ms.ceil() as i64))
}

pub(super) fn api_windows(headers: &[(String, String)], now: DateTime<Utc>) -> Vec<LimitWindow> {
    let headers: HashMap<_, _> = headers
        .iter()
        .map(|(k, v)| (k.to_ascii_lowercase(), v.trim()))
        .collect();
    ["requests", "tokens", "input-tokens", "output-tokens"]
        .into_iter()
        .filter_map(|kind| {
            let claude = headers.contains_key(&format!("anthropic-ratelimit-{kind}-remaining"));
            let header = |part: &str| {
                let key = if claude {
                    format!("anthropic-ratelimit-{kind}-{part}")
                } else {
                    format!("x-ratelimit-{part}-{kind}")
                };
                headers.get(&key).copied()
            };
            let remaining = header("remaining")?.parse::<u64>().ok()?;
            let limit = match header("limit") {
                Some(v) => Some(v.parse::<u64>().ok()?),
                None => None,
            };
            if remaining > 9_007_199_254_740_991
                || limit.is_some_and(|n| n == 0 || n < remaining || n > 9_007_199_254_740_991)
            {
                return None;
            }
            let reset = match header("reset") {
                Some(v) => Some(parse_reset(v, now)?),
                None => None,
            };
            if reset.is_some_and(|t| t <= now) {
                return None;
            }
            Some(LimitWindow {
                kind: kind.into(),
                minutes: None,
                remaining: Some(remaining),
                limit,
                remaining_percent: limit.map(|cap| 100. * remaining as f64 / cap as f64),
                resets_at: reset.map(stamp),
            })
        })
        .collect()
}

fn cli_window(kind: &str, used: f64, reset: &Value, minutes: Option<u32>) -> Option<LimitWindow> {
    if !(0.0..=100.0).contains(&used) {
        return None;
    }
    let resets_at = if reset.is_null() {
        None
    } else {
        Some(stamp(DateTime::from_timestamp(reset.as_i64()?, 0)?))
    };
    Some(LimitWindow {
        kind: kind.into(),
        minutes,
        remaining: None,
        limit: None,
        remaining_percent: Some(100.0 - used),
        resets_at,
    })
}

pub(crate) fn codex_limits(payload: &Value) -> Vec<LimitWindow> {
    let limits = &payload["rateLimits"];
    if limits["limitId"]
        .as_str()
        .is_some_and(|id| !id.is_empty() && id != "codex")
    {
        return Vec::new();
    }
    ["primary", "secondary"]
        .into_iter()
        .filter_map(|kind| {
            let data = &limits[kind];
            let minutes = data["windowDurationMins"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .filter(|m| *m > 0);
            cli_window(
                kind,
                data["usedPercent"].as_f64()?,
                &data["resetsAt"],
                minutes,
            )
        })
        .collect()
}

pub(crate) fn claude_limit(frame: &Value) -> Option<LimitWindow> {
    let data = &frame["rate_limit_info"];
    let kind = data["rateLimitType"].as_str()?;
    let minutes = match kind {
        "five_hour" => 300,
        "seven_day" => 10_080,
        _ => return None,
    };
    let used = match data["status"].as_str()? {
        "rejected" => 100.0,
        "allowed" | "allowed_warning" => data["utilization"].as_f64()? * 100.0,
        _ => return None,
    };
    cli_window(kind, used, &data["resetsAt"], Some(minutes))
}

#[derive(Default)]
pub(super) struct QuotaCache(Mutex<HashMap<(String, String, String), QuotaSnapshot>>);

impl QuotaCache {
    pub fn put(
        &self,
        key: &str,
        provider: &str,
        model: &str,
        windows: Vec<LimitWindow>,
        now: DateTime<Utc>,
    ) {
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let signature = (key.to_owned(), provider.to_owned(), model.to_owned());
        let observed_at = stamp(now);
        if windows.is_empty() {
            cache.remove(&signature);
            return;
        }
        let expires_at = stamp(now + chrono::Duration::minutes(15));
        cache.retain(|_, item| item.expires_at > observed_at);
        if cache.len() >= 128 && !cache.contains_key(&signature) {
            if let Some(old) = cache
                .iter()
                .min_by_key(|(_, v)| &v.observed_at)
                .map(|(k, _)| k.clone())
            {
                cache.remove(&old);
            }
        }
        cache.insert(
            signature,
            QuotaSnapshot {
                target_key: key.to_owned(),
                provider: provider.into(),
                model: model.into(),
                observed_at,
                expires_at,
                windows,
            },
        );
    }

    pub fn clear(&self, key: &str) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(id, _, _), _| id != key);
    }

    pub fn list(&self, now: DateTime<Utc>) -> Vec<QuotaSnapshot> {
        let now = stamp(now);
        let mut cache = self.0.lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|_, item| {
            item.windows
                .retain(|w| w.resets_at.as_ref().is_none_or(|reset| reset > &now));
            item.expires_at > now && !item.windows.is_empty()
        });
        let mut result: Vec<_> = cache.values().cloned().collect();
        result.sort_by(|a, b| {
            (&a.target_key, &a.provider, &a.model).cmp(&(&b.target_key, &b.provider, &b.model))
        });
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn never_fabricates_percentages_or_uses_invalid_limits() {
        let now = Utc::now();
        let headers = [
            ("x-ratelimit-remaining-requests", "5"),
            ("x-ratelimit-limit-requests", "20"),
            ("x-ratelimit-reset-requests", "1m2.5s"),
            ("anthropic-ratelimit-tokens-remaining", "800"),
            ("x-ratelimit-remaining-input-tokens", "9"),
            ("x-ratelimit-limit-input-tokens", "3"),
            ("x-ratelimit-remaining-output-tokens", "0"),
            ("x-ratelimit-reset-output-tokens", "1minjunk"),
        ]
        .map(|(a, b)| (a.to_owned(), b.to_owned()));
        let windows = api_windows(&headers, now);
        assert_eq!(windows.len(), 2);
        assert_eq!(windows[0].remaining_percent, Some(25.0));
        assert_eq!(
            windows[0].resets_at,
            Some(stamp(now + chrono::Duration::milliseconds(62500)))
        );
        assert_eq!(windows[1].remaining, Some(800));
        assert!(windows[1].remaining_percent.is_none());
    }

    #[test]
    fn only_actual_subscription_windows_and_unexpired_observations() {
        let now = Utc::now();
        let codex = codex_limits(&json!({"rateLimits":{
            "primary":{"usedPercent":70,"windowDurationMins":300,"resetsAt":now.timestamp() + 40},
            "secondary":{"usedPercent":99,"resetsAt":now.timestamp() + 2000}}}));
        assert_eq!(codex.len(), 2);
        assert_eq!(codex[0].remaining_percent, Some(30.0));
        assert!(codex_limits(&json!({"rateLimits":{"primary":{"usedPercent":130}}})).is_empty());
        assert!(claude_limit(
            &json!({"rate_limit_info":{"rateLimitType":"five_hour","status":"allowed"}})
        )
        .is_none());
        let claude = claude_limit(&json!({"rate_limit_info":{"rateLimitType":"five_hour","status":"allowed","utilization":0.25}})).unwrap();
        assert_eq!(claude.remaining_percent, Some(75.0));
        let cache = QuotaCache::default();
        cache.put("cli:a", "codex", "", codex, now);
        cache.put("cli:b", "claude_code", "", vec![claude], now);
        assert_eq!(cache.list(now).len(), 2);
        cache.clear("cli:b");
        let items = cache.list(now + chrono::Duration::seconds(60));
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].windows.len(), 1);
        assert_eq!(items[0].windows[0].remaining_percent, Some(1.0));
        assert!(cache.list(now + chrono::Duration::minutes(15)).is_empty());
    }
}
