import { createPortal } from "react-dom";
import { useMemo, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  ChevronRight,
  FilePenLine,
  MonitorSmartphone,
  RefreshCw,
  Share2,
  X,
} from "lucide-react";
import type { ContinuationHead, Thread } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import type { Draft } from "@/store/promptStash.logic";
import { Action } from "../ui/Controls";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import {
  renderDraft,
  cellLabel,
  unsafeSheetCells,
  type FileSnapshot,
  type ReadingSnapshot,
} from "./continuity.logic";
import {
  collectReading,
  activeFileSnapshot,
  tabName,
  restoreReading,
  openFileCopy,
} from "./continuityResources";
import { useContinuity } from "./useContinuity";
import "./continuity.css";

type Props = {
  thread: Thread;
  anchor?: HTMLElement;
  close: () => void;
  paused: boolean;
  draft: Draft;
  adopt: (next: Draft) => void;
};
type State = ReturnType<typeof useContinuity>;
function label(kind: ContinuationHead["kind"], zh: boolean) {
  if (kind === "sheet") return zh ? "表格编辑稿" : "Spreadsheet draft";
  return kind === "chat"
    ? zh
      ? "聊天草稿"
      : "Chat draft"
    : kind === "reading"
      ? zh
        ? "阅读位置与标签"
        : "Reading position and tabs"
      : zh
        ? "文件编辑稿"
        : "File draft";
}

function FilePreview({ file, zh }: { file: FileSnapshot; zh: boolean }) {
  if (file.kind === "document") return <pre>{file.text}</pre>;
  return (
    <>
      <p>
        {zh
          ? "仅分享路径和改过的单元格。原表版本一致时才能接续编辑。"
          : "Only the path and changed cells are shared. Editing requires the same workbook version."}
      </p>
      <dl className="carry-cells">
        {file.cells.slice(0, 4096).map(([key, value]) => (
          <div key={key}>
            <dt>{cellLabel(key, zh)}</dt>
            <dd dir="auto">{value || <i>{zh ? "清空" : "Clear"}</i>}</dd>
          </div>
        ))}
      </dl>
      {file.cells.length > 4096 && (
        <p role="alert">
          {zh
            ? "一个版本最多分享 4096 格。"
            : "Share up to 4,096 cells per version."}
        </p>
      )}
      {unsafeSheetCells(file) && (
        <p role="alert">
          {zh
            ? "包含可能被当作公式的文本，只能预览。"
            : "Possible formula in delimited text. Preview only."}
        </p>
      )}
    </>
  );
}

function ChooseReading({
  thread,
  reading,
  onSelect,
}: {
  thread: Thread;
  reading: ReadingSnapshot;
  onSelect?: (value: ReadingSnapshot) => void;
}) {
  const zh = store((s) => s.locale === "zh");
  const [indices, setIndices] = useState(() => reading.tabs.map((_, i) => i));
  const [position, setPosition] = useState(!!reading.eventId);
  return (
    <div className="carry-choices">
      {reading.eventId && (
        <label>
          <input
            type="checkbox"
            checked={position}
            onChange={(e) => setPosition(e.currentTarget.checked)}
          />
          {zh ? "聊天阅读位置" : "Chat reading position"}
        </label>
      )}
      {reading.tabs.map((tab, i) => (
        <label key={i}>
          <input
            type="checkbox"
            checked={indices.includes(i)}
            onChange={(e) =>
              setIndices(
                e.currentTarget.checked
                  ? [...indices, i]
                  : indices.filter((id) => id !== i),
              )
            }
          />
          <span>{tabName(tab, zh)}</span>
        </label>
      ))}
      <Action
        type="button"
        className="carry-primary"
        disabled={!position && !indices.length}
        onClick={() => {
          if (onSelect) {
            onSelect({
              ...reading,
              eventId: position ? reading.eventId : null,
              tabs: reading.tabs.filter((_, i) => indices.includes(i)),
            });
            return;
          }
          const ok = restoreReading(thread, reading, indices, position);
          store
            .getState()
            .showToast(
              ok
                ? zh
                  ? "已恢复选择的内容"
                  : "Selection restored"
                : zh
                  ? "部分目标不可用。请检查会话历史与文件权限。"
                  : "Some items are unavailable. Check history and file access.",
              ok ? "success" : "info",
            );
        }}
      >
        {onSelect
          ? zh
            ? "发布所选内容"
            : "Share selection"
          : zh
            ? "恢复所选内容"
            : "Restore selection"}
      </Action>
    </div>
  );
}

function Preview({
  thread,
  state,
  paused,
  draft,
  adopt,
  close,
}: Props & { state: State }) {
  const zh = store((s) => s.locale === "zh");
  const [withdraw, setWithdraw] = useState(false);
  const [copying, setCopying] = useState(false);
  if (!state.preview) return null;
  const { snapshot, head } = state.preview;
  const { revision } = head;
  const draftText =
    snapshot.kind === "chat" ? renderDraft(snapshot, zh) : undefined;
  return (
    <>
      <div className="carry-split">
        <b>
          {label(head.kind, zh)} · {zh ? "版本" : "v"}
          {revision}
        </b>
        <small>
          {head.own
            ? zh
              ? "此设备"
              : "This device"
            : head.origin === "host"
              ? zh
                ? "主机"
                : "Host"
              : zh
                ? "配对设备"
                : "Paired device"}
        </small>
      </div>
      {snapshot.kind === "reading" ? (
        <ChooseReading reading={snapshot} thread={thread} />
      ) : (
        <>
          {snapshot.kind === "chat" ? (
            <pre>{draftText}</pre>
          ) : (
            <>
              <strong className="carry-path">{snapshot.path}</strong>
              <FilePreview file={snapshot} zh={zh} />
            </>
          )}
          {snapshot.kind === "chat" ? (
            <>
              {(draft.text || draft.attachments.length > 0) && (
                <details>
                  <summary>
                    {zh ? "对比本地草稿" : "Compare with local draft"}
                  </summary>
                  <pre>
                    {state.chat ? renderDraft(state.chat, zh) : draft.text}
                  </pre>
                </details>
              )}
              <p>
                {zh
                  ? "本地草稿会自动暂存。请重新添加附件，核对后再发送。"
                  : "Your current draft is stashed first. Reattach files and review before sending."}
              </p>
              <Action
                type="button"
                className="carry-primary"
                disabled={paused || !draftText}
                onClick={() => {
                  state.stop();
                  adopt({
                    text: draftText!,
                    attachments: [],
                    mode: snapshot.mode,
                  });
                }}
              >
                {zh ? "接续到输入框" : "Use this draft"}
              </Action>
            </>
          ) : (
            <>
              <p>
                {zh
                  ? "在独立副本中打开，仅允许另存。"
                  : "Open a separate copy. Save As only."}
              </p>
              <Action
                type="button"
                className="carry-primary"
                disabled={copying || unsafeSheetCells(snapshot)}
                onClick={async () => {
                  setCopying(true);
                  const id = state.generation.current;
                  const ok = await openFileCopy(
                    thread,
                    snapshot,
                    revision,
                    () => id === state.generation.current,
                  ).catch(() => false);
                  setCopying(false);
                  if (id !== state.generation.current) return;
                  if (ok === "stale")
                    store
                      .getState()
                      .showToast(
                        zh
                          ? "原表已变更。已保留修改清单，不会套用到新版。"
                          : "The workbook changed. Cell edits are kept for comparison only.",
                        "error",
                      );
                  else if (ok) close();
                  else
                    store
                      .getState()
                      .showToast(
                        zh
                          ? "未打开副本，请核对文件和接续权限。"
                          : "Check the file and permission before reopening.",
                        "error",
                      );
                }}
              >
                {zh ? "打开编辑副本" : "Open editable copy"}
              </Action>
            </>
          )}
        </>
      )}
      {(head.own || state.status?.local) && (
        <div className="carry-split carry-bottom">
          {withdraw ? (
            <>
              <span>{zh ? "已接收的副本会保留" : "Saved copies remain"}</span>
              <Action
                type="button"
                className="danger"
                disabled={state.busy}
                onClick={() => state.withdraw(revision)}
              >
                {zh ? "确认撤回" : "Confirm withdrawal"}
              </Action>
            </>
          ) : (
            <Action type="button" onClick={() => setWithdraw(true)}>
              {zh ? "撤回此版本" : "Withdraw this version"}
            </Action>
          )}
        </div>
      )}
    </>
  );
}

function Panel({ state, ...props }: Props & { state: State }) {
  const { thread, paused, anchor } = props;
  const zh = store((s) => s.locale === "zh");
  const { status, busy, devices, chat, preview } = state;
  const [picking, setPicking] = useState<ReadingSnapshot>();
  const [confirmFile, showFile] =
    useState<ReturnType<typeof activeFileSnapshot>>();
  const panel = useMemo(
    () => (anchor ? { anchor, page: "continuation" } : null),
    [anchor],
  );
  const popup = useAnchoredMenu(panel, props.close);
  const doc = activeFileSnapshot(thread);
  const back = () => {
    setPicking(undefined);
    showFile(undefined);
    state.back();
  };
  const noAction = busy || paused;
  return createPortal(
    <div
      ref={popup}
      role="region"
      tabIndex={-1}
      aria-label={zh ? "跨设备接续" : "Device continuity"}
      className="runtime-menu carry-menu"
    >
      <header>
        {preview || picking || confirmFile ? (
          <Action
            type="button"
            aria-label={zh ? "返回" : "Back"}
            onClick={back}
          >
            <ArrowLeft size={16} />
          </Action>
        ) : (
          <MonitorSmartphone size={16} />
        )}
        <span>{zh ? "跨设备接续" : "Device continuity"}</span>
        <Action
          type="button"
          aria-label={zh ? "刷新" : "Refresh"}
          disabled={busy || !state.online}
          onClick={() => void state.refresh()}
        >
          <RefreshCw size={15} />
        </Action>
        <Action
          type="button"
          aria-label={zh ? "关闭" : "Close"}
          onClick={props.close}
        >
          <X size={16} />
        </Action>
      </header>
      {!state.online ? (
        <p>
          {zh
            ? "主机离线。草稿保留在本设备。"
            : "Host offline. Draft stays on this device."}
        </p>
      ) : state.error ? (
        <p role="alert">{state.error}</p>
      ) : !status ? (
        <p role="status">{zh ? "正在核对权限…" : "Checking access…"}</p>
      ) : null}
      {state.online &&
        status &&
        (preview ? (
          <Preview {...props} state={state} key={preview.head.revision} />
        ) : !status.enabled || (!picking && !confirmFile) ? (
          <>
            {status.local && (
              <details
                open={!status.enabled || undefined}
                className="carry-devices"
              >
                <summary>
                  {zh ? "本会话授权设备" : "Devices for this chat"} ·{" "}
                  {status.devices?.length ?? 0}
                </summary>
                <p>
                  {zh
                    ? "仅能接收授权后发布的版本。禁用后停止接续，已保存的副本会保留。"
                    : "Devices can receive new versions only. Revoking access keeps copies already saved."}
                </p>
                {devices.length === 0 ? (
                  <p>
                    {zh
                      ? "请先在设备管理中配对控制设备。"
                      : "Pair a device with control access first."}
                  </p>
                ) : (
                  devices.map((d) => (
                    <label key={d.id}>
                      <input
                        type="checkbox"
                        checked={status.devices?.includes(d.id) ?? false}
                        disabled={busy}
                        onChange={(e) =>
                          state.share(d.id, e.currentTarget.checked)
                        }
                      />
                      <span>{d.name || d.id}</span>
                    </label>
                  ))
                )}
              </details>
            )}
            {status.enabled && (
              <>
                <div className="carry-actions">
                  <Action
                    type="button"
                    className="model-row"
                    disabled={noAction || !chat}
                    onClick={() => void state.publish(chat!)}
                  >
                    <Share2 size={15} />
                    <span>{zh ? "发布当前草稿" : "Share current draft"}</span>
                    <small>{zh ? "不含附件" : "Text only"}</small>
                  </Action>
                  <label>
                    <input
                      type="checkbox"
                      checked={state.auto}
                      disabled={noAction}
                      onChange={state.toggle}
                    />
                    {zh
                      ? "自动同步后续编辑，切换会话后停止"
                      : "Sync future edits until leaving this chat"}
                  </label>
                  <Action
                    type="button"
                    className="model-row"
                    disabled={noAction}
                    onClick={() => {
                      const snap = collectReading(thread);
                      if (snap.tabs.length || snap.eventId) setPicking(snap);
                      else
                        store
                          .getState()
                          .showToast(
                            zh
                              ? "没有可发布的标签或阅读位置"
                              : "No shareable tabs or reading position",
                            "info",
                          );
                    }}
                  >
                    <BookOpen size={15} />
                    <span>
                      {zh
                        ? "选择标签与阅读位置"
                        : "Choose tabs and reading position"}
                    </span>
                    <ChevronRight size={14} />
                  </Action>
                  {doc && (
                    <Action
                      type="button"
                      className="model-row"
                      disabled={noAction}
                      onClick={() => showFile(doc)}
                    >
                      <FilePenLine size={15} />
                      <span>{zh ? "发布编辑稿" : "Share file draft"}</span>
                      <small>{doc.path}</small>
                      <ChevronRight size={14} />
                    </Action>
                  )}
                </div>
                <div className="carry-versions">
                  <b>{zh ? "可接续版本" : "Available versions"}</b>
                  {!status.heads.length ? (
                    <p>
                      {zh
                        ? "发布后，已授权设备可以在此查看。"
                        : "Shared versions will appear here."}
                    </p>
                  ) : (
                    status.heads.map((h) => (
                      <Action
                        key={h.revision}
                        type="button"
                        disabled={busy}
                        className="model-row"
                        onClick={() => state.view(h)}
                      >
                        <span>
                          {label(h.kind, zh)} · v{h.revision}
                          <small>
                            {h.own
                              ? zh
                                ? "此设备"
                                : "This device"
                              : h.origin === "host"
                                ? zh
                                  ? "主机"
                                  : "Host"
                                : zh
                                  ? "配对设备"
                                  : "Paired device"}{" "}
                            ·{" "}
                            {new Date(h.savedAt).toLocaleString(
                              zh ? "zh-CN" : "en-US",
                              {
                                month: "short",
                                day: "numeric",
                                hour: "2-digit",
                                minute: "2-digit",
                              },
                            )}
                          </small>
                        </span>
                        <ArrowUpRight size={14} />
                      </Action>
                    ))
                  )}
                </div>
              </>
            )}
          </>
        ) : picking ? (
          <ChooseReading
            thread={thread}
            reading={picking}
            onSelect={(v) => {
              void state.publish(v);
              back();
            }}
          />
        ) : confirmFile ? (
          <>
            <strong className="carry-path">{confirmFile.path}</strong>
            {confirmFile.kind === "document" && (
              <p>
                {zh
                  ? "将发布此文件未保存的完整文本。请核对敏感内容。"
                  : "This shares all unsaved text. Check for sensitive content first."}
              </p>
            )}
            <FilePreview file={confirmFile} zh={zh} />
            <Action
              type="button"
              className="carry-primary"
              disabled={
                noAction ||
                (confirmFile.kind === "sheet" &&
                  confirmFile.cells.length > 4096)
              }
              onClick={() => {
                void state.publish(confirmFile);
                back();
              }}
            >
              {zh ? "发布编辑稿" : "Share file draft"}
            </Action>
          </>
        ) : null)}
    </div>,
    document.body,
  );
}

export function Continuity(props: Props) {
  const zh = store((s) => s.locale === "zh");
  const state = useContinuity(
    props.thread.id,
    !!props.anchor,
    props.draft,
    props.paused,
  );
  return (
    <>
      {state.auto && (
        <div className="carry-active">
          <MonitorSmartphone size={13} />
          {zh
            ? "正在同步本会话的后续编辑"
            : "Sharing new draft edits in this chat"}
          <Action type="button" onClick={state.stop}>
            {zh ? "停止" : "Stop"}
          </Action>
        </div>
      )}
      {props.anchor && (
        <Panel
          key={JSON.stringify(state.status?.access)}
          {...props}
          state={state}
        />
      )}
    </>
  );
}
