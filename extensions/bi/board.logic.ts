export type Cell = string | number | boolean | null;
export type Chart = {
  id: string;
  title: string;
  type: string;
  columns: string[];
  rows: Cell[][];
  partial?: boolean;
  label: number;
  value: number;
};
export type Board = {
  documentId: string;
  revision: string;
  path: string;
  dirty: boolean;
  compositionPending?: boolean;
  title: string;
  charts: Chart[];
  controls: ReturnType<typeof filterOptions>;
};
export type BoardDraft = {
  documentId: string;
  revision: string;
  widgetId: string;
  title: string;
  committedTitle: string;
  remote: boolean;
  pending?: boolean;
};

export function object(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
const text = (s: unknown, limit = 256) =>
  typeof s === "string" && s.length <= limit && !/[\x00-\x1f]/.test(s) ? s : "";
function chart(w: Record<string, unknown>): Chart {
  const id = text(w.id);
  if (!id) throw Error("Missing component ID");
  const data = object(w.data) ? w.data : {};
  const rows = Array.isArray(data.rows) ? data.rows.slice(0, 100) : [];
  const partial =
    !Array.isArray(data.rows) ||
    data.rows.length > rows.length ||
    data.truncated === true ||
    data.hasMore === true ||
    data.has_more === true ||
    [data.row_count, data.rowCount].some((v) => v != null && v !== rows.length);
  const columns =
    Array.isArray(data.columns) && data.columns.length
      ? data.columns.slice(0, 32).map((c) => text(object(c) ? c.name : c))
      : object(rows[0])
        ? Object.keys(rows[0]).slice(0, 32)
        : [];
  const matrix = rows.map((row) =>
    columns.map((k, i) => {
      const v = Array.isArray(row)
        ? row[i]
        : object(row) && Object.hasOwn(row, k)
          ? row[k]
          : null;
      return typeof v === "string"
        ? v.slice(0, 512)
        : (typeof v === "number" && Number.isFinite(v)) ||
            typeof v === "boolean"
          ? v
          : null;
    }),
  );
  let label = columns.indexOf(text(w.label));
  let value = columns.indexOf(text(w.value));
  if (value < 0)
    value = columns.findIndex(
      (_, i) => i !== label && matrix.some((r) => typeof r[i] === "number"),
    );
  if (label < 0) label = columns.findIndex((_, i) => i !== value);
  return {
    id,
    title: text(w.title) || id,
    type: text(w.type),
    columns,
    rows: matrix,
    partial,
    label,
    value,
  };
}
export function parseBoard(v: unknown, path: string): Board {
  if (
    !object(v) ||
    v.path !== path ||
    !text(v.documentId) ||
    !text(v.revision) ||
    typeof v.dirty !== "boolean" ||
    !Array.isArray(v.widgets) ||
    v.widgets.length > 100 ||
    v.widgets.some((w) => !object(w))
  )
    throw Error("Invalid BI document");
  const charts = v.widgets.map(chart);
  if (new Set(charts.map((c) => c.id)).size !== charts.length)
    throw Error("Ambiguous component");
  return {
    path,
    title: text(v.title) || path,
    documentId: text(v.documentId),
    revision: text(v.revision),
    dirty: v.dirty,
    compositionPending: v.dirty && v.compositionPending === true,
    charts,
    controls: filterOptions(v.filters),
  };
}
export function parseDraft(v: unknown): BoardDraft | undefined {
  if (
    !object(v) ||
    !text(v.documentId) ||
    !text(v.revision) ||
    !text(v.widgetId) ||
    typeof v.title !== "string" ||
    typeof v.committedTitle !== "string" ||
    typeof v.remote !== "boolean"
  )
    return;
  return {
    documentId: text(v.documentId),
    revision: text(v.revision),
    widgetId: text(v.widgetId),
    title: v.title,
    committedTitle: v.committedTitle,
    remote: v.remote,
    pending: v.pending === true,
  };
}
export function version(b: Pick<Board, "documentId" | "revision">) {
  return { documentId: b.documentId, revision: b.revision };
}
export function same(b: Board, v: unknown) {
  return (
    object(v) && b.documentId === v.documentId && b.revision === v.revision
  );
}
export function canEdit(widget: string) {
  return /^[a-zA-Z0-9_-]{1,192}$/.test(widget);
}
export function validCopy(path: string, current: string) {
  return (
    !!path &&
    path.length <= 512 &&
    /\.bihx$/i.test(path) &&
    path.toLowerCase() !== current.toLowerCase() &&
    path
      .split("/")
      .every(
        (p) =>
          p &&
          p !== ".." &&
          p !== "." &&
          p.trim() === p &&
          !/[\x00-\x1f:\\]/.test(p),
      )
  );
}
export function series(c: Chart) {
  if (c.label < 0 || c.value < 0 || c.label === c.value) return [];
  return c.rows.flatMap((r) =>
    typeof r[c.value] === "number"
      ? [{ label: String(r[c.label] ?? "—"), value: r[c.value] as number }]
      : [],
  );
}
// Project only the two visible axes. Unselected fields, query text,
// hidden data sets and file identifiers never enter the companion payload.
export function projectChart(
  board: Board,
  chart: Chart,
): import("@prism-rover/protocol").ChartProjection | undefined {
  if (
    board.dirty ||
    chart.partial ||
    !board.charts.includes(chart) ||
    chart.rows.length > 100 ||
    chart.rows.some((row) => row[chart.label] == null)
  )
    return;
  const rows = series(chart);
  if (
    !rows.length ||
    rows.length !== chart.rows.length ||
    rows.some(
      (r) =>
        !Number.isFinite(r.value) ||
        Math.abs(r.value) > Number.MAX_SAFE_INTEGER,
    )
  )
    return;
  const projection = {
    board: board.title,
    title: chart.title,
    revision: board.revision,
    category: chart.columns[chart.label],
    measure: chart.columns[chart.value],
    rows,
  };
  const bytes = new TextEncoder();
  if (
    [
      projection.board,
      projection.title,
      projection.revision,
      projection.category,
      projection.measure,
      ...rows.map((row) => row.label),
    ].some(
      (v) => !v?.trim() || bytes.encode(v).length > 256 || /[\p{Cc}]/u.test(v),
    )
  )
    return;
  if (bytes.encode(JSON.stringify(projection)).length > 16 * 1024) return;
  return projection;
}

// A hint that arrives during an open supersedes that read. Keep the notice
// actionable even on first paint, before there is a board in the editor.
type DraftHint = import("@prism-rover/extension-api").AssistantDraft;
export function reviewState(
  board: Board,
  started: DraftHint | undefined,
  latest: DraftHint | undefined,
  review: boolean,
) {
  if (started !== latest) return "pending";
  if (!review || !started) return "refresh";
  if (
    started.documentId !== board.documentId ||
    (started.revision && started.revision !== board.revision) ||
    !board.dirty ||
    !board.charts.some((chart) => chart.id === started.targetId)
  )
    return "stale";
  return "review";
}

export function chartSelection(
  board: Board,
  w: Chart,
  filters: Filters = board.controls.defaults,
) {
  if (!board.charts.some((x) => x.id === w.id)) throw Error("Unknown chart");
  return {
    ...version(board),
    widgetId: w.id,
    path: board.path,
    filters: { ...filters },
  };
}

export function parseSelection(value: unknown) {
  if (
    !object(value) ||
    !["path", "documentId", "revision", "widgetId"].every(
      (k) => !!text(value[k]),
    ) ||
    !validCopy(String(value.path), "") ||
    !object(value.filters) ||
    value.subcardId !== undefined ||
    Object.keys(value.filters).length > 40 ||
    Object.entries(value.filters).some(
      ([k, v]) =>
        !text(k) ||
        !(typeof v === "string"
          ? !!text(v)
          : typeof v === "boolean" ||
            (typeof v === "number" && Number.isFinite(v))),
    )
  )
    return;
  return {
    path: String(value.path),
    documentId: String(value.documentId),
    revision: String(value.revision),
    widgetId: String(value.widgetId),
    filters: value.filters,
  };
}

export function previewSelection(
  value: unknown,
  owner: ReturnType<typeof parseSelection>,
) {
  if (!owner) return;
  const board = parseBoard(value, owner.path);
  if (!same(board, owner)) return;
  return board.charts.find((w) => w.id === owner.widgetId);
}

export type QueryEntry = {
  id: number;
  sql: string;
  start: number;
  end: number;
};
export type Notebook = { active: number; pages: QueryEntry[] };
export const emptyBook = (): Notebook => ({
  active: 1,
  pages: [{ id: 1, sql: "", start: 0, end: 0 }],
});
export function parseBook(value: unknown): Notebook | undefined {
  if (
    !object(value) ||
    !Array.isArray(value.pages) ||
    !value.pages.length ||
    value.pages.length > 8
  )
    return;
  const pages: QueryEntry[] = [];
  for (const x of value.pages) {
    if (
      !object(x) ||
      typeof x.sql !== "string" ||
      x.sql.length > 16384 ||
      typeof x.id !== "number" ||
      !Number.isSafeInteger(x.id) ||
      x.id < 1 ||
      x.id > 9999 ||
      pages.some((p) => p.id === x.id) ||
      typeof x.start !== "number" ||
      !Number.isInteger(x.start) ||
      x.start < 0 ||
      typeof x.end !== "number" ||
      !Number.isInteger(x.end) ||
      x.end > x.sql.length ||
      x.end < x.start
    )
      return;
    pages.push({ id: x.id, sql: x.sql, start: x.start, end: x.end });
  }
  return typeof value.active === "number" &&
    pages.some((x) => x.id === value.active)
    ? { active: value.active, pages }
    : undefined;
}
export function sqlKey(
  host: string,
  project: string,
  workspace: string,
  b: Board,
) {
  return JSON.stringify([
    "bi.sql.v1",
    host,
    project,
    workspace,
    b.path,
    b.documentId,
    b.revision,
  ]);
}
export function queryTable(board: Board, v: unknown) {
  if (
    !object(v) ||
    !same(board, v) ||
    !object(v.data) ||
    !Array.isArray(v.data.columns) ||
    !Array.isArray(v.data.rows) ||
    v.data.rows.length > 50
  )
    throw Error("Query unavailable");
  return chart({ id: "result", data: v.data });
}
// Match the host's early rejection (single_read_query). Actual database
// permissions and dialect validation belong to the BI service.
export function isQuery(sql: string) {
  const single = sql.trim().replace(/;$/, "");
  if (
    !/^(?:select|with)\s+\S/i.test(single) ||
    /[;\0]/.test(single) ||
    new TextEncoder().encode(sql).length > 16384
  )
    return false;
  let depth = 0;
  let select = false;
  for (const token of single.matchAll(
    /'[^']*'|"[^"]*"|--|\/\*|['"()]|[a-zA-Z_][a-zA-Z_0-9]*/g,
  )) {
    const word = token[0];
    if (word === "(") depth++;
    else if (word === ")") {
      if (!depth) return false;
      depth--;
    } else if (!depth && /^select$/i.test(word)) select = true;
    else if (
      /^(?:['"]|--|\/\*|insert|update|delete|merge|into|create|drop|alter|attach|detach|call|copy|install|load|pragma|execute|export|import)$/i.test(
        word,
      )
    )
      return false;
    else if (
      /^(?:glob|load_extension|query|query_table|read_.*|.*_scan)$/i.test(
        word,
      ) &&
      single
        .slice(token.index + word.length)
        .trimStart()
        .startsWith("(")
    )
      return false;
  }
  return select && depth === 0;
}

export type Filter = {
  id: string;
  label: string;
  options: (string | number | boolean)[];
};
export type Filters = Record<string, string | number | boolean>;
function scalar(v: unknown): v is string | number | boolean {
  return typeof v === "string"
    ? !!text(v)
    : typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
}
export function filterOptions(raw: unknown) {
  const filters: Filter[] = [];
  const defaults: Filters = Object.create(null);
  let complete = true;
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = text(item?.id);
    if (
      !id ||
      ["__proto__", "constructor", "prototype"].includes(id) ||
      filters.some((f) => f.id === id) ||
      filters.length >= 40
    ) {
      complete = false;
      continue;
    }
    if (scalar(item.default)) defaults[id] = item.default;
    else if (item.default != null && item.default !== "") complete = false;
    const options = (Array.isArray(item.options) ? item.options : [])
      .slice(0, 100)
      .map((v: unknown) => (object(v) ? v.value : v))
      .filter(scalar);
    if (scalar(item.default) && !options.includes(item.default))
      options.unshift(item.default);
    filters.push({
      id,
      label: text(item.label) || text(item.name) || id,
      options,
    });
  }
  return { filters, defaults, complete };
}
export function reportName(name: string) {
  return (
    !!text(name, 200) &&
    name.trim() === name &&
    !/[:\\\/]/.test(name) &&
    !name.startsWith(".") &&
    name.endsWith(".html")
  );
}
export function reportRequest(b: Board, filters: Filters, filename: string) {
  if (!reportName(filename)) throw Error("Invalid name");
  return {
    request: {
      path: b.path,
      ...version(b),
      method: "POST",
      route: "export",
      body: {
        mode: "snapshot",
        filename,
        wasm_runtime: "inline",
        with_lineage: false,
        allow_pii: false,
        active_global_filters: filters,
      },
    },
  };
}
export type Source = {
  name: string;
  params: Record<string, string>;
  suggestion: string;
};
export function projectSources(v: unknown) {
  if (!Array.isArray(v)) throw Error("Project source list unavailable");
  return v
    .filter(
      (s): s is string =>
        !!text(s) &&
        s.trim() === s &&
        !/[\\/:]/.test(s) &&
        /\.(csv|tsv|xlsx?|duckdb|parquet)$/i.test(s),
    )
    .slice(0, 500);
}
export function importOptions(path: string, v: unknown): Source[] {
  if (
    !object(v) ||
    v.filename !== path ||
    !Array.isArray(v.tables) ||
    !v.tables.length
  )
    throw Error("Unknown data source");
  return v.tables.slice(0, 128).map((r) => {
    if (!object(r)) throw Error("Invalid table");
    const params: Record<string, string> = {};
    for (const field of ["source_schema", "source_table", "sheet_name"]) {
      if (r[field] !== undefined) {
        if (!text(r[field])) throw Error("Invalid data scope");
        params[field] = String(r[field]);
      }
    }
    if (
      (/\.xlsx?$/i.test(path) && !params.sheet_name) ||
      (/\.duckdb$/i.test(path) && !params.source_table)
    )
      throw Error("Choose a sheet or table");
    return {
      name: Object.values(params).join(".") || path,
      params,
      suggestion: text(r.table_name),
    };
  });
}
export function validTable(name: string) {
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name);
}
export function projectTables(v: unknown) {
  if (!Array.isArray(v)) throw Error("Schema unavailable");
  return v.slice(0, 100).flatMap((r) =>
    object(r) && text(r.name) && Array.isArray(r.columns)
      ? [
          {
            name: text(r.name),
            columns: r.columns
              .slice(0, 256)
              .map((c) => text(c?.name) + " · " + text(c?.type)),
          },
        ]
      : [],
  );
}
