//! Lightweight zero-dependency cross-platform host telemetry sampler.
//!
//! Samples real host CPU utilization and physical memory usage in a 3-second
//! background loop so `node.telemetry` RPC calls return instantaneously with
//! fresh OS metrics instead of blocking or returning zeros.

use std::sync::{Arc, RwLock};
use std::time::Duration;

#[derive(Debug, Clone, Copy, Default)]
pub struct HostMetrics {
    pub cpu_percent: f64,
    pub memory_used_bytes: u64,
    pub memory_total_bytes: u64,
}

pub struct TelemetrySampler {
    latest: Arc<RwLock<HostMetrics>>,
}

impl TelemetrySampler {
    /// Creates a sampler, takes an immediate baseline reading, and spawns a
    /// lightweight 3-second periodic refresh task when running inside a Tokio runtime.
    pub fn start() -> Arc<Self> {
        let latest = Arc::new(RwLock::new(HostMetrics::default()));
        #[cfg(target_os = "linux")]
        let mut prev_cpu = read_linux_cpu_times();

        // Populate immediate memory snapshot so the very first RPC has real bytes.
        let initial = sample_once(
            #[cfg(target_os = "linux")]
            &mut prev_cpu,
        );
        if let Ok(mut guard) = latest.write() {
            *guard = initial;
        }

        let latest_bg = latest.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_secs(3));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                ticker.tick().await;
                #[cfg(target_os = "linux")]
                let mut prev = prev_cpu;
                loop {
                    ticker.tick().await;
                    #[cfg(target_os = "linux")]
                    let next = sample_once(&mut prev);
                    #[cfg(not(target_os = "linux"))]
                    let next = tokio::task::spawn_blocking(sample_once)
                        .await
                        .unwrap_or_default();
                    if let Ok(mut guard) = latest_bg.write() {
                        *guard = next;
                    }
                }
            });
        }

        Arc::new(Self { latest })
    }

    pub fn snapshot(&self) -> HostMetrics {
        *self.latest.read().expect("telemetry lock poisoned")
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
fn sample_once() -> HostMetrics {
    use std::process::Command;
    let total = Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u64>().ok())
        .unwrap_or(0);
    let used = Command::new("vm_stat")
        .output()
        .ok()
        .map(|o| parse_macos_vm_stat(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or(0);
    let ncpu = Command::new("sysctl")
        .args(["-n", "hw.ncpu"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<f64>().ok())
        .unwrap_or(1.0)
        .max(1.0);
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

#[cfg(target_os = "windows")]
fn sample_once() -> HostMetrics {
    use std::process::Command;
    let script = r#"
$os = Get-CimInstance Win32_OperatingSystem
$cpu = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
if ($null -eq $cpu) { $cpu = 0 }
Write-Output "$cpu,$($os.TotalVisibleMemorySize),$($os.FreePhysicalMemory)"
"#;
    let out = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .output();
    if let Ok(o) = out {
        if o.status.success() {
            let line = String::from_utf8_lossy(&o.stdout);
            let parts: Vec<&str> = line.trim().split(',').collect();
            if parts.len() == 3 {
                let cpu = parts[0].trim().parse::<f64>().unwrap_or(0.0).clamp(0.0, 100.0);
                let total_kb = parts[1].trim().parse::<u64>().unwrap_or(0);
                let free_kb = parts[2].trim().parse::<u64>().unwrap_or(0);
                let total = total_kb.saturating_mul(1024);
                let used = total.saturating_sub(free_kb.saturating_mul(1024));
                return HostMetrics {
                    cpu_percent: (cpu * 10.0).round() / 10.0,
                    memory_used_bytes: used,
                    memory_total_bytes: total,
                };
            }
        }
    }
    HostMetrics::default()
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
}
