//! Lightweight zero-dependency cross-platform host telemetry sampler.
//!
//! Uses on-demand sampling with a 3-second TTL cache instead of an unconditional
//! background subprocess loop, keeping idle CPU and subprocess overhead at zero
//! while serving fresh OS metrics to `node.telemetry` and `diagnostics.telemetry`.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const TELEMETRY_CACHE_TTL: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HostMetrics {
    pub cpu_percent: f64,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
}

struct CachedTelemetry {
    metrics: HostMetrics,
    sampled_at: Option<Instant>,
    #[cfg(target_os = "linux")]
    prev_cpu: Option<LinuxCpuTimes>,
    #[cfg(target_os = "windows")]
    prev_cpu: Option<WindowsCpuTimes>,
}

pub struct TelemetrySampler {
    ttl: Duration,
    state: Mutex<CachedTelemetry>,
}

impl TelemetrySampler {
    /// Creates an on-demand sampler and primes lightweight OS baseline state
    /// without spawning background subprocess loops.
    pub fn start() -> Arc<Self> {
        Self::with_ttl(TELEMETRY_CACHE_TTL)
    }

    fn with_ttl(ttl: Duration) -> Arc<Self> {
        #[cfg(target_os = "linux")]
        let prev_cpu = read_linux_cpu_times();
        #[cfg(target_os = "windows")]
        let prev_cpu = read_windows_cpu_times();

        Arc::new(Self {
            ttl,
            state: Mutex::new(CachedTelemetry {
                metrics: HostMetrics::default(),
                sampled_at: None,
                #[cfg(target_os = "linux")]
                prev_cpu,
                #[cfg(target_os = "windows")]
                prev_cpu,
            }),
        })
    }

    /// Returns cached host metrics if sampled within the 3-second TTL window,
    /// otherwise refreshes on demand.
    pub fn snapshot(&self) -> HostMetrics {
        self.snapshot_at(Instant::now())
    }

    fn snapshot_at(&self, now: Instant) -> HostMetrics {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(sampled_at) = guard.sampled_at {
            if now.saturating_duration_since(sampled_at) < self.ttl {
                return guard.metrics;
            }
        }
        #[cfg(target_os = "linux")]
        let next = sample_once(&mut guard.prev_cpu);
        #[cfg(target_os = "windows")]
        let next = sample_once(&mut guard.prev_cpu);
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        let next = sample_once();

        guard.metrics = next;
        guard.sampled_at = Some(now);
        next
    }
}

#[cfg(any(target_os = "linux", test))]
#[derive(Debug, Clone, Copy, Default)]
struct LinuxCpuTimes {
    total: u64,
    idle: u64,
}

#[cfg(target_os = "linux")]
fn read_linux_cpu_times() -> Option<LinuxCpuTimes> {
    let raw = std::fs::read_to_string("/proc/stat").ok()?;
    parse_proc_stat_cpu(&raw)
}

#[cfg(any(target_os = "linux", test))]
fn parse_proc_stat_cpu(raw: &str) -> Option<LinuxCpuTimes> {
    let line = raw.lines().find(|l| l.starts_with("cpu "))?;
    let vals: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|v| v.parse::<u64>().ok())
        .collect();
    if vals.len() < 4 {
        return None;
    }
    let idle = vals[3].saturating_add(vals.get(4).copied().unwrap_or(0));
    let total: u64 = vals.iter().copied().sum();
    Some(LinuxCpuTimes { total, idle })
}

#[cfg(any(target_os = "linux", test))]
fn parse_proc_meminfo(raw: &str) -> (u64, u64) {
    let mut total_kb = 0u64;
    let mut avail_kb = 0u64;
    let mut free_kb = 0u64;
    let mut buffers_kb = 0u64;
    let mut cached_kb = 0u64;
    for line in raw.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let val = rest
            .split_whitespace()
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        match key.trim() {
            "MemTotal" => total_kb = val,
            "MemAvailable" => avail_kb = val,
            "MemFree" => free_kb = val,
            "Buffers" => buffers_kb = val,
            "Cached" => cached_kb = val,
            _ => {}
        }
    }
    if avail_kb == 0 {
        avail_kb = free_kb
            .saturating_add(buffers_kb)
            .saturating_add(cached_kb);
    }
    let total = total_kb.saturating_mul(1024);
    let avail = avail_kb.saturating_mul(1024);
    let used = total.saturating_sub(avail);
    (used, total)
}

#[cfg(target_os = "linux")]
fn sample_once(prev_cpu: &mut Option<LinuxCpuTimes>) -> HostMetrics {
    let (mem_used, mem_total) = std::fs::read_to_string("/proc/meminfo")
        .map(|raw| parse_proc_meminfo(&raw))
        .unwrap_or((0, 0));
    let cur = read_linux_cpu_times();
    let cpu_percent = match (*prev_cpu, cur) {
        (Some(p), Some(c)) => {
            let total_d = c.total.saturating_sub(p.total);
            let idle_d = c.idle.saturating_sub(p.idle);
            if total_d > 0 {
                let busy = total_d.saturating_sub(idle_d) as f64;
                ((busy / (total_d as f64)) * 100.0).clamp(0.0, 100.0)
            } else {
                0.0
            }
        }
        _ => 0.0,
    };
    *prev_cpu = cur;
    HostMetrics {
        cpu_percent: (cpu_percent * 10.0).round() / 10.0,
        memory_used_bytes: mem_used,
        memory_total_bytes: mem_total,
    }
}

#[cfg(target_os = "macos")]
fn macos_static_hw_info() -> (u64, f64) {
    use std::process::Command;
    use std::sync::OnceLock;

    static HW_INFO: OnceLock<(u64, f64)> = OnceLock::new();
    *HW_INFO.get_or_init(|| {
        let total = Command::new("sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()
            .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u64>().ok())
            .unwrap_or(0);
        let ncpu = std::thread::available_parallelism()
            .map(|n| n.get() as f64)
            .ok()
            .or_else(|| {
                Command::new("sysctl")
                    .args(["-n", "hw.ncpu"])
                    .output()
                    .ok()
                    .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok())
            })
            .unwrap_or(1.0)
            .max(1.0);
        (total, ncpu)
    })
}

#[cfg(target_os = "macos")]
fn sample_once() -> HostMetrics {
    use std::process::Command;
    let (total, ncpu) = macos_static_hw_info();
    let used = Command::new("vm_stat")
        .output()
        .ok()
        .map(|o| parse_macos_vm_stat(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(0);
    let cpu_sum: f64 = Command::new("ps")
        .args(["-A", "-o", "%cpu"])
        .output()
        .ok()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .skip(1)
                .filter_map(|l| l.trim().parse::<f64>().ok())
                .sum()
        })
        .unwrap_or(0.0);
    let cpu_percent = ((cpu_sum / ncpu).clamp(0.0, 100.0) * 10.0).round() / 10.0;
    HostMetrics {
        cpu_percent,
        memory_used_bytes: used.min(total),
        memory_total_bytes: total,
    }
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_vm_stat(raw: &str) -> u64 {
    let mut page_size = 4096u64;
    let mut active = 0u64;
    let mut wired = 0u64;
    let mut compressed = 0u64;
    for line in raw.lines() {
        if line.contains("page size of") {
            if let Some(n) = line
                .split("page size of")
                .nth(1)
                .and_then(|s| s.split_whitespace().next())
                .and_then(|s| s.parse::<u64>().ok())
            {
                page_size = n;
            }
            continue;
        }
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let pages = v
            .trim()
            .trim_end_matches('.')
            .parse::<u64>()
            .unwrap_or(0);
        match k.trim() {
            "Pages active" => active = pages,
            "Pages wired down" => wired = pages,
            "Pages occupied by compressor" => compressed = pages,
            _ => {}
        }
    }
    active
        .saturating_add(wired)
        .saturating_add(compressed)
        .saturating_mul(page_size)
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, Default)]
struct WindowsCpuTimes {
    total: u64,
    idle: u64,
}

#[cfg(any(target_os = "windows", test))]
fn compute_windows_cpu_percent(prev: Option<WindowsCpuTimes>, cur: Option<WindowsCpuTimes>) -> f64 {
    match (prev, cur) {
        (Some(p), Some(c)) => {
            let total_d = c.total.saturating_sub(p.total);
            let idle_d = c.idle.saturating_sub(p.idle);
            if total_d > 0 {
                let busy = total_d.saturating_sub(idle_d) as f64;
                let pct = ((busy / (total_d as f64)) * 100.0).clamp(0.0, 100.0);
                (pct * 10.0).round() / 10.0
            } else {
                0.0
            }
        }
        _ => 0.0,
    }
}

#[cfg(target_os = "windows")]
#[repr(C)]
struct MemoryStatusEx {
    dw_length: u32,
    dw_memory_load: u32,
    ull_total_phys: u64,
    ull_avail_phys: u64,
    ull_total_page_file: u64,
    ull_avail_page_file: u64,
    ull_total_virtual: u64,
    ull_avail_virtual: u64,
    ull_avail_extended_virtual: u64,
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[cfg(target_os = "windows")]
#[link(name = "kernel32")]
extern "system" {
    fn GlobalMemoryStatusEx(lp_buffer: *mut MemoryStatusEx) -> i32;
    fn GetSystemTimes(
        lp_idle_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> i32;
}

#[cfg(target_os = "windows")]
fn filetime_to_u64(ft: FileTime) -> u64 {
    ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64)
}

#[cfg(target_os = "windows")]
fn read_windows_cpu_times() -> Option<WindowsCpuTimes> {
    let mut idle = FileTime::default();
    let mut kernel = FileTime::default();
    let mut user = FileTime::default();
    // SAFETY: `GetSystemTimes` writes to the three valid, properly aligned `FileTime` pointers.
    let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
    if ok == 0 {
        return None;
    }
    // Per Win32 GetSystemTimes docs, `kernel` already includes `idle`.
    let idle_u64 = filetime_to_u64(idle);
    let total_u64 = filetime_to_u64(kernel).saturating_add(filetime_to_u64(user));
    Some(WindowsCpuTimes {
        total: total_u64,
        idle: idle_u64,
    })
}

#[cfg(target_os = "windows")]
fn read_windows_memory() -> (u64, u64) {
    let mut status = MemoryStatusEx {
        dw_length: std::mem::size_of::<MemoryStatusEx>() as u32,
        dw_memory_load: 0,
        ull_total_phys: 0,
        ull_avail_phys: 0,
        ull_total_page_file: 0,
        ull_avail_page_file: 0,
        ull_total_virtual: 0,
        ull_avail_virtual: 0,
        ull_avail_extended_virtual: 0,
    };
    // SAFETY: `dw_length` is initialized to `size_of::<MemoryStatusEx>()` as required by Win32.
    let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
    if ok == 0 {
        return (0, 0);
    }
    let total = status.ull_total_phys;
    let used = total.saturating_sub(status.ull_avail_phys);
    (used, total)
}

#[cfg(target_os = "windows")]
fn sample_once(prev_cpu: &mut Option<WindowsCpuTimes>) -> HostMetrics {
    let (mem_used, mem_total) = read_windows_memory();
    let cur = read_windows_cpu_times();
    let cpu_percent = compute_windows_cpu_percent(*prev_cpu, cur);
    *prev_cpu = cur;
    HostMetrics {
        cpu_percent,
        memory_used_bytes: mem_used,
        memory_total_bytes: mem_total,
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
fn sample_once() -> HostMetrics {
    HostMetrics::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_linux_proc_stat_and_meminfo() {
        let stat = "cpu  1000 100 300 8000 200 0 0 0 0 0\ncpu0 500 50 150 4000 100 0 0 0 0 0\n";
        let t = parse_proc_stat_cpu(stat).unwrap();
        assert_eq!(t.total, 9600);
        assert_eq!(t.idle, 8200);

        let meminfo = "MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:    6384000 kB\n";
        let (used, total) = parse_proc_meminfo(meminfo);
        assert_eq!(total, 16_384_000 * 1024);
        assert_eq!(used, 10_000_000 * 1024);
    }

    #[test]
    fn parses_macos_vm_stat_pages() {
        let sample = "\
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            200000.
Pages wired down:                        100000.
Pages occupied by compressor:             50000.
";
        assert_eq!(parse_macos_vm_stat(sample), 350_000 * 16384);
    }

    #[test]
    fn computes_windows_cpu_percent_from_system_times() {
        let prev = WindowsCpuTimes {
            total: 10_000,
            idle: 8_000,
        };
        let cur = WindowsCpuTimes {
            total: 20_000,
            idle: 15_500,
        };
        // delta total = 10_000, delta idle = 7_500 => busy = 2_500 => 25.0%
        assert_eq!(compute_windows_cpu_percent(Some(prev), Some(cur)), 25.0);
        assert_eq!(compute_windows_cpu_percent(None, Some(cur)), 0.0);
        assert_eq!(compute_windows_cpu_percent(Some(cur), Some(cur)), 0.0);
    }

    #[test]
    fn telemetry_sampler_caches_within_ttl_and_refreshes_on_expiry() {
        let sampler = TelemetrySampler::start();
        let t0 = Instant::now();
        let first = sampler.snapshot_at(t0);
        assert!(first.cpu_percent >= 0.0 && first.cpu_percent <= 100.0);
        #[cfg(target_os = "linux")]
        assert!(first.memory_total_bytes > 0);

        // Within the 3-second TTL window, cached metrics are returned directly.
        let cached = sampler.snapshot_at(t0 + Duration::from_secs(1));
        assert_eq!(cached, first);

        // Regular `snapshot()` also returns cleanly with zero panics.
        let live = sampler.snapshot();
        assert!(live.cpu_percent >= 0.0 && live.cpu_percent <= 100.0);

        // Past TTL expiry, sampler refreshes cleanly without panicking.
        let refreshed = sampler.snapshot_at(t0 + Duration::from_secs(4));
        assert!(refreshed.cpu_percent >= 0.0 && refreshed.cpu_percent <= 100.0);
        #[cfg(target_os = "linux")]
        assert!(refreshed.memory_total_bytes > 0);
    }
}
