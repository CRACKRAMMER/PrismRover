import {canMark,toggleDone} from "@/store/threadMarks";
import {manualAction,runLabel,scheduleStatus} from "./schedule.logic";
import {sessionVersion} from "@/store/threadEvents.logic";
import { GroupAction, GroupChoices } from "../layout/GroupMenu";
import { FolderAction } from "./Folders";
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Archive,
  CalendarClock,
  CircleCheck,
  Circle,
  Ellipsis,
  Pin,
  PinOff,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { EMPTY_PIN_LIST, useSidebarPrefs } from "@/store/sidebarPrefs";
import type { Thread, Schedule } from "@prism-rover/protocol";
import { Action, Field, Choice, TextField } from "../ui/Controls";
import { editDesk } from "@/store/outbox";
import { threadDrafts, promptTitle } from "@/store/threadDrafts";
import { resumeOrigin } from "../canvas/decisionNavigation";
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
    view = store((s) => s.access === "view"),
    hostId = store((s) => s.activeNodeId);
  const pinnedThreadIds = useSidebarPrefs(
    (s) => s.pinnedThreadIdsByHost[hostId || "local"] ?? EMPTY_PIN_LIST,
  );
  const togglePinThread = useSidebarPrefs((s) => s.togglePinThread);
  const isPinned = pinnedThreadIds.includes(thread.id);
  const [menu, show] = useState<{ anchor: HTMLElement; page: string; target?:string } | null>(
    null,
  );
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useAnchoredMenu(menu, () => show(null), () => show(menu?{anchor:menu.anchor,page:"session"}:null));
  const [dialog, set] = useState("");
  const dialogVersion = useRef<number>(undefined);
  const revision=sessionVersion(thread,desk);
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
  if (view || !desk) return <div className="session-row">{children}</div>;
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
        expectedVersion: dialog ? dialogVersion.current : revision,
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
      {thread.markedDone && <CircleCheck size={14} className="shrink-0 text-[var(--accent-emerald)]" aria-label={zh ? "已标记完成" : "Marked done"} />}
      {archiving && <Archive size={13} />}
      {!!waiting && <small>{waiting}</small>}
      <Action
        ref={anchor}
        className="session-more"
        title={zh ? "会话操作" : "Session actions"}
        aria-expanded={!!menu}
        onClick={() => (menu ? show(null) : open())}
      >
        <Ellipsis size={14} />
      </Action>
      {menu &&
        createPortal(
          <div ref={popup} className="runtime-menu session-menu">
            {menu.page==="groups"?
              <GroupChoices ids={[id]} onBack={open} done={()=>show(null)}/>:<>
            <Action
              className="model-row"
              onClick={() => {
                show(null);
                togglePinThread(hostId, id);
              }}
            >
              {isPinned ? <PinOff size={15} /> : <Pin size={15} />}
              {isPinned
                ? zh
                  ? "取消置顶"
                  : "Unpin thread"
                : zh
                  ? "置顶会话"
                  : "Pin thread"}
            </Action>
            {!view && canMark(thread) && !archiving && info?.state!=="removing" && (
              <Action className="model-row" onClick={() => {
                show(null);
                toggleDone(thread);
              }}>
                {thread.markedDone ? <Circle size={15}/> : <CircleCheck size={15}/>}
                {thread.markedDone ? zh ? "取消完成标记" : "Mark not done" : zh ? "标记为完成" : "Mark done"}
              </Action>
            )}
            <Action
              className="model-row"
              onClick={() => {
                show(null);
                dialogVersion.current=revision;
                rename(thread.title);
                set("rename");
              }}
            >
              {name}
            </Action>
            <GroupAction show={()=>show({...menu,page:"groups",target:"group"})}/>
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
              disabled={!archiving && (!!waiting || info?.state === "removing" || pending || thread.status==="blocked")}
              title={pending||thread.status==="blocked" ? (zh?"请先处理待办":"Resolve pending decisions first") : undefined}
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
                dialogVersion.current=revision;
                set("trash");
              }}
            >
              <Trash2 size={15} />
              {trash}
            </Action>
            </>}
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
                    ? "请先完成或停止任务，并处理待答问题和审批。"
                    : "Finish or stop work and resolve pending questions and approvals first."}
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
            disabled={dialog === "rename" ? !title.trim() : !!waiting || active}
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
  const focus = store(s=>s.archiveReturn);
  const node = store(s=>s.activeNodeId);
  const original = hidden.find(t=>t.id===focus);
  const restored = store(s=>focus && s.threads.some(t=>t.id===focus));
  const draft=original && node ? threadDrafts.get(JSON.stringify([node,original.id])) : undefined;
  const [busy, setBusy] = useState(false);
  const [trash, toggle] = useState(() => !!focus && desk?.sessions[focus]?.state==="trash"),
    [query, search] = useState(""),
    [purging, ask] = useState<{id:string;version?:number}>(),
    [days, setDays] = useState<number>();
  if (!desk) return <p>{zh ? "请更新主机引擎" : "Update the host engine"}</p>;
  const items = hidden.filter(
    (th) =>
      (desk.sessions[th.id]?.state === "trash") === trash &&
      th.title.toLowerCase().includes(query.toLowerCase()),
  );
  if (original && items.includes(original)) {
    items.splice(items.indexOf(original),1);
    items.unshift(original);
  }
  const restore = async (id:string) => {
    if (busy) return;
    const before = store.getState();
    setBusy(true);
    try {
      if (!await editDesk({action:"restore",threadId:id})) return;
      const next = store.getState();
      if (id===focus && next.transport===before.transport && next.archiveReturn===id &&
          next.settingsOpen && next.activeThreadId===before.activeThreadId) await resumeOrigin(id);
    } finally {
      setBusy(false);
    }
  };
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
                  ? " 个会话已到期。确认后将永久删除无活动工作的到期会话。"
                  : " expired. Applying permanently deletes eligible sessions with no pending work.")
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
      {focus && !busy && !original && (restored
        ? <Action onClick={()=>void resumeOrigin(focus)}>{zh?"已恢复，返回原会话":"Restored · Return to conversation"}</Action>
        : <p role="status">{zh?"原会话已不可用":"Original conversation unavailable"}</p>)}
      {!items.length && !restored && <p>{zh ? "此处暂无会话" : "No sessions here"}</p>}
      {items.map((th) => (
        <div key={th.id} data-testid={th.id===focus ? "return-origin" : undefined}>
          <span>
            {th.id===focus && <small>{trash ? (zh?"原会话已移入回收站":"Original conversation in trash")
              : (zh?"原会话已归档":"Original conversation archived")}</small>}
            {th.title}
            {th.id===focus && draft && <small>{zh?"本机草稿 · ":"Local draft · "}{promptTitle(draft)|| (zh?"保留在此设备":"Saved on this device")}</small>}
            <small>
              {th.provider}{" "}
              {trash && desk.cleanupSkipped?.[th.id] ? (
                <span role="status">{desk.cleanupSkipped[th.id]==="scheduled"
                  ? zh?"等待下一批清理":"Scheduled for cleanup"
                  : desk.cleanupSkipped[th.id]==="storage"
                    ? zh?"存储不可用，稍后重试":"Storage unavailable. Retrying later"
                    : zh?"待任务或审批结束后再清理":"Waiting for work or approvals to finish"}</span>
              ) : trash &&
                !!desk.retention && desk.sessions[th.id]?.removed &&
                new Date(
                  (desk.sessions[th.id].removed! + desk.retention * 86400) *
                    1000,
                ).toLocaleString() + (zh ? " 清理" : " expires")}
            </small>
          </span>
          {!view && (
            <>
              <Action
                className={th.id===focus?"desk-primary":undefined}
                disabled={busy}
                onClick={()=>void restore(th.id)}
              >
                <RotateCcw size={16} />
                {th.id===focus ? (zh?"恢复并返回":"Restore and return") : (zh ? "恢复" : "Restore")}
              </Action>
              {trash &&
                (purging?.id === th.id ? (
                  <>
                    <Action
                      className="danger"
                      onClick={() =>
                        void editDesk({
                          action: "purge",
                          expectedVersion:purging.version,
                          threadId: th.id,
                          confirm: true,
                        })
                      }
                    >
                      {zh ? "确认永久删除" : "Delete forever"}
                    </Action>
                    <Action onClick={() => ask(undefined)}>
                      {zh ? "取消" : "Cancel"}
                    </Action>
                  </>
                ) : (
                  <Action
                    title={zh ? "永久删除" : "Delete forever"}
                    onClick={() => ask({id:th.id,version:desk.sessions[th.id]?.version})}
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
export function Schedules() {
  const node = store(s => s.activeNodeId);
  return <ScheduleList key={node} />;
}

function ScheduleList() {
  const control = store(s => s.access==="control");
  const worktrees = store(s => s.worktrees);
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
      const source = threads.find((t) => t.id===j.threadId);
      const job = action==="save" && source ? {
        id:j.id, threadId:source.id, name:j.name, text:j.text, mode:j.mode, next:j.next, every:j.every,
        revision:j.revision, enabled:true, catchUp:j.catchUp, provider:source.provider, model:source.model,
        instanceId:source.instanceId, profileId:source.profileId, reasoningEffort:source.reasoningEffort,
        repoId:source.repoId, worktreeId:source.worktreeId,
      } : undefined;
      if (await editDesk({ action:"job."+action, id:j.id, expectedRevision:j.revision, job }))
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
      !!t.repoId && worktrees.some(w => w.id===t.worktreeId && w.repoId===t.repoId) &&
      (t.provider!=="api" || !!t.profileId) && !t.sideChatParentId &&
      !t.roleId?.startsWith("delegate:") && !t.roleId?.startsWith("consult:") &&
      t.lifecycle!=="archived" && t.lifecycle!=="trashed" && !desk.sessions[t.id]?.state,
  );
  const currentSource=sources.find((t)=>t.id===draft?.threadId);
  const canSave = !!currentSource;
  if (draft && local)
    return (
      <form
        className="desk-pane"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && canSave) void command("save", draft);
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
                {t.title} · {t.provider}{t.model && " / "+t.model}
              </option>
            ))}
          </Choice>
        </label>
        <label>
          {currentSource && <small>{[worktrees.find(w=>w.id===currentSource.worktreeId)?.name,currentSource.provider,currentSource.model,currentSource.reasoningEffort,currentSource.policy].filter(Boolean).join(" · ")}</small>}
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
            ? "使用本设备的时区选择时间。主机每 24 小时或每 7 天执行一次。来源会话的模型、端点或权限变化后将暂停，等待你重新确认。"
            : "Times use this device’s time zone. Repeats use fixed 24-hour or 7-day intervals. Changes to the source model, endpoint or permissions require review."}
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
        const runAction = local && manualAction(j,Date.now()/1000);
        const canPause = j.enabled || j.running;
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
              {mode} · {every} {[j.provider,j.model,j.reasoningEffort].filter(Boolean).join(" / ")}
              {j.enabled && (
                <>
                  {zh ? " · 下次执行 " : " · Next "}
                  {new Date(j.next * 1000).toLocaleString()}
                </>
              )}
            </p>
            {control && !local && canPause && (
              <Action disabled={busy} onClick={()=>void command("pause",j)}>{zh?"暂停":"Pause"}</Action>
            )}
            {local && (
              <div className="schedule-actions">
                {runAction && (
                  <Action
                    disabled={busy}
                    title={zh?"单独运行一次，保留原定时间":"Run once without changing the schedule"}
                    onClick={()=>void command("run",j)}
                  >
                    {runAction==="missed" ? zh?"补跑":"Run missed" : zh?"立即运行":"Run now"}
                  </Action>
                )}
                <Action
                  disabled={busy || j.running}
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
                {!expired && j.targetStatus!=="requiresBinding" && (
                  <Action
                    disabled={busy}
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
                  <div key={h.runId || i}>
                    <span>
                      {new Date(h.at * 1000).toLocaleString()} ·{" "}
                      {h.manual && (zh ? "手动 · " : "Manual · ")}
                      {runLabel(h.result,zh)}
                    </span>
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
              ? "系统未授予防休眠权限，将自动重试"
              : "Sleep protection unavailable. Retrying automatically."
            : desk.awake
              ? zh
                ? "正在保持唤醒"
                : "Keeping awake"
              : desk.power === "tasks"
                ? zh
                  ? "运行任务或终端时保持主机唤醒"
                  : "Keeps the host awake during active tasks or terminals"
                : desk.power === "engine" || desk.power === "app"
                  ? zh ? "等待主机确认" : "Waiting for the host"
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
