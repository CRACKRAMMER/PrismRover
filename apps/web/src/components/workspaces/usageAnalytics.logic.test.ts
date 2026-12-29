import { describe, expect, it } from "vitest";
import type {
  UsageAnalyticsResponse,
  UsageDimensionRow,
  UsageEntry,
  UsageSeriesPoint,
} from "@prism-rover/protocol";
import {
  buildTrendChartBars,
  computeBudgetProgress,
  computeTokenMix,
  effectiveEntryCostUsd,
  escapeCsvCell,
  collectUsageRows,
  filterLedgerEntries,
  formatChartYAxisTicks,
  formatCompactTokens,
  formatCooldownCountdown,
  formatDurationMs,
  formatPercent,
  formatUsageSourceLabel,
  formatUsd,
  sortBreakdownRows,
  usageAnalyticsToJson,
  usageEntriesToCsv,
} from "./usageAnalytics.logic";

function makeEntry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    id: "use_1",
    threadId: "th_1",
    repoId: "repo_1",
    provider: "codex",
    model: "gpt-5-codex",
    turn: 1,
    inputTokens: 10_000,
    cachedInputTokens: 4_000,
    cacheCreationTokens: 0,
    outputTokens: 2_500,
    reasoningTokens: 500,
    estimatedCostUsd: 0.042,
    reportedCostUsd: null,
    source: "turn",
    durationMs: 1_850,
    threadTitle: "Refactor usage dashboard",
    repoName: "PrismRover",
    createdAt: "2026-12-25T10:15:30Z",
    ...overrides,
  };
}

function makeSeriesPoint(
  overrides: Partial<UsageSeriesPoint> = {},
): UsageSeriesPoint {
  return {
    bucket: "2026-12-25",
    inputTokens: 10_000,
    cachedInputTokens: 4_000,
    outputTokens: 3_000,
    reasoningTokens: 1_000,
    totalTokens: 13_000,
    estimatedCostUsd: 0.25,
    requestCount: 4,
    ...overrides,
  };
}

describe("usageAnalytics.logic — formatting helpers", () => {
  it("formats compact token counts across scales and edge cases", () => {
    expect(formatCompactTokens(0)).toBe("0");
    expect(formatCompactTokens(-42)).toBe("0");
    expect(formatCompactTokens(Number.NaN)).toBe("0");
    expect(formatCompactTokens(Number.POSITIVE_INFINITY)).toBe("0");
    expect(formatCompactTokens(920)).toBe("920");
    expect(formatCompactTokens(1_000)).toBe("1K");
    expect(formatCompactTokens(1_250)).toBe("1.3K");
    expect(formatCompactTokens(48_500)).toBe("48.5K");
    expect(formatCompactTokens(125_400)).toBe("125K");
    expect(formatCompactTokens(999_500)).toBe("1M");
    expect(formatCompactTokens(1_200_000)).toBe("1.2M");
    expect(formatCompactTokens(2_500_000_000)).toBe("2.5B");
  });

  it("formats USD values with precision tiers", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(-1.5)).toBe("$0.00");
    expect(formatUsd(Number.NaN)).toBe("$0.00");
    expect(formatUsd(0.00001)).toBe("<$0.0001");
    expect(formatUsd(0.0042)).toBe("$0.0042");
    expect(formatUsd(0.0099)).toBe("$0.0099");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(1.28)).toBe("$1.28");
    expect(formatUsd(1234.56)).toBe("$1,234.56");
  });

  it("formats ratios clamped to 0..100%", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(-0.25)).toBe("0%");
    expect(formatPercent(Number.NaN)).toBe("0%");
    expect(formatPercent(0.425)).toBe("42.5%");
    expect(formatPercent(0.5)).toBe("50%");
    expect(formatPercent(1)).toBe("100%");
    expect(formatPercent(1.75)).toBe("100%");
  });

  it("maps usage source labels in zh and en with clean fallbacks", () => {
    const cases: Array<[string | undefined, string, string]> = [
      ["turn", "主对话", "Chat"],
      [undefined, "主对话", "Chat"],
      ["", "主对话", "Chat"],
      ["swarm", "蜂群", "Swarm"],
      ["compaction", "上下文压缩", "Compaction"],
      ["judge", "竞速评委", "Judge"],
      ["prediction", "提示词预测", "Prediction"],
      ["title", "标题总结", "Title"],
      ["btw", "侧栏快问", "Side Ask"],
      ["SWARM", "蜂群", "Swarm"],
      ["custom_flow", "custom_flow", "custom_flow"],
    ];
    for (const [source, expectedZh, expectedEn] of cases) {
      expect(formatUsageSourceLabel(source, true)).toBe(expectedZh);
      expect(formatUsageSourceLabel(source, false)).toBe(expectedEn);
    }
  });

  it("formats duration and cooldown countdown cleanly", () => {
    expect(formatDurationMs(undefined)).toBe("—");
    expect(formatDurationMs(0)).toBe("—");
    expect(formatDurationMs(450)).toBe("450ms");
    expect(formatDurationMs(2_400)).toBe("2.4s");
    expect(formatDurationMs(75_000)).toBe("1m 15s");

    const base = Date.parse("2026-12-25T12:00:00Z");
    expect(formatCooldownCountdown("2026-12-25T12:00:45Z", base)).toBe("45s");
    expect(formatCooldownCountdown("2026-12-25T12:03:05Z", base)).toBe("3m 05s");
    expect(formatCooldownCountdown("2026-12-25T13:05:00Z", base)).toBe("1h 05m");
    expect(formatCooldownCountdown("2026-12-25T11:59:00Z", base)).toBe("0s");
  });
});

describe("usageAnalytics.logic — trend chart normalization", () => {
  it("returns empty array for empty series", () => {
    expect(buildTrendChartBars([], "tokens")).toEqual([]);
    expect(buildTrendChartBars([], "cost")).toEqual([]);
  });

  it("handles all-zero series without NaN or division-by-zero", () => {
    const zeroPoint = makeSeriesPoint({
      bucket: "2026-12-24",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      requestCount: 0,
    });
    const tokenBars = buildTrendChartBars([zeroPoint], "tokens");
    expect(tokenBars).toHaveLength(1);
    expect(tokenBars[0].totalValue).toBe(0);
    expect(tokenBars[0].heightPct).toBe(0);
    expect(tokenBars[0].segments.every((s) => s.pctOfBar === 0 && s.pctOfMax === 0)).toBe(
      true,
    );

    const costBars = buildTrendChartBars([zeroPoint], "cost");
    expect(costBars[0].heightPct).toBe(0);
    expect(costBars[0].segments[0].value).toBe(0);
  });

  it("normalizes stacked token bars relative to max bucket", () => {
    const p1 = makeSeriesPoint({
      bucket: "2026-12-24",
      inputTokens: 5_000,
      cachedInputTokens: 2_000,
      outputTokens: 1_500,
      reasoningTokens: 500,
      totalTokens: 6_500,
    });
    const p2 = makeSeriesPoint({
      bucket: "2026-12-25",
      inputTokens: 10_000,
      cachedInputTokens: 4_000,
      outputTokens: 3_000,
      reasoningTokens: 1_000,
      totalTokens: 13_000,
    });

    const bars = buildTrendChartBars([p1, p2], "tokens");
    expect(bars).toHaveLength(2);
    expect(bars[0].label).toBe("12-24");
    expect(bars[0].totalValue).toBe(6_500);
    expect(bars[0].heightPct).toBeCloseTo(50, 5);

    expect(bars[1].label).toBe("12-25");
    expect(bars[1].totalValue).toBe(13_000);
    expect(bars[1].heightPct).toBeCloseTo(100, 5);
    expect(bars[1].raw).toEqual(p2);

    // Segments: uncached input=6000, cached=4000, regular output=2000, reasoning=1000
    const segByKey = Object.fromEntries(bars[1].segments.map((s) => [s.key, s]));
    expect(segByKey.input.value).toBe(6_000);
    expect(segByKey.cached.value).toBe(4_000);
    expect(segByKey.output.value).toBe(2_000);
    expect(segByKey.reasoning.value).toBe(1_000);

    const pctSum = bars[1].segments.reduce((acc, s) => acc + s.pctOfBar, 0);
    expect(pctSum).toBeCloseTo(100, 5);
  });

  it("normalizes cost bars and keeps month labels intact", () => {
    const p1 = makeSeriesPoint({ bucket: "2026-11", estimatedCostUsd: 1.5 });
    const p2 = makeSeriesPoint({ bucket: "2026-12", estimatedCostUsd: 6.0 });

    const bars = buildTrendChartBars([p1, p2], "cost");
    expect(bars[0].label).toBe("2026-11");
    expect(bars[0].heightPct).toBeCloseTo(25, 5);
    expect(bars[0].segments).toHaveLength(1);
    expect(bars[0].segments[0].key).toBe("cost");
    expect(bars[0].segments[0].pctOfBar).toBe(100);
    expect(bars[0].segments[0].pctOfMax).toBeCloseTo(25, 5);

    expect(bars[1].heightPct).toBeCloseTo(100, 5);
    expect(bars[1].totalValue).toBe(6.0);
  });

  it("computes token mix and Y-axis ticks cleanly", () => {
    const mix = computeTokenMix({
      inputTokens: 10_000,
      cachedInputTokens: 3_000,
      outputTokens: 2_000,
      reasoningTokens: 500,
    });
    expect(mix.uncachedInput).toBe(7_000);
    expect(mix.cachedInput).toBe(3_000);
    expect(mix.regularOutput).toBe(1_500);
    expect(mix.reasoning).toBe(500);
    expect(mix.total).toBe(12_000);

    const ticks = formatChartYAxisTicks(12_000, "tokens", 4);
    expect(ticks).toHaveLength(4);
    expect(ticks[0].label).toBe("0");
    expect(ticks[3].label).toBe("12K");
  });
});

describe("usageAnalytics.logic — budget progress thresholds", () => {
  it("returns hasBudget=false when daily budget is unset or <= 0", () => {
    expect(computeBudgetProgress(5.2, 0)).toEqual({
      pct: 0,
      tone: "emerald",
      hasBudget: false,
    });
    expect(computeBudgetProgress(5.2, -10)).toEqual({
      pct: 0,
      tone: "emerald",
      hasBudget: false,
    });
    expect(computeBudgetProgress(5.2, Number.NaN)).toEqual({
      pct: 0,
      tone: "emerald",
      hasBudget: false,
    });
  });

  it("classifies <70% emerald, 70-99.9% amber, >=100% rose", () => {
    expect(computeBudgetProgress(0, 10)).toEqual({
      pct: 0,
      tone: "emerald",
      hasBudget: true,
    });
    expect(computeBudgetProgress(6.99, 10)).toEqual({
      pct: 69.9,
      tone: "emerald",
      hasBudget: true,
    });
    expect(computeBudgetProgress(7, 10)).toEqual({
      pct: 70,
      tone: "amber",
      hasBudget: true,
    });
    expect(computeBudgetProgress(9.99, 10)).toEqual({
      pct: 99.9,
      tone: "amber",
      hasBudget: true,
    });
    expect(computeBudgetProgress(10, 10)).toEqual({
      pct: 100,
      tone: "rose",
      hasBudget: true,
    });
    expect(computeBudgetProgress(18.5, 10)).toEqual({
      pct: 100,
      tone: "rose",
      hasBudget: true,
    });
  });
});

describe("usageAnalytics.logic — CSV & JSON export security", () => {
  it("neutralizes CSV formula injection triggers (=, +, -, @, tab, CR)", () => {
    expect(escapeCsvCell("=CMD()")).toBe("'=CMD()");
    expect(escapeCsvCell("+1+2")).toBe("'+1+2");
    expect(escapeCsvCell("-2+3")).toBe("'-2+3");
    expect(escapeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(escapeCsvCell("\t=1")).toBe("'\t=1");
    expect(escapeCsvCell("\r+1")).toBe("\"\'\r+1\"");
  });

  it("escapes commas, double quotes, and newlines per RFC 4180", () => {
    expect(escapeCsvCell("alpha, beta")).toBe('"alpha, beta"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell("line1\nline2")).toBe('"line1\nline2"');
    expect(escapeCsvCell('=HYPERLINK("http://x","go")')).toBe(
      '"\'=HYPERLINK(""http://x"",""go"")"',
    );
  });

  it("generates complete sanitized CSV rows from usage entries", () => {
    const entries = [
      makeEntry({
        id: "use_sec",
        threadTitle: '=CMD()|"/c calc"',
        repoName: "+evil, repo\nnext",
        model: "-model",
        provider: "@provider",
      }),
    ];
    const csv = usageEntriesToCsv(entries);
    const lines = csv.split("\n");
    expect(lines[0]).toContain("createdAt,id,source,provider,model");
    expect(csv).toContain("\"'=CMD()|\"\"/c calc\"\"\"");
    expect(csv).toContain("\"'+evil, repo\nnext\"");
    expect(csv).toContain("'-model");
    expect(csv).toContain("'@provider");
  });

  it("exports valid JSON bundle with analytics and entries", () => {
    const analytics: UsageAnalyticsResponse = {
      range: "7d",
      bucket: "day",
      totals: {
        inputTokens: 10_000,
        cachedInputTokens: 4_000,
        cacheCreationTokens: 0,
        outputTokens: 2_500,
        reasoningTokens: 500,
        totalTokens: 12_500,
        cacheHitRate: 0.4,
        estimatedCostUsd: 0.042,
        cacheSavingsUsd: 0.012,
        requestCount: 1,
      },
      today: {
        inputTokens: 10_000,
        cachedInputTokens: 4_000,
        cacheCreationTokens: 0,
        outputTokens: 2_500,
        reasoningTokens: 500,
        totalTokens: 12_500,
        cacheHitRate: 0.4,
        estimatedCostUsd: 0.042,
        cacheSavingsUsd: 0.012,
        requestCount: 1,
      },
      dailyBudgetUsd: 10,
      budgetExceeded: false,
      series: [makeSeriesPoint()],
      byProvider: [],
      byModel: [],
      byRepo: [],
      bySource: [],
      topThreads: [],
    };
    const entries = [makeEntry()];
    const parsed = JSON.parse(usageAnalyticsToJson(analytics, entries)) as {
      schemaVersion: number;
      exportedAt: string;
      analytics: UsageAnalyticsResponse;
      entries: UsageEntry[];
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(typeof parsed.exportedAt).toBe("string");
    expect(parsed.analytics.totals.totalTokens).toBe(12_500);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.entries[0].id).toBe("use_1");
  });
});

describe("usageAnalytics.logic — sorting & filtering helpers", () => {
  it("sorts breakdown rows by active metric and prefers reported cost", () => {
    const rows: UsageDimensionRow[] = [
      {
        key: "a",
        label: "cheap-heavy",
        inputTokens: 90_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
        totalTokens: 100_000,
        cacheHitRate: 0,
        estimatedCostUsd: 0.1,
        requestCount: 2,
      },
      {
        key: "b",
        label: "pricey-light",
        inputTokens: 10_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 2_000,
        reasoningTokens: 0,
        totalTokens: 12_000,
        cacheHitRate: 0,
        estimatedCostUsd: 1.5,
        requestCount: 1,
      },
    ];

    expect(sortBreakdownRows(rows, "cost").map((r) => r.key)).toEqual([
      "b",
      "a",
    ]);
    expect(sortBreakdownRows(rows, "tokens").map((r) => r.key)).toEqual([
      "a",
      "b",
    ]);

    expect(
      effectiveEntryCostUsd(
        makeEntry({ estimatedCostUsd: 0.1, reportedCostUsd: 0.25 }),
      ),
    ).toBe(0.25);
    expect(
      effectiveEntryCostUsd(
        makeEntry({ estimatedCostUsd: 0.1, reportedCostUsd: null }),
      ),
    ).toBe(0.1);
  });

  it("filters ledger entries across provider, model, repo, and thread", () => {
    const entries = [
      makeEntry({ id: "e1", provider: "codex", model: "gpt-5-codex", threadTitle: "Fix SQLite" }),
      makeEntry({ id: "e2", provider: "claude_code", model: "claude-sonnet-4", repoName: "MobileApp" }),
    ];
    expect(filterLedgerEntries(entries, "")).toHaveLength(2);
    expect(filterLedgerEntries(entries, "sqlite").map((e) => e.id)).toEqual(["e1"]);
    expect(filterLedgerEntries(entries, "mobileapp").map((e) => e.id)).toEqual(["e2"]);
  });
});

describe("complete ledger export",()=>{
  it("holds the append ceiling, reads all pages and protects spreadsheet formulas after whitespace",async()=>{
    const entries=Array.from({length:622},(_,i)=>makeEntry({id:"row"+i,model:"  =sum(1)"}));
    const pages:number[]=[];
    const rows=await collectUsageRows(async({offset,limit,throughRow})=>{
      pages.push(offset);
      expect(throughRow).toBe(offset?"730":undefined);
      return {throughRow:"730",entries:entries.slice(offset,offset+limit),total:entries.length};
    },"");
    expect(rows).toEqual(entries);
    expect(pages).toEqual([0,250,500]);
    expect(usageEntriesToCsv([rows[0]!])).toContain("'  =sum(1)");
  });
  it("rejects truncated, oversized, unfiltered or unstable reads",async()=>{
    const one=makeEntry({id:"one"});
    await expect(collectUsageRows(async()=>({entries:[one],total:2,throughRow:"3"}),"")).rejects.toThrow("changed");
    await expect(collectUsageRows(async()=>({entries:[],total:2,throughRow:"3"}),"")).rejects.toThrow("changed");
    await expect(collectUsageRows(async()=>({entries:[],total:50001,throughRow:"3"}),"")).rejects.toThrow("limit");
    await expect(collectUsageRows(async()=>({entries:[one],total:1}),"needle")).rejects.toThrow("unsupported");
  });
});
