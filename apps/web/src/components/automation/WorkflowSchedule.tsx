import { useEffect, useRef, useState } from "react";
import {
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Pause,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import type {
  DurableWorkflowView,
  WorkflowClock,
  WorkflowClockEdit,
  WorkflowClockStatus,
  WorkflowSchedules,
  WorkflowSlot,
} from "@prism-rover/protocol";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { Action, Choice, Field } from "@/components/ui/Controls";
import {
  canSchedule,
  formFor,
  noteFor,
  settings,
  type Form,
  type Frequency,
} from "./schedule.logic";
import "./schedule.css";

type EditArgs = Parameters<typeof settings>[0];
type Preview = { key: string; consent: string; next: WorkflowSlot[] };
const frequencies: [Frequency, string, string][] = [
  ["once", "一次", "Once"],
  ["daily", "每天", "Daily"],
  ["weekly", "每周", "Weekly"],
  ["cron", "自定义 Cron", "Custom cron"],
  ["head", "Git 提交变化", "Commit change"],
  ["file", "文件变化", "File change"],
];

export function useScheduleBook(enabled: boolean, revision: number) {
  const transport = useStore((s) => s.transport);
  const [book, set] = useState<WorkflowSchedules>();
  const [statuses, show] = useState<WorkflowClockStatus[]>([]);
  const [tick, refresh] = useState(0);
  const controller = useStore(s => s.access==="control");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const serial = useRef(0);
  const current = () => useStore.getState().transport === transport;
  useEffect(() => {
    if (!enabled) set(undefined);
    else show([]);
    const load = async () => {
      const ticket = ++serial.current;
      try {
        if (enabled) {
          const value = await transport.call("workflow.schedules", {});
          if (ticket === serial.current && current()) set(value);
        } else {
          const value=await transport.call("workflow.scheduleStatus",{});
          if (ticket===serial.current && current()) show(value.schedules);
        }
      } catch {
        if (ticket === serial.current && current()) { set(undefined); show([]); }
      }
    };
    void load();
    const off = transport.on("workflow.updated", (_, meta) => {
      if (meta.nodeId === useStore.getState().activeNodeId) void load();
    });
    const updated = transport.on("automation.changed", ({scope},meta)=>{
      if(scope==="workflow" && current() && meta.nodeId===useStore.getState().activeNodeId) void load();
    });
    return () => {
      serial.current++;
      off();
      updated();
    };
  }, [transport, enabled, revision, tick]);
  async function pause(row:WorkflowClockStatus){
    if (!current() || !controller || enabled || busy || row.state!=="active") return;
    wait(true);
    try {
      await transport.call("workflow.pauseSchedule",{workflowId:row.workflowId,expectedRevision:row.revision});
    } catch(error) {
      if(current()) useStore.getState().showToast(String(error),"error");
    } finally {
      if(current()) {wait(false);refresh(i=>i+1);}
    }
  }
  async function command(
    args:
      | WorkflowClockEdit
      | { op: "pause"; expectedRevision: number; workflowId: string }
      | {
          op: "verify";
          runId: string;
          stepId: string;
          worktreeId: string;
          output: string;
          observed: "absent" | "seen";
        },
  ) {
    if (!current() || busy || !enabled || !book) return;
    wait(true);
    fail("");
    try {
      const value = await transport.call("workflow.schedule", args);
      if (!current()) return;
      if ("schedules" in value) {
        serial.current++;
        set(value);
      }
      return value;
    } catch (e) {
      if (current()) fail(e instanceof Error ? e.message : String(e));
    } finally {
      wait(false);
    }
  }
  return { book, statuses, pause, controller, busy, error, command, clear: () => fail("") };
}
type Book = ReturnType<typeof useScheduleBook>;

export function RemoteScheduleLine({id,controller:c,zh}:{id:string; controller:Book; zh:boolean}) {
  const row=c.statuses.find(s=>s.workflowId===id);
  if (!row) return null;
  const state={
    active:zh?"已启用":"Active",paused:zh?"已暂停":"Paused",
    needsReview:zh?"请在主机上重新确认":"Review on host",completed:zh?"已完成":"Completed"
  }[row.state];
  return <div className="flow-clock"><div className="flow-actions">
    <CalendarClock size={14} />
    <span className="flow-spacer">{zh?"自动执行":"Schedule"} · {state}
      {row.next?.[0] && <small>{new Date(row.next[0].utc*1000).toLocaleString()}</small>}
    </span>
    {c.controller && row.state==="active" &&
      <Action variant="outlined" size="small" disabled={c.busy} onClick={()=>void c.pause(row)}>
        <Pause size={14}/>{zh?"暂停":"Pause"}
      </Action>}
  </div></div>;
}

export function UnconfirmedWrites({
  controller: c,
  zh,
}: {
  controller: Book;
  zh: boolean;
}) {
  const trees = useStore((s) => s.worktrees);
  const pending = c.book?.pending ?? [];
  return (
    <>
      {pending.length > 0 && (
        <aside className="flow-receipts">
          <div className="flow-line">
            <TriangleAlert size={16} />
            <strong>{zh ? "导出结果待核对" : "Unconfirmed exports"}</strong>
          </div>
          <small>
            {zh
              ? "请先在工作区核对文件。确认只更新回执，不会写入或重试。"
              : "Inspect the output first. Confirmation records the result without retrying the write."}
          </small>
          {pending.map(({ runId, stepId, worktreeId, output }) => {
            const args = {
              op: "verify",
              runId,
              stepId,
              worktreeId,
              output,
            } as const;
            return (
              <div className="flow-actions" key={runId + "." + stepId}>
                <div className="flow-spacer">
                  <strong>{output}</strong>
                  <small>
                    {trees.find((t) => t.id === worktreeId)?.name ?? worktreeId}{" "}
                    · {runId}
                  </small>
                </div>
                <Action
                  variant="outlined"
                  disabled={c.busy}
                  onClick={() => void c.command({ ...args, observed: "seen" })}
                >
                  {zh ? "已找到" : "File present"}
                </Action>
                <Action
                  variant="outlined"
                  disabled={c.busy}
                  onClick={() =>
                    void c.command({ ...args, observed: "absent" })
                  }
                >
                  {zh ? "未生成" : "File absent"}
                </Action>
              </div>
            );
          })}
        </aside>
      )}
      {c.error && (
        <p role="alert" className="flow-error">
          {c.error}
        </p>
      )}
    </>
  );
}

export function ScheduleLine({
  workflow: w,
  tree,
  controller: c,
  zh,
}: {
  workflow: DurableWorkflowView;
  tree?: string;
  controller: Book;
  zh: boolean;
}) {
  const clock = c.book?.schedules.find((s) => s.workflowId === w.id);
  const eligible = w.enabled && canSchedule(w.steps);
  const [open, expand] = useState(false);
  const label = clock
    ? {
        paused: zh ? "已暂停" : "Paused",
        needsReview: zh ? "待复核" : "Review schedule",
        completed: zh ? "已执行一次" : "Once · ended",
        active: clock.next?.[0]
          ? (zh ? "下次 " : "Next ") + clock.next[0].label.replace("T", " ")
          : zh
            ? "监听中"
            : "Watching",
      }[clock.state]
    : zh
      ? "定时与触发"
      : "Schedule";
  if (!c.book || (!eligible && !clock)) return null;
  const note = noteFor(clock?.note ?? "", zh);
  return (
    <div className="flow-clock">
      <div className="flow-actions">
        <Action
          variant="text"
          aria-expanded={open}
          disabled={!eligible || c.busy}
          onClick={() => {
            c.clear();
            expand(!open);
          }}
        >
          <CalendarClock size={15} />
          {label}
          {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </Action>
        {note && <small>{note}</small>}
        <span className="flow-spacer" />
        {clock?.state === "active" && (
          <Action
            variant="outlined"
            disabled={c.busy}
            onClick={() =>
              void c.command({
                op: "pause",
                workflowId: w.id,
                expectedRevision: clock.revision,
              })
            }
          >
            <Pause size={13} />
            {zh ? "暂停" : "Pause"}
          </Action>
        )}
      </div>
      {open &&
        eligible &&
        (tree ? (
          <Editor
            key={JSON.stringify([tree, w.version, clock?.revision])}
            close={() => expand(false)}
            tree={tree}
            workflow={w}
            clock={clock}
            controller={c}
            zh={zh}
          />
        ) : (
          <small>{zh ? "请先选择运行工作树" : "Select a checkout first"}</small>
        ))}
    </div>
  );
}
function Editor({
  tree,
  workflow: w,
  clock,
  controller: c,
  close,
  zh,
}: {
  tree: string;
  workflow: DurableWorkflowView;
  clock?: WorkflowClock;
  controller: Book;
  close: () => void;
  zh: boolean;
}) {
  const [f, set] = useState(() =>
    formFor(
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      clock?.settings,
    ),
  );
  const [preview, review] = useState<Preview>();
  const profiles = useStore((s) => s.apiProfiles);
  const t = (cn: string, en: string) => (zh ? cn : en);
  const releases = w.steps.filter((s) => s.flow?.action?.type === "analyze");
  const change = (patch: Partial<EditArgs>) => {
    review(undefined);
    c.clear();
    set((prev) => ({ ...prev, ...patch, releases: patch.releases ?? [] }));
  };
  const event = f.frequency === "head" || f.frequency === "file";
  const plan = settings(f);
  const key = JSON.stringify([w.id, w.version, tree, plan]);
  const ok = preview?.key === key;
  const submit = async () => {
    if (!plan) return;
    const result = await c.command({
      op: ok ? "arm" : "preview",
      consent: ok ? preview?.consent : undefined,
      workflowId: w.id,
      expectedVersion: w.version ?? 1,
      expectedRevision: clock?.revision ?? 0,
      worktreeId: tree,
      settings: plan,
    });
    if (!result) {
      review(undefined);
      return;
    }
    if ("consent" in result) review({ ...result, key });
    else close();
  };
  const limit = (
    field: "maxRunsPerHour" | "maxModelCallsPerHour",
    label: string,
    max: number,
  ) => (
    <label>
      {label}
      <Field
        type="number"
        aria-label={label}
        min={1}
        max={max}
        value={f[field] || ""}
        onChange={(e) => change({ [field]: Number(e.target.value) })}
      />
    </label>
  );
  return (
    <fieldset
      disabled={c.busy}
      className="clock-editor"
      aria-label={t("触发条件", "Trigger settings")}
    >
      <div className="clock-inputs">
        <label>
          {t("触发条件", "Trigger")}
          <Choice
            aria-label={t("触发条件", "Trigger")}
            value={f.frequency}
            onChange={(e) =>
              change({ frequency: e.target.value as Form["frequency"] })
            }
          >
            {frequencies.map(([id, cn, en]) => (
              <option value={id} key={id}>
                {t(cn, en)}
              </option>
            ))}
          </Choice>
        </label>
        {f.frequency === "file" ? (
          <label>
            {t("项目根目录文件", "File in project root")}
            <Field
              value={f.path}
              placeholder="sales.csv"
              onChange={(e) => change({ path: e.target.value })}
            />
          </label>
        ) : f.frequency === "cron" ? (
          <label>
            {t("分 时 日 月 周", "Minute · hour · day · month · weekday")}
            <Field
              value={f.expression}
              onChange={(e) => change({ expression: e.target.value })}
            />
          </label>
        ) : f.frequency === "once" ? (
          <label>
            {t("当地日期和时间", "Local date and time")}
            <Field
              type="datetime-local"
              value={f.at}
              onChange={(e) => change({ at: e.target.value })}
            />
          </label>
        ) : (
          !event && (
            <label>
              {t("时间", "Time")}
              <Field
                type="time"
                value={f.time}
                onChange={(e) => change({ time: e.target.value })}
              />
            </label>
          )
        )}
        {!event && (
          <label>
            {t("时区", "Time zone")}
            <Field
              aria-label={t("时区", "Time zone")}
              value={f.zone}
              onChange={(e) => change({ zone: e.target.value })}
            />
          </label>
        )}
      </div>
      {f.frequency === "weekly" && (
        <div
          role="group"
          className="clock-days"
          aria-label={t("重复日期", "Days")}
        >
          {[1, 2, 3, 4, 5, 6, 0].map((day) => (
            <button
              type="button"
              key={day}
              aria-pressed={f.days.includes(day)}
              onClick={() =>
                change({
                  days: f.days.includes(day)
                    ? f.days.filter((d) => d !== day)
                    : [...f.days, day],
                })
              }
            >
              {zh
                ? "日一二三四五六"[day]
                : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][day]}
            </button>
          ))}
        </div>
      )}
      <div className="clock-inputs">
        {!event && (
          <label>
            {t("错过时", "Missed runs")}
            <Choice
              aria-label={t("错过时", "Missed runs")}
              value={f.missed}
              onChange={(e) =>
                change({ missed: e.target.value as Form["missed"] })
              }
            >
              <option value="skip">{t("跳过", "Skip")}</option>
              <option value="latest">
                {t("仅补最近一次", "Catch up once")}
              </option>
            </Choice>
          </label>
        )}
        {limit("maxRunsPerHour", t("每小时运行上限", "Runs / hour"), 60)}
        {releases.length > 0 &&
          limit(
            "maxModelCallsPerHour",
            t("每小时模型调用上限", "Calls / profile / hour"),
            12,
          )}
      </div>
      {releases.map((step) => (
        <div className="clock-grant" key={step.id}>
          <strong>
            {step.title} ·{" "}
            {profiles.find((p) => p.id === step.profileId)?.name ??
              step.profileId}{" "}
            / {step.model}
          </strong>
          <small>{step.prompt}</small>
          {f.frequency !== "once" && (
            <label className="flow-check">
              <input
                type="checkbox"
                checked={f.releases.includes(step.id)}
                onChange={(e) =>
                  change({
                    releases: e.target.checked
                      ? [...f.releases, step.id]
                      : f.releases.filter((v) => v !== step.id),
                  })
                }
              />
              {t(
                "仅此版本，允许定期发送上述指令、渠道和当期合计",
                "For this version, allow recurring release of these instructions, channel and current total",
              )}
            </label>
          )}
        </div>
      ))}
      <small>
        <ShieldCheck size={14} />{" "}
        {event
          ? t(
              "只检测变化，不将文件内容插入指令。",
              "Changes trigger a run. File contents never form instructions.",
            )
          : t(
              "按所选时区执行。重复时刻取首次。",
              "Uses this time zone. Repeated times run once.",
            )}{" "}
        {releases.length > 0 && f.releases.length < releases.length
          ? t("未授权的分析将逐次询问。", "Other analyses require review. ")
          : ""}
        {w.steps.some((s) => s.flow?.action?.type === "biExport") &&
          t("导出始终需要单次确认。", "Each export needs review.")}
      </small>
      {ok && preview && (
        <div className="clock-preview" role="status">
          <strong>
            {event
              ? t("从启用时开始监听", "Watch from activation")
              : t("下次运行", "Upcoming runs")}
          </strong>
          {preview.next.map((slot) => (
            <span key={slot.utc}>
              {slot.label.replace("T", " ")}
              {slot.skipped > 0
                ? " · " + t("已跳过夏令时空档", "DST gap skipped")
                : ""}
            </span>
          ))}
        </div>
      )}
      {c.error && <p className="flow-error">{c.error}</p>}
      <div className="flow-actions">
        <span className="flow-spacer" />
        <Action variant="text" disabled={c.busy} onClick={close}>
          {t("取消", "Cancel")}
        </Action>
        <Action
          variant={ok ? "solid" : "outlined"}
          disabled={!plan || c.busy}
          onClick={() => void submit()}
        >
          {ok ? (
            <>
              <Check size={15} />
              {t("确认并启用", "Confirm and enable")}
            </>
          ) : (
            t("预览触发", "Preview trigger")
          )}
        </Action>
      </div>
    </fieldset>
  );
}
