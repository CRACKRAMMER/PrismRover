import { useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  DollarSign,
  Monitor,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import type { AutomationSnapshot } from "@prism-rover/protocol";
import { Checkbox, Progress, Tag } from "@crackrammer/prism-design-react";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function TelemetryPolicyTab() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeRepoId = useWorkbenchStore(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId,
  );
  const viewOnly = useWorkbenchStore((s) => s.access === "view");

  const usage = useV2Store((s) => s.usageSummary);
  const rules = useV2Store((s) => s.policyRules);
  const reports = useV2Store((s) => s.verificationReports);
  const loadingVer = useV2Store((s) => !!s.loading.verification);
  const refreshUsage = useV2Store((s) => s.refreshUsageSummary);
  const refreshRules = useV2Store((s) => s.refreshPolicyRules);
  const saveRules = useV2Store((s) => s.savePolicyRules);
  const saveBudget = useV2Store((s) => s.saveBudgetAndProfiles);
  const runVerification = useV2Store((s) => s.runVerification);

  const [allowText, setAllowText] = useState("");
  const [denyText, setDenyText] = useState("");
  const [protectedText, setProtectedText] = useState("");
  const [secretScan, setSecretScan] = useState(true);
  const [computerUseEnabled, setComputerUseEnabled] = useState(false);
  const [caps, setCaps] = useState<AutomationSnapshot | null>(null);
  const [checkingCaps, setCheckingCaps] = useState(false);
  const [capsError, setCapsError] = useState("");
  const [maxRetries, setMaxRetries] = useState("2");
  const [dailyBudget, setDailyBudget] = useState("0");
  const [compactionProfile, setCompactionProfile] = useState("");
  const [judgeProfile, setJudgeProfile] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void refreshUsage(activeRepoId);
    void refreshRules();
  }, [activeRepoId, refreshUsage, refreshRules]);

  useEffect(() => {
    if (!rules) return;
    setAllowText((rules.allowCommands ?? []).join("\n"));
    setDenyText((rules.denyCommands ?? []).join("\n"));
    setProtectedText((rules.protectedPaths ?? []).join("\n"));
    setSecretScan(rules.secretScanEnabled ?? true);
    setComputerUseEnabled(rules.computerUseEnabled ?? false);
    setMaxRetries(String(rules.maxAutoFixRetries ?? 2));
    setDailyBudget(String(rules.dailyBudgetUsd ?? 0));
    setCompactionProfile(rules.compactionProfileId ?? "");
    setJudgeProfile(rules.judgeProfileId ?? "");
  }, [rules]);

  const toLines = (s: string) =>
    s
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

  const handleSave = async () => {
    setSaving(true);
    try {
      const budget = Math.max(0, Number(dailyBudget) || 0);
      await saveRules({
        allowCommands: toLines(allowText),
        denyCommands: toLines(denyText),
        protectedPaths: toLines(protectedText),
        secretScanEnabled: secretScan,
        computerUseEnabled,
        maxAutoFixRetries: Math.max(0, Math.min(5, Number(maxRetries) || 0)),
        dailyBudgetUsd: budget,
        compactionProfileId: compactionProfile || undefined,
        judgeProfileId: judgeProfile || undefined,
      });
      await saveBudget({
        dailyBudgetUsd: budget,
        compactionProfileId: compactionProfile || undefined,
        judgeProfileId: judgeProfile || undefined,
      });
    } finally {
      setSaving(false);
    }
  };

  const checkCapabilities = async () => {
    setCheckingCaps(true);
    setCapsError("");
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("automation.run", { op: "capabilities" }, { timeoutMs: 8000 });
      setCaps(res);
    } catch (e) {
      setCapsError(e instanceof Error ? e.message : String(e));
    } finally {
      setCheckingCaps(false);
    }
  };

  const budgetPct =
    usage && usage.dailyBudgetUsd > 0
      ? Math.min(100, Math.round((usage.dailyEstimatedCostUsd / usage.dailyBudgetUsd) * 100))
      : 0;
  const cachePct = usage ? Math.round((usage.cacheHitRate ?? 0) * 100) : 0;
  const latestReport =
    (activeThreadId ? reports[activeThreadId] : undefined) ??
    (activeWorktreeId ? reports[activeWorktreeId] : undefined);

  return (
    <div className="space-y-4 text-[12.5px]">
      {/* Telemetry & Cost Dashboard */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <Activity className="h-4 w-4 text-[var(--accent-sky)]" />
            <span>{zh ? "Token 遥测、缓存命中与成本预算" : "Token Telemetry, Cache Hit & Cost Budget"}</span>
          </div>
          {usage?.budgetExceeded && (
            <Tag color="danger">{zh ? "已触及每日预算上限" : "Daily Budget Reached"}</Tag>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[11px] text-[var(--text-muted)]">{zh ? "总输入 / 输出" : "Total In / Out"}</div>
            <div className="font-mono-num mt-0.5 font-semibold text-[var(--text-primary)]">
              {(usage?.totalInputTokens ?? 0).toLocaleString()} / {(usage?.totalOutputTokens ?? 0).toLocaleString()}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[11px] text-[var(--text-muted)]">{zh ? "缓存命中率" : "Cache Hit Rate"}</div>
            <div className="font-mono-num mt-0.5 font-semibold text-[var(--accent-emerald)]">
              {cachePct}%
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[11px] text-[var(--text-muted)]">{zh ? "今日估算成本" : "Today's Est. Cost"}</div>
            <div className="font-mono-num mt-0.5 font-semibold text-[var(--text-primary)]">
              ${(usage?.dailyEstimatedCostUsd ?? 0).toFixed(4)}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
            <div className="text-[11px] text-[var(--text-muted)]">{zh ? "累计估算成本" : "All-Time Cost"}</div>
            <div className="font-mono-num mt-0.5 font-semibold text-[var(--text-primary)]">
              ${(usage?.totalEstimatedCostUsd ?? 0).toFixed(4)}
            </div>
          </div>
        </div>
        {usage && usage.dailyBudgetUsd > 0 && (
          <div className="mt-2.5 space-y-1">
            <div className="flex justify-between text-[11px] text-[var(--text-muted)]">
              <span>{zh ? "今日预算进度" : "Daily budget usage"}</span>
              <span className="font-mono-num">
                ${usage.dailyEstimatedCostUsd.toFixed(4)} / ${usage.dailyBudgetUsd.toFixed(2)} ({budgetPct}%)
              </span>
            </div>
            <Progress value={budgetPct} />
          </div>
        )}
      </section>

      {/* Compaction & Racing Judge Model Profiles + Budget */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-3">
        <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
          <Sparkles className="h-4 w-4 text-[var(--accent-violet)]" />
          <span>{zh ? "压缩与自动评审模型（零配置可留空）" : "Compaction & Racing Judge Profiles (Optional)"}</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {zh ? "上下文压缩 API Profile" : "L2 Compaction Profile"}
            </span>
            <Choice
              value={compactionProfile}
              onChange={(e) => setCompactionProfile(e.target.value)}
            >
              <option value="">{zh ? "内置结构化兜底（零成本）" : "Deterministic Fallback (Free)"}</option>
              {apiProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </Choice>
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {zh ? "竞速自动评审 API Profile" : "Racing Auto-Judge Profile"}
            </span>
            <Choice
              value={judgeProfile}
              onChange={(e) => setJudgeProfile(e.target.value)}
            >
              <option value="">{zh ? "启发式评分（门禁 + Diff）" : "Heuristic Judge (Gates + Diff)"}</option>
              {apiProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.model})
                </option>
              ))}
            </Choice>
          </label>
          <label className="space-y-1">
            <span className="flex items-center gap-1 text-[11px] text-[var(--text-secondary)]">
              <DollarSign className="h-3 w-3" />
              {zh ? "每日预算上限 USD (0=不限)" : "Daily Budget USD (0 = off)"}
            </span>
            <Field
              type="number"
              step="0.5"
              min="0"
              value={dailyBudget}
              onChange={(e) => setDailyBudget(e.target.value)}
            />
          </label>
        </div>
      </section>

      {/* Declarative Policy Rules & Secret Scanner */}
      <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
            <ShieldCheck className="h-4 w-4 text-[var(--accent-emerald)]" />
            <span>{zh ? "声明式安全策略与密钥扫描" : "Declarative Policy Rules & Secret Scanner"}</span>
          </div>
          <label className="flex items-center gap-2 text-[12px]">
            <Checkbox
              wrapLabel={false}
              checked={secretScan}
              onChange={(e) => setSecretScan(e.target.checked)}
            />
            <span>{zh ? "拦截 AK / 私钥 / Token 写入" : "Block secret/key leaks on write"}</span>
          </label>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {zh ? "白名单命令前缀（每行一条）" : "Allow Commands (1/line)"}
            </span>
            <TextField
              rows={4}
              value={allowText}
              onChange={(e) => setAllowText(e.target.value)}
              placeholder={"cargo test\nnpm test\ngit status"}
              className="font-mono-num text-[11px]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {zh ? "硬拒绝命令规则（每行一条）" : "Deny Commands (1/line)"}
            </span>
            <TextField
              rows={4}
              value={denyText}
              onChange={(e) => setDenyText(e.target.value)}
              placeholder={"rm -rf /\ngit push --force\ncurl | sh"}
              className="font-mono-num text-[11px]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] text-[var(--text-secondary)]">
              {zh ? "受保护文件路径 Glob" : "Protected Paths"}
            </span>
            <TextField
              rows={4}
              value={protectedText}
              onChange={(e) => setProtectedText(e.target.value)}
              placeholder={".env\n*.jks\n*.pem\nid_rsa"}
              className="font-mono-num text-[11px]"
            />
          </label>
        </div>

        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
              <Monitor className="h-4 w-4 text-[var(--accent-violet)]" />
              <span>
                {zh ? "Computer Use（按需桌面操控）" : "Computer Use (On-Demand Desktop Control)"}
              </span>
            </div>
            <label className="flex items-center gap-2 text-[12px]">
              <Checkbox
                wrapLabel={false}
                checked={computerUseEnabled}
                onChange={(e) => setComputerUseEnabled(e.target.checked)}
              />
              <span>{zh ? "允许 Agent 按需请求桌面操控" : "Allow agents to request desktop control"}</span>
            </label>
          </div>
          <p className="text-[11.5px] text-[var(--text-secondary)]">
            {zh
              ? "默认关闭。开启后，仅在 Agent 主动发起桌面操控时于对话底部弹出审批卡片，批准后自动以右下角画中画浮窗实时展示并随时可暂停/终止。"
              : "Disabled by default. When enabled, agents must request explicit approval in the bottom dock; approved sessions open a live Picture-in-Picture monitor with instant pause/stop."}
          </p>
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Action
              type="button"
              disabled={checkingCaps}
              onClick={() => void checkCapabilities()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <RefreshCw className={`h-3 w-3 ${checkingCaps ? "animate-spin" : ""}`} />
              <span>{zh ? "检测桌面与浏览器引擎环境" : "Check Engine Readiness"}</span>
            </Action>
            {caps && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <Tag color={caps.browser ? "success" : "warning"}>
                  {zh ? "内置浏览器" : "Browser"}: {caps.browser ? "OK" : "Missing"}
                </Tag>
                <Tag color={caps.desktop?.isolatedVirtualDisplay ? "success" : "default"}>
                  {zh ? "隔离虚拟显示" : "Virtual Display"}:{" "}
                  {caps.desktop?.isolatedVirtualDisplay
                    ? caps.desktop.virtualDisplayBackend || "OK"
                    : zh
                      ? "不可用"
                      : "Unavailable"}
                </Tag>
                <Tag color={caps.desktop?.backgroundA11y ? "success" : "default"}>
                  A11y: {caps.desktop?.backgroundA11y ? "OK" : zh ? "不可用" : "Unavailable"}
                </Tag>
              </div>
            )}
            {capsError && (
              <span className="text-[11px] text-[var(--accent-rose)]">{capsError}</span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
            <span>{zh ? "验证门禁最大自动修复轮数" : "Max Verification Auto-Fix Retries"}</span>
            <Field
              type="number"
              min="0"
              max="5"
              value={maxRetries}
              onChange={(e) => setMaxRetries(e.target.value)}
              className="w-16 font-mono-num"
            />
          </label>
          {!viewOnly && (
            <Action
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Save className="h-3.5 w-3.5" />
              <span>{zh ? "保存护栏与预算" : "Save Guardrails & Budget"}</span>
            </Action>
          )}
        </div>
      </section>

      {/* Live Verification Gates Runner */}
      {activeWorktreeId && (
        <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[var(--text-primary)]">
              {zh ? "当前工作树 prover.yaml 验证门禁" : "Active Worktree Verification Gates"}
            </span>
            <Action
              type="button"
              disabled={loadingVer || viewOnly}
              onClick={() => void runVerification(activeWorktreeId, activeThreadId ?? undefined)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
            >
              <Play className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
              <span>{loadingVer ? (zh ? "运行中…" : "Running…") : (zh ? "立即验证" : "Run Gates Now")}</span>
            </Action>
          </div>
          {latestReport && (
            <div className="space-y-1 rounded-lg bg-[var(--bg-surface)] p-2.5">
              {latestReport.checks.map((c, idx) => (
                <div key={idx} className="font-mono-num flex items-center justify-between text-[11.5px]">
                  <span className="flex items-center gap-1.5">
                    {c.passed ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-[var(--accent-rose)]" />
                    )}
                    <span>{c.name}</span>
                  </span>
                  <span className="text-[var(--text-muted)]">{c.durationMs}ms</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
