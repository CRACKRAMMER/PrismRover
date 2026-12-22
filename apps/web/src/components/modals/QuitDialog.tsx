import { brandName } from "@/platform/workspaces";
import { useEffect, useRef, useState } from "react";
import { CircleStop, Files, MonitorOff, TriangleAlert } from "lucide-react";
import { platform } from "@/platform";
import { useDocuments } from "@/store/documents";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { Modal } from "../ui/Modal";

type State = {
  nodeId?: string;
  instance?: string;
  remote?: boolean;
  busy?: boolean;
  activeTurns?: number;
  activePtys?: number;
  activeGit?: boolean;
  activeAutomation?: boolean;
  scheduled?: boolean;
  failed?: boolean;
};
const changes = () =>
  useDocuments.getState().tabs.some((t) => t.dirty || t.saving);

export function QuitController() {
  const [request, show] = useState<State>();
  const pending = useRef(false);
  const power = useWorkbenchStore((s) => s.desk?.power);
  useEffect(() => {
    if (power !== "app") return;
    const pulse = () => {
      const nodeId = initialTransport.localId;
      if (nodeId)
        void initialTransport
          .call("desk.edit", { action: "heartbeat" }, { nodeId })
          .catch(() => {});
    };
    pulse();
    const timer = setInterval(pulse, 10000);
    return () => clearInterval(timer);
  }, [power]);
  useEffect(() => {
    const off = platform.native.listenQuit?.(async () => {
      if (pending.current) return;
      pending.current = true;
      const nodeId = initialTransport.localId;
      try {
        if (nodeId) {
          const state = await initialTransport.call(
            "engine.status",
            undefined,
            { nodeId, timeoutMs: 4000 },
          );
          if (state.managed) {
            const hasBusy = !!(state.busy || state.scheduled);
            if (hasBusy || state.remote || changes()) {
              show({ ...state, busy: hasBusy, nodeId });
              return;
            }
            const { accepted } = await initialTransport.call(
              "engine.quit",
              { instance: state.instance, force: false },
              { nodeId, timeoutMs: 4000 },
            );
            if (!accepted) {
              show({ nodeId, failed: true });
              return;
            }
          }
        }
        if (changes()) {
          show({ nodeId });
          return;
        }
        await platform.native.exit?.();
      } catch {
        show({ nodeId, failed: true });
      }
    });
    return () => {
      void off?.then((fn) => fn());
    };
  }, []);
  return request ? (
    <QuitDialog
      request={request}
      cancel={() => {
        pending.current = false;
        show(undefined);
      }}
      finish={async (force) => {
        if (
          request.nodeId &&
          request.instance &&
          (force || (!request.busy && !request.remote))
        ) {
          const callQuit = initialTransport.call(
            "engine.quit",
            { instance: request.instance, force },
            { nodeId: request.nodeId, timeoutMs: 3000 },
          );
          if (force) {
            await Promise.race([
              callQuit.catch(() => ({ accepted: true })),
              new Promise((r) => setTimeout(r, 2500)),
            ]);
          } else {
            const { accepted } = await callQuit;
            if (!accepted) throw new Error("quit rejected");
          }
        }
        await platform.native.exit?.();
      }}
    />
  ) : null;
}

export function QuitDialog({
  request,
  cancel,
  finish,
}: {
  request: State;
  cancel: () => void;
  finish: (force: boolean) => Promise<void>;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const dirty = useDocuments((s) => s.tabs.filter((tab) => tab.dirty).length);
  const saving = useDocuments((s) => s.tabs.some((tab) => tab.saving));
  const [confirm, ask] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, fail] = useState(request.failed);
  const active = request.busy || request.remote;
  const reasons: string[] = [];
  if ((request.activeTurns ?? 0) > 0) {
    reasons.push(
      zh
        ? `${request.activeTurns} 个运行中的 Agent 任务`
        : `${request.activeTurns} running agent turn(s)`,
    );
  }
  if ((request.activePtys ?? 0) > 0) {
    reasons.push(
      zh
        ? `${request.activePtys} 个活跃终端会话`
        : `${request.activePtys} active terminal session(s)`,
    );
  }
  if (request.activeAutomation) {
    reasons.push(zh ? "Browser/Computer 自动化运行中" : "Automation session active");
  }
  if (request.activeGit) {
    reasons.push(zh ? "Git 操作进行中" : "Git operation in progress");
  }
  if (request.scheduled) {
    reasons.push(zh ? "已启用定时任务" : "Scheduled jobs enabled");
  }
  if (request.remote) {
    reasons.push(zh ? "远程访问已开启" : "Remote access enabled");
  }
  const leave = async (force: boolean) => {
    if (pending || saving) return;
    setPending(true);
    try {
      if (failed) await platform.native.exit?.();
      else await finish(force);
    } catch {
      fail(true);
      ask(false);
      setPending(false);
    }
  };
  const Icon = confirm || failed ? TriangleAlert : active ? MonitorOff : Files;
  return (
    <Modal
      open
      onClose={() => {
        if (!pending) cancel();
      }}
      maxWidthClass="quit-dialog"
      title={
        confirm
          ? t("终止本机任务？", "Stop all local work?")
          : t(`退出 ${brandName}`, `Quit ${brandName}`)
      }
    >
      <div className="quit-summary" data-danger={confirm || undefined}>
        <Icon size={22} aria-hidden="true" />
        <div>
          <h2>
            {failed
              ? t("无法确认后台状态", "Background status unavailable")
              : confirm
                ? t("正在执行的工作会中断", "Running work will be interrupted")
                : active
                  ? t("让工作在后台继续", "Keep working in the background")
                  : t("有文件尚未保存", "Unsaved changes")}
          </h2>
          <p>
            {failed
              ? t(
                  "可只关闭界面，稍后重新连接检查任务。",
                  "Close the window and reconnect later to check your tasks.",
                )
              : confirm
                ? t(
                    "这将停止本机所有项目的任务、终端和端口转发，并断开远程连接。",
                    "This stops tasks, terminals and port forwarding across all local projects and disconnects remote devices.",
                  )
                : active
                  ? t(
                      "关闭界面后，任务和终端会继续运行。重新打开即可接管。",
                      `Tasks and terminals will keep running. Reopen ${brandName} to resume control.`,
                    )
                  : t(
                      "返回工作区保存更改，或直接退出。",
                      "Return to the workspace to save changes, or quit now.",
                    )}
          </p>
          {reasons.length > 0 && !failed && (
            <p className="font-mono-num text-[11.5px] text-[var(--text-muted)]">
              {zh ? "当前活跃项：" : "Active: "}
              {reasons.join(" · ")}
            </p>
          )}
          {request.scheduled && !failed && (
            <p>
              {confirm
                ? t(
                    "退出主机后，定时任务将停止调度，直到再次启动主机。",
                    "Schedules will be suspended until the host restarts.",
                  )
                : t(
                    "定时任务已启用，保留后台可按时执行。",
                    "Keep the host running for scheduled tasks.",
                  )}
            </p>
          )}
          {request.remote && !confirm && !failed && (
            <p>
              {t("远程访问将保持开启。", "Remote access will stay enabled.")}
            </p>
          )}
        </div>
      </div>
      {(dirty > 0 || saving) && (
        <div className="quit-warning" role="status">
          {saving
            ? t("正在保存文件，请稍候…", "Saving files…")
            : t(
                `${dirty} 个文件尚未写入磁盘。退出不会自动保存，请先返回检查草稿。`,
                `${dirty} unsaved file(s). Quitting won’t write drafts to disk. Return to review them first.`,
              )}
        </div>
      )}
      <div className="quit-actions">
        {active && request.instance && !failed && !confirm && (
          <Action
            className="quit-stop"
            disabled={pending || saving}
            onClick={() => ask(true)}
          >
            <CircleStop size={15} />
            {t("终止任务…", "Stop work…")}
          </Action>
        )}
        <Action
          className="wb-secondary"
          disabled={pending}
          onClick={() => (confirm ? ask(false) : cancel())}
        >
          {confirm ? t("返回", "Back") : t("取消", "Cancel")}
        </Action>
        {confirm ? (
          <Action
            className="wb-primary quit-force"
            disabled={pending || saving}
            onClick={() => void leave(true)}
          >
            {t("全部终止并退出", "Stop all and quit")}
          </Action>
        ) : (
          <Action
            className="wb-primary"
            disabled={pending || saving}
            onClick={() => void leave(false)}
          >
            {failed
              ? t("仅关闭界面", "Close window")
              : active
                ? t("保留后台并退出", "Keep running and quit")
                : t("退出", "Quit")}
          </Action>
        )}
      </div>
    </Modal>
  );
}
