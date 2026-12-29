import { useEffect, useMemo, useState } from "react";
import {
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  Trophy,
} from "lucide-react";
import { Delivery, SnapshotFiles, useSnapshot } from "./Delivery";
import { Action, Choice, TextField } from "@/components/ui/Controls";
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
  const key=useWorkbenchStore(s=>JSON.stringify([s.activeNodeId,s.activeWorktreeId]));
  return <RacingWorkspace key={key}/>;
}

function RacingWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const transport = useWorkbenchStore((s) => s.transport);
  const agents = useWorkbenchStore((s) => s.agents);
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const activeWorktree = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const viewOnly = useWorkbenchStore((s) => s.access === "view");

  const sessions = useV2Store((s) => s.racingSessions).filter(s=>s.repoId===activeWorktree?.repoId);
  const origin=useSnapshot(viewOnly?undefined:activeWorktree);
  const activeId = useV2Store((s) => s.activeRacingId);
  const setActiveId = useV2Store((s) => s.setActiveRacingId);
  const refreshSessions = useV2Store((s) => s.refreshRacingSessions);
  const startRacing = useV2Store((s) => s.startRacing);
  const starting = useV2Store((s) => !!s.loading.racing);

  const providerOptions = useMemo(() => {
    const list: Array<{ id: string; label: string; available: boolean }> = [];
    for (const a of agents) {
      if (a.id==="shell") continue;
      const fallbackLabel =
        a.label || (a as { name?: string }).name || a.id;
      list.push({
        id: a.id,
        label: a.id === "api" ? (zh ? "API 端点" : "API Profiles") : fallbackLabel,
        available: a.id==="api"?apiProfiles.length>0:(a.available ?? true),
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

  // Seed default slots to available providers once agent catalog loads.
  useEffect(() => {
    if (agents.length === 0 && apiProfiles.length===0) return;
    const avail = providerOptions.filter((p) => p.available);
    if (!avail.length) return;
    const pool = avail;
    setSlots((prev) =>
      prev.map((slot, idx) => {
        if (pool.some(p=>p.id===slot.provider) && (slot.provider!=="api"||apiProfiles.some(p=>p.id===slot.profileId))) return slot;
        const pick = pool[idx % pool.length];
        return {
          ...slot,
          provider: pick.id,
          model: pick.id==="api"?(apiProfiles[0]?.model??""):"",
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
    if(!origin.snapshot || !origin.ready) return;
    const started=await startRacing({
      repoId: activeWorktree.repoId,
      sourceWorktreeId: activeWorktree.id,
      snapshotStamp: origin.snapshot.stamp,
      includePaths: origin.paths,
      prompt: prompt.trim(),
      candidates,
    });
    if(started && started.status!=="partial") setPrompt(previous=>previous===prompt?"":previous);
  };
  const valid=slots.every(s=>providerOptions.find(p=>p.id===s.provider)?.available&&(s.provider!=="api"||apiProfiles.some(p=>p.id===s.profileId)));
  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Trophy className="h-4 w-4 text-[var(--accent-amber)]" />
          <span>
            {zh
              ? "并行方案与审查"
              : "Parallel review"}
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
            <SnapshotFiles draft={origin} zh={zh}/>
            <Action
              type="button"
              disabled={slots.length >= 6}
              onClick={addSlot}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              <Plus className="h-3 w-3" />
              <span>{zh ? "添加方案" : "Add slot"}</span>
            </Action>
          </div>

          <TextField
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              zh
                ? "描述任务，各助手将在独立副本中执行…"
                : "Enter one task prompt to race simultaneously across isolated worktrees…"
            }
            className="w-full text-[12px]"
          />

          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              {zh
                ? "为每个方案选择助手和模型"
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
                      <option key={p.id} value={p.id} disabled={!p.available}>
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
                    className="font-mono-num min-w-0 flex-[1.3] text-[11.5px]"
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
                    title={zh ? "移除方案" : "Remove slot"}
                    aria-label={zh ? "移除方案" : "Remove slot"}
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
                ? `${slots.length} 个独立副本`
                : `${slots.length} contestants configured (min 2)`}
            </span>
            <Action
              type="button"
              disabled={starting || !valid || !origin.ready || !prompt.trim() || slots.length < 2}
              onClick={() => void handleLaunch()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
            >
              {starting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>{zh ? "并行执行" : "Launch Race"}</span>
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

      {activeSession ? (
        <Delivery key={activeSession.id} session={activeSession}/>
      ) : (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
          {zh
            ? "选择助手并输入任务后，可在此比较修改。"
            : "No racing sessions yet. Configure 2+ contestants above to race in parallel worktrees."}
        </div>
      )}
    </div>
  );
}
