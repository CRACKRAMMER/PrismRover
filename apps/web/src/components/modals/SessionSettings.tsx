import {useSettingsEditor} from "./useSettingsEditor";
import {canMark,toggleDone} from "@/store/threadMarks";
import {sessionVersion} from "@/store/threadEvents.logic";
import { GroupAction, GroupChoices } from "../layout/GroupMenu";
import { FolderAction } from "./Folders";
import { useState, useEffect, useRef, type ReactNode } from "react";
import {
  Archive,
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
import type { Thread } from "@prism-rover/protocol";
import { Action, Field, Choice } from "../ui/Controls";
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
  useSettingsEditor(days !== undefined, {
    label: zh ? "回收站清理" : "Trash retention",
    discard: () => setDays(undefined),
    busy,
  });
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
    <div className="desk-pane archive-settings">
      <p className="wb-note">{zh ? "归档会保留历史。回收站清理规则对连接此主机的所有设备生效。" :
        "Archiving keeps history. Trash retention applies to all devices connected to this host."}</p>
      <div className="settings-segments" role="group" aria-label={zh ? "存储管理" : "Storage"}>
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
            disabled={!local || view || busy}
            value={days ?? desk.retention}
            onChange={(e) => setDays(desk.retention===Number(e.target.value) ? undefined : Number(e.target.value))}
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
      {days !== undefined && (
        <div>
          <p>
            {days
              ? hidden.filter((t) => {
                  const i = desk.sessions[t.id];
                  return (
                    i?.state === "trash" && i.removed && i.removed + days * 86400 <= Date.now() / 1000
                  );
                }).length +
                (zh
                  ? " 个会话已到期。确认后将永久删除无活动工作的到期会话。"
                  : " expired. Applying permanently deletes eligible sessions with no pending work.")
              : ""}
          </p>
          <Action
            disabled={busy || !local || view}
            onClick={async () => {
              setBusy(true);
              try {
                if (await editDesk({ action: "retention", days })) setDays(undefined);
              } finally { setBusy(false); }
            }}
          >
            {zh ? "确认设置" : "Apply"}
          </Action>
          <Action disabled={busy} onClick={() => setDays(undefined)}>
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
        aria-label={zh ? "防止自动休眠" : "Prevent automatic sleep"}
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
