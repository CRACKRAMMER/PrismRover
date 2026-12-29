import { useEffect, useRef, useState } from "react";
import { FileDown, Database, Filter } from "lucide-react";
import type { Workbench } from "@prism-rover/extension-api";
import {
  importOptions,
  projectSources,
  projectTables,
  validTable,
  reportName,
  reportRequest,
  same,
  object,
  type Board,
  type Filters,
  type Source,
} from "./board.logic";
import { filterKey, readFilters, sameFilters } from "./drafts.logic";

type Props = {
  api: Workbench;
  board: Board;
  disabled: boolean;
  filters: Filters;
  apply: (next: Filters) => Promise<void>;
};

export function ProjectData({ api, board, disabled, filters, apply }: Props) {
  const t = (a: string, b: string) => (api.language === "zh" ? a : b);
  const [mode, choose] = useState<"import" | "filter" | "report">();
  const [tables, setTables] = useState<ReturnType<typeof projectTables>>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [source, setSource] = useState("");
  const [list, options] = useState<Source[]>([]);
  const [active, set] = useState<Source>();
  const storageKey = JSON.stringify([
    "bi.data",
    board.path,
    board.documentId,
    board.revision,
  ]);
  const previous = api.state.get(storageKey);
  const [name, rename] = useState(
    typeof previous?.name === "string" ? previous.name : "",
  );
  const [path, file] = useState(
    typeof previous?.path === "string" ? previous.path : "",
  );
  const [busy, wait] = useState(false);
  const [err, fail] = useState(false);
  const [schemaReady, setSchemaReady] = useState(false);
  const [message, notify] = useState("");
  const draftKey = filterKey(board);
  const [filterDraft, setDraft] = useState<Filters>(
    () => readFilters(board, api.state.get(draftKey)) ?? filters,
  );
  const unconfirmed = !sameFilters(filterDraft, filters);
  function edit(next: Filters) {
    setDraft(next);
    api.state.set(draftKey, next);
  }
  const ticket = useRef(0);
  const block = disabled || busy;
  const ready = !!api.threadId && !api.readOnly && !api.workspace?.remote;
  const controls = board.controls;
  function change(n: string, p: string) {
    rename(n);
    file(p);
    api.state.set(storageKey, { name: n, path: p });
  }
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );
  function switchTo(m: typeof mode) {
    if (block) return;
    choose(mode === m ? undefined : m);
    notify("");
    fail(false);
  }
  async function action(fn: (current: () => boolean) => Promise<void>) {
    if (block) return;
    const id = ++ticket.current;
    wait(true);
    fail(false);
    notify("");
    const current = () => id === ticket.current;
    try {
      await fn(current);
    } catch {
      if (current()) fail(true);
    } finally {
      if (current()) wait(false);
    }
  }
  function pick(s: Source) {
    set(s);
    change(s.suggestion, path);
  }
  function refresh() {
    switchTo("import");
    if (mode === "import") return;
    setSchemaReady(false);
    setFiles([]);
    setTables([]);
    setSource("");
    options([]);
    set(undefined);
    void action(async (live) => {
      const sources = projectSources(await api.call("bi.sources"));
      if (!live()) return;
      setFiles(sources);
      const schema = projectTables(await api.call("bi.schema"));
      if (live()) {
        setTables(schema);
        setSchemaReady(true);
      }
    });
  }
  function inspect(value: string) {
    if (!files.includes(value)) return;
    setSource(value);
    options([]);
    set(undefined);
    void action(async (live) => {
      const incoming = importOptions(
        value,
        await api.call("bi.inspect", { path: value }),
      );
      if (!live()) return;
      options(incoming);
      if (incoming.length === 1) {
        if (previous?.source === value && name) set(incoming[0]);
        else pick(incoming[0]);
      }
    });
  }
  const exists = tables.some(
    (r) => r.name.toLowerCase() === name.toLowerCase(),
  );
  const canImport =
    schemaReady && !!active && validTable(name) && !exists && ready;
  async function ingest() {
    if (!canImport || !active) return;
    await action(async (live) => {
      const result = await api.call("bi.import", {
        path: source,
        table: name,
        ...active.params,
      });
      if (!live()) return;
      if (!object(result) || result.table !== name) throw Error();
      set(undefined);
      options([]);
      setSource("");
      const receipt = t("已导入项目表", "Imported table") + " · " + name;
      try {
        const schema = projectTables(await api.call("bi.schema"));
        if (!live()) return;
        setTables(schema);
        if (!schema.some((row) => row.name === name)) throw Error();
        notify(receipt);
      } catch {
        // The import has committed. Never suggest retrying the write when
        // only the follow-up schema refresh failed.
        if (!live()) return;
        setSchemaReady(false);
        setTables([]);
        notify(
          receipt +
            t(
              "。请重新打开项目数据刷新表。",
              ". Reopen Project data to refresh the table list.",
            ),
        );
      }
    });
  }
  const exportable =
    ready && reportName(path) && controls.complete && !board.dirty && !unconfirmed;
  async function exportFile() {
    if (!exportable) return;
    await action(async (live) => {
      const reply = await api.call(
        "bi.studio",
        reportRequest(board, filters, path),
      );
      if (!live()) return;
      if (
        !object(reply) ||
        !same(board, reply) ||
        !object(reply.data) ||
        reply.data.resource !== path
      )
        throw Error();
      notify(t("已导出快照", "Snapshot exported") + " · " + path);
    });
  }
  return (
    <section
      className="bi-data"
      aria-label={t("看板工具", "Board tools")}
      aria-busy={busy}
    >
      <div className="bi-actions">
        <button
          type="button"
          aria-expanded={mode === "import"}
          disabled={block}
          onClick={refresh}
        >
          <Database />
          {t("项目数据", "Project data")}
        </button>
        {controls.filters.length > 0 && (
          <button
            type="button"
            aria-expanded={mode === "filter"}
            disabled={block || !controls.complete}
            onClick={() => switchTo("filter")}
          >
            <Filter />
            {t("筛选", "Filters")}
            {Object.keys(filters).length > 0 && (
              <small className="bi-filter-count">
                {Object.keys(filters).length}
              </small>
            )}
          </button>
        )}
        <button
          type="button"
          aria-expanded={mode === "report"}
          disabled={block || !ready || !controls.complete}
          onClick={() => switchTo("report")}
        >
          <FileDown />
          HTML
        </button>
      </div>
      {unconfirmed && (
        <div className="bi-actions bi-filter-pending">
          <small>{t("有未应用的筛选，图表和导出尚未更新。", "Unapplied filters. Review before exporting.")}</small>
          {mode !== "filter" && (
            <button type="button" disabled={block} onClick={() => switchTo("filter")}>
              {t("核对筛选", "Review filters")}
            </button>
          )}
          <button type="button" disabled={block} onClick={() => edit(filters)}>
            {t("撤销筛选修改", "Reset filter edits")}
          </button>
        </div>
      )}
      {!controls.complete && (
        <p>
          {t(
            "当前筛选条件暂不支持精确引用和导出。",
            "This filter type cannot be referenced or exported precisely yet.",
          )}
        </p>
      )}
      {Object.keys(filters).length > 0 && (
        <small>
          {Object.entries(filters)
            .map(([k, v]) => k + " = " + String(v))
            .join(" · ")}
        </small>
      )}
      {mode && (
        <article>
          {mode === "import" && (
            <>
              <h4>{t("项目中的数据文件", "Data files in this project")}</h4>
              <nav aria-label={t("选择数据文件", "Choose source")}>
                {files.map((f) => (
                  <button
                    type="button"
                    key={f}
                    disabled={block}
                    aria-pressed={source === f}
                    onClick={() => inspect(f)}
                  >
                    {f}
                  </button>
                ))}
              </nav>
              {!files.length && !busy && (
                <p>
                  {t(
                    "项目根目录中没有可导入的表格。",
                    "No supported project files found.",
                  )}
                </p>
              )}
              {list.length > 1 && (
                <nav aria-label={t("工作表或源表", "Sheet or source table")}>
                  {list.map((item, i) => (
                    <button
                      type="button"
                      key={i}
                      disabled={block}
                      aria-pressed={active === item}
                      onClick={() => pick(item)}
                    >
                      {item.name}
                    </button>
                  ))}
                </nav>
              )}
              {active && (
                <>
                  <label>
                    {t("新表名", "New table")}
                    <input
                      maxLength={128}
                      value={name}
                      disabled={block}
                      onChange={(e) => {
                        change(e.target.value, path);
                        api.state.set(storageKey, {
                          name: e.target.value,
                          path,
                          source,
                        });
                      }}
                    />
                  </label>
                  <p>
                    {exists
                      ? t(
                          "表名已存在，请改名。",
                          "Table already exists. Choose another name.",
                        )
                      : t(
                          "将选定数据复制到项目，原文件保持不变。",
                          "Copies the chosen data into the project and leaves the source intact.",
                        )}
                  </p>
                  <button
                    type="button"
                    className="bi-primary"
                    disabled={block || !canImport}
                    onClick={() => void ingest()}
                  >
                    {t("导入快照", "Import snapshot")}
                  </button>
                </>
              )}
              {tables.length > 0 && (
                <h4>{t("已导入的表", "Imported tables")}</h4>
              )}
              {tables.map((tab) => (
                <details key={tab.name}>
                  <summary>
                    {tab.name} · {tab.columns.length}
                  </summary>
                  {tab.columns.map((c, i) => (
                    <p key={i}>{c}</p>
                  ))}
                </details>
              ))}
              <small>
                {t(
                  "项目表和看板内嵌数据分别保存。",
                  "Project tables and embedded board data are stored separately.",
                )}
              </small>
            </>
          )}
          {mode === "filter" && (
            <>
              {controls.filters.map((f) => (
                <div key={f.id}>
                  <h4>{f.label}</h4>
                  {f.options.length ? (
                    <nav aria-label={f.label}>
                      {f.options.map((v, i) => (
                        <button
                          key={i}
                          type="button"
                          disabled={block}
                          aria-pressed={filterDraft[f.id] === v}
                          onClick={() => edit({ ...filterDraft, [f.id]: v })}
                        >
                          {String(v)}
                        </button>
                      ))}
                    </nav>
                  ) : (
                    <input
                      aria-label={f.label}
                      maxLength={128}
                      disabled={block}
                      value={String(filterDraft[f.id] ?? "")}
                      onChange={(e) => {
                        const next = { ...filterDraft };
                        if (e.target.value) next[f.id] = e.target.value;
                        else delete next[f.id];
                        edit(next);
                      }}
                    />
                  )}
                </div>
              ))}
              <div className="bi-actions">
                <button type="button" disabled={block} onClick={() => edit({})}>
                  {t("清空", "Clear")}
                </button>
                <button
                  type="button"
                  className="bi-primary"
                  disabled={block}
                  onClick={() =>
                    void action(async (live) => {
                      await apply(filterDraft);
                      if (live()) choose(undefined);
                    })
                  }
                >
                  {t("应用筛选", "Apply filters")}
                </button>
              </div>
            </>
          )}
          {mode === "report" && (
            <>
              <label>
                {t("新 HTML 文件名", "New HTML filename")}
                <input
                  disabled={block}
                  maxLength={200}
                  value={path}
                  onChange={(e) => change(name, e.target.value)}
                  placeholder="report.html"
                />
              </label>
              <p>
                {board.dirty
                  ? t("请先保存看板。", "Save the board first.")
                  : t(
                      "导出当前筛选下的整张看板。文件可能包含敏感数据，分享前请检查。",
                      "Exports the whole filtered board. Check for sensitive data before sharing.",
                    )}
              </p>
              <button
                type="button"
                className="bi-primary"
                disabled={block || !exportable}
                onClick={() => void exportFile()}
              >
                {t("导出静态报告", "Export snapshot")}
              </button>
            </>
          )}
          {busy && (
            <p role="status">
              {t(
                "处理中，写入需确认…",
                "Working. Changes require confirmation…",
              )}
            </p>
          )}
          {err && (
            <p role="alert">
              {t(
                "操作未确认。请核对权限、版本和目标是否已存在。",
                "Operation unconfirmed. Check access, revision and existing files.",
              )}
            </p>
          )}
          {!busy && message && <p role="status">{message}</p>}
        </article>
      )}
    </section>
  );
}
