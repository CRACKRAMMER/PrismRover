import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  Coins,
  Download,
  FileJson,
  FileSpreadsheet,
  Filter,
  Layers,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
  X,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import type {
  UsageAnalyticsResponse,
  UsageDimensionRow,
  UsageEntry,
} from "@prism-rover/protocol";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  buildTrendChartBars,
  computeBudgetProgress,
  computeTokenMix,
  effectiveEntryCostUsd,
  collectUsageRows,
  LedgerExportError,
  formatChartYAxisTicks,
  formatCompactTokens,
  formatDurationMs,
  formatPercent,
  formatUsageSourceLabel,
  formatUsageTimestamp,
  formatUsd,
  sortBreakdownRows,
  usageAnalyticsToJson,
  usageEntriesToCsv,
  type TrendChartBar,
  type UsageBucket,
  type UsageChartMetric,
  type UsageRange,
} from "./usageAnalytics.logic";

import {useKeyActions} from "@/shortcuts/actions";
import {QuotaWindows} from "./QuotaWindows";
import {useV2Store} from "@/store/useV2Store";

export interface UsageWorkspaceProps {
  initialRange?: UsageRange;
  activeSection?: "overview" | "breakdown" | "quota" | "ledger";
}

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
  { id: "provider", zh: "按 Provider", en: "By Provider" },
  { id: "model", zh: "按模型", en: "By Model" },
  { id: "repo", zh: "按项目", en: "By Project" },
  { id: "source", zh: "按用途", en: "By Source" },
  { id: "threads", zh: "Top 会话", en: "Top Threads" },
];

const KNOWN_SOURCES = [
  "turn",
  "swarm",
  "compaction",
  "judge",
  "prediction",
  "title",
  "btw",
] as const;

const SEGMENT_COLORS: Readonly<Record<string, string>> = {
  input: "var(--accent-sky)",
  cached: "var(--accent-emerald)",
  output: "var(--accent-violet)",
  reasoning: "var(--accent-amber)",
  cost: "var(--accent-emerald)",
};

function sourceTagColor(
  source: string | undefined,
): "default" | "primary" | "success" | "warning" | "danger" {
  switch ((source ?? "turn").toLowerCase()) {
    case "swarm":
      return "primary";
    case "judge":
      return "warning";
    case "compaction":
      return "success";
    default:
      return "default";
  }
}

function triggerBrowserDownload(
  content: string,
  mimeType: string,
  filename: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function UsageWorkspace({
  initialRange = "7d",
  activeSection,
}: UsageWorkspaceProps = {}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [range, setRange] = useState<UsageRange>(initialRange);
  const [bucket, setBucket] = useState<UsageBucket>("day");
  const [metric, setMetric] = useState<UsageChartMetric>("tokens");
  const [breakdownTab, setBreakdownTab] = useState<BreakdownTab>("provider");
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const [ledgerFilter, setLedgerFilter] =
    useState<LedgerFilterState>(EMPTY_LEDGER_FILTER);
  const [searchText, setSearchText] = useState("");
  const [page, setPage] = useState(0);

  const [analytics, setAnalytics] = useState<UsageAnalyticsResponse | null>(
    null,
  );
  const [entries, setEntries] = useState<UsageEntry[]>([]);
  const [entriesTotal, setEntriesTotal] = useState(0);

  const [loading, setLoading] = useState(false);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const analyticsSeqRef = useRef(0);
  const entriesSeqRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overviewRef = useRef<HTMLDivElement>(null);
  const breakdownRef = useRef<HTMLElement>(null);
  const quotaRef = useRef<HTMLElement>(null);
  const ledgerRef = useRef<HTMLElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const mounted=useRef(false);
  useEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;analyticsSeqRef.current++;entriesSeqRef.current++;};
  },[]);
  useKeyActions(({action})=>{
    switch(action) {
      case "usage.cost": setMetric("cost"); break;
      case "usage.tokens": setMetric("tokens"); break;
      case "usage.limits":
        quotaRef.current?.focus({preventScroll:true});
        quotaRef.current?.scrollIntoView({block:"start"});
        return true;
      case "usage.day": setBucket("day");break;
      case "usage.week": setBucket("week");break;
      case "usage.month": setBucket("month");break;
      case "usage.quarter": setBucket("quarter");break;
      default:return false;
    }
    overviewRef.current?.scrollIntoView({block:"start"});
    return true;
  });

  useEffect(() => {
    setRange(initialRange);
    setPage(0);
  }, [initialRange]);

  useEffect(() => {
    if (!activeSection) return;
    const target =
      activeSection === "overview"
        ? overviewRef.current
        : activeSection === "breakdown"
          ? breakdownRef.current
          : activeSection === "quota"
            ? quotaRef.current
            : ledgerRef.current;
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [activeSection]);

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
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === analyticsSeqRef.current) {
        setLoading(false);
      }
    }
  }, [transport, range, bucket]);

  const [query,setQuery]=useState("");
  const [entriesError, setEntriesError]=useState("");
  useEffect(()=>{
    const trimmed=searchText.trim();
    if(trimmed===query)return;
    const timer=setTimeout(()=>setQuery(trimmed),160);
    return ()=>clearTimeout(timer);
  },[query,searchText]);

  const loadEntries = useCallback(async () => {
    const seq = ++entriesSeqRef.current;
    setLedgerLoading(true);
    try {
      const res = await transport.call("usage.entries", {
        range,
        provider: ledgerFilter.provider || undefined,
        model: ledgerFilter.model || undefined,
        repoId: ledgerFilter.repoId || undefined,
        source: ledgerFilter.source || undefined,
        query:query||undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      if (seq !== entriesSeqRef.current) return;
      if(query&&!res.throughRow)throw Error(zh?"请升级主机后使用全账本搜索":"Update the host to search the complete ledger");
      setEntriesError("");
      setEntries(res.entries ?? []);
      setEntriesTotal(res.total ?? 0);
      if (
        page > 0 &&
        (res.entries?.length ?? 0) === 0 &&
        (res.total ?? 0) > 0
      ) {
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
    ledgerFilter.provider,
    ledgerFilter.model,
    ledgerFilter.repoId,
    ledgerFilter.source,
    query, zh,
    page,
  ]);

  useEffect(() => {
    void loadAnalytics();
  }, [loadAnalytics]);

  useEffect(() => {
    void loadEntries();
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

  const openBudgetSettings = useCallback(() => {
    const store = useWorkbenchStore.getState();
    store.setSettingsTab("guardrails");
    store.setModal("settingsOpen", true);
  }, []);

  const jumpToThread = useCallback(
    (threadId: string) => {
      if (!threadId) return;
      void selectThread(threadId);
      setWorkspaceView("chat");
    },
    [selectThread, setWorkspaceView],
  );

  const handleExport = useCallback(
    async (format: "csv" | "json") => {
      if (!analytics) {
        showToast(
          zh ? "暂无可导出的用量数据" : "No usage data available to export",
          "info",
        );
        return;
      }
      setExporting(format);
      try {
        const search=searchText.trim();
        const valid=()=>mounted.current&&useWorkbenchStore.getState().transport===transport;
        const exportRows = await collectUsageRows(async page=>{
          if(!valid())throw new LedgerExportError("changed");
          return await transport.call("usage.entries",{
            range,
            provider:ledgerFilter.provider||undefined,
            model:ledgerFilter.model||undefined,
            repoId:ledgerFilter.repoId||undefined,
            source:ledgerFilter.source||undefined,
            query:search||undefined,
            ...page
          });
        },search);
        if(!valid())return;
        const stamp = new Date().toISOString().slice(0, 10);
        if (format === "csv") {
          const csv = usageEntriesToCsv(exportRows);
          triggerBrowserDownload(
            csv,
            "text/csv;charset=utf-8",
            `prismrover-usage-${range}-${stamp}.csv`,
          );
          showToast(
            zh
              ? `已导出 ${exportRows.length} 条记录 (CSV)`
              : `Exported ${exportRows.length} entries as CSV`,
            "success",
          );
        } else {
          const json = usageAnalyticsToJson(analytics, exportRows);
          triggerBrowserDownload(
            json,
            "application/json;charset=utf-8",
            `prismrover-usage-${range}-${stamp}.json`,
          );
          showToast(
            zh
              ? `已导出用量分析报告 (${exportRows.length} 条明细 JSON)`
              : `Exported analytics report (${exportRows.length} entries JSON)`,
            "success",
          );
        }
      } catch (err) {
        if(mounted.current)showToast(err instanceof LedgerExportError
          ? err.reason==="limit" ? (zh?"数据量过大，请缩小时间范围或筛选后导出。":"Select a narrower range or filter before exporting.")
          : err.reason==="unsupported" ? (zh?"请升级主机以导出全部明细。":"Update the host for a complete export.")
          : (zh?"明细已发生变化，请刷新后重试。":"Ledger changed. Refresh and try again.")
          : err instanceof Error?err.message:String(err),"error");
      } finally {
        setExporting(null);
      }
    },
    [
      analytics,
      transport,
      range,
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
  const avgCostPerReq =
    totals.requestCount > 0
      ? totals.estimatedCostUsd / totals.requestCount
      : 0;

  const chartBars = useMemo(
    () => buildTrendChartBars(analytics?.series ?? [], metric),
    [analytics?.series, metric],
  );
  const chartMaxValue = useMemo(
    () => chartBars.reduce((m, b) => (b.totalValue > m ? b.totalValue : m), 0),
    [chartBars],
  );
  const yAxisTicks = useMemo(
    () => formatChartYAxisTicks(chartMaxValue, metric, 4),
    [chartMaxValue, metric],
  );
  const activeHoverBar: TrendChartBar | null =
    hoveredIdx !== null && hoveredIdx >= 0 && hoveredIdx < chartBars.length
      ? chartBars[hoveredIdx]
      : null;

  // Reset hover index when bars change length
  useEffect(() => {
    setHoveredIdx((prev) =>
      prev !== null && prev >= chartBars.length ? null : prev,
    );
  }, [chartBars.length]);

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

  const breakdownMaxVal = useMemo(() => {
    return breakdownRows.reduce((m, r) => {
      const v = metric === "cost" ? r.estimatedCostUsd : r.totalTokens;
      return v > m ? v : m;
    }, 0);
  }, [breakdownRows, metric]);

  const handleBreakdownRowClick = useCallback(
    (row: UsageDimensionRow) => {
      if (breakdownTab === "threads") {
        jumpToThread(row.key);
        return;
      }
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

  const handleTabKeyDown = useCallback(
    (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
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
    },
    [],
  );

  // Ledger filtering & pagination
  const displayedTotal = entriesTotal;
  const totalPages=Math.max(1,Math.ceil(displayedTotal/PAGE_SIZE));
  const safePage=Math.min(page,totalPages-1);
  const displayedEntries=entries;

  const providerOptions = useMemo(() => {
    const set = new Set<string>();
    for (const row of analytics?.byProvider ?? []) {
      if (row.key) set.add(row.key);
    }
    if (ledgerFilter.provider) set.add(ledgerFilter.provider);
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [analytics?.byProvider, ledgerFilter.provider]);

  const hasActiveLedgerFilters = Boolean(
    ledgerFilter.provider ||
      ledgerFilter.model ||
      ledgerFilter.repoId ||
      ledgerFilter.source ||
      searchText.trim(),
  );

  const clearAllLedgerFilters = useCallback(() => {
    setLedgerFilter(EMPTY_LEDGER_FILTER);
    setSearchText("");
    setPage(0);
  }, []);

  const budgetBarColor =
    budgetProgress.tone === "rose"
      ? "var(--accent-rose)"
      : budgetProgress.tone === "amber"
        ? "var(--accent-amber)"
        : "var(--accent-emerald)";

  // SVG chart geometry constants (crisp coordinate space, zero aspect distortion)
  const SVG_W = 760;
  const SVG_H = 224;
  const PAD_L = 58;
  const PAD_R = 14;
  const PAD_T = 14;
  const PAD_B = 30;
  const PLOT_W = SVG_W - PAD_L - PAD_R;
  const PLOT_H = SVG_H - PAD_T - PAD_B;
  const xLabelStride =
    chartBars.length > 10 ? Math.ceil(chartBars.length / 9) : 1;

  const pageStart = displayedTotal === 0 ? 0 : safePage * PAGE_SIZE + 1;
  const pageEnd = Math.min(displayedTotal, (safePage + 1) * PAGE_SIZE);

  return (
    <main
      data-testid="usage-workspace"
      className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Unified Top Header Bar */}
      <header className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-1.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <ExpandSidebar />
          <BarChart3 className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
          <h2 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
            {zh ? "总用量" : "Total Usage"}
          </h2>
          <span className="hidden min-w-0 truncate text-[11.5px] text-[var(--text-muted)] 2xl:inline">
            {zh
              ? "Token 消耗、缓存命中、成本预算与被动限流总览"
              : "Token telemetry, cache savings, cost budget & passive rate limits"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Range segmented pills */}
          <div
            role="group"
            aria-label={zh ? "时间范围" : "Time range"}
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]"
          >
            {RANGE_OPTIONS.map((opt) => {
              const active = range === opt.id;
              return (
                <Action
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setRange(opt.id);
                    setPage(0);
                  }}
                  className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                    active
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {zh ? opt.zh : opt.en}
                </Action>
              );
            })}
          </div>

          {/* Bucket pills */}
          <div
            role="group"
            aria-label={zh ? "聚合粒度" : "Time bucket"}
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]"
          >
            {BUCKET_OPTIONS.map((opt) => {
              const active = bucket === opt.id;
              return (
                <Action
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setBucket(opt.id)}
                  className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                    active
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {zh ? opt.zh : opt.en}
                </Action>
              );
            })}
          </div>

          {/* Metric toggle */}
          <div
            role="group"
            aria-label={zh ? "统计维度" : "Chart metric"}
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5 text-[11px]"
          >
            <Action
              type="button"
              aria-pressed={metric === "tokens"}
              onClick={() => setMetric("tokens")}
              className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                metric === "tokens"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              Token
            </Action>
            <Action
              type="button"
              aria-pressed={metric === "cost"}
              onClick={() => setMetric("cost")}
              className={`rounded-md px-2 py-0.5 font-medium transition-colors ${
                metric === "cost"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {zh ? "费用" : "Cost"}
            </Action>
          </div>

          {/* Refresh + Exports */}
          <Action
            type="button"
            title={zh ? "刷新用量数据" : "Refresh usage analytics"}
            aria-label={zh ? "刷新用量数据" : "Refresh usage analytics"}
            onClick={handleRefreshAll}
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading || ledgerLoading ? "animate-spin" : ""}`}
            />
          </Action>
          <Action
            type="button"
            disabled={exporting!==null || !analytics || loading || ledgerLoading || searchText.trim()!==query || !!entriesError}
            onClick={() => void handleExport("csv")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <FileSpreadsheet className="h-3.5 w-3.5" />
            <span>CSV</span>
          </Action>
          <Action
            type="button"
            disabled={exporting!==null || !analytics || loading || ledgerLoading || searchText.trim()!==query || !!entriesError}
            onClick={() => void handleExport("json")}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
          >
            <FileJson className="h-3.5 w-3.5" />
            <span>JSON</span>
          </Action>
          <ResumePanel />
        </div>
      </header>

      {/* Main Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        <div className="mx-auto max-w-6xl space-y-5 pb-8">
          {(errorMsg||entriesError) && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-xl border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-3.5 py-2 text-[12px] text-[var(--accent-rose)]"
            >
              <span className="truncate">{errorMsg||entriesError}</span>
              <Action
                type="button"
                onClick={handleRefreshAll}
                className="shrink-0 text-[11px] underline"
              >
                {zh ? "重试" : "Retry"}
              </Action>
            </div>
          )}

          {/* Section 1: 4 KPI Cards */}
          <div
            ref={overviewRef}
            data-section="overview"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
          >
            {/* KPI 1: Total Tokens */}
            <div
              data-testid="usage-kpi-tokens"
              className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {zh ? "总 Token" : "Total Tokens"}
                </span>
                <span className="font-mono-num rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {totals.requestCount.toLocaleString()}{" "}
                  {zh ? "次请求" : "reqs"}
                </span>
              </div>
              <div
                className="font-mono-num mt-1.5 text-[22px] font-semibold tracking-tight text-[var(--text-primary)]"
                title={totals.totalTokens.toLocaleString()}
              >
                {formatCompactTokens(totals.totalTokens)}
              </div>

              {/* 4-segment horizontal bar */}
              <div
                className="mt-2.5 flex h-2 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]"
                aria-label={zh ? "Token 构成比例" : "Token composition"}
              >
                {tokenMix.segments.map((seg) =>
                  seg.pct > 0 ? (
                    <div
                      key={seg.key}
                      style={{
                        width: `${Math.max(seg.pct, 1.5)}%`,
                        backgroundColor: SEGMENT_COLORS[seg.key],
                      }}
                      title={`${seg.key}: ${seg.value.toLocaleString()}`}
                    />
                  ) : null,
                )}
              </div>

              {/* Compact 4-segment legend */}
              <div className="mt-2 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10.5px] text-[var(--text-muted)]">
                <span className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1 truncate">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: SEGMENT_COLORS.input }}
                    />
                    {zh ? "输入" : "In"}
                  </span>
                  <span className="font-mono-num text-[var(--text-secondary)]">
                    {formatCompactTokens(tokenMix.uncachedInput)}
                  </span>
                </span>
                <span className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1 truncate">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: SEGMENT_COLORS.cached }}
                    />
                    {zh ? "缓存命中" : "Cached"}
                  </span>
                  <span className="font-mono-num text-[var(--text-secondary)]">
                    {formatCompactTokens(tokenMix.cachedInput)}
                  </span>
                </span>
                <span className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1 truncate">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: SEGMENT_COLORS.output }}
                    />
                    {zh ? "输出" : "Out"}
                  </span>
                  <span className="font-mono-num text-[var(--text-secondary)]">
                    {formatCompactTokens(tokenMix.regularOutput)}
                  </span>
                </span>
                <span className="flex items-center justify-between gap-1">
                  <span className="inline-flex items-center gap-1 truncate">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ backgroundColor: SEGMENT_COLORS.reasoning }}
                    />
                    {zh ? "推理" : "Reason"}
                  </span>
                  <span className="font-mono-num text-[var(--text-secondary)]">
                    {formatCompactTokens(tokenMix.reasoning)}
                  </span>
                </span>
              </div>
            </div>

            {/* KPI 2: Cache Hit Rate */}
            <div
              data-testid="usage-kpi-cache"
              className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {zh ? "缓存命中率" : "Cache Hit Rate"}
                </span>
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
              </div>
              <div className="font-mono-num mt-1.5 text-[22px] font-semibold tracking-tight text-[var(--accent-emerald)]">
                {formatPercent(totals.cacheHitRate)}
              </div>
              <div className="mt-2.5 space-y-1 text-[11px]">
                <div className="flex items-center justify-between rounded-lg bg-[var(--bg-elevated)] px-2 py-1">
                  <span className="text-[var(--text-secondary)]">
                    {zh ? "缓存已节省" : "Cache Savings"}
                  </span>
                  <span className="font-mono-num font-semibold text-[var(--accent-emerald)]">
                    {zh ? "已节省 " : "Saved "}
                    {formatUsd(totals.cacheSavingsUsd)}
                  </span>
                </div>
                <div className="font-mono-num flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                  <span>{zh ? "命中 / 总输入" : "Cached / Input"}</span>
                  <span>
                    {formatCompactTokens(totals.cachedInputTokens)} /{" "}
                    {formatCompactTokens(totals.inputTokens)}
                  </span>
                </div>
              </div>
            </div>

            {/* KPI 3: Today's Cost & Budget */}
            <div
              data-testid="usage-kpi-budget"
              className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {zh ? "今日费用与预算" : "Today's Cost & Budget"}
                </span>
                <Action
                  type="button"
                  onClick={openBudgetSettings}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <Settings className="h-3 w-3" />
                  <span>{zh ? "调整预算" : "Configure"}</span>
                </Action>
              </div>

              <div className="mt-1.5 flex items-baseline gap-1.5">
                <span className="font-mono-num text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {formatUsd(today.estimatedCostUsd)}
                </span>
                <span className="font-mono-num text-[11.5px] text-[var(--text-muted)]">
                  /{" "}
                  {budgetProgress.hasBudget
                    ? formatUsd(dailyBudgetUsd)
                    : zh
                      ? "不限"
                      : "No cap"}
                </span>
              </div>

              <div className="mt-2.5 space-y-1.5">
                <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${budgetProgress.hasBudget ? budgetProgress.pct : 0}%`,
                      backgroundColor: budgetBarColor,
                    }}
                  />
                </div>
                <div className="flex items-center justify-between text-[10.5px]">
                  <span className="text-[var(--text-muted)]">
                    {budgetProgress.hasBudget
                      ? zh
                        ? `已用 ${budgetProgress.pct}%`
                        : `${budgetProgress.pct}% of daily limit`
                      : zh
                        ? "未设置每日预算上限"
                        : "Daily budget not set"}
                  </span>
                  {analytics?.budgetExceeded ? (
                    <Tag color="danger">{zh ? "超预算" : "Exceeded"}</Tag>
                  ) : (
                    <span className="font-mono-num text-[var(--text-muted)]">
                      {today.requestCount} {zh ? "次" : "reqs"}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* KPI 4: Period Total Estimated Cost */}
            <div
              data-testid="usage-kpi-cost"
              className="flex flex-col justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {zh ? "区间总预估费用" : "Period Est. Cost"}
                </span>
                <Coins className="h-3.5 w-3.5 text-[var(--accent-amber)]" />
              </div>
              <div className="font-mono-num mt-1.5 text-[22px] font-semibold tracking-tight text-[var(--text-primary)]">
                {formatUsd(totals.estimatedCostUsd)}
              </div>
              <div className="mt-2.5 space-y-1 text-[11px]">
                <div className="flex items-center justify-between rounded-lg bg-[var(--bg-elevated)] px-2 py-1">
                  <span className="text-[var(--text-secondary)]">
                    {zh ? "平均每次请求" : "Avg per request"}
                  </span>
                  <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                    {formatUsd(avgCostPerReq)}
                  </span>
                </div>
                <div className="font-mono-num flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                  <span>{zh ? "区间 / 粒度" : "Window / Bucket"}</span>
                  <span>
                    {range} · {bucket}
                  </span>
                </div>
              </div>
            </div>
          </div>

          {/* Section 2: Interactive SVG Stacked Bar Trend Chart */}
          <section
            data-testid="usage-trend-chart"
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-[var(--accent-sky)]" />
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {zh ? "用量趋势" : "Usage Trend"}
                </h3>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {metric === "tokens"
                    ? zh
                      ? "堆叠 Token 分布"
                      : "Stacked Token Breakdown"
                    : zh
                      ? "预估费用 (USD)"
                      : "Estimated Cost (USD)"}
                </span>
              </div>

              {/* Chart Legend */}
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                {metric === "tokens" ? (
                  <>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-xs"
                        style={{ backgroundColor: SEGMENT_COLORS.input }}
                      />
                      {zh ? "未缓存输入" : "Input"}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-xs"
                        style={{ backgroundColor: SEGMENT_COLORS.cached }}
                      />
                      {zh ? "缓存命中" : "Cached"}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-xs"
                        style={{ backgroundColor: SEGMENT_COLORS.output }}
                      />
                      {zh ? "输出" : "Output"}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-xs"
                        style={{ backgroundColor: SEGMENT_COLORS.reasoning }}
                      />
                      {zh ? "推理" : "Reasoning"}
                    </span>
                  </>
                ) : (
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className="h-2 w-2 rounded-xs"
                      style={{ backgroundColor: SEGMENT_COLORS.cost }}
                    />
                    {zh ? "预估费用 USD" : "Est. Cost USD"}
                  </span>
                )}
              </div>
            </div>

            {/* Interactive Hover / Focus Floating Detail Bar */}
            <div
              aria-live="polite"
              className="mt-2.5 flex min-h-8 flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70 px-3 py-1.5 text-[11.5px]"
            >
              {activeHoverBar ? (
                <>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="font-mono-num font-semibold text-[var(--text-primary)]">
                      {activeHoverBar.bucket}
                    </span>
                    <span className="font-mono-num text-[var(--text-secondary)]">
                      {zh ? "总计" : "Total"}:{" "}
                      <strong className="text-[var(--text-primary)]">
                        {formatCompactTokens(activeHoverBar.raw.totalTokens)}
                      </strong>
                    </span>
                    <span className="font-mono-num text-[var(--accent-sky)]">
                      {zh ? "输入" : "In"}{" "}
                      {formatCompactTokens(
                        Math.max(
                          0,
                          activeHoverBar.raw.inputTokens -
                            activeHoverBar.raw.cachedInputTokens,
                        ),
                      )}
                    </span>
                    <span className="font-mono-num text-[var(--accent-emerald)]">
                      {zh ? "缓存" : "Cached"}{" "}
                      {formatCompactTokens(
                        activeHoverBar.raw.cachedInputTokens,
                      )}
                    </span>
                    <span className="font-mono-num text-[var(--accent-violet)]">
                      {zh ? "输出" : "Out"}{" "}
                      {formatCompactTokens(
                        Math.max(
                          0,
                          activeHoverBar.raw.outputTokens -
                            activeHoverBar.raw.reasoningTokens,
                        ),
                      )}
                    </span>
                    {activeHoverBar.raw.reasoningTokens > 0 && (
                      <span className="font-mono-num text-[var(--accent-amber)]">
                        {zh ? "推理" : "Reason"}{" "}
                        {formatCompactTokens(
                          activeHoverBar.raw.reasoningTokens,
                        )}
                      </span>
                    )}
                  </div>
                  <div className="font-mono-num flex items-center gap-3">
                    <span className="font-semibold text-[var(--text-primary)]">
                      {formatUsd(activeHoverBar.raw.estimatedCostUsd)}
                    </span>
                    <span className="text-[var(--text-muted)]">
                      {activeHoverBar.raw.requestCount}{" "}
                      {zh ? "次请求" : "reqs"}
                    </span>
                  </div>
                </>
              ) : (
                <span className="text-[var(--text-muted)]">
                  {chartBars.length > 0
                    ? zh
                      ? "悬停或键盘聚焦柱状条查看该时段精确 Token 与费用明细（按 Esc 清除）"
                      : "Hover or focus a bar to inspect exact token & cost breakdown (Esc to dismiss)"
                    : zh
                      ? "当前时间范围内暂无用量趋势记录"
                      : "No usage trend data recorded in this time window"}
                </span>
              )}
            </div>

            {/* Responsive Native SVG Stacked Bar Chart */}
            {chartBars.length === 0 ? (
              <div className="mt-3 flex h-44 flex-col items-center justify-center rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 text-center">
                <BarChart3 className="h-6 w-6 text-[var(--text-muted)] opacity-50" />
                <p className="mt-2 text-[12px] text-[var(--text-muted)]">
                  {zh
                    ? "尚无该区间的用量记录。开始对话或切换至「全部」范围查看历史趋势。"
                    : "No usage entries for this window yet. Start a session or switch range to All."}
                </p>
              </div>
            ) : (
              <div
                className="mt-3 w-full overflow-x-auto"
                onMouseLeave={() => setHoveredIdx(null)}
              >
                <svg
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  role="img"
                  aria-label={
                    zh
                      ? `用量趋势图，共 ${chartBars.length} 个时段`
                      : `Usage trend chart across ${chartBars.length} buckets`
                  }
                  className="h-auto max-h-[240px] w-full min-w-[460px] select-none"
                >
                  {/* Y-axis horizontal gridlines & labels */}
                  {yAxisTicks.map((tick, idx) => {
                    const y = PAD_T + PLOT_H * (1 - tick.pct / 100);
                    return (
                      <g key={idx}>
                        <line
                          x1={PAD_L}
                          x2={SVG_W - PAD_R}
                          y1={y}
                          y2={y}
                          stroke="var(--border-subtle)"
                          strokeWidth="1"
                          strokeDasharray={idx === 0 ? undefined : "3 3"}
                        />
                        <text
                          x={PAD_L - 8}
                          y={y + 3.5}
                          textAnchor="end"
                          fill="var(--text-muted)"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {tick.label}
                        </text>
                      </g>
                    );
                  })}

                  {/* Stacked Bars */}
                  {chartBars.map((bar, idx) => {
                    const slotW = PLOT_W / chartBars.length;
                    const barW = Math.min(34, Math.max(8, slotW * 0.58));
                    const slotX = PAD_L + idx * slotW;
                    const barX = slotX + (slotW - barW) / 2;
                    const isHovered = hoveredIdx === idx;

                    // Stack bottom-to-top, scaled cleanly inside [PAD_T, PAD_T + PLOT_H]
                    const nonZeroSegs = bar.segments.filter((s) => s.value > 0);
                    const minHeights = nonZeroSegs.map((seg) =>
                      Math.max((seg.pctOfMax / 100) * PLOT_H, 1.5),
                    );
                    const totalMinH = minHeights.reduce((a, b) => a + b, 0);
                    const scale =
                      totalMinH > PLOT_H && totalMinH > 0
                        ? PLOT_H / totalMinH
                        : 1;
                    let yCursor = PAD_T + PLOT_H;
                    const renderedSegs = nonZeroSegs.map((seg, sIdx) => {
                      const segH = minHeights[sIdx] * scale;
                      yCursor -= segH;
                      const isTop = sIdx === nonZeroSegs.length - 1;
                      return {
                        key: seg.key,
                        y: Math.max(PAD_T, yCursor),
                        h: segH,
                        isTop,
                      };
                    });

                    const showXLabel =
                      idx === 0 ||
                      idx === chartBars.length - 1 ||
                      idx % xLabelStride === 0;

                    return (
                      <g
                        key={bar.bucket}
                        role="button"
                        tabIndex={0}
                        aria-label={`${bar.bucket}: ${formatCompactTokens(bar.raw.totalTokens)} tokens, ${formatUsd(bar.raw.estimatedCostUsd)}`}
                        onMouseEnter={() => setHoveredIdx(idx)}
                        onFocus={() => setHoveredIdx(idx)}
                        onBlur={() =>
                          setHoveredIdx((prev) => (prev === idx ? null : prev))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setHoveredIdx(null);
                          }
                        }}
                        className="cursor-pointer outline-none"
                      >
                        {/* Invisible hit column + subtle hover highlight */}
                        <rect
                          x={slotX}
                          y={PAD_T}
                          width={slotW}
                          height={PLOT_H}
                          rx="4"
                          fill={
                            isHovered
                              ? "var(--bg-hover)"
                              : "transparent"
                          }
                        />
                        {renderedSegs.map((seg) => (
                          <rect
                            key={seg.key}
                            x={barX}
                            y={seg.y}
                            width={barW}
                            height={seg.h}
                            rx={seg.isTop ? 3 : 0}
                            fill={SEGMENT_COLORS[seg.key]}
                            opacity={
                              hoveredIdx === null || isHovered ? 0.92 : 0.48
                            }
                          />
                        ))}
                        {showXLabel && (
                          <text
                            x={slotX + slotW / 2}
                            y={SVG_H - 9}
                            textAnchor="middle"
                            fill={
                              isHovered
                                ? "var(--text-primary)"
                                : "var(--text-muted)"
                            }
                            fontSize="10"
                            fontWeight={isHovered ? 600 : 400}
                            fontFamily="var(--font-mono)"
                          >
                            {bar.label}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>
            )}
          </section>

          {/* Section 3: 5-Way Breakdown + Passive Rate-Limit Status Grid */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* 5-Way Breakdown Card */}
            <section
              ref={breakdownRef}
              data-section="breakdown"
              data-testid="usage-breakdown-tabs"
              className="flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-7"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-[var(--accent-violet)]" />
                  <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                    {zh ? "多维分布拆解" : "Multi-Dimensional Breakdown"}
                  </h3>
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {breakdownTab === "threads"
                    ? zh
                      ? "点击会话直接跳转"
                      : "Click a thread to jump"
                    : zh
                      ? "点击行筛选下方明细"
                      : "Click a row to filter ledger"}
                </span>
              </div>

              {/* Single-row scrollable accessible tablist (no wrap, visible non-color indicator) */}
              <div
                role="tablist"
                aria-label={zh ? "用量拆解维度" : "Usage breakdown dimensions"}
                className="mt-3 flex shrink-0 overflow-x-auto border-b border-[var(--border-subtle)]"
              >
                {BREAKDOWN_TABS.map((t, idx) => {
                  const selected = breakdownTab === t.id;
                  return (
                    <button
                      key={t.id}
                      ref={(el) => {
                        tabRefs.current[idx] = el;
                      }}
                      id={`usage-tab-${t.id}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setBreakdownTab(t.id)}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                      className={`relative shrink-0 whitespace-nowrap px-3 py-2 text-[12px] font-medium transition-colors ${
                        selected
                          ? "text-[var(--text-primary)]"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span>{zh ? t.zh : t.en}</span>
                      {selected && (
                        <span
                          aria-hidden="true"
                          className="absolute inset-x-1.5 bottom-0 border-b-2 border-[var(--accent-sky)]"
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Active Breakdown Panel */}
              <div
                role="tabpanel"
                aria-labelledby={`usage-tab-${breakdownTab}`}
                className="mt-3 flex-1 space-y-2"
              >
                {breakdownRows.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
                    {zh
                      ? "当前维度下暂无聚合记录"
                      : "No aggregated entries for this dimension"}
                  </div>
                ) : (
                  breakdownRows.slice(0, 12).map((row) => {
                    const value =
                      metric === "cost"
                        ? row.estimatedCostUsd
                        : row.totalTokens;
                    const barPct =
                      breakdownMaxVal > 0 ? (value / breakdownMaxVal) * 100 : 0;
                    const selected = isBreakdownRowSelected(row);
                    const displayLabel =
                      breakdownTab === "source"
                        ? formatUsageSourceLabel(row.key, zh)
                        : row.label;

                    return (
                      <button
                        key={`${breakdownTab}:${row.key}`}
                        type="button"
                        onClick={() => handleBreakdownRowClick(row)}
                        aria-pressed={
                          breakdownTab === "threads" ? undefined : selected
                        }
                        className={`group block w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                          selected
                            ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/8"
                            : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]/70 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                              {displayLabel}
                            </span>
                            {row.secondary && (
                              <span className="truncate text-[10.5px] text-[var(--text-muted)]">
                                {row.secondary}
                              </span>
                            )}
                            {breakdownTab === "threads" && (
                              <ArrowUpRight className="h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--accent-sky)]" />
                            )}
                          </div>
                          <div className="font-mono-num flex shrink-0 items-center gap-2.5 text-[11px]">
                            <span className="text-[var(--text-primary)]">
                              {formatCompactTokens(row.totalTokens)}
                            </span>
                            <span
                              className="hidden text-[var(--accent-emerald)] sm:inline"
                              title={zh ? "缓存命中率" : "Cache hit rate"}
                            >
                              {formatPercent(row.cacheHitRate)}
                            </span>
                            <span className="hidden text-[var(--text-muted)] md:inline">
                              {row.requestCount} {zh ? "次" : "reqs"}
                            </span>
                            <span className="min-w-[54px] text-right font-semibold text-[var(--text-primary)]">
                              {formatUsd(row.estimatedCostUsd)}
                            </span>
                          </div>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${Math.max(barPct, value > 0 ? 2 : 0)}%`,
                              backgroundColor:
                                metric === "cost"
                                  ? "var(--accent-emerald)"
                                  : "var(--accent-sky)",
                            }}
                          />
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            {/* Passive Rate-Limit & Quota Status Card */}
            <section
              ref={quotaRef}
              tabIndex={-1}
              data-section="quota"
              data-testid="usage-quota-card"
              className="flex flex-col rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-5"
            >
              <QuotaWindows zh={zh}/>
            </section>
          </div>

          {/* Section 4: Filterable Turn Ledger Table */}
          <section
            ref={ledgerRef}
            data-section="ledger"
            data-testid="usage-ledger-table"
            aria-busy={ledgerLoading||query!==searchText.trim()}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Download className="h-4 w-4 text-[var(--accent-sky)]" />
                <h3 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  {zh ? "请求明细账本" : "Turn Usage Ledger"}
                </h3>
                <span className="font-mono-num rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                  {displayedTotal.toLocaleString()}
                </span>
              </div>

              {/* Inline Filter Controls */}
              <div className="flex flex-wrap items-center gap-1.5">
                <Choice
                  aria-label={zh ? "按 Provider 筛选" : "Filter by provider"}
                  value={ledgerFilter.provider}
                  onChange={(e) => {
                    setLedgerFilter((prev) => ({
                      ...prev,
                      provider: e.target.value,
                    }));
                    setPage(0);
                  }}
                  className="text-[11.5px]"
                >
                  <option value="">
                    {zh ? "全部 Provider" : "All Providers"}
                  </option>
                  {providerOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </Choice>

                <Choice
                  aria-label={zh ? "按用途筛选" : "Filter by source"}
                  value={ledgerFilter.source}
                  onChange={(e) => {
                    setLedgerFilter((prev) => ({
                      ...prev,
                      source: e.target.value,
                    }));
                    setPage(0);
                  }}
                  className="text-[11.5px]"
                >
                  <option value="">{zh ? "全部用途" : "All Sources"}</option>
                  {KNOWN_SOURCES.map((src) => (
                    <option key={src} value={src}>
                      {formatUsageSourceLabel(src, zh)}
                    </option>
                  ))}
                </Choice>

                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <Field
                    type="search"
                    aria-label={zh?"搜索全部用量明细":"Search usage ledger"}
                    maxLength={160}
                    value={searchText}
                    onChange={(e) => {
                      setSearchText(e.target.value);
                      setPage(0);
                    }}
                    placeholder={
                      zh ? "搜索模型 / 项目 / 会话…" : "Search model, repo, thread…"
                    }
                    className="w-48 pl-7 text-[11.5px]"
                  />
                </div>
              </div>
            </div>

            {/* Active Drill-Down Filter Pills */}
            {hasActiveLedgerFilters && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
                  <Filter className="h-3 w-3" />
                  {zh ? "已筛选：" : "Filters:"}
                </span>
                {ledgerFilter.provider && (
                  <button
                    type="button"
                    onClick={() => {
                      setLedgerFilter((p) => ({ ...p, provider: "" }));
                      setPage(0);
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-2 py-0.5 text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/15"
                  >
                    <span>Provider: {ledgerFilter.provider}</span>
                    <X className="h-3 w-3" />
                  </button>
                )}
                {ledgerFilter.model && (
                  <button
                    type="button"
                    onClick={() => {
                      setLedgerFilter((p) => ({ ...p, model: "" }));
                      setPage(0);
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-2 py-0.5 text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/15"
                  >
                    <span>
                      {zh ? "模型" : "Model"}: {ledgerFilter.model}
                    </span>
                    <X className="h-3 w-3" />
                  </button>
                )}
                {ledgerFilter.repoId && (
                  <button
                    type="button"
                    onClick={() => {
                      setLedgerFilter((p) => ({
                        ...p,
                        repoId: "",
                        repoLabel: "",
                      }));
                      setPage(0);
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-2 py-0.5 text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/15"
                  >
                    <span>
                      {zh ? "项目" : "Project"}:{" "}
                      {ledgerFilter.repoLabel || ledgerFilter.repoId}
                    </span>
                    <X className="h-3 w-3" />
                  </button>
                )}
                {ledgerFilter.source && (
                  <button
                    type="button"
                    onClick={() => {
                      setLedgerFilter((p) => ({ ...p, source: "" }));
                      setPage(0);
                    }}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-2 py-0.5 text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/15"
                  >
                    <span>
                      {zh ? "用途" : "Source"}:{" "}
                      {formatUsageSourceLabel(ledgerFilter.source, zh)}
                    </span>
                    <X className="h-3 w-3" />
                  </button>
                )}
                <Action
                  type="button"
                  onClick={clearAllLedgerFilters}
                  className="ml-1 text-[11px] text-[var(--text-secondary)] underline hover:text-[var(--text-primary)]"
                >
                  {zh ? "清除全部" : "Clear all"}
                </Action>
              </div>
            )}

            {/* Accessible Scrollable Table Container with Sticky Header */}
            <div
              tabIndex={0}
              role="region"
              aria-label={zh ? "请求明细表格" : "Turn usage ledger table"}
              className="mt-3 max-h-[460px] overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
            >
              <table className="w-full min-w-[780px] border-separate border-spacing-0 text-left text-[11.5px]">
                <thead className="sticky top-0 z-10 bg-[var(--bg-elevated)] text-[10.5px] font-semibold text-[var(--text-secondary)]">
                  <tr>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-3 py-2 whitespace-nowrap"
                    >
                      {zh ? "时间" : "Time"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-2.5 py-2 whitespace-nowrap"
                    >
                      {zh ? "用途" : "Source"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-2.5 py-2 whitespace-nowrap"
                    >
                      {zh ? "Provider / 模型" : "Provider / Model"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-2.5 py-2 whitespace-nowrap"
                    >
                      {zh ? "项目 / 会话" : "Project / Thread"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-2.5 py-2 text-right whitespace-nowrap"
                    >
                      {zh ? "输入 / 缓存 / 输出 / 推理" : "In / Cached / Out / Reason"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-2.5 py-2 text-right whitespace-nowrap"
                    >
                      {zh ? "费用 USD" : "Cost USD"}
                    </th>
                    <th
                      scope="col"
                      className="border-b border-[var(--border-subtle)] px-3 py-2 text-right whitespace-nowrap"
                    >
                      {zh ? "耗时" : "Duration"}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {displayedEntries.length === 0 ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-8 text-center text-[12px] text-[var(--text-muted)]"
                      >
                        {ledgerLoading
                          ? zh
                            ? "正在加载明细…"
                            : "Loading usage entries…"
                          : zh
                            ? "当前筛选条件下暂无请求明细"
                            : "No usage entries match the current filters"}
                      </td>
                    </tr>
                  ) : (
                    displayedEntries.map((entry) => {
                      const effCost = effectiveEntryCostUsd(entry);
                      const uncachedIn = Math.max(
                        0,
                        entry.inputTokens - entry.cachedInputTokens,
                      );
                      const reasonTok = entry.reasoningTokens ?? 0;
                      const regOut = Math.max(
                        0,
                        entry.outputTokens - reasonTok,
                      );
                      return (
                        <tr
                          key={entry.id}
                          className="transition-colors hover:bg-[var(--bg-hover)]"
                        >
                          <td
                            className="font-mono-num px-3 py-2 whitespace-nowrap text-[var(--text-secondary)]"
                            title={entry.createdAt}
                          >
                            {formatUsageTimestamp(entry.createdAt)}
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <Tag color={sourceTagColor(entry.source)}>
                              {formatUsageSourceLabel(entry.source, zh)}
                            </Tag>
                          </td>
                          <td className="max-w-[200px] px-2.5 py-2">
                            <div className="truncate font-medium text-[var(--text-primary)]">
                              {entry.provider || "—"}
                            </div>
                            <div
                              className="font-mono-num truncate text-[10.5px] text-[var(--text-muted)]"
                              title={entry.model}
                            >
                              {entry.model || "—"}
                            </div>
                          </td>
                          <td className="max-w-[240px] px-2.5 py-2">
                            {entry.threadId ? (
                              <button
                                type="button"
                                onClick={() => jumpToThread(entry.threadId)}
                                className="group block max-w-full text-left"
                              >
                                <div className="flex items-center gap-1 truncate font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-sky)]">
                                  <span className="truncate">
                                    {entry.threadTitle || entry.threadId}
                                  </span>
                                  <ArrowUpRight className="h-3 w-3 shrink-0 opacity-60 group-hover:opacity-100" />
                                </div>
                                <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                                  {entry.repoName || entry.repoId || "—"}
                                  {entry.turn > 0 ? ` · #${entry.turn}` : ""}
                                </div>
                              </button>
                            ) : (
                              <span className="text-[var(--text-muted)]">
                                {entry.repoName || entry.repoId || "—"}
                              </span>
                            )}
                          </td>
                          <td className="font-mono-num px-2.5 py-2 text-right whitespace-nowrap">
                            <span
                              className="text-[var(--accent-sky)]"
                              title={zh ? "未缓存输入" : "Uncached Input"}
                            >
                              {formatCompactTokens(uncachedIn)}
                            </span>
                            <span className="mx-1 text-[var(--text-muted)]">
                              /
                            </span>
                            <span
                              className="text-[var(--accent-emerald)]"
                              title={zh ? "缓存命中输入" : "Cached Input"}
                            >
                              {formatCompactTokens(entry.cachedInputTokens)}
                            </span>
                            <span className="mx-1 text-[var(--text-muted)]">
                              /
                            </span>
                            <span
                              className="text-[var(--accent-violet)]"
                              title={zh ? "常规输出" : "Output"}
                            >
                              {formatCompactTokens(regOut)}
                            </span>
                            <span className="mx-1 text-[var(--text-muted)]">
                              /
                            </span>
                            <span
                              className="text-[var(--accent-amber)]"
                              title={zh ? "推理 Token" : "Reasoning"}
                            >
                              {formatCompactTokens(reasonTok)}
                            </span>
                          </td>
                          <td className="font-mono-num px-2.5 py-2 text-right font-semibold whitespace-nowrap text-[var(--text-primary)]">
                            {formatUsd(effCost)}
                          </td>
                          <td className="font-mono-num px-3 py-2 text-right whitespace-nowrap text-[var(--text-muted)]">
                            {formatDurationMs(entry.durationMs)}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-secondary)]">
              <span className="font-mono-num">
                {zh
                  ? `显示 ${pageStart}-${pageEnd} 条，共 ${displayedTotal.toLocaleString()} 条`
                  : `Showing ${pageStart}-${pageEnd} of ${displayedTotal.toLocaleString()}`}
              </span>
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  disabled={safePage <= 0 || ledgerLoading}
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>{zh ? "上一页" : "Previous"}</span>
                </Action>
                <span className="font-mono-num px-1.5 text-[11px] text-[var(--text-muted)]">
                  {safePage + 1} / {totalPages}
                </span>
                <Action
                  type="button"
                  disabled={safePage + 1 >= totalPages || ledgerLoading}
                  onClick={() =>
                    setPage((p) => Math.min(totalPages - 1, p + 1))
                  }
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <span>{zh ? "下一页" : "Next"}</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </Action>
              </div>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}

export default UsageWorkspace;
