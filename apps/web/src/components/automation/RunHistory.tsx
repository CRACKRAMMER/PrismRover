import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CalendarClock,
  ChevronRight,
  Clock3,
  ListChecks,
  RefreshCw,
  Users,
  Zap,
} from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { connectedHost } from "@/store/hostStatus.logic";
import { useV2Store } from "@/store/useV2Store";
import { Action, Field } from "../ui/Controls";
import { WorkflowRunCard } from "./WorkflowRunCard";
import { mergeRun, type Run } from "./workflow.logic";
import {
  activityRows,
  emptyActivity,
  type ActivityIndex,
  type ActivityRow,
} from "./activity.logic";
import "./workflow.css";
import type { RoverTransport } from "@/transport";
import { displayTriggerTime } from "./triggers.logic";

type Snapshot = { index: ActivityIndex; at: number; failed: boolean };
type Navigation = {
  data?: Snapshot;
  top: number;
  limit: number;
  query: string;
  runId?: string;
  role: string;
};
const nav = new WeakMap<RoverTransport, Navigation>();
const rowIcons = {
  workflow: ListChecks,
  swarm: Users,
  job: Clock3,
  trigger: Zap,
  clock: CalendarClock,
};

function RunDetails({ id, back }: { id: string; back: () => void }) {
  const zh = store((s) => s.locale === "zh");
  const node = store(connectedHost);
  const host = store((s) => s.transport);
  const control = store((s) => s.access === "control");
  const [item, show] = useState<Run>();
  const [revision, reload] = useState(0);
  const [failed, fail] = useState(false);
  const [busy, wait] = useState(false);
  const focus = useRef<HTMLButtonElement>(null);
  useEffect(() => focus.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    let dead = false;
    show(undefined);
    fail(false);
    if (!node) return;
    const current = () =>
      !dead && host === store.getState().transport && node === connectedHost(store.getState());
    const update = (view: Run) => {
      if (current() && view?.run?.id === id)
        show((previous) => (previous ? mergeRun([previous], view)[0] : view));
    };
    const off = host.on("workflow.updated", (view, meta) => {
      if (meta.nodeId === node && view?.run?.id === id) update(view);
    });
    wait(true);
    void host
      .call("workflow.runs", { runId: id })
      .then(({ runs }) => {
        const view = runs.find((v) => v.run.id === id);
        if (!view) throw Error();
        update(view);
      })
      .catch(() => {
        if (current()) fail(true);
      })
      .finally(() => {
        if (current()) wait(false);
      });
    return () => {
      dead = true;
      off();
    };
  }, [node, host, id, revision]);
  return (
    <section className="workflow-studio" data-testid="run-details">
      <button type="button" className="auto-back" ref={focus} onClick={back}>
        <ArrowLeft size={15} />
        {zh ? "返回运行记录" : "Back to runs"}
      </button>
      {!node || failed ? (
        <div role="alert" className="flow-line">
          {zh ? "未能确认这条记录的最新状态。" : "Could not verify the latest state."}
          <Action className="wb-secondary" disabled={!node} onClick={() => reload((n) => n + 1)}>
            {zh ? "重试" : "Retry"}
          </Action>
        </div>
      ) : item ? (
        <WorkflowRunCard
          key={id + "." + item.run.activeRequestId}
          item={item}
          focused
          checking={busy}
          canAct={control && !busy}
          update={(view) => {
            if (view.run.id === id) show((prev) => (prev ? mergeRun([prev], view)[0] : view));
          }}
        />
      ) : (
        <p role="status">{zh ? "正在读取步骤…" : "Loading steps…"}</p>
      )}
    </section>
  );
}

// The index is tied to a bound transport and permission, never a path or
// project name. Drop it on revocation. Detail payloads are never cached.
export function RunHistory({ open }: { open: (item: ActivityRow) => void }) {
  const host = store((s) => s.transport);
  const role = store((s) => s.access + "/" + s.canManageAgents);
  const revoked = store((s) => s.connectionState.phase === "unauthorized");
  const entry = useMemo(() => {
    const saved = nav.get(host);
    if (saved && saved.role === role && !revoked) return saved;
    const fresh: Navigation = { top: 0, limit: 24, query: "", role };
    if (revoked) nav.delete(host);
    else nav.set(host, fresh);
    return fresh;
  }, [host, role, revoked]);
  if (revoked)
    return (
      <p role="alert">
        {store.getState().locale === "zh" ? "请重新连接主机" : "Reconnect to the host"}
      </p>
    );
  return <Runs key={role} initial={entry} open={open} />;
}

function Runs({ initial, open }: { initial: Navigation; open: (item: ActivityRow) => void }) {
  const zh = store((s) => s.locale === "zh"),
    t = (a: string, b: string) => (zh ? a : b);
  const host = store((s) => s.transport);
  const node = store(connectedHost);
  const name = store((s) => s.nodes.find((n) => n.id === s.activeNodeId)?.name);
  const projects = store((s) => s.repos);
  const jobs = store((s) => s.desk?.jobs);
  const triggers = useV2Store((s) => s.automationTriggers);
  const [shown, display] = useState(initial.limit);
  const [query, search] = useState(initial.query);
  const [detail, select] = useState(initial.runId);
  const [loading, wait] = useState(false);
  const [retry, refresh] = useState(0);
  const [snap, apply] = useState(initial.data);
  const list = useRef<HTMLDivElement>(null);
  const restored = useRef(false);
  useEffect(() => {
    if (!node || detail) return;
    let dead = false,
      loading = false,
      dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () =>
      !dead && store.getState().transport === host && connectedHost(store.getState()) === node;
    const queue = () => {
      if (!current()) return;
      dirty = true;
      if (!timer && !loading && document.visibilityState !== "hidden")
        timer = setTimeout(read, 160);
    };
    async function read() {
      timer = undefined;
      if (!current()) return;
      dirty = false;
      loading = true;
      wait(true);
      try {
        const [flows, teams, rules] = await Promise.allSettled([
          host.call("workflow.activity", undefined),
          host.call("swarm.list", undefined),
          host.call("workflow.scheduleStatus", {}),
        ]);
        if (!current()) return;
        const prev = initial.data?.index ?? emptyActivity;
        const index: ActivityIndex = {
          runs: flows.status === "fulfilled" ? flows.value.runs : prev.runs,
          definitions: flows.status === "fulfilled" ? flows.value.definitions : prev.definitions,
          swarms: teams.status === "fulfilled" ? teams.value.swarms : prev.swarms,
          clocks: rules.status === "fulfilled" ? rules.value.schedules : prev.clocks,
        };
        const failed =
          flows.status === "rejected" || teams.status === "rejected" || rules.status === "rejected";
        const value = { index, at: failed ? (initial.data?.at ?? 0) : Date.now(), failed };
        initial.data = value;
        apply(value);
      } finally {
        loading = false;
        if (current()) {
          if (dirty) queue();
          else wait(false);
        }
      }
    }
    const off = [
      host.on("workflow.updated", (_, meta) => {
        if (meta.nodeId === node) queue();
      }),
      host.on("automation.changed", (_, meta) => {
        if (meta.nodeId === node) queue();
      }),
      host.on("swarm.updated", (_, meta) => {
        if (meta.nodeId === node) queue();
      }),
    ];
    const visible = () => {
      if (document.visibilityState === "visible") queue();
    };
    document.addEventListener("visibilitychange", visible);
    void read();
    return () => {
      dead = true;
      clearTimeout(timer);
      off.forEach((remove) => remove());
      document.removeEventListener("visibilitychange", visible);
    };
  }, [node, host, initial, detail, retry]);
  const { rows, next } = useMemo(
    () => activityRows(snap?.index ?? emptyActivity, triggers, jobs ?? [], zh),
    [snap, jobs, triggers, zh],
  );
  const byRepo = new Map(projects.map((p) => [p.id, p.name]));
  const matches = (r: ActivityRow) =>
    [r.title, r.state, r.detail, byRepo.get(r.repoId ?? "")]
      .join(" ")
      .toLowerCase()
      .includes(query.toLowerCase().trim());
  const results = rows.filter(matches),
    upcoming = next.filter(matches);
  useLayoutEffect(() => {
    if (!list.current || detail || !snap) return;
    const scroller = list.current.closest(".orchestration-scroll");
    if (!scroller) return;
    if (!restored.current) {
      scroller.scrollTop = initial.top;
      restored.current = true;
    }
    const remember = () => {
      initial.top = scroller.scrollTop;
    };
    scroller.addEventListener("scroll", remember, { passive: true });
    return () => scroller.removeEventListener("scroll", remember);
  }, [detail, !!snap, initial]);
  if (detail)
    return (
      <RunDetails
        key={detail}
        id={detail}
        back={() => {
          restored.current = false;
          initial.runId = undefined;
          select(undefined);
        }}
      />
    );
  const row = (item: ActivityRow) => {
    const Icon = rowIcons[item.type];
    const schedule = item.priority === "next";
    const at = item.time ? displayTriggerTime(item.time / 1000, zh ? "zh" : "en") : "";
    const repo = byRepo.get(item.repoId ?? "");
    return (
      <button
        key={item.key}
        type="button"
        className="activity-row"
        disabled={!node}
        data-status={item.priority}
        data-kind={item.type}
        onClick={() => {
          if (!connectedHost(store.getState()) || store.getState().transport !== host) return;
          if (item.type === "workflow") {
            initial.runId = item.id;
            select(item.id);
            const pane = list.current?.closest(".orchestration-scroll");
            if (pane) {
              initial.top = pane.scrollTop;
              pane.scrollTop = 0;
            }
          } else open(item);
        }}
      >
        <span className="activity-icon">
          <Icon size={18} />
        </span>
        <span className="activity-title">
          <strong>{item.title}</strong>
          <small>{[item.detail, repo ?? name, at].filter(Boolean).join(" · ")}</small>
        </span>
        <span className="activity-status">
          {schedule && item.time < Date.now() ? t("已到时间", "Due") : item.state}
        </span>
        <ChevronRight size={14} />
      </button>
    );
  };
  return (
    <div ref={list} className="activity-list" data-testid="run-history">
      <div className="activity-intro">
        <p>
          {[
            name,
            t("查看近期运行，处理待确认的步骤。", "Check recent runs and respond to requests."),
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
        <Action
          className="auto-back"
          disabled={!node || loading}
          aria-label={t("刷新运行记录", "Refresh runs")}
          onClick={() => {
            refresh((n) => n + 1);
            void store.getState().refreshDesk();
            void useV2Store.getState().refreshAutomationTriggers();
          }}
        >
          <RefreshCw size={15} className={node && loading ? "animate-spin" : ""} />
        </Action>
      </div>
      {(!node || snap?.failed) && (
        <p role="status">
          {!node
            ? t("主机离线，显示上次读取的记录。", "Host offline. Showing the last known records.")
            : t(
                "部分记录未能更新，请刷新或检查主机版本。",
                "Some records are unavailable. Refresh or check the host version.",
              )}
          {snap?.at ? " " + new Date(snap.at).toLocaleString() : ""}
        </p>
      )}
      {!snap && node && <p role="status">{t("正在读取运行记录…", "Loading runs…")}</p>}
      {(rows.length + next.length > 7 || query) && (
        <Field
          type="search"
          value={query}
          className="activity-search"
          aria-label={t("筛选运行记录", "Filter runs")}
          placeholder={t("按名称、状态或项目筛选", "Filter by name, status or project")}
          onChange={(e) => {
            initial.query = e.target.value;
            search(initial.query);
            display((initial.limit = 24));
          }}
        />
      )}
      {results.slice(0, shown).map(row)}
      {results.length > shown && (
        <Action className="wb-secondary" onClick={() => display((initial.limit = shown + 24))}>
          {t("显示更多", "Show more")}
        </Action>
      )}
      {!results.length && !upcoming.length && snap && !snap.failed && (
        <div className="activity-empty">
          <ListChecks size={26} />
          <strong>
            {query ? t("没有匹配的记录", "No matching runs") : t("暂无运行记录", "No runs yet")}
          </strong>
          {!query && (
            <p>
              {t(
                "工作流会依次执行步骤，Swarm 会让多个助手共同完成目标。",
                "Use a workflow for defined steps, or Swarm for a shared goal.",
              )}
            </p>
          )}
        </div>
      )}
      {!!upcoming.length && (
        <section>
          <h2>{t("接下来", "Up next")}</h2>
          {upcoming.map(row)}
        </section>
      )}
    </div>
  );
}
