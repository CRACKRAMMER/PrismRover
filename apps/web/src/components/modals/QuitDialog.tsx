import { brandName } from "@/platform/workspaces";
import { useEffect, useRef, useState } from "react";
import { CircleStop, Files, MonitorOff, TriangleAlert } from "lucide-react";
import { platform } from "@/platform";
import { useDocuments } from "@/store/documents";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { settingsHaveChanges } from "@/store/settingsTransitions";
import { useInterface } from "@/store/interfacePreferences";
import { scratchText } from "@/store/starterDrafts";
import { exitAction, closeIntent } from "./quit.logic";

type State = {
  nodeId?: string;
  instance?: string;
  remote?: boolean;
  busy?: boolean;
  ask?:boolean;
  activeTurns?: number;
  pendingDecisions?: number;
  activePtys?: number;
  activeGit?: boolean;
  activeAutomation?: boolean;
  scheduled?: boolean;
  failed?: boolean;
  errorDetail?: string;
};
const changes = () =>
  useDocuments.getState().tabs.some((t) => t.dirty || t.saving) ||
  settingsHaveChanges() || !!scratchText(useWorkbenchStore.getState().activeNodeId??"") ||
  !!document.querySelector(".prompt-box .rich-message:not([data-empty]), .prompt-box [data-ref-id]");

function isConflictActiveWorkError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes("work is still active") || msg.includes("conflict");
}

function formatQuitErrorDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^RpcCallError:\s*/i, "").trim().slice(0, 140);
}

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
    const off = platform.native.listenQuit?.(async (fromWindow) => {
      if (pending.current) return;
      pending.current = true;
      const nodeId = initialTransport.localId;
      const preference=useInterface.getState().closeWindow;
      let unavailable=false;
      const hide=async()=>{
        if(unavailable || !platform.native.hideToTray || !(await platform.native.hideToTray().catch(()=>false))){
          unavailable=true;return false;
        }
        pending.current=false;
        return true;
      };
      try {
        if(fromWindow && preference==="tray" && await hide())return;
        if (nodeId) {
          const state = await initialTransport.call(
            "engine.status",
            undefined,
            { nodeId, timeoutMs: 5000 },
          );
          const hasBusy = !!(state.busy || state.scheduled);
          const work=hasBusy || !!state.remote || changes();
          const intent=closeIntent(fromWindow,preference,work);
          if(intent==="hide" && await hide())return;
          if(intent!=="quit"){
            show({ ...state, instance:state.managed?state.instance:undefined, busy:hasBusy, nodeId,ask:!work });
            return;
          }
          if (state.managed) {
            try {
              const { accepted } = await initialTransport.call(
                "engine.quit",
                { instance: state.instance, force: false },
                { nodeId, timeoutMs: 4000 },
              );
              if (!accepted) {
                show({ nodeId, instance: state.instance, failed: true, errorDetail: "quit rejected" });
                return;
              }
            } catch (quitErr) {
              // If background work became active between `engine.status` and `engine.quit`,
              // re-read status and show the normal busy confirmation instead of an error screen.
              if (isConflictActiveWorkError(quitErr)) {
                try {
                  const fresh = await initialTransport.call(
                    "engine.status",
                    undefined,
                    { nodeId, timeoutMs: 4000 },
                  );
                  if(closeIntent(fromWindow,preference,true)==="hide" && await hide())return;
                  show({
                    ...fresh,
                    busy: true,
                    nodeId,
                  });
                  return;
                } catch {
                  // Fall through to failed dialog with force-quit option.
                }
              }
              show({
                nodeId,
                instance: state.instance,
                failed: true,
                errorDetail: formatQuitErrorDetail(quitErr),
              });
              return;
            }
          }
        }
        const work=changes();
        const intent=closeIntent(fromWindow,preference,work);
        if(intent==="hide" && await hide())return;
        if(intent!=="quit") {
          show({ nodeId,ask:!work });
          return;
        }
        await platform.native.exit?.();
      } catch (err) {
        // Bind any emergency option to the actual managed process before
        // displaying the confirmation. Never fetch a new target on click.
        const local = await platform.native.localEngineStatus().catch(() => undefined);
        show({
          nodeId,
          instance: local?.managedInstance,
          failed: true,
          errorDetail: formatQuitErrorDetail(err),
        });
      }
    }).catch(() => undefined);
    return () => {
      void off?.then((fn) => fn?.());
    };
  }, []);
  return request ? (
    <QuitDialog
      request={request}
      cancel={() => {
        pending.current = false;
        show(undefined);
      }}
      finish={async (force, failed) => {
        const action = exitAction(
          { ...request, failed },
          force,
          useDocuments.getState().tabs.some((tab) => tab.saving),
        );
        if (action.kind === "rpc") {
          const { accepted } = await initialTransport.call(
            "engine.quit",
            { instance: action.instance, force: action.force },
            { nodeId: action.nodeId, timeoutMs: 4000 },
          );
          if (!accepted) throw new Error("quit rejected");
        } else if (action.kind === "terminate") {
          if (!platform.native.forceStopLocalEngine)
            throw new Error("Host termination unavailable");
          await platform.native.forceStopLocalEngine(action.instance);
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
  finish: (force: boolean, failed: boolean) => Promise<void>;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = (cn: string, en: string) => (zh ? cn : en);
  const dirty = useDocuments((s) => s.tabs.filter((tab) => tab.dirty).length);
  const saving = useDocuments((s) => s.tabs.some((tab) => tab.saving));
  const [confirm, ask] = useState(false);
  const [pending, setPending] = useState(false);
  const [failed, fail] = useState(request.failed);
  const [errorDetail, setErrorDetail] = useState(request.errorDetail ?? "");
  const active = request.busy || request.remote;
  const reasons: string[] = [];
  if ((request.activeTurns ?? 0) > 0) {
    reasons.push(
      zh
        ? `${request.activeTurns} 个运行中的 Agent 任务`
        : `${request.activeTurns} running agent turn(s)`,
    );
  }
  if ((request.pendingDecisions ?? 0) > 0) {
    reasons.push(zh ? request.pendingDecisions + " 个问题或审批待处理" : "Waiting for your answer or approval (" + request.pendingDecisions + ")");
  }
  if ((request.activePtys ?? 0) > 0) {
    reasons.push(
      zh
        ? `${request.activePtys} 个活跃终端会话`
        : `${request.activePtys} active terminal session(s)`,
    );
  }
  if (request.activeAutomation) {
    reasons.push(zh ? "自动化、插件写入或端口转发进行中" : "Automation, extension write or port forward active");
  }
  if (request.activeGit) {
    reasons.push(zh ? "Git 操作进行中" : "Git operation in progress");
  }
  if (request.scheduled) {
    reasons.push(zh ? "有已启用的定时任务或待发送消息" : "Scheduled jobs or queued messages");
  }
  if (request.remote) {
    reasons.push(zh ? "远程访问已开启" : "Remote access enabled");
  }
  const leave = async (force: boolean) => {
    if (pending || saving) return;
    setPending(true);
    try {
      await finish(force, !!failed);
    } catch (err) {
      fail(true);
      setErrorDetail(formatQuitErrorDetail(err));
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
      <div className="quit-summary" data-danger={confirm || failed || undefined}>
        <Icon size={22} aria-hidden="true" />
        <div>
          <h2>
            {failed
              ? t("无法确认后台状态", "Background status unavailable")
              : confirm
                ? t("正在执行的工作会中断", "Running work will be interrupted")
                : active
                  ? t("让工作在后台继续", "Keep working in the background")
                  : request.ask ? t("确认关闭窗口？","Close this window?") : t("有工作尚未保存","Unsaved changes")}
          </h2>
          <p>
            {failed
              ? request.instance
                ? t(
                    "可以仅关闭窗口，保留后台任务。强制终止会中断这台主机上的所有工作。",
                    "Close the window to keep work running. Force quit interrupts all work on this host.",
                  )
                : t(
                    "无法确认当前主机。可以仅关闭窗口，或返回工作区重连后再试。",
                    "Could not verify the host. Close the window only, or reconnect and try again.",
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
                  : request.ask ? t("没有检测到正在运行的任务。","No active tasks detected.") : t(
                      "返回工作区保存更改，或直接退出。",
                      "Return to the workspace to save changes, or quit now.",
                    )}
          </p>
          {failed && errorDetail && (
            <p className="font-mono-num text-[11px] text-[var(--text-muted)]" data-testid="quit-error-detail">
              {zh ? "原因：" : "Detail: "}
              {errorDetail}
            </p>
          )}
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
        {failed && request.instance && (
          <Action
            className="quit-stop"
            disabled={pending || saving}
            data-testid="quit-force-stop"
            onClick={() => void leave(true)}
          >
            <CircleStop size={15} />
            {t("强制终止并退出", "Force quit all")}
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
