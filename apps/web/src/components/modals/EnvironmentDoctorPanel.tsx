import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Download, RefreshCw, XCircle } from "lucide-react";
import {
  RpcMethods,
  type BreadcrumbEntry,
  type DiagnosticsSnapshot,
  type DoctorCheckItem,
  type DoctorReport,
  type NodeInfo,
} from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useLocalPlugins } from "@/components/plugins/catalog";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useTerminalDrawer } from "@/store/terminalDrawer";
import { connectedHost } from "@/store/hostStatus.logic";
import { saveText } from "@/lib/saveText";
import { AdoptCliSessionModal } from "./AdoptCliSessionModal";
import { SettingsRow } from "./GeneralSettings";
import { diagnosticSummary, diagnosticLogin, checkCounts } from "./diagnostics.logic";

const known = new Set<string>(Object.values(RpcMethods));
const statusOrder = { error: 0, warn: 1, ok: 2 };

type Snapshot = {
  node?: NodeInfo;
  report?: DoctorReport;
  diag?: DiagnosticsSnapshot;
  events: BreadcrumbEntry[];
};

export function EnvironmentDoctorPanel({ close }: { close: () => void }) {
  const zh = store((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const host = store(connectedHost);
  const transport = store((s) => s.transport);
  const owner = store((s) => s.canManageAgents && s.access === "control");
  const revision = store((s) => s.providersRevision);
  const tree = store((s) => s.activeWorktreeId);
  const open = store((s) => s.openSettings);
  const toast = store((s) => s.showToast);
  const plugins = useLocalPlugins();
  const [adopt, setAdopt] = useState(false);
  const [loading, load] = useState(false);
  const [busy, save] = useState(false);
  const [snapshot, show] = useState<Snapshot>();
  const [preview, setPreview] = useState<string>();
  const [login, confirm] = useState<{ command: string; tree: string }>();
  const sequence = useRef(0);
  const current = useCallback(() => {
    const s = store.getState();
    return (
      !!host &&
      host === connectedHost(s) &&
      transport === s.transport &&
      owner === (s.canManageAgents && s.access === "control")
    );
  }, [host, transport, owner]);
  const probe = useCallback(
    async (refresh: boolean) => {
      if (!current()) return;
      const seq = ++sequence.current;
      load(true);
      confirm(undefined);
      setPreview(undefined);
      const [node, report, diag, logs] = await Promise.all([
        transport.call("node.info", undefined).catch(() => undefined),
        owner ? transport.call("agent.probeDoctor", { refresh }).catch(() => undefined) : undefined,
        transport.call("diagnostics.telemetry", undefined).catch(() => undefined),
        transport.call("diagnostics.breadcrumbs", { limit: 24 }).catch(() => undefined),
      ]);
      if (seq !== sequence.current || !current()) return;
      show({ node, report, diag, events: logs?.breadcrumbs ?? [] });
      load(false);
    },
    [current, owner, transport],
  );
  useEffect(() => {
    if (!host) {
      show(undefined);
      load(false);
      setPreview(undefined);
      return;
    }
    void probe(false);
    return () => {
      sequence.current++;
    };
  }, [probe, host, revision]);
  const { node, report, diag, events = [] } = snapshot ?? {};
  const counts = report && checkCounts(report);
  const catalog = plugins.catalog;
  const unknown = t("暂无数据", "Unavailable");
  const status = { error: t("异常", "Error"), warn: t("需检查", "Check"), ok: t("正常", "Ready") };
  const names: Record<string, string> = {
    path_hydration: t("命令搜索路径", "Command search path"),
    git_health: "Git",
    vault_encryption: t("凭据存储", "Credential storage"),
    instances_summary: t("API 与助手实例", "APIs and agent instances"),
  };
  function summary(item: DoctorCheckItem) {
    switch (item.id) {
      case "path_hydration":
        return (
          report &&
          t(
            "已发现 " + report.hydratedPathDirs + " 个可执行目录",
            "Found " + report.hydratedPathDirs + " executable directories",
          )
        );
      case "git_health":
        return item.status === "ok"
          ? item.summary
          : t(
              "请检查主机上的 Git 安装和搜索路径。",
              "Check Git installation and the command search path on the host.",
            );
      case "vault_encryption":
        return item.status === "ok"
          ? t("由操作系统密钥库保护", "Protected by the system keystore")
          : t(
              "主机正在使用受限文件存储。检查系统密钥库。",
              "Host uses restricted file storage. Check the system keystore.",
            );
      case "instances_summary":
        return item.status === "ok"
          ? t("已发现可用配置", "Configurations detected")
          : t("尚未添加配置", "No configurations yet");
    }
    if (item.category === "cli") {
      if (item.fixAction?.kind === "set_cli_override")
        return t(
          "未发现可执行文件，请检查安装或指定路径。",
          "Executable missing. Check the installation or choose a path.",
        );
      if (item.status === "warn")
        return t(
          "已发现程序，未检测到登录配置。",
          "Executable found. No login configuration detected.",
        );
      return t(
        "已发现程序。实际登录状态以助手为准。",
        "Executable found. Check sign-in status in the assistant.",
      );
    }
    return status[item.status];
  }
  function fix(item: DoctorCheckItem) {
    const action = item.fixAction;
    if (!owner || !action) return;
    if (action.kind === "run_terminal") {
      const command = diagnosticLogin(action.providerId, action.command);
      return (
        command &&
        tree && (
          <Action className="wb-secondary" onClick={() => confirm({ command, tree })}>
            {t("登录…", "Sign in…")}
          </Action>
        )
      );
    }
    const refresh = action.kind === "refresh";
    return (
      <Action
        className="wb-secondary"
        disabled={loading}
        onClick={() =>
          refresh ? void probe(true) : open(action.providerId === "api" ? "models" : "agents")
        }
      >
        {refresh
          ? t("重新检测", "Retry")
          : action.kind === "set_cli_override"
            ? t("设置路径", "Set path")
            : t("管理", "Manage")}
      </Action>
    );
  }
  async function exportReport() {
    if (!preview || !current() || busy) return;
    save(true);
    try {
      if ((await saveText("prismrover-diagnostics.json", preview)) && current())
        toast(t("已导出诊断摘要", "Diagnostics exported"), "success");
    } catch {
      if (current())
        toast(
          t("无法保存摘要，请检查文件位置。", "Cannot save this report. Check the location."),
          "error",
        );
    } finally {
      save(false);
    }
  }
  const restricted = t("已省略", "Omitted");
  return (
    <div className="diagnostic-view">
      <section id="settings-doctor">
        <div className="settings-entity-header">
          <h2>{t("运行状态", "Runtime health")}</h2>
          <Action
            className="wb-secondary"
            disabled={!host || loading}
            onClick={() => {
              void probe(true);
              plugins.refresh();
            }}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            {t("重新检测", "Check again")}
          </Action>
        </div>
        <SettingsRow
          label={host ? t("主机已连接", "Host connected") : t("主机离线", "Host offline")}
          detail={
            node
              ? [node.os, node.arch, node.version && "proverd " + node.version]
                  .filter(Boolean)
                  .join(" · ")
              : unknown
          }
        >
          <Action className="wb-secondary" onClick={() => open("host")}>
            {t("连接设置", "Connection settings")}
          </Action>
        </SettingsRow>
        {loading && !snapshot && <p role="status">{t("正在检测…", "Checking…")}</p>}
        {!loading && host && (!diag || !node || (owner && !report)) && (
          <p role="alert">
            {t("部分检测失败，请重新检测。", "Some checks failed. Run them again.")}
          </p>
        )}
        {diag && (
          <>
            <SettingsRow
              label={t("主机响应", "Host responsiveness")}
              detail={
                t("内存使用率 ", "Memory used ") +
                diag.memoryUsedPct +
                "% · " +
                t("最大延迟 ", "Peak delay ") +
                diag.watchdog.maxLagMs +
                " ms"
              }
            >
              {diag.watchdog.running
                ? t("累计卡顿 ", "Stalls ") + diag.watchdog.stallCount
                : t("未监测", "Not monitored")}
            </SettingsRow>
            {diag.pressureAlerts
              .filter((a) => !a.dismissed)
              .map((a) => (
                <SettingsRow key={a.alertKey} label={a.title} detail={a.detail}>
                  {owner && (
                    <Action
                      className="wb-secondary"
                      disabled={loading}
                      onClick={async () => {
                        if (!current()) return;
                        try {
                          await transport.call("diagnostics.dismissPressure", {
                            alertKey: a.alertKey,
                            hours: 24,
                          });
                          if (current()) void probe(false);
                        } catch {
                          if (current())
                            toast(t("暂时无法静默该提醒", "Cannot dismiss this alert"), "error");
                        }
                      }}
                    >
                      {t("静默 24 小时", "Dismiss for 24h")}
                    </Action>
                  )}
                </SettingsRow>
              ))}
          </>
        )}
        {plugins.allowed && (
          <SettingsRow
            label={t("插件", "Plugins")}
            detail={
              catalog
                ? t("已启用 ", "Enabled ") +
                  catalog.items.filter((p) => p.enabled).length +
                  " / " +
                  catalog.items.length +
                  " · " +
                  t("已隔离 ", "Quarantined ") +
                  catalog.quarantined.length
                : unknown
            }
          >
            <Action className="wb-secondary" onClick={() => open("plugins")}>
              {t("管理插件", "Manage plugins")}
            </Action>
          </SettingsRow>
        )}
      </section>
      {report && counts && owner && (
        <section>
          <div className="settings-entity-header">
            <div>
              <h2>{t("开发环境", "Development environment")}</h2>
              <p className="wb-note">
                {status.ok} {counts.ok}　{status.warn} {counts.warn}　{status.error} {counts.error}
              </p>
            </div>
            <Action className="wb-secondary" onClick={() => setAdopt(true)}>
              {t("导入本机 CLI 会话", "Import local CLI history")}
            </Action>
          </div>
          {[...report.items]
            .sort((a, b) => statusOrder[a.status] - statusOrder[b.status])
            .map((item) => {
              const Icon =
                item.status === "ok"
                  ? CheckCircle2
                  : item.status === "error"
                    ? XCircle
                    : AlertTriangle;
              return (
                <div className="diagnostic-check" key={item.id}>
                  <Icon
                    size={17}
                    className={"diagnostic-" + item.status}
                    aria-label={status[item.status]}
                  />
                  <div>
                    <strong>{names[item.id] ?? item.title}</strong>
                    <p>{summary(item)}</p>
                    {(item.resolvedPath || item.resolutionSource) && (
                      <details>
                        <summary>{t("检测详情", "Details")}</summary>
                        <code>
                          {[item.resolutionSource, item.resolvedPath].filter(Boolean).join(" · ")}
                        </code>
                      </details>
                    )}
                  </div>
                  {fix(item)}
                  {login && tree === login.tree && item.fixAction?.command === login.command && (
                    <div className="settings-disclosure">
                      <p>
                        {t("在此工作树的终端运行", "Run in this worktree’s terminal")}{" "}
                        <code>{login.command}</code>
                      </p>
                      <Action className="wb-secondary" onClick={() => confirm(undefined)}>
                        {t("取消", "Cancel")}
                      </Action>
                      <Action
                        className="wb-primary"
                        onClick={() => {
                          if (!current() || store.getState().activeWorktreeId !== login.tree)
                            return;
                          confirm(undefined);
                          close();
                          useTerminalDrawer
                            .getState()
                            .openAndRunCommand(login.command, store.getState());
                        }}
                      >
                        {t("在终端运行", "Run in terminal")}
                      </Action>
                    </div>
                  )}
                </div>
              );
            })}
        </section>
      )}
      {!owner && (
        <p className="wb-note">
          {t(
            "请在主机上查看助手和路径信息。",
            "Inspect assistant configuration and paths on the host.",
          )}
        </p>
      )}
      <section>
        <h2>{t("诊断数据", "Diagnostics data")}</h2>
        {diag && (
          <details>
            <summary>{t("操作耗时", "Operation latency")}</summary>
            {diag.attributions.slice(0, 12).map((op, i) => (
              <SettingsRow
                key={i}
                label={known.has(op.operation) ? op.operation : restricted}
                detail={
                  t("调用 ", "Calls ") +
                  op.calls +
                  " · " +
                  t("错误 ", "Errors ") +
                  op.errors +
                  " · " +
                  (op.logicalBytes / 1024).toFixed(1) +
                  " KiB"
                }
              >
                <span>
                  p95 {op.p95Ms} ms · max {op.maxMs} ms
                </span>
              </SettingsRow>
            ))}
          </details>
        )}
        {events.length > 0 && (
          <details>
            <summary>
              {t("最近的主机事件", "Recent host events")} · {events.length}
            </summary>
            <ol>
              {events.map((c) => (
                <li key={c.seq}>
                  <code>
                    #{c.seq}{" "}
                    {c.component === "watchdog"
                      ? t("响应监测", "Watchdog")
                      : known.has(c.message)
                        ? c.message
                        : restricted}
                    {/^(\d+ms err=(true|false) bytes=\d+|Tokio event loop lag \d+ms \(stall #\d+\))$/.test(
                      c.detail,
                    )
                      ? " · " + c.detail
                      : ""}
                  </code>
                </li>
              ))}
            </ol>
          </details>
        )}
        <SettingsRow
          label={t("导出诊断摘要", "Export diagnostics")}
          detail={t(
            "仅保存版本和汇总指标。省略主机名、路径、凭据和事件原文。",
            "Includes versions and metrics only. Omits hostnames, paths, credentials and log content.",
          )}
        >
          <Action
            className="wb-secondary"
            disabled={loading || busy || (!diag && !report && !node)}
            onClick={() => setPreview(diagnosticSummary(node, report, diag, catalog))}
          >
            {t("预览摘要", "Preview report")}
          </Action>
        </SettingsRow>
        {preview && (
          <div className="settings-disclosure">
            <pre data-testid="diagnostic-preview">{preview}</pre>
            <Action disabled={busy} className="wb-secondary" onClick={() => setPreview(undefined)}>
              {t("取消", "Cancel")}
            </Action>
            <Action disabled={busy} className="wb-primary" onClick={exportReport}>
              <Download size={14} />
              {t("导出 JSON", "Export JSON")}
            </Action>
          </div>
        )}
      </section>
      {owner && adopt && <AdoptCliSessionModal open onClose={() => setAdopt(false)} />}
    </div>
  );
}
