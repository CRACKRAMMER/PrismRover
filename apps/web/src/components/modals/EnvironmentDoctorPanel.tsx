import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderSearch,
  Loader2,
  RefreshCw,
  Settings2,
  Stethoscope,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  BreadcrumbEntry,
  DiagnosticsSnapshot,
  DoctorCheckItem,
  DoctorReport,
} from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { AdoptCliSessionModal } from "./AdoptCliSessionModal";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useTerminalDrawer } from "@/store/terminalDrawer";
import { platform } from "@/platform";

const btnCls =
  "prism-focus inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-50";

export function EnvironmentDoctorPanel({ close }: { close: () => void }) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const probeDoctor = useWorkbenchStore((s) => s.probeDoctor);
  const setSettingsTab = useWorkbenchStore((s) => s.setSettingsTab);
  const setMobileTab = useWorkbenchStore((s) => s.setMobileTab);
  const providersRevision = useWorkbenchStore((s) => s.providersRevision);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [report, setReport] = useState<DoctorReport | null>(null);
  const [diag, setDiag] = useState<DiagnosticsSnapshot | null>(null);
  const [crumbs, setCrumbs] = useState<BreadcrumbEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const canAdopt = useWorkbenchStore((s) => s.canManageAgents && s.access==="control");
  const [adoptOpen, setAdoptOpen] = useState(false);

  const runProbe = useCallback(
    async (refresh: boolean) => {
      setLoading(true);
      setError("");
      try {
        const transport = useWorkbenchStore.getState().transport;
        const [res, diagRes, crumbRes] = await Promise.all([
          probeDoctor(refresh),
          transport.call("diagnostics.telemetry", undefined).catch(() => null),
          transport.call("diagnostics.breadcrumbs", { limit: 24 }).catch(() => null),
        ]);
        setReport(res);
        setDiag(diagRes);
        setCrumbs(crumbRes?.breadcrumbs ?? []);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [probeDoctor],
  );

  useEffect(() => {
    void runProbe(false);
  }, [runProbe, providersRevision]);

  const handleFixAction = (item: DoctorCheckItem) => {
    const fix = item.fixAction;
    if (!fix) return;
    if (fix.kind === "refresh") {
      void runProbe(true);
      return;
    }
    if (fix.kind === "set_cli_override") {
      setSettingsTab("agents");
      return;
    }
    if (fix.kind === "open_settings") {
      setSettingsTab(fix.providerId === "api" ? "profiles" : "agents");
      return;
    }
    if (fix.kind === "run_terminal" && fix.command) {
      close();
      if (platform.isMobileOS || window.innerWidth < 768) {
        setMobileTab("pty");
        showToast(
          zh
            ? `请在终端运行: ${fix.command}`
            : `Run in terminal: ${fix.command}`,
          "info",
        );
      } else {
        useTerminalDrawer.getState().openAndRunCommand(fix.command,useWorkbenchStore.getState());
      }
    }
  };

  const okCount = report?.items.filter((i) => i.status === "ok").length ?? 0;
  const warnCount = report?.items.filter((i) => i.status === "warn").length ?? 0;
  const errCount = report?.items.filter((i) => i.status === "error").length ?? 0;

  return (
    <section className="space-y-4 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
        <div className="space-y-1">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <Stethoscope size={15} className="text-[var(--accent-sky)]" />
            <span>
              {zh
                ? "宿主机环境医生 (Environment Doctor)"
                : "Host Environment Doctor"}
            </span>
          </div>
          {report ? (
            <div className="font-mono-num flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
              <span>
                {report.os}/{report.arch}
              </span>
              <span>·</span>
              <span>
                {zh
                  ? `PATH 聚合 ${report.hydratedPathDirs} 目录`
                  : `${report.hydratedPathDirs} PATH dirs`}
              </span>
              <span>·</span>
              <span>
                {zh ? "登录 Shell" : "Login shell"}: {report.loginShellStatus} (
                {report.loginShellElapsedMs}ms)
              </span>
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)]">
              {zh
                ? "检测 PATH 水合、CLI 路径与凭据状态、Git/Worktree 引擎与多实例注册表。"
                : "Inspect PATH hydration, CLI binary & login status, Git engine, and instance registry."}
            </p>
          )}
        </div>
        <div className="flex items-center gap-2">
          {report && (
            <div className="font-mono-num flex items-center gap-2 text-[11px]">
              <span className="text-[var(--accent-emerald)]">{okCount} OK</span>
              {warnCount > 0 && (
                <span className="text-[var(--accent-amber)]">
                  {warnCount} {zh ? "提醒" : "Warn"}
                </span>
              )}
              {errCount > 0 && (
                <span className="text-[var(--accent-rose)]">
                  {errCount} {zh ? "异常" : "Error"}
                </span>
              )}
            </div>
          )}
          {canAdopt && <Action
            type="button"
            className={btnCls}
            onClick={() => setAdoptOpen(true)}
          >
            <Download size={13} />
            <span>{zh ? "导入本机 CLI 会话" : "Adopt CLI session"}</span>
          </Action>}
          <Action
            type="button"
            className={btnCls}
            disabled={loading}
            onClick={() => void runProbe(true)}
          >
            {loading ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            <span>{zh ? "强制重新探测" : "Force rescan"}</span>
          </Action>
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 p-3 text-[var(--accent-rose)]"
        >
          {error}
        </div>
      )}

      {loading && !report && (
        <div className="flex items-center gap-2 py-8 text-[var(--text-muted)]">
          <Loader2 size={14} className="animate-spin" />
          <span>{zh ? "正在诊断宿主机环境…" : "Diagnosing host environment…"}</span>
        </div>
      )}

      {report && (
        <div className="divide-y divide-[var(--border-subtle)] rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)]">
          {report.items.map((item) => {
            const Icon =
              item.status === "ok"
                ? CheckCircle2
                : item.status === "error"
                  ? XCircle
                  : AlertTriangle;
            const statusColor =
              item.status === "ok"
                ? "text-[var(--accent-emerald)]"
                : item.status === "error"
                  ? "text-[var(--accent-rose)]"
                  : "text-[var(--accent-amber)]";
            const fix = item.fixAction;
            return (
              <div
                key={item.id}
                className="flex flex-wrap items-start justify-between gap-3 p-3.5"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <Icon size={14} className={`shrink-0 ${statusColor}`} />
                    <strong className="text-[var(--text-primary)]">
                      {item.title}
                    </strong>
                    {item.resolutionSource && (
                      <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-px font-mono-num text-[10px] text-[var(--text-muted)]">
                        {item.resolutionSource}
                      </span>
                    )}
                  </div>
                  <p className="text-[11.5px] text-[var(--text-secondary)]">
                    {item.summary}
                  </p>
                  {item.resolvedPath && (
                    <code className="block truncate font-mono-num text-[10.5px] text-[var(--text-muted)]">
                      {item.resolvedPath}
                    </code>
                  )}
                  {item.detail && (
                    <p className="font-mono-num text-[10.5px] leading-relaxed text-[var(--text-muted)] wrap-anywhere">
                      {item.detail}
                    </p>
                  )}
                </div>
                {fix && (
                  <Action
                    type="button"
                    className={btnCls}
                    onClick={() => handleFixAction(item)}
                  >
                    {fix.kind === "run_terminal" ? (
                      <Terminal size={12.5} />
                    ) : fix.kind === "set_cli_override" ? (
                      <FolderSearch size={12.5} />
                    ) : fix.kind === "refresh" ? (
                      <RefreshCw size={12.5} />
                    ) : (
                      <Settings2 size={12.5} />
                    )}
                    <span>{fix.label}</span>
                  </Action>
                )}
              </div>
            );
          })}
        </div>
      )}
      {diag && (
        <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-[var(--text-primary)]">
              {zh
                ? "细粒度资源归因与主循环卡顿看门狗"
                : "Resource Attribution & Runtime Hang Watchdog"}
            </strong>
            <span className="font-mono-num text-[11px] text-[var(--text-secondary)]">
              Watchdog: {diag.watchdog.running ? "ON" : "OFF"} · stalls={diag.watchdog.stallCount} · maxLag={diag.watchdog.maxLagMs}ms · RAM={diag.memoryUsedPct}%
            </span>
          </div>

          {diag.pressureAlerts.filter((a) => !a.dismissed).length > 0 && (
            <div className="space-y-1.5">
              {diag.pressureAlerts
                .filter((a) => !a.dismissed)
                .map((alert) => (
                  <div
                    key={alert.alertKey}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2.5 py-2 text-[11px] text-[var(--accent-amber)]"
                  >
                    <div>
                      <strong>{alert.title}</strong> · {alert.detail}
                    </div>
                    <Action
                      type="button"
                      onClick={async () => {
                        await useWorkbenchStore
                          .getState()
                          .transport.call("diagnostics.dismissPressure", {
                            alertKey: alert.alertKey,
                            hours: 24,
                          });
                        void runProbe(false);
                      }}
                      className="rounded border border-[var(--accent-amber)]/40 px-2 py-0.5 text-[10.5px] text-[var(--text-primary)]"
                    >
                      {zh ? "静默 24h" : "Dismiss 24h"}
                    </Action>
                  </div>
                ))}
            </div>
          )}

          {diag.attributions.length > 0 && (
            <div className="max-h-36 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono-num text-[10.5px]">
              {diag.attributions.slice(0, 12).map((op) => (
                <div
                  key={`${op.component}:${op.operation}`}
                  className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)]/50 py-1 last:border-0"
                >
                  <span className="truncate text-[var(--text-primary)]">
                    {op.component}/{op.operation}
                  </span>
                  <span className="shrink-0 text-[var(--text-muted)]">
                    {op.calls} calls · p95={op.p95Ms}ms · max={op.maxMs}ms · {(op.logicalBytes / 1024).toFixed(1)} KiB
                  </span>
                </div>
              ))}
            </div>
          )}

          {crumbs.length > 0 && (
            <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
              <summary className="cursor-pointer text-[11px] font-medium text-[var(--text-secondary)]">
                {zh ? `环形诊断日志 Breadcrumbs (${crumbs.length})` : `Ring Breadcrumbs (${crumbs.length})`}
              </summary>
              <div className="mt-1.5 max-h-32 space-y-1 overflow-auto font-mono-num text-[10.5px] text-[var(--text-muted)]">
                {crumbs.map((c) => (
                  <div key={c.seq} className="truncate">
                    #{c.seq} [{c.component}] {c.message} · {c.detail}
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      <AdoptCliSessionModal
        open={adoptOpen}
        onClose={() => {
          setAdoptOpen(false);
        }}
      />
    </section>
  );
}
