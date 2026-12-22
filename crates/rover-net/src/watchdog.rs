//! Fine-Grained Resource Attribution, Host Pressure Alerts & Runtime Hang Watchdog
//! (inspired by T3 Code's `ResourceAttribution.ts` and Orca's `hang-watchdog`).
//!
//! - Tracks per-`(component, operation)` call count, duration p95/max, errors, and
//!   logical I/O bytes across RPC, Git, PTY, Agent, MCP Pool, and Vault FTS.
//! - Maintains a 128-entry circular breadcrumb ring for post-mortem stall diagnostics.
//! - Runs a zero-CGO OS watchdog thread pinging the Tokio runtime every 1s to detect
//!   event-loop stalls > 500ms.
//! - Evaluates dismissible host pressure alerts (memory > 88%, disk free < 2 GiB,
//!   event-loop stalls).

use crate::telemetry::HostMetrics;
use chrono::{DateTime, Utc};
use rover_store::PressureDismissalRecord;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_LATENCY_SAMPLES: usize = 64;
const MAX_BREADCRUMBS: usize = 128;
const STALL_THRESHOLD_MS: u64 = 500;
const MEMORY_PRESSURE_PCT: f64 = 88.0;
const DISK_LOW_BYTES: u64 = 2 * 1024 * 1024 * 1024; // 2 GiB

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationAttribution {
    pub component: String,
    pub operation: String,
    pub calls: u64,
    pub errors: u64,
    pub total_ms: u64,
    pub max_ms: u64,
    pub p95_ms: u64,
    pub logical_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BreadcrumbEntry {
    pub seq: u64,
    pub timestamp: String,
    pub component: String,
    pub message: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPressureAlert {
    pub alert_key: String,
    pub severity: String, // "warn" | "critical"
    pub title: String,
    pub detail: String,
    pub value: f64,
    pub threshold: f64,
    pub dismissed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchdogStatus {
    pub running: bool,
    pub stall_count: u64,
    pub max_lag_ms: u64,
    pub last_lag_ms: u64,
    pub threshold_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsSnapshot {
    pub watchdog: WatchdogStatus,
    pub disk_free_bytes: u64,
    pub memory_used_pct: f64,
    pub pressure_alerts: Vec<HostPressureAlert>,
    pub attributions: Vec<OperationAttribution>,
}

struct OpBucket {
    calls: u64,
    errors: u64,
    total_ms: u64,
    max_ms: u64,
    logical_bytes: u64,
    samples: VecDeque<u64>,
}

impl OpBucket {
    fn new() -> Self {
        Self {
            calls: 0,
            errors: 0,
            total_ms: 0,
            max_ms: 0,
            logical_bytes: 0,
            samples: VecDeque::with_capacity(MAX_LATENCY_SAMPLES),
        }
    }

    fn record(&mut self, duration_ms: u64, logical_bytes: u64, is_err: bool) {
        self.calls = self.calls.saturating_add(1);
        if is_err {
            self.errors = self.errors.saturating_add(1);
        }
        self.total_ms = self.total_ms.saturating_add(duration_ms);
        self.max_ms = self.max_ms.max(duration_ms);
        self.logical_bytes = self.logical_bytes.saturating_add(logical_bytes);
        if self.samples.len() >= MAX_LATENCY_SAMPLES {
            self.samples.pop_front();
        }
        self.samples.push_back(duration_ms);
    }

    fn p95_ms(&self) -> u64 {
        if self.samples.is_empty() {
            return 0;
        }
        let mut sorted: Vec<u64> = self.samples.iter().copied().collect();
        sorted.sort_unstable();
        let idx = ((sorted.len() as f64) * 0.95).ceil() as usize;
        sorted[idx.saturating_sub(1).min(sorted.len() - 1)]
    }
}

/// Host-wide resource attribution, breadcrumb ring, and async runtime hang watchdog.
pub struct HostDiagnostics {
    buckets: Mutex<HashMap<(String, String), OpBucket>>,
    breadcrumbs: Mutex<VecDeque<BreadcrumbEntry>>,
    next_crumb_seq: AtomicU64,
    watchdog_running: AtomicBool,
    stall_count: AtomicU64,
    max_lag_ms: AtomicU64,
    last_lag_ms: AtomicU64,
}

impl Default for HostDiagnostics {
    fn default() -> Self {
        Self {
            buckets: Mutex::new(HashMap::new()),
            breadcrumbs: Mutex::new(VecDeque::with_capacity(MAX_BREADCRUMBS)),
            next_crumb_seq: AtomicU64::new(1),
            watchdog_running: AtomicBool::new(false),
            stall_count: AtomicU64::new(0),
            max_lag_ms: AtomicU64::new(0),
            last_lag_ms: AtomicU64::new(0),
        }
    }
}

impl HostDiagnostics {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn record_op(
        &self,
        component: &str,
        operation: &str,
        duration_ms: u64,
        logical_bytes: u64,
        is_err: bool,
    ) {
        let mut guard = self.buckets.lock().expect("attribution lock poisoned");
        let bucket = guard
            .entry((component.to_string(), operation.to_string()))
            .or_insert_with(OpBucket::new);
        bucket.record(duration_ms, logical_bytes, is_err);
    }

    pub fn push_breadcrumb(&self, component: &str, message: &str, detail: &str) {
        let seq = self.next_crumb_seq.fetch_add(1, Ordering::Relaxed);
        let entry = BreadcrumbEntry {
            seq,
            timestamp: Utc::now().to_rfc3339(),
            component: component.to_string(),
            message: message.to_string(),
            detail: detail.chars().take(240).collect(),
        };
        let mut guard = self.breadcrumbs.lock().expect("breadcrumbs lock poisoned");
        if guard.len() >= MAX_BREADCRUMBS {
            guard.pop_front();
        }
        guard.push_back(entry);
    }

    pub fn breadcrumbs(&self, limit: usize) -> Vec<BreadcrumbEntry> {
        let cap = limit.clamp(1, MAX_BREADCRUMBS);
        let guard = self.breadcrumbs.lock().expect("breadcrumbs lock poisoned");
        guard.iter().rev().take(cap).cloned().collect()
    }

    pub fn attributions(&self) -> Vec<OperationAttribution> {
        let guard = self.buckets.lock().expect("attribution lock poisoned");
        let mut out: Vec<OperationAttribution> = guard
            .iter()
            .map(|((comp, op), b)| OperationAttribution {
                component: comp.clone(),
                operation: op.clone(),
                calls: b.calls,
                errors: b.errors,
                total_ms: b.total_ms,
                max_ms: b.max_ms,
                p95_ms: b.p95_ms(),
                logical_bytes: b.logical_bytes,
            })
            .collect();
        out.sort_by(|a, b| {
            b.total_ms
                .cmp(&a.total_ms)
                .then_with(|| b.calls.cmp(&a.calls))
        });
        out
    }

    pub fn record_runtime_lag(&self, lag_ms: u64) {
        self.last_lag_ms.store(lag_ms, Ordering::Relaxed);
        let mut prev = self.max_lag_ms.load(Ordering::Relaxed);
        while lag_ms > prev {
            match self.max_lag_ms.compare_exchange_weak(
                prev,
                lag_ms,
                Ordering::Relaxed,
                Ordering::Relaxed,
            ) {
                Ok(_) => break,
                Err(cur) => prev = cur,
            }
        }
        if lag_ms >= STALL_THRESHOLD_MS {
            let count = self.stall_count.fetch_add(1, Ordering::Relaxed) + 1;
            self.push_breadcrumb(
                "watchdog",
                "runtime_stall_detected",
                &format!("Tokio event loop lag {lag_ms}ms (stall #{count})"),
            );
        }
    }

    pub fn watchdog_status(&self) -> WatchdogStatus {
        WatchdogStatus {
            running: self.watchdog_running.load(Ordering::Relaxed),
            stall_count: self.stall_count.load(Ordering::Relaxed),
            max_lag_ms: self.max_lag_ms.load(Ordering::Relaxed),
            last_lag_ms: self.last_lag_ms.load(Ordering::Relaxed),
            threshold_ms: STALL_THRESHOLD_MS,
        }
    }

    /// Starts an independent OS watchdog thread that pings the Tokio runtime once
    /// per second to detect event-loop stalls.
    pub fn start_hang_watchdog(self: &Arc<Self>, rt_handle: tokio::runtime::Handle) {
        if self.watchdog_running.swap(true, Ordering::SeqCst) {
            return;
        }
        let diag = Arc::clone(self);
        let _ = std::thread::Builder::new()
            .name("proverd-watchdog".into())
            .spawn(move || {
                diag.push_breadcrumb("watchdog", "started", "OS runtime hang watchdog online");
                loop {
                    std::thread::sleep(Duration::from_secs(1));
                    let started = Instant::now();
                    let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
                    rt_handle.spawn(async move {
                        let _ = tx.send(());
                    });
                    match rx.recv_timeout(Duration::from_secs(5)) {
                        Ok(()) => {
                            let lag_ms = started.elapsed().as_millis() as u64;
                            diag.record_runtime_lag(lag_ms);
                        }
                        Err(_) => {
                            diag.record_runtime_lag(5_000);
                        }
                    }
                }
            });
    }

    pub fn snapshot(
        &self,
        metrics: HostMetrics,
        data_dir: &Path,
        dismissals: &[PressureDismissalRecord],
    ) -> DiagnosticsSnapshot {
        let disk_free = available_disk_bytes(data_dir).unwrap_or(0);
        let mem_pct = if metrics.memory_total_bytes > 0 {
            (metrics.memory_used_bytes as f64 / metrics.memory_total_bytes as f64) * 100.0
        } else {
            0.0
        };
        let wd = self.watchdog_status();
        let pressure_alerts =
            evaluate_host_pressure(mem_pct, disk_free, wd.stall_count, wd.max_lag_ms, dismissals);
        DiagnosticsSnapshot {
            watchdog: wd,
            disk_free_bytes: disk_free,
            memory_used_pct: (mem_pct * 10.0).round() / 10.0,
            pressure_alerts,
            attributions: self.attributions(),
        }
    }
}

pub fn evaluate_host_pressure(
    memory_used_pct: f64,
    disk_free_bytes: u64,
    stall_count: u64,
    max_lag_ms: u64,
    dismissals: &[PressureDismissalRecord],
) -> Vec<HostPressureAlert> {
    let now = Utc::now();
    let is_dismissed = |key: &str| -> bool {
        dismissals.iter().any(|d| {
            if d.alert_key != key {
                return false;
            }
            if d.expires_at.trim().is_empty() {
                return true;
            }
            DateTime::parse_from_rfc3339(&d.expires_at)
                .map(|exp| exp.with_timezone(&Utc) > now)
                .unwrap_or(false)
        })
    };

    let mut alerts = Vec::new();
    if memory_used_pct >= MEMORY_PRESSURE_PCT {
        alerts.push(HostPressureAlert {
            alert_key: "host_memory_high".into(),
            severity: if memory_used_pct >= 95.0 {
                "critical".into()
            } else {
                "warn".into()
            },
            title: "宿主机内存使用率偏高".into(),
            detail: format!("当前物理内存占用 {:.1}%（阈值 {:.0}%），建议清理闲置 Worktree 或 MCP 进程", memory_used_pct, MEMORY_PRESSURE_PCT),
            value: memory_used_pct,
            threshold: MEMORY_PRESSURE_PCT,
            dismissed: is_dismissed("host_memory_high"),
        });
    }
    if disk_free_bytes > 0 && disk_free_bytes < DISK_LOW_BYTES {
        let free_gib = disk_free_bytes as f64 / (1024.0 * 1024.0 * 1024.0);
        alerts.push(HostPressureAlert {
            alert_key: "host_disk_low".into(),
            severity: if free_gib < 0.5 {
                "critical".into()
            } else {
                "warn".into()
            },
            title: "宿主机数据盘剩余空间不足".into(),
            detail: format!("当前数据盘仅剩 {:.2} GiB（建议 ≥ 2 GiB），可使用 Worktree 空间清理回收构建缓存", free_gib),
            value: free_gib,
            threshold: 2.0,
            dismissed: is_dismissed("host_disk_low"),
        });
    }
    if stall_count > 0 && max_lag_ms >= STALL_THRESHOLD_MS {
        alerts.push(HostPressureAlert {
            alert_key: "runtime_loop_stall".into(),
            severity: "warn".into(),
            title: "检测到守护进程事件循环阻塞".into(),
            detail: format!("看门狗累计捕获 {stall_count} 次卡顿（峰值延迟 {max_lag_ms}ms），可在诊断面板查看环形 Breadcrumbs"),
            value: max_lag_ms as f64,
            threshold: STALL_THRESHOLD_MS as f64,
            dismissed: is_dismissed("runtime_loop_stall"),
        });
    }
    alerts
}

/// Zero-dependency cross-platform available disk space check for `dir`.
pub fn available_disk_bytes(dir: &Path) -> Option<u64> {
    let probe = if dir.exists() {
        dir
    } else {
        dir.parent().unwrap_or_else(|| Path::new("."))
    };
    #[cfg(unix)]
    {
        let out = std::process::Command::new("df")
            .args(["-Pk", &probe.to_string_lossy()])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let line = text.lines().nth(1)?;
        let cols: Vec<&str> = line.split_whitespace().collect();
        // POSIX `df -Pk`: Filesystem 1024-blocks Used Available Capacity Mounted-on
        let avail_kb: u64 = cols.get(3)?.parse().ok()?;
        Some(avail_kb.saturating_mul(1024))
    }
    #[cfg(not(unix))]
    {
        let _ = probe;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_attributions_breadcrumb_wraparound_stalls_and_dismissals() {
        let diag = HostDiagnostics::new();
        for ms in [10, 20, 30, 40, 250] {
            diag.record_op("rpc", "git.diff", ms, 4096, false);
        }
        diag.record_op("rpc", "git.diff", 15, 0, true);
        let attrs = diag.attributions();
        assert_eq!(attrs.len(), 1);
        assert_eq!(attrs[0].calls, 6);
        assert_eq!(attrs[0].errors, 1);
        assert_eq!(attrs[0].max_ms, 250);
        assert_eq!(attrs[0].logical_bytes, 4096 * 5);

        for i in 0..140 {
            diag.push_breadcrumb("test", &format!("ev_{i}"), "ok");
        }
        let crumbs = diag.breadcrumbs(200);
        assert_eq!(crumbs.len(), MAX_BREADCRUMBS);
        assert_eq!(crumbs[0].message, "ev_139");

        // Record a 650ms stall -> triggers stall_count & breadcrumb.
        diag.record_runtime_lag(650);
        assert_eq!(diag.watchdog_status().stall_count, 1);
        assert_eq!(diag.breadcrumbs(1)[0].component, "watchdog");

        let dismissals = vec![PressureDismissalRecord {
            alert_key: "host_memory_high".into(),
            dismissed_at: Utc::now().to_rfc3339(),
            expires_at: (Utc::now() + chrono::Duration::hours(24)).to_rfc3339(),
        }];
        let alerts = evaluate_host_pressure(92.5, 512 * 1024 * 1024, 1, 650, &dismissals);
        assert_eq!(alerts.len(), 3);
        assert!(alerts.iter().find(|a| a.alert_key == "host_memory_high").unwrap().dismissed);
        assert!(!alerts.iter().find(|a| a.alert_key == "host_disk_low").unwrap().dismissed);
    }
}
