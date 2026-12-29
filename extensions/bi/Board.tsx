import { useEffect, useRef, useState } from "react";
import {
  AtSign,
  ChartNoAxesCombined,
  Check,
  CopyPlus,
  Database,
  RefreshCw,
  Save,
  Table2,
  TriangleAlert,
} from "lucide-react";
import type { Props } from "@prism-rover/extension-api";
import {
  canEdit,
  chartSelection,
  reviewState,
  projectChart,
  object,
  parseBoard,
  parseDraft,
  same,
  series,
  validCopy,
  version,
  type Board,
  type BoardDraft,
  type Chart,
} from "./board.logic";
import { Composition } from "./Composition";
import { request, staged, type PickChart } from "./composition.logic";
import { ProjectData } from "./ProjectData";
import type { Filters } from "./board.logic";
import { SqlPanel } from "./SqlPanel";
import { selectionKey } from "./drafts.logic";
import "./board.css";

export function Graph({ chart: c, zh }: { chart: Chart; zh: boolean }) {
  const data = series(c);
  const [table, show] = useState(false);
  const peak = Math.max(0, ...data.map((d) => Math.abs(d.value)));
  const fmt = Intl.NumberFormat(zh ? "zh-CN" : "en-US", {
    maximumFractionDigits: 3,
  });
  return (
    <div className="bi-graph">
      <div className="bi-legend">
        <span>
          {c.columns[c.label]}{" "}
          {c.columns[c.label] && c.columns[c.value] ? " / " : ""}{" "}
          {c.columns[c.value]}
        </span>
        {data.length > 0 && (
          <button
            type="button"
            aria-pressed={table}
            onClick={() => show(!table)}
          >
            {table ? <ChartNoAxesCombined /> : <Table2 />}
            {table ? (zh ? "图表" : "Chart") : zh ? "明细" : "Table"}
          </button>
        )}
      </div>
      {!c.rows.length || !c.columns.length ? (
        <p>
          {zh ? "此组件没有可展示的数据" : "No preview data for this component"}
        </p>
      ) : table || !data.length ? (
        <div className="bi-table">
          <table>
            <thead>
              <tr>
                {c.columns.map((name, i) => (
                  <th key={i}>{name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {c.rows.map((row, i) => (
                <tr key={i}>
                  {row.map((val, j) => (
                    <td key={j}>{String(val ?? "—")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div role="list" className="bi-bars">
          {data.slice(0, 12).map(({ label, value }, i) => (
            <div role="listitem" key={i}>
              <span title={label}>{label}</span>
              <div>
                <i
                  data-negative={value < 0}
                  style={{
                    width: (peak ? (Math.abs(value) / peak) * 100 : 0) + "%",
                  }}
                />
              </div>
              <b>{fmt.format(value)}</b>
            </div>
          ))}
        </div>
      )}
      {c.partial && (
        <small>{zh ? "仅预览部分数据。请先筛选再分享。" : "Partial preview. Narrow the filters before sharing."}</small>
      )}
      {!table && data.length > 12 && (
        <small>
          {zh
            ? "显示前 12 行，切换到明细以查看更多。"
            : "First 12 rows. Open Table to see more."}
        </small>
      )}
    </div>
  );
}

export default function BoardEditor({ editor, api }: Props) {
  if (!editor) throw Error("Missing editor");
  const zh = api.language === "zh";
  const t = (cn: string, en: string) => (zh ? cn : en);
  const latest = useRef({ api, editor });
  latest.current = { api, editor };
  const [board, setBoard] = useState<Board>();
  const [filters, setFilters] = useState<Filters>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copy, setCopy] = useState<string>();
  const [selected, choose] = useState("");
  const [combination, noticeComposition] = useState("");
  const [changed, setChanged] = useState(false);
  const [incoming, setIncoming] = useState<import("@prism-rover/extension-api").AssistantDraft>();
  const pendingReview = useRef(incoming);
  const draft = parseDraft(editor.draft);
  const ref = useRef(0);
  const saving = busy || editor.saving;
  const disabled = api.readOnly || !!api.workspace?.remote;
  const conflict =
    !!board?.compositionPending ||
    !!(draft && board && (!same(board, draft) || draft.pending)) ||
    changed || !!incoming;
  const current =
    board?.charts.find((c) => c.id === (draft?.widgetId || selected)) ??
    board?.charts[0];
  const unsent = draft && draft.title !== draft.committedTitle;
  const stateError = t(
    "文档已变化或操作未完成。已保留草稿，请核对当前版本。",
    "The document changed or the operation did not finish. Your draft was kept. Check the current version.",
  );
  async function load(review = false) {
    if (disabled) return;
    const notice = pendingReview.current;
    const ticket = ++ref.current;
    setBusy(true);
    const { editor, api } = latest.current;
    try {
      const b = parseBoard(
        await api.call("bi.open", { path: editor.path }),
        editor.path,
      );
      if (ticket !== ref.current) return;
      const result = reviewState(b, notice, pendingReview.current, review);
      if (result === "pending") {
        if (!board) {
          setBoard(b);
          setFilters(b.controls.defaults);
        }
        return;
      }
      if (result === "stale") {
        setError(t("助手草稿已变化，请检查最新版本。", "The assistant draft changed. Check the latest version."));
        setChanged(true);
        return;
      }
      pendingReview.current = undefined;
      setIncoming(undefined);
      setError("");
      setBoard(b);
      setFilters(b.controls.defaults);
      const stored = result === "review" ? notice?.targetId : api.state.get(selectionKey(b))?.id;
      const selectedChart = b.charts.find(c => c.id === stored) ?? b.charts[0];
      choose(selectedChart?.id ?? "");
      setChanged(false);
      const existing = parseDraft(latest.current.editor.draft);
      if (!existing && b.dirty) {
        const c = selectedChart;
        editor.change({
          ...version(b),
          widgetId: c?.id ?? "",
          title: c?.title ?? "",
          committedTitle: c?.title ?? "",
          remote: true,
        });
      }
    } catch (err) {
      if (ticket === ref.current) {
        setError(
          String(err).includes("extension unavailable") ?
          t("这台主机未提供 BI Harness 服务。请使用包含该服务的桌面版本打开看板，原文件保持不变。",
            "BI Harness is not included on this host. Open the dashboard in a desktop build with the service. The file is unchanged.") :
          t(
            "无法读取看板。请检查主机上的 BI Harness 服务、文件版本及访问权限。",
            "Cannot read board. Check the BI Harness service on this host, file version and permissions.",
          ),
        );
        setChanged(true);
      }
    } finally {
      if (ticket === ref.current) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    return () => {
      ref.current++;
    };
  }, [editor.path, disabled]);
  // Opening the latest revision from a historical reference must also work
  // when its editor is already mounted. Finish pending saves first. load()
  // reconciles against the latest draft and leaves divergent edits intact.
  const lastRefresh = useRef(editor.refreshRequest);
  useEffect(() => {
    if (disabled || saving || lastRefresh.current === editor.refreshRequest) return;
    lastRefresh.current = editor.refreshRequest;
    void load();
  }, [disabled, saving, editor.refreshRequest]);
  // File notifications may arrive after a successful save. Verify the saved
  // revision instead of reporting a conflict on the editor's own write.
  const [changeEvent, notice] = useState(0);
  useEffect(() => editor.onChange((hint) => {
    if (hint) {
      pendingReview.current = hint;
      setIncoming(hint);
    } else notice((n)=>n+1);
  }));
  const checked = useRef(0);
  useEffect(() => {
    if (!board || saving || disabled || changeEvent === checked.current) return;
    let live = true;
    const stamp = ref.current;
    const { api, editor } = latest.current;
    const verify = async () => {
      try {
        const b = parseBoard(
          await api.call("bi.open", { path: editor.path }),
          editor.path,
        );
        if (
          live &&
          ref.current === stamp &&
          (!same(board, b) || board.dirty !== b.dirty)
        )
          setChanged(true);
      } catch {
        if (live && ref.current === stamp) setChanged(true);
      } finally {
        if (live && ref.current === stamp) checked.current = changeEvent;
      }
    };
    void verify();
    return () => {
      live = false;
    };
  }, [changeEvent, board, saving, disabled]);
  useEffect(() =>
    editor.onSave(async (as) => {
      const { api, editor } = latest.current;
      if (
        !board ||
        disabled ||
        busy ||
        !api.threadId ||
        board.compositionPending ||
        !draft?.remote ||
        unsent ||
        draft.pending ||
        (!as && conflict) ||
        (as !== undefined && !validCopy(as, editor.path))
      )
        throw Error(stateError);
      const ticket = ++ref.current;
      try {
        const saved = await api.call("bi.save", {
          path: editor.path,
          ...version(draft),
          ...(as ? { saveAs: as } : {}),
        });
        if (!object(saved) || saved.resource !== (as ?? editor.path))
          throw Error();
        if (ticket !== ref.current) throw Error(stateError);
        if (as) {
          // Save As must not drop the original draft or overwrite another tab.
          setCopy(undefined);
          api.open(as);
        } else {
          const later = parseDraft(latest.current.editor.draft);
          if (
            later &&
            same(board, later) &&
            later.title !== draft.title &&
            later.widgetId === draft.widgetId
          )
            latest.current.editor.change({
              ...later,
              remote: false,
              committedTitle: draft.title,
            });
          setBoard({ ...board, dirty: false });
          setError("");
          setChanged(false);
        }
      } catch {
        if (ticket === ref.current) {
          setChanged(true);
          setError(stateError);
        }
        throw Error(stateError);
      }
    }),
  );
  async function combine(picks?: PickChart[], proof?: string) {
    if (
      !board ||
      saving ||
      disabled ||
      !api.threadId ||
      (picks ? !!draft || conflict || board.dirty : !board.compositionPending)
    )
      return;
    const ticket = ++ref.current;
    setBusy(true);
    noticeComposition("");
    try {
      if (picks && proof) {
        const result = staged(
          board,
          picks,
          await api.call("bi.studio", request(board, picks, proof)),
        );
        if (ticket !== ref.current) return;
        noticeComposition(
          result.verified
            ? t(
                "已核对草稿中每张图表的筛选结果。保存后才会更新文件。",
                "All filter results match. Save the draft to update the file.",
              )
            : t(
                "已写入 " + result.count + " 张图表，验证未通过。原文件不变。",
                result.count +
                  " charts staged. Verification failed. Original file unchanged.",
              ),
        );
      } else if (!picks && board.compositionPending) {
        const result = await api.call("bi.discard", {
          path: board.path,
          ...version(board),
        });
        if (ticket !== ref.current) return;
        if (!object(result) || result.discarded !== true) throw Error();
        latest.current.editor.change(undefined);
        noticeComposition(
          t("已丢弃未通过验证的草稿。", "Incomplete draft discarded."),
        );
      }
    } catch {
      if (ticket === ref.current)
        noticeComposition(
          t(
            "未确认操作结果，请核对当前版本。",
            "Action not confirmed. Check the current revision.",
          ),
        );
    } finally {
      if (ticket === ref.current) await load();
    }
  }
  async function apply() {
    const { api, editor } = latest.current;
    if (
      !board ||
      !current ||
      !draft ||
      saving ||
      conflict ||
      disabled ||
      !api.threadId ||
      !draft.title.trim() ||
      draft.widgetId !== current.id ||
      !canEdit(current.id)
    )
      return;
    const ticket = ++ref.current;
    setBusy(true);
    try {
      const target = { path: editor.path, ...version(board) };
      const snap = await api.call("bi.studio", {
        request: { ...target, method: "GET", route: "snapshot" },
      });
      if (ticket !== ref.current) return;
      if (
        !object(snap) ||
        !same(board, snap) ||
        !object(snap.data) ||
        !object(snap.data.revisions)
      )
        throw Error();
      const revision = snap.data.revisions[current.id];
      if (!revision || typeof revision !== "string") throw Error();
      editor.change({ ...draft, pending: true });
      const next = await api.call("bi.studio", {
        request: {
          ...target,
          method: "PATCH",
          route: "widgets/" + current.id,
          body: { revision, patch: { title: draft.title.trim() } },
        },
      });
      if (ticket !== ref.current) return;
      if (
        !object(next) ||
        next.documentId !== board.documentId ||
        typeof next.revision !== "string" ||
        !next.revision ||
        next.revision === board.revision ||
        next.dirty !== true
      )
        throw Error();
      const title = draft.title.trim();
      editor.change({
        ...draft,
        title,
        committedTitle: title,
        revision: next.revision,
        remote: true,
        pending: false,
      });
      setBoard({
        ...board,
        dirty: true,
        revision: next.revision,
        charts: board.charts.map((c) =>
          c.id === current.id ? { ...c, title } : c,
        ),
      });
      setError("");
      setChanged(false);
    } catch {
      if (ticket === ref.current) {
        setError(stateError);
        setChanged(true);
      }
    } finally {
      if (ticket === ref.current) setBusy(false);
    }
  }
  function edit(c: Chart, title: string) {
    if (!board || conflict || busy || disabled || copy !== undefined) return;
    const state: BoardDraft = {
      ...version(board),
      widgetId: c.id,
      title,
      committedTitle: c.title,
      remote: board.dirty,
    };
    editor!.change(title === c.title && !board.dirty ? undefined : state);
  }
  function select(c: Chart) {
    if (!board || saving || unsent || conflict) return;
    choose(c.id);
    api.state.set(selectionKey(board), { id: c.id });
    if (draft) edit(c, c.title);
  }
  const canRebase =
    board &&
    draft &&
    !changed && !incoming &&
    board.documentId === draft.documentId &&
    draft.widgetId === current?.id;
  const title = t("看板", "Board");
  return (
    <section aria-label="BI Harness" className="bi-board" aria-busy={saving}>
      <header>
        <Database />
        <div>
          <small>BI Harness</small>
          <h3 title={editor.path}>{board?.title || editor.path}</h3>
        </div>
        <button
          type="button"
          disabled={saving || disabled}
          title={t("检查最新版本", "Check latest version")}
          aria-label={t("检查最新版本", "Check latest version")}
          onClick={() => void load()}
        >
          <RefreshCw />
        </button>
      </header>
      {disabled && (
        <p>
          {t(
            "请在项目所在的桌面主机上打开看板。",
            "Open this board on its desktop host.",
          )}
        </p>
      )}
      {!board && error && (
        <p role="alert">
          <TriangleAlert />
          {error}
        </p>
      )}
      {!board && !error && !disabled && (
        <p role="status">{t("正在读取看板…", "Opening board…")}</p>
      )}
      {board && (
        <>
          <div className="bi-status">
            <span>
              {board.charts.length} {t("个组件", "components")}
            </span>
            <small title={board.revision}>
              {t("版本", "Rev")} {board.revision.slice(0, 9)}
            </small>
            {draft && <b>{t("未保存", "Unsaved")}</b>}
          </div>
          {combination && (
            <p role="status" className="bi-stage-note">
              {combination}
            </p>
          )}
          {board.compositionPending ? (
            <aside role="alert">
              <p>
                <TriangleAlert />{" "}
                {t(
                  "组合验证未完成。已阻止保存和导出，原看板不受影响。",
                  "Unverified changes. Saving and exporting are blocked. The original board is unchanged.",
                )}
              </p>
              <button
                type="button"
                disabled={saving || disabled || !api.threadId}
                onClick={() => void combine()}
              >
                {t("丢弃未完成的草稿", "Discard incomplete draft")}
              </button>
            </aside>
          ) : (
            conflict && (
              <aside role="alert">
                <p>
                  <TriangleAlert />{" "}
                  {error || (incoming
                    ? t("助手提交了看板草稿。原文件尚未修改。", "An assistant draft is ready. The original is unchanged.")
                    : draft ? t(
                      "请先核对版本，原稿不会自动覆盖。",
                      "Check the revision before making changes. Your draft is preserved.",
                    ) : t(
                      "看板版本已变化，请重新加载。",
                      "The board has changed. Reload to view the latest revision.",
                    ))}
                </p>
                {incoming && (
                  <button type="button" disabled={saving} onClick={()=>void load(true)}>
                    {t("审查助手草稿", "Review assistant draft")}
                  </button>
                )}
                {draft && (
                  <>
                    <p>
                      {t("原稿", "Draft")} · {draft.title} (
                      {draft.revision.slice(0, 9)})
                    </p>
                    {canRebase && current && (
                      <>
                        <p>
                          {t("当前版本", "Current")} · {current.title} (
                          {board.revision.slice(0, 9)})
                        </p>
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            editor.change(
                              draft.title === current.title && !board.dirty
                                ? undefined
                                : {
                                    ...draft,
                                    ...version(board),
                                    remote: board.dirty,
                                    committedTitle: current.title,
                                    pending: false,
                                  },
                            );
                            setChanged(false);
                            setError("");
                          }}
                        >
                          {t(
                            "在此版本上继续编辑原稿",
                            "Use this revision for my draft",
                          )}
                        </button>
                      </>
                    )}
                  </>
                )}
              </aside>
            )
          )}
          {!disabled && (
            <ProjectData
              key={JSON.stringify([
                board.documentId,
                board.revision,
                api.threadId,
              ])}
              api={api}
              board={board}
              disabled={saving || conflict || !!unsent}
              filters={filters}
              apply={async (next) => {
                const ticket = ++ref.current;
                setBusy(true);
                try {
                  const result = parseBoard(
                    await api.call("bi.open", {
                      path: board.path,
                      filters: next,
                    }),
                    board.path,
                  );
                  if (ref.current !== ticket) return;
                  if (!same(board, result) || board.dirty !== result.dirty) {
                    setChanged(true);
                    throw Error(stateError);
                  }
                  setFilters(next);
                  setBoard(result);
                } finally {
                  if (ref.current === ticket) setBusy(false);
                }
              }}
            />
          )}
          {!disabled &&
            !board.dirty &&
            api.threadId &&
            board.charts.length > 0 && (
              <Composition
                key={JSON.stringify([
                  api.threadId,
                  board.path,
                  board.documentId,
                  board.revision,
                ])}
                api={api}
                board={board}
                disabled={saving || conflict || !!draft}
                submit={combine}
              />
            )}
          <nav aria-label={t("看板组件", "Board components")}>
            {board.charts.map((c) => (
              <button
                type="button"
                key={c.id}
                aria-pressed={c.id === current?.id}
                disabled={!!unsent || saving || conflict}
                onClick={() => select(c)}
              >
                {c.title}
              </button>
            ))}
          </nav>
          {current ? (
            <article>
              <div className="bi-card-heading">
                <h4>{current.title}</h4>
                <button
                  type="button"
                  className="bi-mention"
                  disabled={
                    conflict ||
                    saving ||
                    disabled ||
                    !api.reference ||
                    (api.threadId !== undefined && !api.roleId?.startsWith("bi.")) ||
                    !!unsent ||
                    !board.controls.complete
                  }
                  onClick={() => {
                    try {
                      api.reference?.(
                        "bi.selection",
                        current.title,
                        chartSelection(board, current, filters),
                      );
                    } catch {
                      api.notify(
                        t(
                          "请打开可编辑的对话",
                          "Open an editable conversation",
                        ),
                        true,
                      );
                    }
                  }}
                >
                  <AtSign />
                  {api.threadId && !api.roleId?.startsWith("bi.")
                    ? t("请先在输入框选择 BI 分析师", "Select BI Analyst in the composer")
                    : t("引用图表", "Reference chart")}
                </button>
              </div>
              <Graph key={current.id} chart={current} zh={zh} />
              {api.ChartSharing && api.threadId && (
                <api.ChartSharing chart={conflict || saving || draft || unsent || !board.controls.complete ?
                  undefined : projectChart(board, current)} />
              )}
              <label>
                {t("图表标题", "Chart title")}
                <input
                  disabled={
                    conflict ||
                    busy ||
                    copy !== undefined ||
                    disabled ||
                    !api.threadId ||
                    !canEdit(current.id)
                  }
                  maxLength={256}
                  value={draft?.title ?? current.title}
                  onChange={(e) => edit(current, e.target.value)}
                />
              </label>
              {unsent && draft && (
                <div className="bi-actions">
                  <button
                    type="button"
                    disabled={saving || conflict}
                    onClick={() => edit(current, current.title)}
                  >
                    {t("取消编辑", "Cancel edit")}
                  </button>
                  <button
                    type="button"
                    className="bi-primary"
                    disabled={
                      saving || !draft.title.trim() || conflict || !api.threadId
                    }
                    onClick={() => void apply()}
                  >
                    <Check />
                    {t("应用至草稿", "Apply to draft")}
                  </button>
                </div>
              )}
            </article>
          ) : (
            <p>
              {title} · {t("还没有可展示的组件", "No available components")}
            </p>
          )}
          <SqlPanel api={api} board={board} disabled={saving || conflict} />
          {!api.threadId && (
            <p>
              {t(
                "在工作区打开会话后即可编辑和审批。",
                "Open a conversation to edit and review changes.",
              )}
            </p>
          )}
          {draft?.remote &&
            !board.compositionPending &&
            !unsent &&
            !draft.pending && (
              <footer>
                {copy !== undefined ? (
                  <>
                    <label>
                      {t("副本路径", "Copy path")}
                      <input
                        value={copy}
                        onChange={(e) => setCopy(e.target.value)}
                      />
                    </label>
                    <div className="bi-actions">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setCopy(undefined)}
                      >
                        {t("取消", "Cancel")}
                      </button>
                      <button
                        type="button"
                        disabled={
                          !validCopy(copy, editor.path) ||
                          saving ||
                          !api.threadId
                        }
                        onClick={() => void editor.save(copy)}
                      >
                        {t("保存副本", "Save copy")}
                      </button>
                    </div>
                  </>
                ) : (
                  <div className="bi-actions">
                    <button
                      type="button"
                      disabled={saving || !api.threadId}
                      onClick={() =>
                        setCopy(editor.path.replace(/\.bihx$/i, "-copy.bihx"))
                      }
                    >
                      <CopyPlus />
                      {t("另存为", "Save as")}
                    </button>
                    <button
                      type="button"
                      className="bi-primary"
                      disabled={conflict || saving || !api.threadId}
                      onClick={() => void editor.save()}
                    >
                      <Save />
                      {t("保存看板", "Save board")}
                    </button>
                  </div>
                )}
              </footer>
            )}
        </>
      )}
    </section>
  );
}
