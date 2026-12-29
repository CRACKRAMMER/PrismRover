import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, History, Play, Plus, Square, Trash2 } from "lucide-react";
import type { Workbench } from "@prism-rover/extension-api";
import {
  emptyBook,
  isQuery,
  parseBook,
  queryTable,
  sqlKey,
  version,
  type Board,
  type Chart,
  type Notebook,
  type QueryEntry,
} from "./board.logic";
import { addQuery, diverged, forkBookKey, recoveryIndex } from "./drafts.logic";

export function SqlPanel({
  api,
  board,
  disabled,
}: {
  api: Workbench;
  board: Board;
  disabled: boolean;
}) {
  const w = api.workspace;
  if (!w || api.readOnly || w.remote) return null;
  const id = sqlKey(w.hostId, w.projectId, w.id, board);
  return <Book key={id} id={id} api={api} board={board} disabled={disabled} />;
}

function Book({
  id,
  api,
  board,
  disabled,
}: {
  id: string;
  api: Workbench;
  board: Board;
  disabled: boolean;
}) {
  const zh = api.language === "zh";
  const t = (a: string, b: string) => (zh ? a : b);
  const [book, set] = useState(
    () => parseBook(api.state.get(id)) ?? emptyBook(),
  );
  const page = book.pages.find((p) => p.id === book.active)!;
  const [open, show] = useState(false);
  const [running, run] = useState(false);
  const [confirm, ask] = useState(false);
  const [error, fail] = useState(false);
  const [result, display] = useState<Chart>();
  const area = useRef<HTMLTextAreaElement>(null);
  const controller = useRef<AbortController | undefined>(undefined);
  const latest = useRef(book);
  const destination = useRef(id);
  const [forked, separate] = useState(false);
  const [history, browse] = useState(false);
  const [writer, setWriter] = useState<boolean>();
  const storage = useRef(api.state);
  storage.current = api.state;
  useEffect(() => {
    if (!open || forked) return;
    let active = true;
    let release: (() => void) | undefined;
    const { claimWriter } = storage.current;
    if (!claimWriter) {
      setWriter(true);
      return;
    }
    void claimWriter(id).then(
      (lease) => {
        if (!active) {
          lease?.release?.();
          return;
        }
        release = lease?.release;
        setWriter(lease !== null);
      },
      () => {
        if (active) setWriter(false);
      },
    );
    return () => {
      active = false;
      release?.();
    };
  }, [open, forked, id]);
  const ready = open && (forked || writer !== undefined);
  function update(next: Notebook) {
    const previous = latest.current;
    if (next === previous) return;
    if (
      next.active !== latest.current.active ||
      next.pages.find((p) => p.id === next.active)?.sql !==
        latest.current.pages.find((p) => p.id === latest.current.active)?.sql
    ) {
      display(undefined);
      fail(false);
      ask(false);
    }
    latest.current = next;
    set(next);
    if (
      (!writer && destination.current === id) ||
      diverged(previous, api.state.get(destination.current))
    ) {
      // Cursor and tab changes are local when another editor owns the book.
      if (!diverged(previous, next)) return;
      const token = Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (b) => b.toString(16).padStart(2, "0"),
      ).join("");
      destination.current = forkBookKey(id, token);
      separate(true);
    }
    api.state.set(destination.current, next);
  }
  function remember(node: HTMLTextAreaElement) {
    const b = latest.current;
    if (page.id !== b.active) return;
    const text = {
      id: page.id,
      sql: node.value,
      start: node.selectionStart,
      end: node.selectionEnd,
    };
    const previous = b.pages.find((p) => p.id === page.id);
    if (
      previous?.sql === text.sql &&
      previous.start === text.start &&
      previous.end === text.end
    )
      return;
    update({ ...b, pages: b.pages.map((x) => (x.id === page.id ? text : x)) });
  }
  useLayoutEffect(() => {
    if (!ready || !area.current) return;
    area.current.focus({ preventScroll: true });
    area.current.setSelectionRange(page.start, page.end);
  }, [page.id, ready]);
  function stop() {
    controller.current?.abort();
    controller.current = undefined;
    run(false);
  }
  useEffect(() => {
    if (disabled) stop();
    return () => {
      controller.current?.abort();
      controller.current = undefined;
    };
  }, [disabled, api.threadId]);
  useEffect(() => {
    run(false);
    display(undefined);
    fail(false);
  }, [api.threadId]);
  const canRun = !disabled && !running && isQuery(page.sql);
  async function execute() {
    if (!canRun || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    run(true);
    fail(false);
    display(undefined);
    try {
      const reply = await api.call(
        "bi.studio",
        {
          request: {
            path: board.path,
            ...version(board),
            method: "POST",
            route: "sql",
            body: { sql: page.sql, limit: 50 },
          },
        },
        request.signal,
      );
      if (
        !request.signal.aborted &&
        latest.current.active === page.id &&
        latest.current.pages.find((p) => p.id === page.id)?.sql === page.sql
      )
        display(queryTable(board, reply));
    } catch {
      if (!request.signal.aborted) fail(true);
    } finally {
      if (controller.current === request) {
        controller.current = undefined;
        run(false);
      }
    }
  }
  function add(query?: QueryEntry) {
    const next = addQuery(book, query);
    if (next === book || running) return;
    update(next);
    browse(false);
  }
  function remove() {
    if (page.sql && !confirm) {
      ask(true);
      return;
    }
    const pages = book.pages.filter((p) => p.id !== page.id);
    update(pages.length ? { active: pages[0].id, pages } : emptyBook());
    ask(false);
  }
  return (
    <section className="bi-sql" aria-label={t("查询工作区", "Query workspace")}>
      <button
        type="button"
        className="bi-sql-toggle"
        aria-expanded={open}
        onClick={() => {
          if (open) setWriter(undefined);
          show(!open);
        }}
      >
        <ChevronDown /> {t("SQL 查询", "SQL queries")}
        <small>
          {board.revision.slice(0, 9)} · {t("只读", "Read only")}
        </small>
      </button>
      {ready && (
        <>
          <nav aria-label={t("查询页", "Queries")}>
            {book.pages.map((x) => (
              <button
                type="button"
                key={x.id}
                disabled={running}
                aria-pressed={x.id === page.id}
                onClick={() => update({ ...book, active: x.id })}
              >
                SQL {x.id}
              </button>
            ))}
            <button
              type="button"
              disabled={running || book.pages.length >= 8}
              aria-label={t("新建查询", "Add query")}
              onClick={() => add()}
            >
              <Plus />
            </button>
            <button
              type="button"
              aria-label={t("删除查询", "Delete query")}
              disabled={running}
              onClick={remove}
            >
              <Trash2 />
            </button>
            {api.state.keys && (
              <button
                type="button"
                className="bi-book-history"
                aria-label={t("恢复 SQL 草稿", "Recover SQL drafts")}
                title={t(
                  "从其他版本恢复查询",
                  "Recover a query from another version",
                )}
                aria-expanded={history}
                onClick={() => browse(!history)}
              >
                <History />
              </button>
            )}
          </nav>
          {forked && (
            <p role="status">
              {t(
                "同一查询在其他窗口打开过，已为此窗口保留独立草稿。",
                "Saved a separate draft to keep both windows’ changes.",
              )}
            </p>
          )}
          {history && (
            <SqlHistory
              api={api}
              id={id}
              active={destination.current}
              full={book.pages.length >= 8}
              disabled={running}
              add={add}
            />
          )}
          {confirm && (
            <div className="bi-actions">
              <button type="button" onClick={() => ask(false)}>
                {t("取消", "Cancel")}
              </button>
              <button type="button" onClick={remove}>
                {t("确认删除此查询", "Confirm removal")}
              </button>
            </div>
          )}
          <textarea
            ref={area}
            spellCheck={false}
            readOnly={running}
            aria-label={t("查询草稿", "SQL draft")}
            value={page.sql}
            maxLength={16384}
            placeholder="SELECT … FROM …"
            onChange={(e) => remember(e.currentTarget)}
            onSelect={(e) => remember(e.currentTarget)}
            onKeyDown={(e) => {
              if (
                (e.ctrlKey || e.metaKey) &&
                e.key === "Enter" &&
                !e.nativeEvent.isComposing
              ) {
                e.stopPropagation();
                e.preventDefault();
                void execute();
              }
            }}
          />
          <div className="bi-actions">
            <small>
              {t("本机草稿 · 最多返回 50 行", "Local draft · Up to 50 rows")}
            </small>
            {running ? (
              <button type="button" onClick={stop}>
                <Square />
                {t("停止查询", "Stop query")}
              </button>
            ) : (
              <button
                type="button"
                className="bi-primary"
                onClick={() => void execute()}
                disabled={!canRun}
              >
                <Play />
                {t("运行查询", "Run query")}
              </button>
            )}
          </div>
          {page.sql && !isQuery(page.sql) && (
            <p>
              {t(
                "请对已导入的表执行单条 SELECT 或 WITH 查询，移除写入、外部读取和注释。",
                "Use a single SELECT or WITH on imported tables. Remove writes, external reads and comments.",
              )}
            </p>
          )}
          {error && (
            <p role="alert">
              {t(
                "查询未完成。请检查语句和文档版本。",
                "Query unavailable. Check the statement and document revision.",
              )}
            </p>
          )}
          {result && !disabled && (
            <div
              className="bi-table"
              role="region"
              aria-label={t("查询结果", "Query result")}
            >
              <table>
                <caption>
                  {t("版本", "Rev")} {board.revision} · SQL {page.id}
                </caption>
                <thead>
                  <tr>
                    {result.columns.map((c, i) => (
                      <th key={i}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((r, i) => (
                    <tr key={i}>
                      {r.map((v, j) => (
                        <td key={j}>{v === null ? "NULL" : String(v)}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {!result.rows.length && (
                <p>{t("无匹配行", "No matching rows")}</p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function SqlHistory({
  api,
  id,
  active,
  full,
  disabled,
  add,
}: {
  api: Workbench;
  id: string;
  active: string;
  full: boolean;
  disabled: boolean;
  add: (page: QueryEntry) => void;
}) {
  const t = (a: string, b: string) => (api.language === "zh" ? a : b);
  const [versions] = useState(() => {
    const keys = api.state.keys?.() ?? [];
    const candidates = recoveryIndex(id, keys);
    if (active !== id && keys.includes(id)) {
      candidates.unshift({ key: id, revision: JSON.parse(id)[6] });
    }
    return candidates.filter((v) => v.key !== active);
  });
  const [limit, more] = useState(5);
  const rows = versions.slice(0, limit).flatMap((v) => {
    const book = parseBook(api.state.get(v.key));
    const pages = book?.pages.filter((p) => p.sql.trim());
    return pages?.length ? [{ ...v, pages }] : [];
  });
  return (
    <section
      className="bi-recovery"
      aria-label={t("其他 SQL 草稿", "Other SQL drafts")}
    >
      <strong>{t("其他 SQL 草稿", "Other SQL drafts")}</strong>
      <p>
        {full
          ? t(
              "查询页已满，先关闭一个查询再恢复。",
              "Close one of the eight queries to restore a copy.",
            )
          : rows.length || versions.length > limit
            ? t(
                "只复制语句到新查询页，不执行查询。",
                "Copy into a new query without running it.",
              )
            : t(
                "此看板没有其他查询草稿。",
                "No other query drafts for this board.",
              )}
      </p>
      {rows.map((v) => (
        <div key={v.key}>
          <h4>
            {t("版本", "Rev")} {v.revision}
            {v.branch && " · " + t("副本", "Copy") + " " + v.branch.slice(0, 6)}
          </h4>
          {v.pages.map((p) => (
            <div className="bi-recovery-item" key={p.id}>
              <pre tabIndex={0}>{p.sql}</pre>
              <button
                type="button"
                disabled={full || disabled}
                onClick={() => add(p)}
                aria-label={t(
                  "将 SQL " + p.id + " 复制到新查询",
                  "Copy SQL " + p.id + " into a new query",
                )}
              >
                <Plus /> SQL {p.id}
              </button>
            </div>
          ))}
        </div>
      ))}
      {versions.length > limit && (
        <button type="button" onClick={() => more(limit + 5)}>
          {t("查看更多版本", "Show more versions")}
        </button>
      )}
    </section>
  );
}
