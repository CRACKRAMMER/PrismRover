import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Crown,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Scale,
  Trash2,
  Trophy,
  XCircle,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { formatApiModelLabel } from "@/components/ui/modelPickerFormat";

interface RaceSlot {
  slotId: string;
  provider: string;
  model: string;
  profileId: string;
}

interface ModelOption {
  id: string;
  profileId?: string;
  profileName?: string;
}

let slotCounter = 0;
const nextSlotId = () => `slot_${++slotCounter}`;

export function RacingMatrixView() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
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

  const providerOptions = useMemo(() => {
    const list: Array<{ id: string; label: string; available: boolean }> = [];
    for (const a of agents) {
      const fallbackLabel =
        a.label || (a as { name?: string }).name || a.id;
      list.push({
        id: a.id,
        label: a.id === "api" ? (zh ? "API 端点" : "API Profiles") : fallbackLabel,
        available: a.available ?? true,
      });
    }
    if (!list.some((p) => p.id === "api") && apiProfiles.length > 0) {
      list.push({
        id: "api",
        label: zh ? "API 端点" : "API Profiles",
        available: true,
      });
    }
    if (list.length === 0) {
      list.push(
        { id: "claude_code", label: "Claude Code", available: true },
        { id: "codex", label: "OpenAI Codex", available: true },
      );
    }
    return list;
  }, [agents, apiProfiles, zh]);

  const [prompt, setPrompt] = useState("");
  const [baseBranch, setBaseBranch] = useState(activeWorktree?.branch || "main");
  const [cleanupLosers, setCleanupLosers] = useState(true);
  const [modelsByProvider, setModelsByProvider] = useState<
    Record<string, ModelOption[]>
  >({});
  const [slots, setSlots] = useState<RaceSlot[]>(() => [
    { slotId: nextSlotId(), provider: "claude_code", model: "", profileId: "" },
    { slotId: nextSlotId(), provider: "codex", model: "", profileId: "" },
  ]);

  useEffect(() => {
    void refreshSessions();
  }, [refreshSessions]);

  useEffect(() => {
    if (activeWorktree?.branch) setBaseBranch(activeWorktree.branch);
  }, [activeWorktree?.branch]);

  // Seed default slots to available providers once agent catalog loads.
  useEffect(() => {
    if (agents.length === 0) return;
    const avail = providerOptions.filter((p) => p.available);
    const pool = avail.length > 0 ? avail : providerOptions;
    setSlots((prev) =>
      prev.map((slot, idx) => {
        if (providerOptions.some((p) => p.id === slot.provider)) return slot;
        const pick = pool[idx % pool.length];
        return {
          ...slot,
          provider: pick.id,
          model: "",
          profileId:
            pick.id === "api" ? (apiProfiles[0]?.id ?? "") : "",
        };
      }),
    );
  }, [agents.length, providerOptions, apiProfiles]);

  // Fetch live models (`agent.listModels`) for every provider currently used in slots.
  const activeProvidersKey = Array.from(
    new Set(slots.map((s) => s.provider)),
  )
    .sort()
    .join(",");

  useEffect(() => {
    let cancelled = false;
    const needed = activeProvidersKey
      .split(",")
      .filter((p) => p && !modelsByProvider[p]);
    if (needed.length === 0) return;
    for (const prov of needed) {
      void transport
        .call("agent.listModels", { provider: prov })
        .then((res) => {
          if (cancelled) return;
          setModelsByProvider((prev) => ({
            ...prev,
            [prov]: res.models ?? [],
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setModelsByProvider((prev) => ({ ...prev, [prov]: [] }));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [activeProvidersKey, modelsByProvider, transport]);

  const activeSession =
    sessions.find((s) => s.id === activeId) ?? sessions[0] ?? null;

  const modelChoicesFor = (provider: string): ModelOption[] => {
    const fetched = modelsByProvider[provider] ?? [];
    if (provider === "api") {
      const merged: ModelOption[] = [];
      for (const p of apiProfiles) {
        if (p.model.trim()) {
          merged.push({
            id: p.model,
            profileId: p.id,
            profileName: p.name,
          });
        }
      }
      for (const m of fetched) {
        if (
          !merged.some(
            (x) => x.id === m.id && (x.profileId ?? "") === (m.profileId ?? ""),
          )
        ) {
          merged.push(m);
        }
      }
      return merged;
    }
    return fetched;
  };

  const updateSlot = (slotId: string, patch: Partial<RaceSlot>) => {
    setSlots((prev) =>
      prev.map((s) => (s.slotId === slotId ? { ...s, ...patch } : s)),
    );
  };

  const addSlot = () => {
    if (slots.length >= 6) return;
    const nextProv =
      providerOptions[slots.length % providerOptions.length]?.id ?? "codex";
    const firstProfile = nextProv === "api" ? apiProfiles[0] : undefined;
    setSlots((prev) => [
      ...prev,
      {
        slotId: nextSlotId(),
        provider: nextProv,
        model: firstProfile?.model ?? "",
        profileId: firstProfile?.id ?? "",
      },
    ]);
  };

  const removeSlot = (slotId: string) => {
    if (slots.length <= 2) return;
    setSlots((prev) => prev.filter((s) => s.slotId !== slotId));
  };

  const handleLaunch = async () => {
    if (!activeWorktree?.repoId || !prompt.trim() || slots.length < 2) {
      return;
    }
    const candidates = slots.map((s) => ({
      provider: s.provider,
      model: s.model || undefined,
      profileId: s.profileId || undefined,
    }));
    await startRacing({
      repoId: activeWorktree.repoId,
      baseBranch: baseBranch.trim() || "main",
      prompt: prompt.trim(),
      candidates,
    });
    setPrompt("");
  };

  const providerLabel = (id: string) =>
    providerOptions.find((p) => p.id === id)?.label ?? id;

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Trophy className="h-4 w-4 text-[var(--accent-amber)]" />
          <span>
            {zh
              ? "多 Agent 并行竞速与自动评审"
              : "Parallel Agent Racing & Auto Judge"}
          </span>
        </div>
        <Action
          type="button"
          onClick={() => {
            setModelsByProvider({});
            void refreshSessions();
          }}
          title={zh ? "刷新模型与竞速状态" : "Refresh models and races"}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Action>
      </div>

      {/* Multi-Slot Contestant Launcher Card */}
      {!viewOnly && activeWorktree && (
        <section className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-[var(--text-muted)]">
                {zh ? "基线分支" : "Base branch"}
              </span>
              <Field
                value={baseBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                className="font-mono-num w-36 text-[11.5px]"
              />
            </div>
            <Action
              type="button"
              disabled={slots.length >= 6}
              onClick={addSlot}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Plus className="h-3 w-3" />
              <span>{zh ? "添加参赛位" : "Add slot"}</span>
            </Action>
          </div>

          <TextField
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              zh
                ? "输入同一任务提示词，将在隔离 Worktree 中并发派发给下方各参赛 Agent / 模型…"
                : "Enter one task prompt to race simultaneously across isolated worktrees…"
            }
            className="w-full text-[12px]"
          />

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              {zh
                ? "参赛席位（支持不同引擎，或同一引擎不同模型同台竞速）"
                : "Contestants (mix engines or compare models from the same engine)"}
            </div>
            {slots.map((slot, index) => {
              const modelOpts = modelChoicesFor(slot.provider);
              const selectedVal = slot.profileId
                ? `profile:${slot.profileId}:${slot.model}`
                : slot.model;
              return (
                <div
                  key={slot.slotId}
                  className="flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1.5"
                >
                  <span className="font-mono-num px-1 text-[10.5px] font-semibold text-[var(--text-muted)]">
                    #{index + 1}
                  </span>
                  <Choice
                    aria-label={zh ? `参赛引擎 #${index + 1}` : `Engine #${index + 1}`}
                    value={slot.provider}
                    onChange={(e) => {
                      const nextProv = e.target.value;
                      const firstProf =
                        nextProv === "api" ? apiProfiles[0] : undefined;
                      updateSlot(slot.slotId, {
                        provider: nextProv,
                        model: firstProf?.model ?? "",
                        profileId: firstProf?.id ?? "",
                      });
                    }}
                    className="min-w-[125px] flex-1 text-[11.5px]"
                  >
                    {providerOptions.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                        {!p.available ? (zh ? " (未安装)" : " (unavailable)") : ""}
                      </option>
                    ))}
                  </Choice>
                  <Choice
                    aria-label={zh ? `参赛模型 #${index + 1}` : `Model #${index + 1}`}
                    value={selectedVal}
                    onChange={(e) => {
                      const raw = e.target.value;
                      if (raw.startsWith("profile:")) {
                        const rest = raw.slice("profile:".length);
                        const sep = rest.indexOf(":");
                        const pid = sep >= 0 ? rest.slice(0, sep) : rest;
                        const mod = sep >= 0 ? rest.slice(sep + 1) : "";
                        updateSlot(slot.slotId, {
                          profileId: pid,
                          model: mod,
                        });
                      } else {
                        updateSlot(slot.slotId, {
                          profileId: "",
                          model: raw,
                        });
                      }
                    }}
                    className="font-mono-num min-w-[140px] flex-[1.3] text-[11.5px]"
                  >
                    {slot.provider !== "api" && (
                      <option value="">
                        {zh ? "默认模型" : "Default model"}
                      </option>
                    )}
                    {slot.provider === "api" && modelOpts.length === 0 && (
                      <option value="">
                        {zh ? "请先在设置中配置 API Profile" : "Configure API Profile in Settings"}
                      </option>
                    )}
                    {modelOpts.map((m) => {
                      const val = m.profileId
                        ? `profile:${m.profileId}:${m.id}`
                        : m.id;
                      const text =
                        slot.provider === "api"
                          ? formatApiModelLabel(m.profileName, m.id)
                          : m.profileName
                            ? `${m.profileName} · ${m.id}`
                            : m.id;
                      return (
                        <option key={val} value={val}>
                          {text}
                        </option>
                      );
                    })}
                  </Choice>
                  <Action
                    type="button"
                    disabled={slots.length <= 2}
                    onClick={() => removeSlot(slot.slotId)}
                    title={zh ? "移除参赛位" : "Remove slot"}
                    aria-label={zh ? "移除参赛位" : "Remove slot"}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)] disabled:opacity-30"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Action>
                </div>
              );
            })}
          </div>

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <span className="text-[11px] text-[var(--text-muted)]">
              {zh
                ? `已配置 ${slots.length} 个参赛位（至少 2 个）`
                : `${slots.length} contestants configured (min 2)`}
            </span>
            <Action
              type="button"
              disabled={starting || !prompt.trim() || slots.length < 2}
              onClick={() => void handleLaunch()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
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
                  <span>
                    {judging
                      ? zh
                        ? "评审中…"
                        : "Judging…"
                      : zh
                        ? "自动评审"
                        : "Auto Judge"}
                  </span>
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
                      {isWinner && (
                        <Crown className="h-3.5 w-3.5 text-[var(--accent-amber)]" />
                      )}
                      <Action
                        type="button"
                        onClick={() => void selectThread(cand.threadId)}
                        className="font-semibold text-[var(--text-primary)] hover:underline"
                      >
                        {providerLabel(cand.provider)}{" "}
                        {cand.model ? `(${cand.model})` : ""}
                      </Action>
                      <Tag
                        color={cand.status === "idle" ? "success" : "primary"}
                      >
                        {cand.status}
                      </Tag>
                    </div>
                    <div className="font-mono-num flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                      <span>
                        <span className="text-[var(--accent-emerald)]">
                          +{cand.additions}
                        </span>{" "}
                        <span className="text-[var(--accent-rose)]">
                          −{cand.deletions}
                        </span>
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
                      {cand.estimatedCostUsd !== undefined &&
                        cand.estimatedCostUsd > 0 && (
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
                        void adoptRacing(
                          activeSession.id,
                          cand.threadId,
                          cleanupLosers,
                        )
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
              <span>
                {zh
                  ? "采纳胜出者后自动清理其余竞速工作树"
                  : "Clean up non-winning worktrees on adopt"}
              </span>
            </label>
          )}
        </section>
      ) : (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
          {zh
            ? "尚未发起并行竞速。配置 2 个以上参赛席位并输入任务即可同台竞技。"
            : "No racing sessions yet. Configure 2+ contestants above to race in parallel worktrees."}
        </div>
      )}
    </div>
  );
}
