import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Crown,
  Loader2,
  Play,
  RefreshCw,
  Scale,
  Trophy,
  XCircle,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import { Action, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function RacingMatrixView() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents);
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const activeWorktree = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");

  const sessions = useV2Store((s) => s.racingSessions);
  const activeId = useV2Store((s) => s.activeRacingId);
  const setActiveId = useV2Store((s) => s.setActiveRacingId);
  const refreshSessions = useV2Store((s) => s.refreshRacingSessions);
  const startRacing = useV2Store((s) => s.startRacing);
  const judgeRacing = useV2Store((s) => s.judgeRacing);
  const adoptRacing = useV2Store((s) => s.adoptRacing);
  const starting = useV2Store((s) => !!s.loading.racing);
  const judging = useV2Store((s) => !!s.loading.judge);

  const [prompt, setPrompt] = useState("");
  const [baseBranch, setBaseBranch] = useState(activeWorktree?.branch || "main");
  const [selectedProviders, setSelectedProviders] = useState<string[]>([
    "claude_code",
    "codex",
  ]);
  const [cleanupLosers, setCleanupLosers] = useState(true);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  useEffect(() => {
    if (activeWorktree?.branch) setBaseBranch(activeWorktree.branch);
  }, [activeWorktree?.branch]);

  const activeSession =
    sessions.find((s) => s.id === activeId) ?? sessions[0] ?? null;

  const candidatePool: Array<{ key: string; label: string; provider: string; model?: string; profileId?: string }> = [
    ...agents
      .filter((a) => a.id !== "api")
      .map((a) => ({ key: a.id, label: a.label, provider: a.id })),
    ...apiProfiles.map((p) => ({
      key: `api:${p.id}`,
      label: `API · ${p.name} (${p.model})`,
      provider: "api",
      model: p.model,
      profileId: p.id,
    })),
  ];

  const toggleCandidate = (key: string) => {
    setSelectedProviders((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );
  };

  const handleLaunch = async () => {
    if (!activeWorktree?.repoId || !prompt.trim() || selectedProviders.length < 2) {
      return;
    }
    const candidates = selectedProviders
      .map((key) => candidatePool.find((c) => c.key === key))
      .filter((c): c is NonNullable<typeof c> => !!c)
      .map((c) => ({
        provider: c.provider,
        model: c.model,
        profileId: c.profileId,
      }));
    if (candidates.length < 2) return;
    await startRacing({
      repoId: activeWorktree.repoId,
      baseBranch: baseBranch.trim() || "main",
      prompt: prompt.trim(),
      candidates,
    });
    setPrompt("");
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Trophy className="h-4 w-4 text-[var(--accent-amber)]" />
          <span>{zh ? "多 Agent 并行竞速与自动评审" : "Parallel Agent Racing & Auto Judge"}</span>
        </div>
        <Action
          type="button"
          onClick={() => void refreshSessions()}
          title={zh ? "刷新竞速状态" : "Refresh races"}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Action>
      </div>

      {/* Launcher Card */}
      {!viewOnly && activeWorktree && (
        <section className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-[var(--text-muted)]">
              {zh ? "基线分支" : "Base branch"}
            </span>
            <Field
              value={baseBranch}
              onChange={(e) => setBaseBranch(e.target.value)}
              className="font-mono-num w-36 text-[11.5px]"
            />
          </div>
          <TextField
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              zh
                ? "输入同一任务提示词，将在隔离 Worktree 中并发派发给下方选中的多个 Agent…"
                : "Enter one task prompt to race simultaneously across isolated worktrees…"
            }
            className="w-full text-[12px]"
          />
          <div className="flex flex-wrap gap-2">
            {candidatePool.map((c) => {
              const checked = selectedProviders.includes(c.key);
              return (
                <label
                  key={c.key}
                  className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] ${
                    checked
                      ? "border-[var(--accent-sky)]/50 bg-[var(--accent-sky)]/10 text-[var(--text-primary)]"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                  }`}
                >
                  <Checkbox
                    wrapLabel={false}
                    checked={checked}
                    onChange={() => toggleCandidate(c.key)}
                  />
                  <span>{c.label}</span>
                </label>
              );
            })}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-[var(--text-muted)]">
              {zh
                ? `已选择 ${selectedProviders.length} 个参赛 Agent（至少 2 个）`
                : `${selectedProviders.length} candidates selected (min 2)`}
            </span>
            <Action
              type="button"
              disabled={starting || !prompt.trim() || selectedProviders.length < 2}
              onClick={() => void handleLaunch()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              <span>{zh ? "启动并行竞速" : "Launch Race"}</span>
            </Action>
          </div>
        </section>
      )}

      {/* Session Switcher */}
      {sessions.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto">
          {sessions.map((s) => (
            <Action
              key={s.id}
              type="button"
              onClick={() => setActiveId(s.id)}
              className={`shrink-0 rounded-lg border px-2 py-1 text-[11px] ${
                activeSession?.id === s.id
                  ? "border-[var(--border-strong)] bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] text-[var(--text-secondary)]"
              }`}
            >
              {s.prompt.slice(0, 28)}
            </Action>
          ))}
        </div>
      )}

      {/* Comparison Matrix */}
      {activeSession ? (
        <section className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="truncate font-medium text-[var(--text-primary)]">
                {activeSession.prompt}
              </div>
              <div className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                base: {activeSession.baseBranch} · status: {activeSession.status}
              </div>
            </div>
            {!viewOnly && (
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  disabled={judging}
                  onClick={() => void judgeRacing(activeSession.id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-violet)]/40 bg-[var(--accent-violet)]/10 px-2.5 py-1 text-[11px] font-medium text-[var(--accent-violet)] hover:bg-[var(--accent-violet)]/18"
                >
                  <Scale className="h-3.5 w-3.5" />
                  <span>{judging ? (zh ? "评审中…" : "Judging…") : (zh ? "自动评审" : "Auto Judge")}</span>
                </Action>
              </div>
            )}
          </div>

          {activeSession.judgeSummary && (
            <div className="rounded-lg border border-[var(--accent-violet)]/30 bg-[var(--accent-violet)]/8 px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]">
              {activeSession.judgeSummary}
            </div>
          )}

          <div className="space-y-1.5">
            {activeSession.candidates.map((cand) => {
              const isWinner = activeSession.winnerThreadId === cand.threadId;
              return (
                <div
                  key={cand.threadId}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${
                    isWinner
                      ? "border-[var(--accent-amber)]/50 bg-[var(--accent-amber)]/10"
                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      {isWinner && <Crown className="h-3.5 w-3.5 text-[var(--accent-amber)]" />}
                      <Action
                        type="button"
                        onClick={() => void selectThread(cand.threadId)}
                        className="font-semibold text-[var(--text-primary)] hover:underline"
                      >
                        {cand.provider} {cand.model ? `(${cand.model})` : ""}
                      </Action>
                      <Tag color={cand.status === "idle" ? "success" : "primary"}>
                        {cand.status}
                      </Tag>
                    </div>
                    <div className="font-mono-num flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                      <span>
                        <span className="text-[var(--accent-emerald)]">+{cand.additions}</span>{" "}
                        <span className="text-[var(--accent-rose)]">−{cand.deletions}</span>
                      </span>
                      {cand.verificationPassed !== undefined && (
                        <span className="inline-flex items-center gap-0.5">
                          {cand.verificationPassed ? (
                            <CheckCircle2 className="h-3 w-3 text-[var(--accent-emerald)]" />
                          ) : (
                            <XCircle className="h-3 w-3 text-[var(--accent-rose)]" />
                          )}
                          <span>{zh ? "门禁" : "Gates"}</span>
                        </span>
                      )}
                      {cand.judgeScore !== undefined && (
                        <span className="font-semibold text-[var(--accent-amber)]">
                          {zh ? "评分" : "Score"}: {cand.judgeScore.toFixed(1)}
                        </span>
                      )}
                      {cand.estimatedCostUsd !== undefined && cand.estimatedCostUsd > 0 && (
                        <span>${cand.estimatedCostUsd.toFixed(4)}</span>
                      )}
                    </div>
                    {cand.judgeNotes && (
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {cand.judgeNotes}
                      </div>
                    )}
                  </div>
                  {!viewOnly && activeSession.status !== "adopted" && (
                    <Action
                      type="button"
                      onClick={() =>
                        void adoptRacing(activeSession.id, cand.threadId, cleanupLosers)
                      }
                      className="shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
                    >
                      {zh ? "采纳此方案" : "Adopt Winner"}
                    </Action>
                  )}
                </div>
              );
            })}
          </div>

          {!viewOnly && activeSession.status !== "adopted" && (
            <label className="flex items-center gap-2 text-[11px] text-[var(--text-secondary)]">
              <Checkbox
                wrapLabel={false}
                checked={cleanupLosers}
                onChange={(e) => setCleanupLosers(e.target.checked)}
              />
              <span>{zh ? "采纳胜出者后自动清理其余竞速工作树" : "Clean up non-winning worktrees on adopt"}</span>
            </label>
          )}
        </section>
      ) : (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
          {zh
            ? "尚未发起并行竞速。输入任务并选择 2 个以上 Agent 即可同台竞技。"
            : "No racing sessions yet. Pick 2+ agents above to race in parallel worktrees."}
        </div>
      )}
    </div>
  );
}
