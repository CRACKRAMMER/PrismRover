import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  Layers3,
  RefreshCw,
  X,
} from "lucide-react";
import type { Workbench } from "@prism-rover/extension-api";
import { canEdit, parseBoard, version, type Board } from "./board.logic";
import {
  picksFor,
  preview,
  problem,
  request,
  sources,
  type Preview,
  type PickChart,
} from "./composition.logic";

export function Composition({
  api,
  board,
  disabled,
  submit,
}: {
  api: Workbench;
  board: Board;
  disabled: boolean;
  submit: (picks: PickChart[], proof: string) => Promise<void>;
}) {
  const zh = api.language === "zh";
  const t = (a: string, b: string) => (zh ? a : b);
  const key = JSON.stringify([
    "combine.v1",
    board.path,
    board.documentId,
    board.revision,
  ]);
  const [picks, setPicks] = useState(() =>
    picksFor(board, api.state.get(key)?.picks),
  );
  const [open, toggle] = useState(false);
  const [reading, wait] = useState(false);
  const [err, fail] = useState("");
  const [list, files] = useState<string[]>([]);
  const [src, source] = useState<Board>();
  const [widget, choose] = useState("");
  const [report, show] = useState<Preview>();
  const requestRef = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => requestRef.current?.abort(), []);
  const writing = disabled || !api.threadId;
  const locked = writing || reading;
  const retry = t(
    "无法读取当前版本。请刷新后重新核对。",
    "Cannot read this revision. Refresh to check again.",
  );
  function update(next: PickChart[]) {
    show(undefined);
    fail("");
    setPicks(next);
    api.state.set(key, next.length ? { picks: next } : undefined);
  }
  async function read(fn: (signal: AbortSignal) => Promise<() => void>) {
    if (locked) return;
    requestRef.current?.abort();
    const token = new AbortController();
    requestRef.current = token;
    wait(true);
    fail("");
    try {
      const commit = await fn(token.signal);
      if (!token.signal.aborted) commit();
    } catch {
      if (!token.signal.aborted) fail(retry);
    } finally {
      if (!token.signal.aborted) wait(false);
    }
  }
  function reload() {
    source(undefined);
    choose("");
    files([]);
    show(undefined);
    void read(async (signal) => {
      const result = sources(board, await api.call("bi.sources", {}, signal));
      return () => files(result);
    });
  }
  function select(path: string) {
    choose("");
    source(undefined);
    void read(async (signal) => {
      const b = parseBoard(await api.call("bi.open", { path }, signal), path);
      return () => {
        if (b.dirty || b.documentId === board.documentId) {
          fail(
            t("请选择已保存的另一份看板。", "Choose a different saved board."),
          );
          return;
        }
        source(b);
        if (b.charts.length === 1) choose(b.charts[0].id);
      };
    });
  }
  function add(id: string) {
    if (!src || !widget || locked) return;
    const next = picksFor(board, [
      ...picks,
      {
        source: { path: src.path, ...version(src) },
        widgetId: widget,
        targetId: id,
      },
    ]);
    if (!next.length) {
      fail(
        t(
          "来源已变化，请先移除同一文件的旧图表。",
          "Remove old charts from this file before changing its revision.",
        ),
      );
      return;
    }
    update(next);
    choose("");
    source(undefined);
  }
  const title = t("组合图表", "Combine charts");
  return (
    <section className="bi-combine" aria-label={title} aria-busy={reading}>
      <button
        className="bi-combine-toggle"
        aria-expanded={open}
        disabled={writing}
        onClick={() => {
          if (!open) reload();
          else {
            requestRef.current?.abort();
            wait(false);
          }
          toggle(!open);
        }}
      >
        <Layers3 />
        {title}
        <small>
          {picks.length > 0
            ? picks.length + " / 6"
            : t("来自其他看板", "From other boards")}
        </small>
        <ChevronDown />
      </button>
      {open && (
        <div>
          <p>
            {t(
              "替换指定图表，保留目标布局。验证通过后先写入草稿。",
              "Replace selected charts in the current layout. Verify first, then stage a draft.",
            )}
          </p>
          {picks.map((p, i) => {
            const item = report?.items[i];
            return (
              <div className="bi-pick" key={p.targetId}>
                <div>
                  <strong>
                    {item && "info" in item ? item.info.from : p.widgetId}
                  </strong>
                  <ArrowRight />
                  <strong>
                    {board.charts.find((c) => c.id === p.targetId)?.title}
                  </strong>
                  <button
                    aria-label={t("移除", "Remove") + " " + p.targetId}
                    disabled={locked}
                    onClick={() => update(picks.filter((_, k) => k !== i))}
                  >
                    <X />
                  </button>
                </div>
                <small>
                  {p.source.path} · {p.source.revision.slice(0, 9)} →{" "}
                  {board.path}
                </small>
                {item &&
                  ("issue" in item ? (
                    <p role="alert">{problem(item.issue, zh)}</p>
                  ) : (
                    <>
                      <div className="bi-chain">
                        <Check /> {item.info.dependencies.join(" / ")} ·{" "}
                        {item.info.dimension} × {item.info.metric}
                      </div>
                      <details>
                        <summary>
                          {t("字段和筛选依赖", "Fields and filters")}
                        </summary>
                        <p>{item.info.fields.join(" · ")}</p>
                        <p>
                          {Object.entries(item.info.bindings ?? {})
                            .map(([id, field]) => id + " → " + String(field))
                            .join(" · ")}
                        </p>
                      </details>
                      <dl>
                        {item.checks.map((c, n) => (
                          <div key={n} title={c.fingerprint}>
                            <dt>
                              {Object.entries(c.filters)
                                .map(([k, v]) => k + " = " + String(v))
                                .join(", ") || t("全部", "All")}
                            </dt>
                            <dd>
                              <strong>
                                {c.valueSum.toLocaleString(
                                  zh ? "zh-CN" : "en-US",
                                  { maximumSignificantDigits: 15 },
                                )}
                              </strong>{" "}
                              · {c.rows} {t("行", c.rows===1?"row":"rows")}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </>
                  ))}
              </div>
            );
          })}
          {picks.length < Math.min(6, board.charts.length) && (
            <>
              <div className="bi-card-heading">
                <b>{t("来源看板", "Source board")}</b>
                <button
                  disabled={locked}
                  aria-label={t("刷新候选", "Refresh candidates")}
                  onClick={reload}
                >
                  <RefreshCw />
                </button>
              </div>
              <nav aria-label={t("来源看板", "Source board")}>
                {list.map((f) => (
                  <button
                    key={f}
                    disabled={locked}
                    aria-pressed={src?.path === f}
                    onClick={() => select(f)}
                  >
                    {f}
                  </button>
                ))}
              </nav>
              {!list.length && !reading && !err && (
                <p>
                  {t(
                    "请在项目根目录中放入另一份 .bihx 看板。",
                    "Add another .bihx board to this project’s root folder.",
                  )}
                </p>
              )}
              {src && (
                <>
                  <b>{t("选择来源图表", "Choose source chart")}</b>
                  <nav aria-label={t("来源图表", "Source chart")}>
                    {src.charts.map((c) => (
                      <button
                        key={c.id}
                        disabled={locked || !canEdit(c.id)}
                        aria-pressed={widget === c.id}
                        onClick={() => choose(c.id)}
                      >
                        {c.title}
                      </button>
                    ))}
                  </nav>
                  {widget && (
                    <>
                      <b>{t("替换此处的图表", "Replace chart here")}</b>
                      <nav aria-label={t("替换图表", "Replace chart")}>
                        {board.charts.map((c) => (
                          <button
                            key={c.id}
                            disabled={
                              locked ||
                              !canEdit(c.id) ||
                              picks.some((p) => p.targetId === c.id)
                            }
                            onClick={() => add(c.id)}
                          >
                            {c.title}
                          </button>
                        ))}
                      </nav>
                    </>
                  )}
                </>
              )}
            </>
          )}
          {reading && (
            <p role="status">
              {t("正在核对当前版本…", "Checking current revision…")}
            </p>
          )}
          {err && <p role="alert">{err}</p>}
          {picks.length > 0 && (
            <div className="bi-actions">
              <button
                disabled={locked}
                onClick={() => {
                  show(undefined);
                  void read(async (signal) => {
                    const result = preview(
                      board,
                      picks,
                      await api.call(
                        "bi.studio",
                        request(board, picks),
                        signal,
                      ),
                    );
                    return () => show(result);
                  });
                }}
              >
                {t("核对依赖和结果", "Check dependencies and results")}
              </button>
              {report?.ready && (
                <button
                  className="bi-primary"
                  disabled={locked}
                  onClick={() => {
                    show(undefined);
                    void submit(picks, report.proof);
                  }}
                >
                  {t("组合到草稿", "Stage verified draft")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
