import { saveText } from "@/lib/saveText";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Download,
  RefreshCw,
  ChevronDown,
  Search,
  X,
} from "lucide-react";
import { Segments } from "../modals/GeneralSettings";
import { decisionOwner } from "../canvas/needsYou.logic";
import "./usage-page.css";
import type { UsageAnalyticsResponse, UsageDimensionRow, UsageEntry } from "@prism-rover/protocol";
import { Action, Choice, Field } from "@/components/ui/Controls";

import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  buildTrendChartBars,
  computeBudgetProgress,
  computeTokenMix,
  effectiveEntryCostUsd,
  collectUsageRows,
  LedgerExportError,
  ledgerInterval,
  usagePrice,
  redactUsage,
  formatCompactTokens,
  formatDurationMs,
  formatPercent,
  formatUsageSourceLabel,
  formatUsageTimestamp,
  formatUsd,
  sortBreakdownRows,
  usageAnalyticsToJson,
  usageEntriesToCsv,
  type UsageBucket,
  type UsageChartMetric,
  type UsageRange,
} from "./usageAnalytics.logic";

import { useKeyActions } from "@/shortcuts/actions";
import { QuotaWindows } from "./QuotaWindows";
import { useV2Store } from "@/store/useV2Store";

type BreakdownTab = "provider" | "model" | "repo" | "source" | "threads";

interface LedgerFilterState {
  provider: string;
  model: string;
  repoId: string;
  repoLabel: string;
  source: string;
}

const EMPTY_LEDGER_FILTER: LedgerFilterState = {
  provider: "",
  model: "",
  repoId: "",
  repoLabel: "",
  source: "",
};

const PAGE_SIZE = 25;

const RANGE_OPTIONS: Array<{ id: UsageRange; zh: string; en: string }> = [
  { id: "today", zh: "今日", en: "Today" },
  { id: "7d", zh: "7天", en: "7d" },
  { id: "30d", zh: "30天", en: "30d" },
  { id: "all", zh: "全部", en: "All" },
];

const BUCKET_OPTIONS: Array<{ id: UsageBucket; zh: string; en: string }> = [
  { id: "day", zh: "按日", en: "Day" },
  { id: "week", zh: "按周", en: "Week" },
  { id: "month", zh: "按月", en: "Month" },
  { id: "quarter", zh: "按季度", en: "Quarter" },
];

const BREAKDOWN_TABS: Array<{ id: BreakdownTab; zh: string; en: string }> = [
  { id: "provider", zh: "供应商", en: "By Provider" },
  { id: "model", zh: "按模型", en: "By Model" },
  { id: "repo", zh: "按项目", en: "By Project" },
  { id: "source", zh: "按用途", en: "By Source" },
  { id: "threads", zh: "会话", en: "Top Threads" },
];

interface FilterMemory {
  host: string | null;
  range: UsageRange;
  bucket: UsageBucket;
  metric: UsageChartMetric;
  breakdownTab: BreakdownTab;
  period: string;
  ledgerFilter: LedgerFilterState;
  searchText: string;
  page: number;
  ledger: boolean;
  quota: boolean;
}
// In-memory view options only. A new connection never replays an old host's query.
const memory = new WeakMap<object, FilterMemory>();
export function UsageWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = (a: string, b: string) => (zh ? a : b);
  const transport = useWorkbenchStore((s) => s.transport);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const saved = memory.get(transport);
  const restore = saved?.host === host ? saved : undefined;
  const [range, setRange] = useState<UsageRange>(restore?.range ?? "7d");
  const [bucket, setBucket] = useState<UsageBucket>(restore?.bucket ?? "day");
  const [metric, setMetric] = useState<UsageChartMetric>(restore?.metric ?? "tokens");
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>(restore?.breakdownTab ?? "model");
  const [period, setPeriod] = useState(restore?.period ?? "");
  const [ledgerFilter, setLedgerFilter] = useState(restore?.ledgerFilter ?? EMPTY_LEDGER_FILTER);
  const [searchText, setSearchText] = useState(restore?.searchText ?? "");
  const [page, setPage] = useState(restore?.page ?? 0);
  const [ledger, setLedger] = useState(restore?.ledger ?? false);
  const [quota, setQuota] = useState(restore?.quota ?? false);
  const [allRows, expand] = useState(false);
  const [showExport, showOptions] = useState(false);
  const [focusLimits, focus] = useState(false);
  const [focusEntries, scroll] = useState(false);
  const [hovered, hover] = useState("");
  useEffect(() => {
    memory.set(transport, {
      host,
      range,
      bucket,
      metric,
      breakdownTab,
      period,
      ledgerFilter,
      searchText,
      page,
      ledger,
      quota,
    });
  }, [
    transport,
    host,
    range,
    bucket,
    metric,
    breakdownTab,
    period,
    ledgerFilter,
    searchText,
    page,
    ledger,
    quota,
  ]);
  const selectBucket = (next: UsageBucket) => {
    if (bucket !== next) {
      setPeriod("");
      setPage(0);
    }
    setBucket(next);
  };
  const showEntries = () => {
    setLedger(true);
    scroll(true);
  };
  const [analytics, setAnalytics] = useState<UsageAnalyticsResponse | null>(null);
  const [entries, setEntries] = useState<UsageEntry[]>([]);
  const [entriesTotal, setEntriesTotal] = useState(0);

  const [loading, setLoading] = useState(true);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const analyticsSeqRef = useRef(0);
  const entriesSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overviewRef = useRef<HTMLDivElement>(null);
  const quotaRef = useRef<HTMLElement>(null);
  const ledgerRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      analyticsSeqRef.current++;
      entriesSeqRef.current++;
    };
  }, []);
  useEffect(() => {
    const target = focusLimits ? quotaRef.current : focusEntries ? ledgerRef.current : null;
    if (!target) return;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "nearest" });
    focus(false);
    scroll(false);
  }, [focusEntries, focusLimits, quota, ledger]);
  useKeyActions(({ action }) => {
    switch (action) {
      case "usage.cost":
        setMetric("cost");
        break;
      case "usage.tokens":
        setMetric("tokens");
        break;
      case "usage.limits":
        setQuota(true);
        focus(true);
        return true;
      case "usage.day":
        selectBucket("day");
        break;
      case "usage.week":
        selectBucket("week");
        break;
      case "usage.month":
        selectBucket("month");
        break;
      case "usage.quarter":
        selectBucket("quarter");
        break;
      default:
        return false;
    }
    overviewRef.current?.scrollIntoView({ block: "start" });
    return true;
  });

  const loadAnalytics = useCallback(async () => {
    const seq = ++analyticsSeqRef.current;
    setLoading(true);
    try {
      const analyticsRes = await transport.call("usage.analytics", { range, bucket });
      if (seq !== analyticsSeqRef.current) return;
      setAnalytics(analyticsRes);
      setErrorMsg(null);
    } catch (err) {
      if (seq !== analyticsSeqRef.current) return;
      setAnalytics(null);
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === analyticsSeqRef.current) {
        setLoading(false);
      }
    }
  }, [transport, range, bucket]);

  const [query, setQuery] = useState(searchText.trim());
  const [entriesError, setEntriesError] = useState("");
  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed === query) return;
    const timer = setTimeout(() => setQuery(trimmed), 160);
    return () => clearTimeout(timer);
  }, [query, searchText]);

  const loadEntries = useCallback(async () => {
    const seq = ++entriesSeqRef.current;
    if (!ledger) return;
    setLedgerLoading(true);
    try {
      const res = await transport.call("usage.entries", {
        range,
        ...ledgerInterval(range, bucket, period),
        provider: ledgerFilter.provider || undefined,
        model: ledgerFilter.model || undefined,
        repoId: ledgerFilter.repoId || undefined,
        source: ledgerFilter.source || undefined,
        query: query || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      if (seq !== entriesSeqRef.current) return;
      if (query && !res.throughRow)
        throw Error(
          zh ? "请升级主机后使用全账本搜索" : "Update the host to search the complete ledger",
        );
      setEntriesError("");
      setEntries(res.entries ?? []);
      setEntriesTotal(res.total ?? 0);
      if (page > 0 && (res.entries?.length ?? 0) === 0 && (res.total ?? 0) > 0) {
        setPage(Math.max(0, Math.ceil((res.total ?? 0) / PAGE_SIZE) - 1));
      }
    } catch (err) {
      if (seq !== entriesSeqRef.current) return;
      setEntries([]);
      setEntriesTotal(0);
      setEntriesError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === entriesSeqRef.current) {
        setLedgerLoading(false);
      }
    }
  }, [
    transport,
    range,
    ledger,
    bucket,
    period,
    ledgerFilter.provider,
    ledgerFilter.model,
    ledgerFilter.repoId,
    ledgerFilter.source,
    query,
    zh,
    page,
  ]);

  useEffect(() => {
    setAnalytics(null);
    void loadAnalytics();
    return () => {
      analyticsSeqRef.current++;
    };
  }, [loadAnalytics]);

  useEffect(() => {
    setEntries([]);
    void loadEntries();
    return () => {
      entriesSeqRef.current++;
    };
  }, [loadEntries]);

  // Live push updates: debounced 500ms on usage.updated, rateLimit.updated is handled by the host store
  useEffect(() => {
    const offUsage = transport.on("usage.updated", () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void loadAnalytics();
        void loadEntries();
      }, 500);
    });
    return () => {
      offUsage();
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [transport, loadAnalytics, loadEntries]);

  const handleRefreshAll = useCallback(() => {
    void loadAnalytics();
    void loadEntries();
    void useV2Store.getState().refreshRateLimitStatus();
  }, [loadAnalytics, loadEntries]);

  const openBudgetSettings = () => useWorkbenchStore.getState().openSettings("budget");
  const jumpToThread = useCallback(
    (threadId: string) => {
      const s = useWorkbenchStore.getState();
      const owner = decisionOwner(threadId, s.threads);
      const missing =
        !threadId ||
        !s.threads.some((x) => x.id === threadId) ||
        !s.threads.some((x) => x.id === owner) ||
        [owner, threadId].some((id) => {
          const state = s.desk?.sessions[id]?.state;
          const life = s.threads.find((item) => item.id === id)?.lifecycle;
          return !!state || (!!life && life !== "active");
        });
      if (missing || s.transport !== transport || s.activeNodeId !== host) {
        showToast(
          zh
            ? "会话已移除、归档或当前不可访问。"
            : "This session is archived, removed or unavailable.",
          "info",
        );
        return;
      }
      s.setModal("settingsOpen", false);
      void s.selectThread(threadId);
    },
    [host, transport, showToast, zh],
  );

  const handleExport = useCallback(
    async (format: "csv" | "json") => {
      if (!analytics) {
        showToast(zh ? "暂无可导出的用量数据" : "No usage data available to export", "info");
        return;
      }
      setExporting(format);
      try {
        const search = searchText.trim();
        const valid = () => mounted.current && useWorkbenchStore.getState().transport === transport;
        const rawRows = await collectUsageRows(async (page) => {
          if (!valid()) throw new LedgerExportError("changed");
          return await transport.call("usage.entries", {
            range,
            ...ledgerInterval(range, bucket, period),
            provider: ledgerFilter.provider || undefined,
            model: ledgerFilter.model || undefined,
            repoId: ledgerFilter.repoId || undefined,
            source: ledgerFilter.source || undefined,
            query: search || undefined,
            ...page,
          });
        }, search);
        if (!valid()) return;
        const { analytics: summary, entries: exportRows } = redactUsage(analytics, rawRows);
        const stamp = new Date().toISOString().slice(0, 10);
        if (format === "csv") {
          const csv = usageEntriesToCsv(exportRows);
          if (
            !(await saveText(
              "prismrover-usage-" + range + "-" + stamp + ".csv",
              csv,
              "text/csv;charset=utf-8",
            )) ||
            !valid()
          )
            return;
          showToast(
            zh
              ? `已导出 ${exportRows.length} 条记录 (CSV)`
              : `Exported ${exportRows.length} entries as CSV`,
            "success",
          );
        } else {
          const json = usageAnalyticsToJson(summary, exportRows);
          if (
            !(await saveText(
              "prismrover-usage-" + range + "-" + stamp + ".json",
              json,
              "application/json;charset=utf-8",
            )) ||
            !valid()
          )
            return;
          showToast(
            zh
              ? `已导出用量分析报告 (${exportRows.length} 条明细 JSON)`
              : `Exported analytics report (${exportRows.length} entries JSON)`,
            "success",
          );
        }
      } catch (err) {
        if (mounted.current)
          showToast(
            err instanceof LedgerExportError
              ? err.reason === "limit"
                ? zh
                  ? "数据量过大，请缩小时间范围或筛选后导出。"
                  : "Select a narrower range or filter before exporting."
                : err.reason === "unsupported"
                  ? zh
                    ? "请升级主机以导出全部明细。"
                    : "Update the host for a complete export."
                  : zh
                    ? "明细已发生变化，请刷新后重试。"
                    : "Ledger changed. Refresh and try again."
              : zh
                ? "导出失败，请检查文件位置和大小。"
                : "Export failed. Check the file location and size.",
            "error",
          );
      } finally {
        setExporting(null);
      }
    },
    [
      analytics,
      transport,
      range,
      bucket,
      period,
      ledgerFilter.provider,
      ledgerFilter.model,
      ledgerFilter.repoId,
      ledgerFilter.source,
      searchText,
      showToast,
      zh,
    ],
  );

  // Derived KPI & chart models
  const totals = analytics?.totals ?? {
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cacheHitRate: 0,
    estimatedCostUsd: 0,
    cacheSavingsUsd: 0,
    requestCount: 0,
  };
  const today = analytics?.today ?? totals;
  const dailyBudgetUsd = analytics?.dailyBudgetUsd ?? 0;

  const tokenMix = useMemo(() => computeTokenMix(totals), [totals]);
  const budgetProgress = useMemo(
    () => computeBudgetProgress(today.estimatedCostUsd, dailyBudgetUsd),
    [today.estimatedCostUsd, dailyBudgetUsd],
  );
  const chartBars = useMemo(
    () => buildTrendChartBars(analytics?.series ?? [], metric),
    [analytics?.series, metric],
  );
  // Breakdown rows for active tab
  const breakdownRows = useMemo((): UsageDimensionRow[] => {
    if (!analytics) return [];
    const sourceRows =
      breakdownTab === "provider"
        ? analytics.byProvider
        : breakdownTab === "model"
          ? analytics.byModel
          : breakdownTab === "repo"
            ? analytics.byRepo
            : breakdownTab === "source"
              ? analytics.bySource
              : analytics.topThreads;
    return sortBreakdownRows(sourceRows ?? [], metric);
  }, [analytics, breakdownTab, metric]);

  const handleBreakdownRowClick = useCallback(
    (row: UsageDimensionRow) => {
      if (breakdownTab === "threads") {
        jumpToThread(row.key);
        return;
      }
      showEntries();
      setPage(0);
      setLedgerFilter((prev) => {
        if (breakdownTab === "provider") {
          return {
            ...prev,
            provider: prev.provider === row.key ? "" : row.key,
          };
        }
        if (breakdownTab === "model") {
          return {
            ...prev,
            model: prev.model === row.key ? "" : row.key,
          };
        }
        if (breakdownTab === "repo") {
          const same = prev.repoId === row.key;
          return {
            ...prev,
            repoId: same ? "" : row.key,
            repoLabel: same ? "" : row.label,
          };
        }
        return {
          ...prev,
          source: prev.source === row.key ? "" : row.key,
        };
      });
    },
    [breakdownTab, jumpToThread],
  );

  const isBreakdownRowSelected = useCallback(
    (row: UsageDimensionRow): boolean => {
      if (breakdownTab === "provider") return ledgerFilter.provider === row.key;
      if (breakdownTab === "model") return ledgerFilter.model === row.key;
      if (breakdownTab === "repo") return ledgerFilter.repoId === row.key;
      if (breakdownTab === "source") return ledgerFilter.source === row.key;
      return false;
    },
    [breakdownTab, ledgerFilter],
  );

  const handleTabKeyDown = useCallback((e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = (index + 1) % BREAKDOWN_TABS.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (index - 1 + BREAKDOWN_TABS.length) % BREAKDOWN_TABS.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = BREAKDOWN_TABS.length - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      setBreakdownTab(BREAKDOWN_TABS[nextIdx].id);
      tabRefs.current[nextIdx]?.focus();
    }
  }, []);

  // Ledger filtering & pagination
  const displayedTotal = entriesTotal;
  const totalPages = Math.max(1, Math.ceil(displayedTotal / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const displayedEntries = entries;

  const providerOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of analytics?.byProvider ?? []) {
      if (row.key) set.add(row.key);
    }
    if (ledgerFilter.provider) set.add(ledgerFilter.provider);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [analytics?.byProvider, ledgerFilter.provider]);

  const hasActiveLedgerFilters = Boolean(
    period ||
      ledgerFilter.provider ||
      ledgerFilter.model ||
      ledgerFilter.repoId ||
      ledgerFilter.source ||
      searchText.trim(),
  );

  const clearAllLedgerFilters = useCallback(() => {
    setPeriod("");
    setLedgerFilter(EMPTY_LEDGER_FILTER);
    setSearchText("");
    setPage(0);
  }, []);

  const hint = chartBars.find((x) => x.bucket === hovered);
  const number = (n: number) => n.toLocaleString(zh ? "zh-CN" : "en-US");
  const timeRange = t("时间范围", "Time range");
  const limit = Math.min(breakdownRows.length, allRows ? breakdownRows.length : 6);
  const busy = loading || ledgerLoading || query !== searchText.trim() || !!exporting;
  const metricName = t("图表指标", "Chart metric");
  const selectedPeriod = (value: string) => {
    setPeriod(period === value ? "" : value);
    setPage(0);
    showEntries();
  };
  return (
    <div className="usage-page" data-testid="usage-workspace" ref={overviewRef}>
      <header>
        <Segments
          label={timeRange}
          items={RANGE_OPTIONS.map((o) => [o.id, zh ? o.zh : o.en] as const)}
          selected={range}
          onSelect={(v) => {
            if (v !== range) {
              setRange(v);
              setPage(0);
              setPeriod("");
            }
          }}
        />
        <span>
          UTC
          <Action
            onClick={handleRefreshAll}
            aria-label={t("刷新用量统计", "Refresh usage analytics")}
            disabled={loading}
          >
            <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
          </Action>
        </span>
      </header>
      {errorMsg && (
        <p className="usage-status" role="alert">
          {t("无法读取本期用量", "Could not load usage")} · {errorMsg}
          <Action className="wb-secondary" onClick={handleRefreshAll}>
            {t("重试", "Retry")}
          </Action>
        </p>
      )}
      {!analytics && loading && (
        <div
          className="usage-numbers"
          aria-busy="true"
          aria-label={t("正在加载用量", "Loading usage")}
        >
          <i />
          <i />
          <i />
        </div>
      )}
      {analytics && !totals.requestCount && (
        <div className="usage-status" role="status">
          <strong>{t("本时段暂无用量记录", "No requests in this period")}</strong>
          <p>
            {t(
              "主机会记录助手返回的用量。部分助手不提供这项数据。",
              "The host records usage when the assistant reports it.",
            )}
          </p>
          {range !== "all" && (
            <Action
              className="wb-secondary"
              onClick={() => {
                setRange("all");
                setPage(0);
                setPeriod("");
              }}
            >
              {t("查看全部时段", "Show all time")}
            </Action>
          )}
        </div>
      )}
      {analytics && totals.requestCount > 0 && (
        <>
          <div className="usage-numbers">
            <div data-testid="usage-kpi-tokens">
              {t("总 Token", "Total tokens")}
              <b>{number(totals.totalTokens)}</b>
            </div>
            <div data-testid="usage-kpi-requests">
              {t("请求次数", "Requests")}
              <b>{number(totals.requestCount)}</b>
            </div>
            <div data-testid="usage-kpi-cost">
              {t("预估费用", "Estimated cost")}
              <b>{usagePrice(totals, zh).split(" · ")[0]}</b>
              {!!totals.unpricedRequestCount &&
                totals.unpricedRequestCount < totals.requestCount && (
                  <small>
                    {t("部分未计价", "Partial pricing")} · {number(totals.unpricedRequestCount)}
                  </small>
                )}
            </div>
          </div>
          <section data-testid="usage-trend-chart">
            <header>
              <h2>{t("用量趋势", "Usage trend")}</h2>
              <Segments
                label={t("时间粒度", "Bucket size")}
                items={BUCKET_OPTIONS.map((o) => [o.id, zh ? o.zh : o.en] as const)}
                selected={bucket}
                onSelect={selectBucket}
              />
              <Segments
                label={metricName}
                selected={metric}
                items={[
                  ["tokens", t("Token", "Tokens")],
                  ["cost", t("费用", "Cost")],
                ]}
                onSelect={setMetric}
              />
            </header>
            {chartBars.length > 0 && (
              <div className="usage-chart">
                {chartBars.map((bar) => {
                  const label =
                    metric === "tokens"
                      ? formatCompactTokens(bar.totalValue)
                      : usagePrice(bar.raw, zh).split(" · ")[0];
                  return (
                    <Action
                      key={bar.bucket}
                      type="button"
                      aria-pressed={period === bar.bucket}
                      title={
                        bar.bucket +
                        " · " +
                        number(bar.raw.totalTokens) +
                        " tokens · " +
                        usagePrice(bar.raw, zh)
                      }
                      onMouseEnter={() => hover(bar.bucket)}
                      onMouseLeave={() => hover("")}
                      onFocus={() => hover(bar.bucket)}
                      onBlur={() => hover("")}
                      onClick={() => selectedPeriod(bar.bucket)}
                    >
                      <span>{label}</span>
                      <i style={{ height: Math.max(2, bar.heightPct * 1.04) + "px" }} />
                      <span>{bar.label}</span>
                    </Action>
                  );
                })}
              </div>
            )}
            <p className="usage-caption">
              {hint
                ? [
                    hint.bucket,
                    number(hint.raw.requestCount) + t(" 次请求", " requests"),
                    number(hint.raw.totalTokens) + " tokens",
                    usagePrice(hint.raw, zh),
                  ].join(" · ")
                : t(
                    "选择柱子筛选请求明细。费用按主机记录估算，订阅额度另计。",
                    "Select a bar to filter requests. Estimates exclude subscription charges.",
                  )}
            </p>
          </section>
          <section data-testid="usage-breakdown-tabs">
            <header>
              <div
                role="tablist"
                className="settings-segments"
                aria-label={t("用量分布", "Usage breakdown")}
              >
                {BREAKDOWN_TABS.map((item, index) => (
                  <Action
                    ref={(el) => {
                      tabRefs.current[index] = el;
                    }}
                    key={item.id}
                    id={"breakdown-" + item.id}
                    aria-controls="usage-dimensions"
                    role="tab"
                    tabIndex={item.id === breakdownTab ? 0 : -1}
                    aria-selected={breakdownTab === item.id}
                    onClick={() => {
                      setBreakdownTab(item.id);
                      expand(false);
                    }}
                    onKeyDown={(e) => handleTabKeyDown(e, index)}
                  >
                    {zh ? item.zh : item.en}
                  </Action>
                ))}
              </div>
              <Action className="usage-budget-link" onClick={openBudgetSettings}>
                {t("预算设置", "Budget settings")} <ChevronRight size={14} />
              </Action>
            </header>
            <div
              id="usage-dimensions"
              role="tabpanel"
              aria-labelledby={"breakdown-" + breakdownTab}
            >
              {breakdownRows.slice(0, limit).map((row) => (
                <Action
                  className="usage-dimension"
                  key={row.key}
                  disabled={!row.key}
                  onClick={() => handleBreakdownRowClick(row)}
                  aria-pressed={
                    breakdownTab === "threads"
                      ? undefined
                      : !!row.key && isBreakdownRowSelected(row)
                  }
                >
                  <span>
                    {breakdownTab === "source" ? formatUsageSourceLabel(row.label, zh) : row.label}
                    {breakdownTab === "threads" && <ArrowUpRight size={14} />}
                  </span>
                  <span>{number(row.totalTokens)}</span>
                  <span>{usagePrice(row, zh)}</span>
                </Action>
              ))}
              {breakdownRows.length > 6 && (
                <Action className="usage-more" onClick={() => expand(!allRows)}>
                  {allRows
                    ? t("收起", "Show less")
                    : t("全部", "See all") + " (" + breakdownRows.length + ")"}
                </Action>
              )}
            </div>
          </section>
          <details className="usage-details">
            <summary>{t("Token 构成与缓存", "Token breakdown & cache")}</summary>
            <dl data-testid="usage-kpi-cache">
              {[
                [t("未缓存输入", "Uncached input"), number(tokenMix.uncachedInput)],
                [
                  t("缓存命中", "Cached input"),
                  number(tokenMix.cachedInput) + " · " + formatPercent(totals.cacheHitRate),
                ],
                [t("写入缓存", "Cache creation"), number(totals.cacheCreationTokens)],
                [t("常规输出", "Regular output"), number(tokenMix.regularOutput)],
                [t("推理", "Reasoning"), number(tokenMix.reasoning)],
                [
                  t("缓存预估节省", "Estimated savings"),
                  totals.cacheSavingsUsd ? formatUsd(totals.cacheSavingsUsd) : "—",
                ],
              ].map(([name, value]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </>
      )}
      <section
        className="usage-disclosure"
        ref={quotaRef}
        tabIndex={-1}
        data-testid="usage-quota-card"
      >
        <Action aria-expanded={quota} onClick={() => setQuota(!quota)}>
          <ChevronDown size={14} />
          {t("额度、冷却与每日预算", "Limits, cooldown & daily budget")}
        </Action>
        {quota && (
          <>
            {analytics && (
              <header data-testid="usage-kpi-budget">
                <span>
                  {t("今日费用", "Today")} · {usagePrice(today, zh)} /{" "}
                  {budgetProgress.hasBudget
                    ? formatUsd(dailyBudgetUsd)
                    : t("未设预算", "No daily budget")}
                </span>
                {budgetProgress.hasBudget && <progress value={budgetProgress.pct} max={100} />}
                <Action className="wb-secondary" onClick={openBudgetSettings}>
                  {t("查看预算", "View budget")}
                </Action>
              </header>
            )}
            <QuotaWindows zh={zh} />
          </>
        )}
      </section>
      <section
        className="usage-disclosure"
        ref={ledgerRef}
        tabIndex={-1}
        data-testid="usage-ledger-table"
        aria-busy={ledger && (ledgerLoading || query !== searchText.trim())}
      >
        <Action aria-expanded={ledger} onClick={() => setLedger(!ledger)}>
          <ChevronDown size={14} />
          {t("请求明细", "Request details")}
          {ledger && !ledgerLoading && !entriesError && " · " + number(displayedTotal)}
        </Action>
        {ledger && (
          <>
            <header className="ledger-options">
              <Choice
                aria-label={t("按供应商筛选", "Filter by provider")}
                value={ledgerFilter.provider}
                onChange={(e) => {
                  setLedgerFilter({ ...ledgerFilter, provider: e.target.value });
                  setPage(0);
                }}
              >
                <option value="">{t("全部供应商", "All providers")}</option>
                {providerOptions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Choice>
              <Choice
                aria-label={t("按用途筛选", "Filter by source")}
                value={ledgerFilter.source}
                onChange={(e) => {
                  setLedgerFilter({ ...ledgerFilter, source: e.target.value });
                  setPage(0);
                }}
              >
                <option value="">{t("全部用途", "All sources")}</option>
                {[
                  ...new Set(
                    [...(analytics?.bySource ?? []).map((r) => r.key), ledgerFilter.source].filter(
                      Boolean,
                    ),
                  ),
                ].map((s) => (
                  <option key={s} value={s}>
                    {formatUsageSourceLabel(s, zh)}
                  </option>
                ))}
              </Choice>
              <div className="ledger-search">
                <Search size={14} />
                <Field
                  type="search"
                  aria-label={t("搜索全部用量明细", "Search usage ledger")}
                  maxLength={160}
                  value={searchText}
                  placeholder={t("模型、项目或会话", "Model, project or session")}
                  onChange={(e) => {
                    setSearchText(e.target.value);
                    setPage(0);
                  }}
                />
              </div>
              <Action
                className="wb-secondary"
                aria-expanded={showExport}
                onClick={() => showOptions(!showExport)}
              >
                <Download size={14} />
                {t("导出", "Export")}
              </Action>
            </header>
            {hasActiveLedgerFilters && (
              <header className="usage-caption">
                {period && (
                  <Action onClick={() => selectedPeriod(period)}>
                    {period} <X size={12} />
                  </Action>
                )}
                {ledgerFilter.model && (
                  <Action
                    onClick={() => {
                      setLedgerFilter({ ...ledgerFilter, model: "" });
                      setPage(0);
                    }}
                  >
                    {ledgerFilter.model} <X size={12} />
                  </Action>
                )}
                {ledgerFilter.repoId && (
                  <Action
                    onClick={() => {
                      setLedgerFilter({ ...ledgerFilter, repoId: "", repoLabel: "" });
                      setPage(0);
                    }}
                  >
                    {ledgerFilter.repoLabel} <X size={12} />
                  </Action>
                )}
                <Action className="wb-secondary" onClick={clearAllLedgerFilters}>
                  {t("清除全部筛选", "Clear filters")}
                </Action>
              </header>
            )}
            {showExport && (
              <div className="usage-export">
                <p>
                  {t(
                    "导出符合当前筛选的所有请求，已去掉项目名和会话标题。JSON 另含所选时段的整体汇总。文件含模型和对象 ID，请谨慎分享。",
                    "Exports all matching requests without project names or session titles. JSON also includes the full period summary. Share model and object identifiers with care.",
                  )}
                </p>
                {(["csv", "json"] as const).map((f) => (
                  <Action
                    key={f}
                    className="wb-secondary"
                    disabled={!analytics || busy || !displayedTotal || !!entriesError}
                    onClick={() => void handleExport(f)}
                  >
                    {f.toUpperCase()}
                  </Action>
                ))}
              </div>
            )}
            {entriesError ? (
              <p role="alert">
                {entriesError}{" "}
                <Action className="wb-secondary" onClick={() => void loadEntries()}>
                  {t("重试", "Retry")}
                </Action>
              </p>
            ) : ledgerLoading && !displayedEntries.length ? (
              <p role="status">{t("加载明细中…", "Loading requests…")}</p>
            ) : !displayedEntries.length ? (
              <p>{t("没有符合条件的请求", "No matching requests")}</p>
            ) : (
              <div className="usage-requests">
                {displayedEntries.map((entry) => {
                  const amount = effectiveEntryCostUsd(entry);
                  return (
                    <details key={entry.id}>
                      <summary>
                        <span>
                          {entry.model || entry.provider}
                          <small>
                            {entry.provider + " · " + formatUsageSourceLabel(entry.source, zh)}
                          </small>
                        </span>
                        <span>
                          {number(entry.inputTokens + entry.outputTokens)} tokens
                          <small>{formatDurationMs(entry.durationMs)}</small>
                        </span>
                        <span>
                          {!amount && entry.reportedCostUsd == null
                            ? t("暂无价格", "Unpriced")
                            : formatUsd(amount)}
                          <small>{formatUsageTimestamp(entry.createdAt)}</small>
                        </span>
                      </summary>
                      <div className="usage-request-detail">
                        <span>
                          {entry.repoName || entry.repoId} · {t("轮次", "Turn")} {entry.turn}
                        </span>
                        {entry.threadId && (
                          <Action onClick={() => jumpToThread(entry.threadId)}>
                            {entry.threadTitle || t("打开会话", "Open session")}{" "}
                            <ArrowUpRight size={14} />
                          </Action>
                        )}
                        <p>
                          {t(
                            "输入 / 缓存命中 / 写入缓存 / 输出 / 推理",
                            "Input / cached / cache creation / output / reasoning",
                          )}{" "}
                          ·{" "}
                          {[
                            entry.inputTokens,
                            entry.cachedInputTokens,
                            entry.cacheCreationTokens ?? 0,
                            entry.outputTokens,
                            entry.reasoningTokens ?? 0,
                          ]
                            .map(number)
                            .join(" / ")}
                        </p>
                      </div>
                    </details>
                  );
                })}
              </div>
            )}
            {totalPages > 1 && (
              <footer>
                <Action
                  aria-label={t("上一页", "Previous page")}
                  disabled={busy || !safePage}
                  onClick={() => {
                    setPage(safePage - 1);
                    scroll(true);
                  }}
                >
                  <ChevronLeft size={15} />
                </Action>
                <span>
                  {safePage + 1} / {totalPages}
                </span>
                <Action
                  aria-label={t("下一页", "Next page")}
                  disabled={busy || safePage >= totalPages - 1}
                  onClick={() => {
                    setPage(safePage + 1);
                    scroll(true);
                  }}
                >
                  <ChevronRight size={15} />
                </Action>
              </footer>
            )}
          </>
        )}
      </section>
    </div>
  );
}
