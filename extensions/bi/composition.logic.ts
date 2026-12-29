import {
  canEdit,
  object,
  validCopy,
  same,
  version,
  type Board,
} from "./board.logic";

type Pin = { path: string; documentId: string; revision: string };
export type PickChart = { source: Pin; widgetId: string; targetId: string };
export type CheckRow = {
  filters: Record<string, string | number | boolean>;
  rows: number;
  valueSum: number;
  fingerprint: string;
};
type Detail = {
  info: {
    from: string;
    to: string;
    type: string;
    dependencies: string[];
    fields: string[];
    metric: string;
    dimension: string;
    bindings?: Record<string, string>;
  };
  checks: CheckRow[];
};
type Item = { issue: string } | Detail;
export type Preview = { ready: boolean; proof: string; items: Item[] };
const ok = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 256 &&
  !/[\x00-\x1f]/.test(v);
const hex = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const validPick = (b: Board, p: unknown): p is PickChart =>
  object(p) &&
  object(p.source) &&
  ok(p.source.path) &&
  validCopy(p.source.path, b.path) &&
  ok(p.source.documentId) &&
  p.source.documentId !== b.documentId &&
  ok(p.source.revision) &&
  ok(p.widgetId) &&
  canEdit(p.widgetId) &&
  ok(p.targetId) &&
  canEdit(p.targetId) &&
  b.charts.some((c) => c.id === p.targetId);
export function picksFor(board: Board, v: unknown): PickChart[] {
  if (
    !Array.isArray(v) ||
    v.length > 6 ||
    !v.every((p) => validPick(board, p)) ||
    new Set(v.map((p) => p.targetId)).size !== v.length
  )
    return [];
  const out: PickChart[] = [];
  for (const { source, widgetId, targetId } of v) {
    if (
      out.some(
        (p) => p.source.path === source.path && !samePin(p.source, source),
      )
    )
      return [];
    out.push({
      source: { path: source.path, ...version(source) },
      widgetId,
      targetId,
    });
  }
  return out;
}
function samePin(a: Pin, v: unknown) {
  return (
    object(v) &&
    a.path === v.path &&
    a.documentId === v.documentId &&
    a.revision === v.revision
  );
}
export function sources(b: Board, raw: unknown) {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(raw.filter((v) => ok(v) && validCopy(v, b.path))),
  ).sort();
}
export function request(b: Board, picks: PickChart[], proof?: string) {
  if (
    b.dirty ||
    !picks.length ||
    picksFor(b, picks).length !== picks.length ||
    (proof !== undefined && !hex(proof))
  )
    throw Error("Invalid comparison");
  return {
    request: {
      ...version(b),
      path: b.path,
      route: "compose",
      method: proof ? "POST" : "GET",
      body: { picks, ...(proof ? { proof } : {}) },
    },
  };
}
const safe = (v: unknown) => Array.isArray(v) && v.every(ok);
export function preview(b: Board, picks: PickChart[], value: unknown): Preview {
  if (
    !object(value) ||
    !samePin(b, value.destination) ||
    !hex(value.proof) ||
    !Array.isArray(value.items) ||
    value.items.length !== picks.length ||
    !picks.length
  )
    throw Error("Different destination");
  const items = value.items.map((item, i): Item => {
    const p = picks[i];
    if (
      !object(item) ||
      !object(item.pick) ||
      !samePin(p.source, item.pick.source) ||
      p.widgetId !== item.pick.widgetId ||
      p.targetId !== item.pick.targetId
    )
      throw Error("Different chart");
    if (ok(item.issue)) return { issue: item.issue };
    const x = item.info;
    if (
      !object(x) ||
      ![x.from, x.to, x.type, x.metric, x.dimension].every(ok) ||
      !safe(x.fields) ||
      !safe(x.dependencies) ||
      !Array.isArray(item.checks) ||
      !item.checks.length ||
      item.checks.length > 10 ||
      item.checks.some(
        (c) =>
          !object(c) ||
          !object(c.filters) ||
          typeof c.rows !== "number" ||
          !Number.isInteger(c.rows) ||
          c.rows < 0 ||
          c.rows > 50 ||
          !Number.isFinite(c.valueSum) ||
          !hex(c.fingerprint),
      )
    )
      throw Error("Missing evidence");
    return { info: x as Detail["info"], checks: item.checks };
  });
  if (value.ready !== items.every((x) => !("issue" in x)))
    throw Error("Inconsistent comparison");
  return { ready: value.ready === true, proof: String(value.proof), items };
}
export function staged(b: Board, picks: PickChart[], value: unknown) {
  if (
    !object(value) ||
    !object(value.destination) ||
    value.destination.path !== b.path ||
    value.destination.documentId !== b.documentId ||
    !ok(value.destination.revision) ||
    !Array.isArray(value.staged) ||
    value.staged.length > picks.length ||
    value.staged.some((v, i) => picks[i].targetId !== v)
  )
    throw Error("Unknown changes");
  return {
    count: value.staged.length,
    verified:
      value.complete === true &&
      value.phase === "verified" &&
      value.staged.length === picks.length &&
      !same(b, value.destination),
  };
}
const labels: Record<string, [string, string]> = {
  stale: ["来源已更新，请重新选择", "Source changed. Choose it again."],
  missing_field: ["缺少字段或筛选列", "Missing field or filter column"],
  missing_relation: ["缺少数据表或视图", "Missing table or view"],
  missing_chart: ["找不到原图表", "Chart not found"],
  missing_version: ["无法确认图表版本", "Missing chart version"],
  dependency_cycle: ["存在循环依赖", "Circular dependency"],
  metric_conflict: [
    "指标口径或数据日期不同",
    "Different metric definition or data date",
  ],
  type_conflict: ["字段类型不同", "Incompatible field types"],
  view_conflict: ["上游视图定义不一致", "Different upstream views"],
  filter_conflict: ["全局筛选不同", "Different global filters"],
  ignored_filter: ["筛选未生效", "Filter did not apply"],
  unknown_filter: ["无法逐项验证筛选值", "Cannot verify each filter value"],
  incomplete_rows: [
    "结果不完整，需缩小范围",
    "Incomplete results. Narrow the selection.",
  ],
  too_many_checks: [
    "筛选组合过多，请减少图表",
    "Too many checks. Choose fewer charts.",
  ],
  unsupported_chart: ["暂不支持此图表类型", "Unsupported chart"],
  unknown_query: ["无法确认查询依赖", "Unverified query dependencies"],
};
export function problem(code: string, zh: boolean) {
  return (
    Object.hasOwn(labels, code)
      ? labels[code]
      : ["需要人工核对", "Review required"]
  )[zh ? 0 : 1];
}
