import { useEffect, useState } from "react";
import { Globe, RefreshCw } from "lucide-react";
import type { RpcResult } from "@prism-rover/protocol";
import { platform } from "@/platform";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { Action } from "./ui/Controls";
import { ComputerUsePiP } from "./automation/ComputerUsePiP";
import "./automation.css";

/**
 * Opens the unified right-pane Browser tab directly (replaces legacy Browser Use setup wizard).
 */
export function openBrowserUse(opts?: {
  url?: string;
  port?: number;
  docked?: boolean;
}) {
  const targetUrl =
    opts?.url ?? (opts?.port ? `http://127.0.0.1:${opts.port}` : undefined);
  useStore.getState().openBrowser(targetUrl);
}

/**
 * Compact browser launch shortcut kept for PortPreviewPanel / legacy callers.
 */
export function AutomationButton({
  port,
  url,
  compact,
}: {
  port?: number;
  url?: string;
  compact?: boolean;
}) {
  const zh = useStore((s) => s.locale === "zh");
  const label = zh ? "内置浏览器" : "Browser";
  return (
    <Action
      className="wb-automation-trigger"
      title={label}
      aria-label={label}
      type="button"
      onClick={() => openBrowserUse({ port, url })}
    >
      <Globe size={15} />
      {!compact && label}
    </Action>
  );
}

/**
 * Host engine health & hot-reload card shown inside Settings → Host.
 */
export function EngineCard() {
  const zh = useStore((s) => s.locale === "zh"),
    host = useStore((s) => s.activeNodeId),
    transport = useStore((s) => s.transport),
    local = useStore((s) => s.canManageAgents && s.access === "control");
  const [status, set] = useState<RpcResult<"engine.status">>();
  const [error, fail] = useState("");
  const [retry, mark] = useState(false);

  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!local) return;
    let alive = true;
    let active = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      clearTimeout(timer);
      if (active || !alive || document.hidden) return;
      active = true;
      try {
        const result = await transport.call("engine.status", undefined);
        if (alive) { set(result); setUnavailable(false); }
      } catch {
        if (alive) { set(undefined); setUnavailable(true); }
      } finally {
        active = false;
        if (alive && !document.hidden) timer = setTimeout(refresh, 2500);
      }
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [transport, local]);

  if (!local || !host) return null;
  const c = status?.core;
  const info = c?.waiting
    ? (zh ? "自动化结束后切换到 " : "Waiting for automation to finish · ") +
      c.waiting
    : status?.busy
      ? zh
        ? "会话服务正在保护任务，可独立更新 Rust 引擎"
        : "Session service is protecting live work. Rust can update independently."
      : status?.remote
        ? zh
          ? "远程访问开启，会话服务保持运行"
          : "Remote access keeps sessions online"
        : c?.build
          ? zh
            ? `Rust 引擎在线（build ${c.build}）`
            : `Rust engine online (build ${c.build})`
          : zh
            ? "等待本地浏览器/桌面引擎注册"
            : "Waiting for local engine";

  return (
    <section className="engine-card">
      <div className="flex items-center justify-between gap-2">
        <strong>Rust · {c?.build || "—"}</strong>
        {platform.native.stageEngineUpgrade && (
          <Action
            className="wb-secondary"
            disabled={retry}
            onClick={async () => {
              const now = useStore.getState();
              if (now.transport !== transport || now.activeNodeId !== host ||
                  !now.canManageAgents || now.access !== "control" || retry) return;
              mark(true);
              fail("");
              try {
                await platform.native.stageEngineUpgrade?.(host);
              } catch (e) {
                fail(String(e));
              } finally {
                mark(false);
              }
            }}
          >
            <RefreshCw size={13} />
            {retry
              ? zh
                ? "检查中"
                : "Checking"
              : zh
                ? "重试升级"
                : "Retry upgrade"}
          </Action>
        )}
      </div>
      <p>
        {zh ? "会话服务" : "Session service"} · {status?.build || "—"}{" "}
        {c?.standby
          ? " / " + (zh ? "备用" : "Standby") + " · " + c.standby
          : ""}
      </p>
      <p>{unavailable ? (zh ? "暂时无法查询，正在重试…" : "Service unavailable, retrying…") : info}</p>
      {(error || c?.error) && <p role="alert">{error || c?.error}</p>}
    </section>
  );
}

/**
 * Right-pane inline view used only when the user pins an active Computer Use PiP session.
 */
export function AutomationDockView() {
  return <ComputerUsePiP inline />;
}

/**
 * Top-level mount in App.tsx: renders the lightweight floating Computer Use PiP monitor
 * only when an approved Computer Use session is actively running.
 */
export function AutomationPanel() {
  return <ComputerUsePiP />;
}
