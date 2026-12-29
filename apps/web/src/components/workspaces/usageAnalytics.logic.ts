import type {
  UsageAnalyticsResponse,
  UsageDimensionRow,
  UsageEntry,
  UsageSeriesPoint,
  UsageTotals,
} from "@prism-rover/protocol";

export type UsageRange = "today" | "7d" | "30d" | "all";
export type UsageBucket = UsageAnalyticsResponse["bucket"];
export type UsageChartMetric = "tokens" | "cost";

export interface TrendBarSegment {
  key: "input" | "cached" | "output" | "reasoning" | "cost";
  value: number;
  pctOfBar: number;
  pctOfMax: number;
}

export interface TrendChartBar {
  bucket: string;
  label: string;
  totalValue: number;
  heightPct: number;
  segments: TrendBarSegment[];
  raw: UsageSeriesPoint;
}

export interface BudgetProgress {
  pct: number;
  tone: "emerald" | "amber" | "rose";
  hasBudget: boolean;
}

export interface TokenMixSegment {
  key: "input" | "cached" | "output" | "reasoning";
  value: number;
  pct: number;
}

export interface TokenMixSummary {
  uncachedInput: number;
  cachedInput: number;
  regularOutput: number;
  reasoning: number;
  total: number;
  segments: TokenMixSegment[];
}

export interface ChartYAxisTick {
  value: number;
  pct: number;
  label: string;
}

const SOURCE_LABELS: Readonly<Record<string, { zh: string; en: string }>> = {
  turn: { zh: "主对话", en: "Chat" },
  swarm: { zh: "蜂群", en: "Swarm" },
  compaction: { zh: "上下文压缩", en: "Compaction" },
  judge: { zh: "竞速评委", en: "Judge" },
  prediction: { zh: "提示词预测", en: "Prediction" },
  title: { zh: "标题总结", en: "Title" },
  btw: { zh: "侧栏快问", en: "Side Ask" },
};

const CSV_FORMULA_TRIGGER_RE = /^(?:[\t\r\n]|[\s\u0000-\u001f]*[=+\-@＝＋－＠])/;
const CSV_NEEDS_QUOTING_RE = /[",\n\r]/;

const CSV_HEADERS = [
  "createdAt",
  "id",
  "source",
  "provider",
  "model",
  "repoId",
  "repoName",
  "threadId",
  "threadTitle",
  "turn",
  "inputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
  "estimatedCostUsd",
  "reportedCostUsd",
  "durationMs",
] as const;

function safeNonNegative(n: number | undefined | null): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return 0;
  return n;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const safe = Math.round(n);
  if (safe < 1_000) return String(safe);
  if (safe < 999_950) {
    if (safe >= 100_000) {
      const roundedK = Math.round(safe / 1_000);
      return roundedK >= 1_000 ? "1M" : `${roundedK}K`;
    }
    const tenths = Math.round(safe / 100);
    return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (safe < 999_950_000) {
    if (safe >= 100_000_000) {
      const roundedM = Math.round(safe / 1_000_000);
      return roundedM >= 1_000 ? "1B" : `${roundedM}M`;
    }
    const tenths = Math.round(safe / 100_000);
    return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}M`;
  }
  const tenths = Math.round(safe / 100_000_000);
  return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}B`;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd >= 1_000) {
    return `$${usd.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `$${usd.toFixed(2)}`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  const clamped = Math.min(1, Math.max(0, ratio));
  const pct = clamped * 100;
  return `${pct.toFixed(1).replace(/\.0$/, "")}%`;
}

export function formatUsageSourceLabel(
  source: string | undefined,
  zh: boolean,
): string {
  const normalized = (source ?? "").trim().toLowerCase();
  if (!normalized) {
    return zh ? SOURCE_LABELS.turn.zh : SOURCE_LABELS.turn.en;
  }
  const known = SOURCE_LABELS[normalized];
  if (known) return zh ? known.zh : known.en;
  return (source ?? "").trim();
}

export function formatBucketLabel(bucket: string): string {
  const trimmed = (bucket ?? "").trim();
  // YYYY-MM-DD -> MM-DD for compact X-axis labels
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed.slice(5);
  }
  return trimmed;
}

export function computeTokenMix(
  totals: Pick<
    UsageTotals,
    "inputTokens" | "cachedInputTokens" | "outputTokens" | "reasoningTokens"
  >,
): TokenMixSummary {
  const inputRaw = safeNonNegative(totals.inputTokens);
  const cachedInput = safeNonNegative(totals.cachedInputTokens);
  const outputRaw = safeNonNegative(totals.outputTokens);
  const reasoning = safeNonNegative(totals.reasoningTokens);

  const uncachedInput = Math.max(0, inputRaw - cachedInput);
  const regularOutput = Math.max(0, outputRaw - reasoning);
  const total = uncachedInput + cachedInput + regularOutput + reasoning;

  const rawSegments: Array<{ key: TokenMixSegment["key"]; value: number }> = [
    { key: "input", value: uncachedInput },
    { key: "cached", value: cachedInput },
    { key: "output", value: regularOutput },
    { key: "reasoning", value: reasoning },
  ];

  const segments: TokenMixSegment[] = rawSegments.map((seg) => ({
    key: seg.key,
    value: seg.value,
    pct: total > 0 ? (seg.value / total) * 100 : 0,
  }));

  return {
    uncachedInput,
    cachedInput,
    regularOutput,
    reasoning,
    total,
    segments,
  };
}

export function buildTrendChartBars(
  series: UsageSeriesPoint[],
  metric: UsageChartMetric,
): TrendChartBar[] {
  if (!series || series.length === 0) return [];

  const preliminary = series.map((point) => {
    if (metric === "cost") {
      const cost = safeNonNegative(point.estimatedCostUsd);
      return {
        point,
        totalValue: cost,
        rawSegments: [{ key: "cost" as const, value: cost }],
      };
    }

    const mix = computeTokenMix(point);
    const totalValue =
      mix.total > 0 ? mix.total : safeNonNegative(point.totalTokens);
    return {
      point,
      totalValue,
      rawSegments: [
        { key: "input" as const, value: mix.uncachedInput },
        { key: "cached" as const, value: mix.cachedInput },
        { key: "output" as const, value: mix.regularOutput },
        { key: "reasoning" as const, value: mix.reasoning },
      ],
    };
  });

  const maxValue = preliminary.reduce(
    (acc, item) => (item.totalValue > acc ? item.totalValue : acc),
    0,
  );

  return preliminary.map(({ point, totalValue, rawSegments }) => {
    const heightPct = maxValue > 0 ? (totalValue / maxValue) * 100 : 0;
    const segSum = rawSegments.reduce((s, item) => s + item.value, 0);
    const barDenom = segSum > 0 ? segSum : totalValue;
    const segments: TrendBarSegment[] = rawSegments.map((seg) => ({
      key: seg.key,
      value: seg.value,
      pctOfBar: barDenom > 0 ? (seg.value / barDenom) * 100 : 0,
      pctOfMax: maxValue > 0 ? (seg.value / maxValue) * 100 : 0,
    }));

    return {
      bucket: point.bucket,
      label: formatBucketLabel(point.bucket),
      totalValue,
      heightPct,
      segments,
      raw: point,
    };
  });
}

export function formatChartYAxisTicks(
  maxValue: number,
  metric: UsageChartMetric,
  steps = 4,
): ChartYAxisTick[] {
  const safeMax = safeNonNegative(maxValue);
  const count = Math.max(2, Math.floor(steps));
  const ticks: ChartYAxisTick[] = [];
  for (let i = 0; i < count; i++) {
    const ratio = i / (count - 1);
    const value = safeMax * ratio;
    ticks.push({
      value,
      pct: ratio * 100,
      label:
        metric === "cost" ? formatUsd(value) : formatCompactTokens(value),
    });
  }
  return ticks;
}

export function escapeCsvCell(
  value: string | number | boolean | null | undefined,
): string {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (CSV_FORMULA_TRIGGER_RE.test(str)) {
    str = `'${str}`;
  }
  if (CSV_NEEDS_QUOTING_RE.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function usageEntriesToCsv(entries: UsageEntry[]): string {
  const headerLine = CSV_HEADERS.join(",");
  const rows = (entries ?? []).map((entry) =>
    [
      entry.createdAt,
      entry.id,
      entry.source || "turn",
      entry.provider,
      entry.model,
      entry.repoId,
      entry.repoName ?? "",
      entry.threadId,
      entry.threadTitle ?? "",
      entry.turn,
      entry.inputTokens,
      entry.cachedInputTokens,
      entry.cacheCreationTokens ?? 0,
      entry.outputTokens,
      entry.reasoningTokens ?? 0,
      entry.estimatedCostUsd,
      entry.reportedCostUsd ?? "",
      entry.durationMs ?? 0,
    ]
      .map(escapeCsvCell)
      .join(","),
  );
  return [headerLine, ...rows].join("\n");
}

export function usageAnalyticsToJson(
  analytics: UsageAnalyticsResponse,
  entries: UsageEntry[],
): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      analytics,
      entries: entries ?? [],
    },
    null,
    2,
  );
}

export function computeBudgetProgress(
  todayCostUsd: number,
  dailyBudgetUsd: number,
): BudgetProgress {
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0) {
    return { pct: 0, tone: "emerald", hasBudget: false };
  }
  const safeCost = safeNonNegative(todayCostUsd);
  const rawPct = (safeCost / dailyBudgetUsd) * 100;

  let tone: BudgetProgress["tone"] = "emerald";
  if (rawPct >= 100) {
    tone = "rose";
  } else if (rawPct >= 70) {
    tone = "amber";
  }

  const pct =
    rawPct >= 100 ? 100 : Math.min(99.9, Math.round(rawPct * 10) / 10);
  return { pct, tone, hasBudget: true };
}

export function effectiveEntryCostUsd(entry: UsageEntry): number {
  if (
    typeof entry.reportedCostUsd === "number" &&
    Number.isFinite(entry.reportedCostUsd) &&
    entry.reportedCostUsd > 0
  ) {
    return entry.reportedCostUsd;
  }
  return safeNonNegative(entry.estimatedCostUsd);
}

export function sortBreakdownRows(
  rows: UsageDimensionRow[],
  metric: UsageChartMetric,
): UsageDimensionRow[] {
  return [...(rows ?? [])].sort((a, b) => {
    if (metric === "tokens") {
      const diff = safeNonNegative(b.totalTokens) - safeNonNegative(a.totalTokens);
      if (diff !== 0) return diff;
      const costDiff =
        safeNonNegative(b.estimatedCostUsd) - safeNonNegative(a.estimatedCostUsd);
      if (costDiff !== 0) return costDiff;
    } else {
      const costDiff =
        safeNonNegative(b.estimatedCostUsd) - safeNonNegative(a.estimatedCostUsd);
      if (costDiff !== 0) return costDiff;
      const diff = safeNonNegative(b.totalTokens) - safeNonNegative(a.totalTokens);
      if (diff !== 0) return diff;
    }
    return a.label.localeCompare(b.label);
  });
}

export function filterLedgerEntries(
  entries: UsageEntry[],
  searchText: string,
): UsageEntry[] {
  const q = searchText.trim().toLowerCase();
  if (!q) return entries;
  return entries.filter((entry) => {
    const haystack = [
      entry.provider,
      entry.model,
      entry.repoName ?? "",
      entry.repoId,
      entry.threadTitle ?? "",
      entry.threadId,
      entry.source ?? "turn",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function formatDurationMs(ms: number | undefined | null): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  const secs = ms / 1_000;
  if (secs < 60) return `${secs.toFixed(1).replace(/\.0$/, "")}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  if (remSecs === 60) return `${mins + 1}m 0s`;
  return `${mins}m ${remSecs}s`;
}

export function formatCooldownCountdown(
  cooldownUntil: string | undefined,
  nowMs = Date.now(),
  fallbackRemainingSecs = 0,
): string {
  let remainingSecs = 0;
  if (cooldownUntil) {
    const parsed = Date.parse(cooldownUntil);
    if (Number.isFinite(parsed)) {
      remainingSecs = Math.max(0, Math.ceil((parsed - nowMs) / 1_000));
    } else {
      remainingSecs = Math.max(0, Math.ceil(fallbackRemainingSecs));
    }
  } else {
    remainingSecs = Math.max(0, Math.ceil(fallbackRemainingSecs));
  }

  if (remainingSecs <= 0) return "0s";
  if (remainingSecs < 60) return `${remainingSecs}s`;
  const hours = Math.floor(remainingSecs / 3_600);
  const mins = Math.floor((remainingSecs % 3_600) / 60);
  const secs = remainingSecs % 60;
  if (hours > 0) {
    return `${hours}h ${String(mins).padStart(2, "0")}m`;
  }
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function formatUsageTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso || "—";
  const d = new Date(parsed);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export type LedgerPage = {entries: UsageEntry[]; total: number; throughRow?:string};
export class LedgerExportError extends Error {
  constructor(readonly reason:"limit"|"changed"|"unsupported"){super(reason)}
}

/** Each page must describe the same append boundary. Never download a file
 * that looks complete after records disappeared or an old server ignored a filter. */
export async function collectUsageRows(
  read:(page:{offset:number;limit:number;throughRow?:string})=>Promise<LedgerPage>,
  search:string,
){
  const rows:UsageEntry[]=[];
  const seen=new Set<string>();
  let total:number|undefined, throughRow:string|undefined;
  let bytes=0;
  const encoder=new TextEncoder();
  do {
    const page=await read({offset:rows.length,limit:250,throughRow});
    if(!page.throughRow&&(search.trim()||page.total>page.entries.length))throw new LedgerExportError("unsupported");
    if(total==null){
      total=page.total;
      throughRow=page.throughRow;
      if(total>50000)throw new LedgerExportError("limit");
    }
    if(!Number.isSafeInteger(total)||total<0||page.total!==total||throughRow!==page.throughRow||
       (rows.length<total&&!page.entries.length)||rows.length+page.entries.length>total)
      throw new LedgerExportError("changed");
    for(const row of page.entries){
      if(!row.id||seen.has(row.id))throw new LedgerExportError("changed");
      seen.add(row.id);
      bytes+=encoder.encode(JSON.stringify(row)).length;
      if(bytes>24*1024*1024) throw new LedgerExportError("limit");
      rows.push(row);
    }
  } while(rows.length<total);
  return rows;
}

/** The host groups in UTC. Clamp partial weeks/months to the selected period
 * so drilling into their first bar cannot silently widen the ledger. */
export function ledgerInterval(range: UsageRange, unit: UsageBucket, key: string, now = Date.now()) {
  if (!key) return {};
  const quarter = /^(\d{4})-Q([1-4])$/.exec(key);
  const first = unit === "quarter" && quarter
    ? quarter[1] + "-" + String(1 + (Number(quarter[2])-1)*3).padStart(2,"0") + "-01"
    : unit === "month" ? key + "-01" : key;
  if (!/^\d{4}-\d\d-\d\d$/.test(first)) return {};
  const start = new Date(first + "T00:00:00Z");
  if (!Number.isFinite(start.getTime()) || start.toISOString().slice(0,10)!==first) return {};
  const end = new Date(start);
  if (unit === "week") end.setUTCDate(end.getUTCDate()+6);
  if (unit === "quarter" || unit === "month") end.setUTCMonth(end.getUTCMonth()+(unit==="quarter"?3:1),0);
  const floor = range === "all" ? "" :
    new Date(now - (range==="today" ? 0 : range==="7d" ? 6 : 29)*86_400_000).toISOString().slice(0,10);
  return { since: first < floor ? floor : first, until: end.toISOString().slice(0,10) };
}

export function usagePrice(row:{requestCount:number;estimatedCostUsd:number;unpricedRequestCount?:number},zh:boolean) {
  const missing = row.unpricedRequestCount;
  const none = missing == null ? row.estimatedCostUsd === 0 : missing >= row.requestCount;
  if (!row.requestCount) return "—";
  if (none) return zh ? "暂无价格" : "Unpriced";
  return formatUsd(row.estimatedCostUsd) + (missing ? (zh ? " · 部分未计价" : " · Partial") : "");
}

export function redactUsage(analytics: UsageAnalyticsResponse, entries: UsageEntry[]) {
  // Names/paths must not leak via either detail rows or the breakdown summary.
  return {
    analytics: {
      ...analytics,
      byRepo: analytics.byRepo.map(r=>({...r,label:r.key,secondary:""})),
      topThreads: analytics.topThreads.map(r=>({...r,label:r.key,secondary:""})),
    },
    entries: entries.map(e=>({...e,threadTitle:undefined,repoName:undefined})),
  };
}
