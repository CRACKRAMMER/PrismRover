import { useEffect, useRef, useState } from "react";
import { ChevronDown, Smartphone, RefreshCw } from "lucide-react";
import type {
  ChartAction,
  ChartProjection,
  ChartShares,
} from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Choice } from "@/components/ui/Controls";
import { ChartRows } from "./ChartRows";
import "./chartSharing.css";

// The trusted host owns the device picker and the explicit final gesture.
// Extensions pass data, never a selected device or a raw transport handle.
export function ChartSharing({ chart }: { chart?: ChartProjection }) {
  const [open, show] = useState(false);
  const zh = store((s) => s.locale === "zh");
  const thread = store((s) => s.activeThreadId);
  const tree = store((s) => s.activeWorktreeId);
  const node = store((s) => s.activeNodeId);
  const access = store((s) => s.access);
  if (!thread || !tree || !node || access !== "control") return null;
  return (
    <section className="chart-share">
      <button type="button" aria-expanded={open} onClick={() => show(!open)}>
        <Smartphone size={15} />
        {zh ? "分享图表快照" : "Share chart snapshot"}
        <ChevronDown size={14} />
      </button>
      {open && (
        <SharePanel
          key={JSON.stringify([node, thread, tree, chart])}
          chart={chart}
          threadId={thread}
          worktreeId={tree}
          nodeId={node}
          zh={zh}
        />
      )}
    </section>
  );
}
function SharePanel({
  chart,
  threadId,
  worktreeId,
  nodeId,
  zh,
}: {
  chart?: ChartProjection;
  threadId: string;
  worktreeId: string;
  nodeId: string;
  zh: boolean;
}) {
  const transport = store((s) => s.transport);
  const [view, set] = useState<ChartShares>();
  const [deviceId, choose] = useState("");
  const [busy, wait] = useState(false);
  const [notice, say] = useState("");
  const alive = useRef(0);
  const running = useRef(false);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const scope = { threadId, worktreeId };
  function current() {
    const s = store.getState();
    return (
      s.transport === transport &&
      s.access === "control" &&
      s.activeNodeId === nodeId &&
      s.activeThreadId === threadId &&
      s.activeWorktreeId === worktreeId
    );
  }
  async function act(command: ChartAction = { ...scope, action: "list" }) {
    if (running.current || !current()) return;
    const seq = ++alive.current;
    running.current = true;
    wait(true);
    say("");
    try {
      const next = await transport.call("chart.share", command, { nodeId });
      if (seq !== alive.current || !current()) return;
      set(next);
      choose("");
      if (command.action === "publish") say(t("快照已分享", "Snapshot shared"));
      if (command.action === "withdraw")
        say(t("已撤回快照", "Snapshot withdrawn"));
    } catch {
      if (seq === alive.current) {
        set(undefined);
        choose("");
        say(
          t(
            "无法确认当前共享状态，请刷新后核对。",
            "Check the sharing status before retrying. Refresh the list.",
          ),
        );
      }
    } finally {
      if (seq === alive.current) {
        wait(false);
        running.current = false;
      }
    }
  }
  useEffect(() => {
    void act();
    const off = transport.on("chart.changed", (_, { nodeId: id }) => {
      if (id === nodeId && !running.current) void act();
    });
    return () => {
      off();
      alive.current++;
      running.current = false;
    };
  }, [transport, nodeId, threadId, worktreeId]);
  useEffect(() => {
    if (!view?.items.length) return;
    const timer = setTimeout(
      () => void act(),
      Math.max(
        200,
        Math.min(...view.items.map((i) => i.expiresAt - view.now)) + 50,
      ),
    );
    return () => clearTimeout(timer);
  }, [view]);
  const recipient = view?.devices.find((d) => d.id === deviceId);
  return (
    <div className="chart-share-panel" aria-busy={busy}>
      <div className="chart-share-row">
        <strong>{t("此会话的设备共享", "Device access for this chat")}</strong>
        <button
          type="button"
          disabled={busy}
          onClick={() => void act()}
          aria-label={t("刷新共享状态", "Refresh sharing")}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      {view && view.devices.length === 0 && (
        <p>
          {t(
            "请先在主机设置中配对设备。",
            "Pair a device in host settings first.",
          )}
        </p>
      )}
      {view &&
        view.devices.length > 0 &&
        (chart ? (
          <>
            <p>
              {chart.board} · {chart.title} · {chart.revision}
            </p>
            <ChartRows chart={chart} zh={zh} />
            <p>
              {t(
                "仅分享以上两列，30 分钟后失效。撤回后，设备已复制的内容仍会保留。",
                "Only these two columns are shared for 30 minutes. Copies already made stay on the device after withdrawal.",
              )}
            </p>
            <div className="chart-share-row">
              <Choice
                aria-label={t("接收设备", "Recipient device")}
                value={deviceId}
                disabled={busy}
                onChange={(e) => choose(e.target.value)}
              >
                <option value="">{t("选择接收设备", "Choose a device")}</option>
                {view.devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name} ·{" "}
                    {d.access === "view"
                      ? t("查看", "View")
                      : t("控制", "Control")}{" "}
                    · {d.id.slice(-6)}
                  </option>
                ))}
              </Choice>
              <button
                type="button"
                className="bi-primary"
                disabled={!recipient || busy}
                onClick={() =>
                  void act({
                    ...scope,
                    action: "publish",
                    deviceId,
                    generation: view.generation,
                    chart,
                  })
                }
              >
                {zh
                  ? "分享 " + chart.rows.length + " 行"
                  : "Share " + chart.rows.length + (chart.rows.length === 1 ? " row" : " rows")}
              </button>
            </div>
          </>
        ) : (
          <p>
            {t(
              "请先保存改动，选择有分类和数值的图表。最多 100 行、16 KiB。",
              "Save any changes and select a category and numeric chart. Up to 100 rows and 16 KiB.",
            )}
          </p>
        ))}
      {view?.items.map((item) => (
        <div className="chart-share-row" key={item.id}>
          <span>
            {view.devices.find((d) => d.id === item.deviceId)?.name} ·{" "}
            {item.deviceId.slice(-6)} · {item.title} ·{" "}
            {t("截止 ", "Until ")}{new Date(item.expiresAt).toLocaleTimeString(zh ? "zh-CN":"en-US",{hour:"2-digit",minute:"2-digit"})}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void act({
                ...scope,
                action: "withdraw",
                generation: view.generation,
                snapshotId: item.id,
              })
            }
          >
            {t("撤回", "Withdraw")}
          </button>
        </div>
      ))}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
