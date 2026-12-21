import { FolderAction } from "./Folders";
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Archive,
  CalendarClock,
  Ellipsis,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import type { Thread, Schedule } from "@prism-rover/protocol";
import { Action, Field, Choice, TextField } from "../ui/Controls";
import { editDesk } from "@/store/outbox";
import { Modal } from "../ui/Modal";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { createPortal } from "react-dom";

export function SessionRow({
  thread,
  children,
}: {
  thread: Thread;
  children: ReactNode;
}) {
  const zh = store((s) => s.locale === "zh"),
    desk = store((s) => s.desk),
    view = store((s) => s.access === "view");
  const [menu, show] = useState<{ anchor: HTMLElement; page: string } | null>(
    null,
  );
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useAnchoredMenu(menu, () => show(null));
  const [dialog, set] = useState("");
  const [title, rename] = useState("");
  const timer = useRef<number>(undefined);
  const id = thread.id,
    info = desk?.sessions[id],
    waiting = info?.queue.length ?? 0,
    archiving = info?.state === "archiving";
  const pending = store(
    (s) =>
      s.questions.some((q) => q.threadId === id && q.status === "pending") ||
      s.permissions.some((q) => q.threadId === id && q.status === "pending"),
  );
  const active =
    pending || thread.status === "working" || thread.status === "blocked";
  const scheduled = desk?.jobs.some((j) => j.threadId === id && j.enabled);
  const stop = () => clearTimeout(timer.current);
  useEffect(() => stop, []);
  if (view || !desk) return <>{children}</>;
  const open = () =>
    show(anchor.current ? { anchor: anchor.current, page: "session" } : null);
  const run = async (action: string) => {
    show(null);
    if (
      await editDesk({
        action,
        threadId: id,
        text: title,
        confirm: dialog === "trash",
      })
    )
      set("");
  };
  const name = zh ? "重命名" : "Rename",
    trash = zh ? "移入回收站" : "Move to trash";
  return (
    <div
      className="session-row"
      onContextMenu={(e) => {
        e.preventDefault();
        open();
      }}
      onPointerDown={(e) => {
        if (e.pointerType === "touch")
          timer.current = window.setTimeout(open, 500);
      }}
      onPointerUp={stop}
      onPointerMove={stop}
      onPointerCancel={stop}
    >
      {children}
      {archiving && <Archive size={13} />}
      {!!waiting && <small>{waiting}</small>}
      <Action
        ref={anchor}
        className="session-more"
        title={zh ? "会话操作" : "Session actions"}
        aria-expanded={!!menu}
        onClick={() => (menu ? show(null) : open())}
      >
        <Ellipsis size={16} />
      </Action>
      {menu &&
        createPortal(
          <div ref={popup} className="runtime-menu session-menu">
            <Action
              className="model-row"
              onClick={() => {
                show(null);
                rename(thread.title);
                set("rename");
              }}
            >
              {name}
            </Action>
            <FolderAction repoId={thread.repoId} threadId={id} close={()=>show(null)} />
            {waiting > 0 && (
              <Action
                className="model-row"
                onClick={() => {
                  show(null);
                  void store.getState().selectThread(id);
                }}
              >
                {zh ? "查看队列" : "View queue"} · {waiting}
              </Action>
            )}
            <Action
              className="model-row"
              disabled={!!waiting || info?.state === "removing"}
              onClick={() => void run(archiving ? "restore" : "archive")}
            >
              <Archive size={15} />
              {archiving
                ? zh
                  ? "取消归档"
                  : "Cancel archive"
                : active
                  ? zh
                    ? "完成后归档"
                    : "Archive when done"
                  : zh
                    ? "归档"
                    : "Archive"}
            </Action>
            <Action
              className="model-row"
              onClick={() => {
                show(null);
                store.getState().openSettings("sessions");
              }}
            >
              {zh ? "归档与回收站" : "Archive & trash"}
            </Action>
            <Action
              className="model-row danger"
              disabled={!!waiting || info?.state === "removing"}
              onClick={() => {
                show(null);
                set("trash");
              }}
            >
              <Trash2 size={15} />
              {trash}
            </Action>
          </div>,
          menu.anchor.closest(".rover-root") ?? document.body,
        )}
      <Modal
        open={!!dialog}
        onClose={() => set("")}
        title={dialog === "rename" ? name : trash}
      >
        <form
          className="desk-pane"
          onSubmit={(e) => {
            e.preventDefault();
            void run(dialog);
          }}
        >
          {dialog === "rename" ? (
            <Field
              autoFocus
              value={title}
              aria-label={name}
              onChange={(e) => rename(e.target.value)}
              maxLength={150}
            />
          ) : (
            <>
              <strong>{thread.title}</strong>
              <p>
                {zh
                  ? "会话可恢复，项目文件和分支将保留。"
                  : "Restore this conversation later. Files and branches are kept."}
              </p>
              {active && (
                <p className="danger">
                  {zh
                    ? "将终止当前任务并关闭待答问题和审批。"
                    : "Stop active work and cancel pending questions and approvals."}
                </p>
              )}
              {scheduled && (
                <p className="danger">
                  {zh
                    ? "将暂停关联定时任务。"
                    : "Linked schedules will be paused."}
                </p>
              )}
            </>
          )}
          <Action
            type="submit"
            className="desk-primary"
            disabled={dialog === "rename" ? !title.trim() : !!waiting}
          >
            {dialog === "rename" ? (zh ? "保存" : "Save") : trash}
          </Action>
        </form>
      </Modal>
    </div>
  );
}

export function Sessions() {
  const zh = store((s) => s.locale === "zh"),
    desk = store((s) => s.desk),
    hidden = store((s) => s.hiddenThreads),
    local = store((s) => s.canManageAgents),
    view = store((s) => s.access === "view");
  const [trash, toggle] = useState(false),
    [query, search] = useState(""),
    [purging, ask] = useState(""),
    [days, setDays] = useState<number>();
  if (!desk) return <p>{zh ? "请更新主机引擎" : "Update the host engine"}</p>;
  const items = hidden.filter(
    (th) =>
      (desk.sessions[th.id]?.state === "trash") === trash &&
      th.title.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <div className="desk-pane">
      <div>
        <Action aria-pressed={!trash} onClick={() => toggle(false)}>
          {zh ? "已归档" : "Archived"}
        </Action>
        <Action aria-pressed={trash} onClick={() => toggle(true)}>
          {zh ? "回收站" : "Trash"}
        </Action>
      </div>
      {trash && (
        <label>
          {zh ? "自动清理" : "Automatic cleanup"}
          <Choice
            disabled={!local || view}
            value={days ?? desk.retention}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            {[0, 7, 30, 90].map((n) => (
              <option key={n} value={n}>
                {n
                  ? n + (zh ? " 天" : " days")
                  : zh
                    ? "永久保留"
                    : "Keep forever"}
              </option>
            ))}
          </Choice>
        </label>
      )}
      {trash && days !== undefined && (
        <div>
          <p>
            {days
              ? hidden.filter((t) => {
                  const i = desk.sessions[t.id];
                  return (
                    i?.removed && i.removed + days * 86400 <= Date.now() / 1000
                  );
                }).length +
                (zh
                  ? " 个会话将立即永久删除"
                  : " sessions will be deleted immediately")
              : ""}
          </p>
          <Action
            onClick={async () => {
              if (await editDesk({ action: "retention", days }))
                setDays(undefined);
            }}
          >
            {zh ? "确认设置" : "Apply"}
          </Action>
          <Action onClick={() => setDays(undefined)}>
            {zh ? "取消" : "Cancel"}
          </Action>
        </div>
      )}
      <Field
        type="search"
        value={query}
        placeholder={zh ? "搜索会话" : "Find session"}
        onChange={(e) => search(e.target.value)}
      />
      {!items.length && <p>{zh ? "此处暂无会话" : "No sessions here"}</p>}
      {items.map((th) => (
        <div key={th.id}>
          <span>
            {th.title}
            <small>
              {th.provider}{" "}
              {trash &&
                !!desk.retention &&
                new Date(
                  (desk.sessions[th.id].removed! + desk.retention * 86400) *
                    1000,
                ).toLocaleString() + (zh ? " 清理" : " expires")}
            </small>
          </span>
          {!view && (
            <>
              <Action
                title={zh ? "恢复" : "Restore"}
                onClick={() =>
                  void editDesk({ action: "restore", threadId: th.id })
                }
              >
                <RotateCcw size={16} />
                {zh ? "恢复" : "Restore"}
              </Action>
              {trash &&
                (purging === th.id ? (
                  <>
                    <Action
                      className="danger"
                      onClick={() =>
                        void editDesk({
                          action: "purge",
                          threadId: th.id,
                          confirm: true,
                        })
                      }
                    >
                      {zh ? "确认永久删除" : "Delete forever"}
                    </Action>
                    <Action onClick={() => ask("")}>
                      {zh ? "取消" : "Cancel"}
                    </Action>
                  </>
                ) : (
                  <Action
                    title={zh ? "永久删除" : "Delete forever"}
                    onClick={() => ask(th.id)}
                  >
                    <Trash2 size={16} />
                  </Action>
                ))}
            </>
          )}
        </div>
      ))}
    </div>
  );
}

const asLocal = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const d = new Date(seconds * 1000);
  return new Date(d.valueOf() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};
const runLabels: Record<string, string> = {
  missed: "已跳过（主机离线或调度延迟）",
  retry: "等待补跑",
  superseded: "计划已更改，无法补跑",
  claimed: "正在准备",
  started: "执行中",
  completed: "已完成",
  cancelled: "已停止",
  failed: "执行失败",
  review: "引擎重启，请核对结果",
  busy: "工作区忙，已跳过",
  rejected: "启动被拒绝",
  tree_error: "创建工作树失败",
  policy: "策略禁止自动执行",
  unavailable: "会话或工作树不可用",
};
function scheduleStatus(job: Schedule, zh: boolean) {
  if (job.running) return zh ? "执行中" : "Running";
  if (job.history?.some((h) => h.result === "retry"))
    return zh ? "等待补跑" : "Retry queued";
  if (job.enabled) return zh ? "已启用" : "Active";
  const last = job.history?.[0];
  if (
    last &&
    (last.result === "review" || (job.every === "once" && last.at === job.next))
  ) {
    if (zh) return runLabels[last.result] ?? last.result;
    return last.result === "review"
      ? "Check last run"
      : last.result[0].toUpperCase() +
          last.result.slice(1).replaceAll("_", " ");
  }
  return zh ? "已暂停" : "Paused";
}

export function Schedules() {
  const zh = store((s) => s.locale === "zh"),
    desk = store((s) => s.desk),
    local = store((s) => s.canManageAgents && s.access === "control");
  const threads = store((s) => s.threads),
    active = store((s) => s.activeThreadId);
  const [draft, set] = useState<Schedule>();
  const [busy, busySet] = useState(false);
  const command = async (action: string, j: Schedule) => {
    busySet(true);
    try {
      if (await editDesk({ action: "job." + action, id: j.id, job: j }))
        set(undefined);
    } finally {
      busySet(false);
    }
  };
  if (!desk) return <p>{zh ? "请更新主机引擎" : "Update the host engine"}</p>;
  const sources = threads.filter(
    (t) =>
      t.provider !== "agy" &&
      t.policy !== "turbo" &&
      !desk.sessions[t.id]?.state,
  );
  const canSave = sources.some((t) => t.id === draft?.threadId);
  if (draft)
    return (
      <form
        className="desk-pane"
        onSubmit={(e) => {
          e.preventDefault();
          void command("save", draft);
        }}
      >
        <Field
          required
          maxLength={70}
          placeholder={zh ? "任务名称" : "Task name"}
          value={draft.name}
          onChange={(e) => set({ ...draft, name: e.target.value })}
        />
        <label>
          {zh ? "来源会话" : "Source session"}
          <Choice
            value={draft.threadId}
            onChange={(e) => set({ ...draft, threadId: e.target.value })}
          >
            {!canSave && (
              <option disabled value={draft.threadId}>
                {zh ? "请选择可用会话" : "Choose an available session"}
              </option>
            )}
            {sources.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} · {t.provider}
              </option>
            ))}
          </Choice>
        </label>
        <label>
          {zh ? "运行方式" : "Run in"}
          <Choice
            value={draft.mode}
            onChange={(e) =>
              set({ ...draft, mode: e.target.value as Schedule["mode"] })
            }
          >
            <option value="session">{zh ? "独立会话" : "New session"}</option>
            <option value="reuse">
              {zh ? "复用会话" : "Existing session"}
            </option>
            <option value="tree">{zh ? "独立工作树" : "New worktree"}</option>
          </Choice>
        </label>
        <TextField
          required
          rows={4}
          placeholder={zh ? "执行内容" : "Instructions"}
          value={draft.text}
          onChange={(e) => set({ ...draft, text: e.target.value })}
        />
        <label>
          {zh ? "首次执行" : "First run"}
          <Field
            type="datetime-local"
            required
            value={asLocal(draft.next)}
            onChange={(e) => {
              if (e.target.value)
                set({
                  ...draft,
                  next: new Date(e.target.value).valueOf() / 1000 || 0,
                });
            }}
          />
        </label>
        <label>
          {zh ? "重复" : "Repeat"}
          <Choice
            value={draft.every}
            onChange={(e) =>
              set({ ...draft, every: e.target.value as Schedule["every"] })
            }
          >
            <option value="once">{zh ? "单次" : "Once"}</option>
            <option value="daily">{zh ? "每天" : "Daily"}</option>
            <option value="weekly">{zh ? "每周" : "Weekly"}</option>
          </Choice>
        </label>
        <label>
          {zh ? "错过时" : "If missed"}
          <Choice
            value={draft.catchUp ? "yes" : "no"}
            onChange={(e) =>
              set({ ...draft, catchUp: e.target.value === "yes" })
            }
          >
            <option value="no">{zh ? "跳过并记录" : "Skip and record"}</option>
            <option value="yes">{zh ? "只补跑最近一次" : "Run latest"}</option>
          </Choice>
        </label>
        <p>
          {zh
            ? "按主机时间运行，使用来源会话的助手与权限。独立会话共享项目文件，独立工作树使用新分支。"
            : "Uses host time and source agent permissions. New sessions share files. New worktrees use separate branches."}
        </p>
        <div>
          <Action type="button" onClick={() => set(undefined)}>
            {zh ? "取消" : "Cancel"}
          </Action>
          <Action
            className="desk-primary"
            type="submit"
            disabled={
              busy || !local || !canSave || draft.next <= Date.now() / 1000
            }
          >
            {zh ? "保存并启用" : "Save and enable"}
          </Action>
        </div>
      </form>
    );
  return (
    <div className="desk-pane">
      {local && (
        <Action
          disabled={!sources.length}
          className="desk-primary"
          onClick={() =>
            set({
              id: "",
              threadId:
                sources.find((t) => t.id === active)?.id ?? sources[0].id,
              name: "",
              text: "",
              mode: "session",
              next: Math.floor(Date.now() / 60000) * 60 + 3600,
              every: "once",
              enabled: true,
              catchUp: false,
            })
          }
        >
          <CalendarClock size={16} />
          {zh ? "新建定时任务" : "New schedule"}
        </Action>
      )}
      {!threads.length && (
        <p>{zh ? "请先创建会话" : "Create a session first"}</p>
      )}
      {local && threads.length > 0 && !sources.length && (
        <p>
          {zh
            ? "请选择未归档的会话。定时任务不支持 agy 或完全访问模式。"
            : "Choose an active session without agy or full access."}
        </p>
      )}
      {!desk.jobs.length && <p>{zh ? "暂无定时任务" : "No scheduled tasks"}</p>}
      {desk.jobs.map((j) => {
        const pending = j.history?.some((h) => h.result === "retry");
        const canPause = j.enabled || pending;
        const expired = !canPause && j.next <= Date.now() / 1000;
        const mode = {
          session: zh ? "独立会话" : "New session",
          reuse: zh ? "复用会话" : "Existing session",
          tree: zh ? "独立工作树" : "New worktree",
        }[j.mode];
        const every = {
          once: zh ? "单次" : "Once",
          daily: zh ? "每天" : "Daily",
          weekly: zh ? "每周" : "Weekly",
        }[j.every];
        return (
          <section key={j.id} className="schedule-row">
            <div>
              <strong>{j.name}</strong>
              <small
                className="schedule-status"
                data-active={!!(j.running || canPause)}
              >
                {scheduleStatus(j, zh)}
              </small>
            </div>
            <p>
              {mode} · {every}
              {j.enabled && (
                <>
                  {zh ? " · 下次执行 " : " · Next "}
                  {new Date(j.next * 1000).toLocaleString()}
                </>
              )}
            </p>
            {local && (
              <div className="schedule-actions">
                <Action
                  disabled={busy || j.running || pending}
                  onClick={() => set(j)}
                >
                  {expired
                    ? zh
                      ? "重新安排"
                      : "Reschedule"
                    : zh
                      ? "编辑"
                      : "Edit"}
                </Action>
                {!expired && (
                  <Action
                    disabled={busy || j.running}
                    onClick={() =>
                      void command(canPause ? "pause" : "resume", j)
                    }
                  >
                    {canPause
                      ? zh
                        ? "暂停"
                        : "Pause"
                      : zh
                        ? "恢复"
                        : "Resume"}
                  </Action>
                )}
                <Action
                  className="danger"
                  disabled={busy || j.running}
                  onClick={() => void command("delete", j)}
                >
                  {zh ? "移除" : "Remove"}
                </Action>
              </div>
            )}
            {j.history?.length ? (
              <details>
                <summary>
                  {zh ? "执行记录" : "Run history"} · {j.history.length}
                </summary>
                {j.history.map((h, i) => (
                  <div key={i}>
                    <span>
                      {new Date(h.at * 1000).toLocaleString()} ·{" "}
                      {zh ? (runLabels[h.result] ?? h.result) : h.result}
                    </span>
                    {local && h.result === "missed" && (
                      <Action
                        disabled={busy || j.running}
                        onClick={() =>
                          void command("retry", { ...j, next: h.at })
                        }
                      >
                        {zh ? "补跑" : "Run missed"}
                      </Action>
                    )}
                    {h.threadId && threads.some((t) => t.id === h.threadId) && (
                      <Action
                        onClick={() => {
                          store.getState().setModal("settingsOpen", false);
                          void store.getState().selectThread(h.threadId!);
                        }}
                      >
                        {zh ? "查看" : "Open"}
                      </Action>
                    )}
                  </div>
                ))}
              </details>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
export function Power() {
  const zh = store((s) => s.locale === "zh"),
    desk = store((s) => s.desk),
    local = store((s) => s.canManageAgents);
  if (!desk || !local) return null;
  return (
    <label className="delivery-setting">
      <span>
        {zh ? "防止自动休眠" : "Prevent automatic sleep"}
        <small>
          {desk.powerFailed
            ? zh
              ? "系统未允许"
              : "Unavailable"
            : desk.awake
              ? zh
                ? "正在保持唤醒"
                : "Keeping awake"
              : zh
                ? "允许息屏和手动休眠"
                : "Display sleep and manual sleep remain available"}
        </small>
      </span>
      <Choice
        value={desk.power || "system"}
        onChange={(e) =>
          void editDesk({ action: "power", text: e.target.value })
        }
      >
        {["system", "app", "tasks", "engine"].map((v, i) => (
          <option key={v} value={v}>
            {
              (zh
                ? [
                    "跟随系统",
                    "应用运行期间",
                    "任务运行期间",
                    "后台引擎运行期间",
                  ]
                : [
                    "System default",
                    "App open",
                    "During tasks",
                    "Engine running",
                  ])[i]
            }
          </option>
        ))}
      </Choice>
    </label>
  );
}
