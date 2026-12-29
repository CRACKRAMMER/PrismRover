import type { Props } from "@prism-rover/extension-api";
import { useEffect, useRef, useState } from "react";
import {
  object,
  parseSelection,
  previewSelection,
  type Chart,
} from "./board.logic";
import { Graph } from "./Board";

export default function Selection({ api, event }: Props) {
  const [chart, show] = useState<Chart>();
  const [busy, set] = useState(false);
  const [missing, mark] = useState(false);
  const current = useRef(0);
  const zh = api.language === "zh";
  const t = (a: string, b: string) => (zh ? a : b);
  const allowed =
    api.workspace &&
    !api.readOnly &&
    !api.workspace.remote &&
    object(event) &&
    event.workspaceId === api.workspace.id &&
    event.key === "bi.selection";
  const value = allowed ? parseSelection(event.value) : undefined;
  useEffect(
    () => () => {
      current.current++;
    },
    [api.workspace?.id, api.threadId],
  );
  if (!value)
    return (
      <small>
        {t(
          "只能在原工作区查看此引用。",
          "Open the reference in the original workspace.",
        )}
      </small>
    );
  const { path, revision, widgetId, filters } = value;
  async function load() {
    const run = ++current.current;
    set(true);
    try {
      const result = await api.call("bi.open", { path, filters });
      if (run !== current.current) return;
      const c = previewSelection(result, value);
      show(c);
      mark(!c);
    } catch {
      if (run === current.current) mark(true);
    } finally {
      if (run === current.current) set(false);
    }
  }
  return (
    <section
      className="bi-board bi-reference"
      aria-label={t("图表引用", "Chart reference")}
    >
      <h4>
        {path} · {widgetId}
      </h4>
      <p>
        {t("只读引用", "Read-only reference")} · {revision}
      </p>
      {Object.keys(filters).length > 0 && (
        <p>
          {Object.entries(filters)
            .map(([k, v]) => k + " = " + String(v))
            .join(" · ")}
        </p>
      )}
      {!missing && !chart && (
        <button type="button" disabled={busy} onClick={() => void load()}>
          {t("查看引用版本", "View referenced revision")}
        </button>
      )}
      {missing && (
        <>
          <p role="status">
            {t(
              "原版本已变更或无法读取。",
              "This revision changed or is unavailable.",
            )}
          </p>
          <button type="button" onClick={() => api.open(path, { refresh: true })}>
            {t("打开当前看板", "Open current board")}
          </button>
        </>
      )}
      {chart && (
        <>
          <h4>{chart.title}</h4>
          <Graph chart={chart} zh={zh} />
        </>
      )}
    </section>
  );
}
