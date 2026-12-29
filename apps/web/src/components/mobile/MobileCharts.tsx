import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChartColumn,
  MessageSquarePlus,
  RefreshCw,
} from "lucide-react";
import { quoteChart } from "./quoteChart";
import type {
  ChartView,
  ChartProjection,
  ContextAttachment,
} from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Choice } from "../ui/Controls";
import { ChartRows } from "@/platform/ChartRows";

type Preview = ChartView & { snapshotId?: string; key: string };

// Lists only while the review tab is active. Page background, role changes,
// disconnect and expiry all clear rendered values. No durable client cache.
export function useDeviceCharts(enabled: boolean) {
  const threadId = store((s) => s.activeThreadId);
  const worktreeId = store((s) => s.activeWorktreeId);
  const nodeId = store((s) => s.activeNodeId);
  const online = store((s) =>
    s.nodes.some((n) => n.id === s.activeNodeId && n.status === "online"),
  );
  const access = store((s) => s.access);
  const transport = store((s) => s.transport);
  const zh = store((s) => s.locale === "zh");
  const [data, set] = useState<Preview>();
  const [error, notice] = useState("");
  const [busy, wait] = useState(false);
  const version = useRef(0);
  const key =
    enabled && online && threadId && nodeId && worktreeId
      ? JSON.stringify([threadId, worktreeId, nodeId, access])
      : "";
  const view = key && key === data?.key ? data : undefined;
  const t = (cn: string, en: string) => (zh ? cn : en);
  function current() {
    const s = store.getState();
    return (
      s.transport === transport &&
      s.activeNodeId === nodeId &&
      s.activeThreadId === threadId &&
      s.activeWorktreeId === worktreeId &&
      s.access === access &&
      !document.hidden &&
      s.nodes.some((n) => n.id === nodeId && n.status === "online")
    );
  }
  async function load(snapshotId?: string, copy?: string | null) {
    const seq = ++version.current;
    const quoting = copy !== undefined;
    if (
      !key ||
      !nodeId ||
      !threadId ||
      !worktreeId ||
      !current() ||
      (quoting && access !== "control")
    )
      return;
    wait(true);
    notice("");
    try {
      const result = await transport.call(
        "chart.snapshots",
        { worktreeId, threadId, snapshotId },
        { nodeId, timeoutMs: 8000 },
      );
      if (seq !== version.current || !current()) return;
      if (quoting && result.chart) {
        // A copy is explicit. Re-check both the host grant and the active chat
        // before inserting into the normal document flow. Never auto-submit.
        const chart = selectRows(result.chart, copy);
        if (!chart.rows.length) throw Error();
        const attachment: ContextAttachment = {
          type: "external",
          label: chart.title + " · " + t("快照", "Snapshot"),
          snippet: JSON.stringify(chart, null, 2),
        };
        quoteChart(
          threadId,
          attachment,
          current,
          t(
            "无法引用快照，请回到看板刷新后重试。",
            "Could not insert this snapshot. Refresh the board and try again.",
          ),
        );
        return;
      }
      set({ ...result, key, snapshotId });
    } catch {
      if (seq !== version.current) return;
      set(undefined);
      notice(
        t(
          "快照已失效或连接中断，请刷新。",
          "Snapshot expired or connection lost. Refresh to check.",
        ),
      );
    } finally {
      if (seq === version.current) wait(false);
    }
  }
  useEffect(() => {
    function refresh() {
      ++version.current;
      set(undefined);
      notice("");
      wait(false);
      if (key && !document.hidden) void load();
    }
    refresh();
    if (!key) return;
    const off = transport.on("chart.changed", (_, { nodeId: id }) => {
      if (id === nodeId) refresh();
    });
    const role = transport.on("device.accessChanged", (_, { nodeId: id }) => {
      if (id === nodeId) refresh();
    });
    document.addEventListener("visibilitychange", refresh);
    return () => {
      version.current++;
      off();
      role();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [key, transport]);
  useEffect(() => {
    if (!view?.items.length) return;
    const timeout = setTimeout(
      () => {
        set(undefined);
        void load();
      },
      Math.max(0, Math.min(...view.items.map((i) => i.expiresAt - view.now))),
    );
    return () => clearTimeout(timeout);
  }, [view]);
  return { view, busy, load, error, zh, control: access === "control" };
}
function selectRows(chart: ChartProjection, filter: string | null) {
  return filter === null
    ? chart
    : { ...chart, rows: chart.rows.filter((r) => r.label === filter) };
}
export function MobileCharts({
  model,
}: {
  model: ReturnType<typeof useDeviceCharts>;
}) {
  const { view, busy, load, error, zh, control } = model;
  const t = (cn: string, en: string) => (zh ? cn : en);
  const chart = view?.chart;
  const id = view?.snapshotId;
  const item = view?.items.find((i) => i.id === id);
  const [filter, choose] = useState<string | null>(null);
  const labels = chart ? [...new Set(chart.rows.map((r) => r.label))] : [];
  const selected = chart && selectRows(chart, filter);
  const when = (ms: number) =>
    new Date(ms).toLocaleTimeString(zh ? "zh-CN" : "en-US", {
      hour: "2-digit",
      minute: "2-digit",
    });
  return (
    <section
      className="chart-inbox"
      aria-busy={busy}
      aria-label={t("共享看板", "Shared boards")}
    >
      <div className="chart-share-row">
        {chart ? (
          <button onClick={() => void load()}>
            <ArrowLeft size={15} />
            {t("所有快照", "All snapshots")}
          </button>
        ) : (
          <strong>{t("此会话的快照", "Shared in this chat")}</strong>
        )}
        <button
          type="button"
          aria-label={t("刷新快照", "Refresh snapshots")}
          onClick={() => void load()}
          disabled={busy}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {error ? (
        <p role="status">{error}</p>
      ) : !busy && !view?.items.length ? (
        <p>
          {t(
            "此会话暂无可查看的快照。",
            "No snapshots are available for this chat.",
          )}
        </p>
      ) : null}
      {chart && item && selected ? (
        <article>
          <p>
            {chart.board} · {chart.revision}
          </p>
          <h2>{chart.title}</h2>
          <p>
            {t(
              "只读快照 · 筛选仅在本机生效",
              "Read-only snapshot · Filters stay on this device",
            )}
          </p>
          {labels.length <= 5 ? (
            <div
              className="chart-filters"
              role="group"
              aria-label={chart.category}
            >
              <button
                aria-pressed={filter === null}
                onClick={() => choose(null)}
              >
                {t("全部", "All")}
              </button>
              {labels.map((v) => (
                <button
                  key={v}
                  aria-pressed={filter === v}
                  onClick={() => choose(v)}
                >
                  {v}
                </button>
              ))}
            </div>
          ) : (
            <Choice
              aria-label={chart.category}
              value={filter ?? ""}
              onChange={(e) => choose(e.target.value || null)}
            >
              <option value="">{t("全部", "All")}</option>
              {labels.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </Choice>
          )}
          <ChartRows chart={selected} zh={zh} />
          <p>
            {t("共享于 ", "Shared at ")}
            {when(item.createdAt)} · {t("截止 ", "Expires at ")}
            {when(item.expiresAt)}
          </p>
          {control && (
            <>
              <button
                type="button"
                disabled={busy || !selected.rows.length}
                onClick={() => void load(id, filter)}
              >
                <MessageSquarePlus size={16} />
                {zh
                  ? "引用当前 " + selected.rows.length + " 行"
                  : "Reference " + selected.rows.length + (selected.rows.length === 1 ? " row" : " rows")}
              </button>
              <p>
                {t(
                  "会在草稿中保留副本，发送前可移除。",
                  "This adds a copy to your draft. You can remove it before sending.",
                )}
              </p>
            </>
          )}
        </article>
      ) : (
        view?.items.map((i) => (
          <button
            key={i.id}
            type="button"
            className="chart-open"
            disabled={busy}
            onClick={() => void load(i.id)}
          >
            <ChartColumn size={18} />
            <span>
              <strong>{i.title}</strong>
              <small>
                {i.board} · {i.count} {t("行", i.count === 1 ? "row" : "rows")} · {when(i.createdAt)}
              </small>
            </span>
          </button>
        ))
      )}
    </section>
  );
}
