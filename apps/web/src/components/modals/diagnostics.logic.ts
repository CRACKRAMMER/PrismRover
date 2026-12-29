import type {
  DiagnosticsSnapshot,
  DoctorReport,
  NodeInfo,
  PluginCatalog,
} from "@prism-rover/protocol";

export function checkCounts(report: DoctorReport) {
  const counts = { ok: 0, warn: 0, error: 0 };
  for (const item of report.items) {
    if (item.status === "ok" || item.status === "warn" || item.status === "error")
      counts[item.status]++;
  }
  return counts;
}

// Export a new allowlisted document. Never spread server fields, including
// operation names, command strings, environment, raw logs or device IDs.
export function diagnosticSummary(
  info?: NodeInfo,
  report?: DoctorReport,
  diag?: DiagnosticsSnapshot,
  plugins?: PluginCatalog,
) {
  const number = (n: number) => (Number.isFinite(n) && n >= 0 ? n : undefined);
  return JSON.stringify(
    {
      schema: 1,
      version: info && /^\d+\.\d+\.\d+$/.test(info.version) ? info.version : undefined,
      os: info && ["linux", "windows", "macos", "android"].includes(info.os) ? info.os : undefined,
      arch:
        info && ["x86_64", "amd64", "arm64", "aarch64", "arm", "x86"].includes(info.arch)
          ? info.arch
          : undefined,
      checks: report ? checkCounts(report) : undefined,
      runtime: diag
        ? {
            running: diag.watchdog.running === true,
            stalls: number(diag.watchdog.stallCount),
            maxLagMs: number(diag.watchdog.maxLagMs),
            memoryUsedPct: number(diag.memoryUsedPct),
            alerts: diag.pressureAlerts.filter((x) => !x.dismissed).length,
            operations: diag.attributions.length,
            errors: diag.attributions.reduce((sum, op) => sum + (number(op.errors) ?? 0), 0),
          }
        : undefined,
      plugins: plugins
        ? {
            installed: plugins.items.length,
            enabled: plugins.items.filter((p) => p.enabled).length,
            quarantined: plugins.quarantined.length,
          }
        : undefined,
    },
    null,
    2,
  );
}

export function diagnosticLogin(provider?: string, command?: string) {
  const expected =
    provider === "codex" ? "codex login" : provider === "claude_code" ? "claude login" : undefined;
  return expected && expected === command ? expected : undefined;
}
