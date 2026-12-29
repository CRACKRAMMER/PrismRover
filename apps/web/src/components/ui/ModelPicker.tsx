import {
  useConfiguredModels,
  useModelSettings,
} from "@/store/configuredModels";
import { useKeyActions } from "@/shortcuts/actions";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useId, useState, useRef } from "react";
import { useAnchoredMenu } from "./useAnchoredMenu";
import "./modelPicker.css";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Layers3,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import type { AgentInfo } from "@prism-rover/protocol";
import { Action, Choice, Field } from "./Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  formatApiModelLabel,
  formatModelPickerChip,
  matchesModelSearch,
  resolveRetainedModelState,
} from "./modelPickerFormat";
import {
  getBuiltinModelPresets,
  type ModelPreset,
  useModelPresets,
} from "@/store/modelPresets";
import type { AgentProvider } from "@prism-rover/protocol";

export interface Selection {
  model?: string;
  profileId?: string;
  instanceId?: string;
  reasoningEffort?: string;
}

export interface FanOutTarget {
  provider: string;
  model?: string;
  profileId?: string;
  instanceId?: string;
  reasoningEffort?: string;
  label: string;
}
import { mergeCatalog, namedInstance, profileAvailable, type CatalogOption as Option } from "./modelCatalog.logic";
interface Props {
  provider: string;
  threadId?: string;
  value: Selection;
  onChange: (v: Selection) => void;
}

const levels: Record<string, string> = {
  off: "关闭",
  none: "无",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
  ultra: "超高 · 自动委派",
  persistent: "持续执行",
};
function effortLabel(zh: boolean, id?: string) {
  if (!id) return zh ? "默认" : "Default";
  return zh ? (levels[id] ?? id) : id[0].toUpperCase() + id.slice(1);
}

function useCatalog(provider: string, threadId?: string, instanceId?: string) {
  const transport = useWorkbenchStore((s) => s.transport);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const providersRevision = useWorkbenchStore((s) => s.providersRevision);
  const instances=useWorkbenchStore(s=>s.providerInstances);
  const profiles = useWorkbenchStore((s) => s.apiProfiles);
  const { models } = useConfiguredModels(host, provider);
  const [attempt, retry] = useState(0);
  const requested=useRef(0);
  const cacheTag = JSON.stringify([host, provider, threadId, instanceId]);
  const [data, setData] = useState<{
    tag: string;
    options: Option[];
    currentModel?: string;
    currentReasoningEffort?: string;
    source?: string;
    failed?: boolean;
  }>();
  useEffect(() => {
    let active = true;
    // Stale-while-revalidate: keep current catalog visible on `providersRevision`
    // ticks for the same provider/instance to avoid spinner flicker; only reset
    // when switching to a different provider or instance.
    setData((prev) => (prev?.tag === cacheTag ? prev : undefined));
    const refresh = requested.current !== attempt;
    requested.current = attempt;
    if (provider)
      void transport
        .call("agent.listModels", {
          provider,
          instanceId: instanceId || undefined,
          threadId,
          refresh,
        })
        .then((res) => {
          if (active)
            setData({
              tag: cacheTag,
              options: res.models ?? [],
              currentModel: res.currentModel,
              currentReasoningEffort: res.currentReasoningEffort,
              source: res.source,
            });
        })
        .catch(() => {
          if (active) setData({ tag: cacheTag, options: [], failed: true });
        });
    return () => {
      active = false;
    };
  }, [provider, instanceId, cacheTag, threadId, transport, attempt, providersRevision]);
  const options=mergeCatalog(provider,instanceId,data?.tag===cacheTag?data.options:[],models,profiles,instances);
  return {
    options,
    currentModel: data?.tag === cacheTag ? data.currentModel : undefined,
    currentReasoningEffort:
      data?.tag === cacheTag ? data.currentReasoningEffort : undefined,
    source: data?.tag === cacheTag ? data.source : undefined,
    loading: !!provider && data?.tag !== cacheTag,
    failed: data?.failed,
    refresh: () => retry((n) => n + 1),
  };
}

function efforts(
  agent: AgentInfo | undefined,
  value: Selection,
  options: Option[],
) {
  const exact = options.find(
    (o) => (o.profileId || "") === (value.profileId || "") && o.id === value.model,
  );
  const option =
    exact ??
    (value.profileId
      ? options.find((o) => o.profileId === value.profileId)
      : undefined);
  return option?.reasoningEfforts ?? agent?.reasoningEfforts ?? [];
}

function sameModel(a: Selection, b: Selection) {
  return (
    (a.model || "") === (b.model || "") &&
    (a.profileId || "") === (b.profileId || "") &&
    namedInstance(a.instanceId) === namedInstance(b.instanceId)
  );
}

function ModelList({
  applied,
  browsing,
  provider,
  value,
  onChange,
  catalog,
  commit,
  close,
  preview,
  cancel,
  resetPreview,
  filterProfileId,
}: Props & {
  applied?: Selection | null;
  browsing?: Selection;
  catalog: ReturnType<typeof useCatalog>;
  preview?: (v: Selection) => void;
  cancel?: () => void;
  resetPreview?: () => void;
  commit?: (v: Selection) => void;
  close?: () => void;
  filterProfileId?: string;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === provider),
  );
  const [query, setQuery] = useState("");
  const { options: allOptions, currentModel, loading, failed, refresh } = catalog;
  const options = filterProfileId
    ? allOptions.filter((o) => o.profileId === filterProfileId)
    : allOptions;
  const detectedDefault =
    currentModel ||
    options.find((o) => o.isDefault)?.id ||
    agent?.defaultModel ||
    "";
  const isApi = provider === "api" || agent?.protocol === "api";
  const needle = query.trim().toLowerCase();
  const current = applied === undefined ? value : applied;
  const matchesModel = (o: Option, selection?: Selection | null) =>
    !!selection &&
    sameModel(selection, {
      model: o.id,
      profileId: o.profileId,
      instanceId: o.instanceId ?? (isApi ? undefined : value.instanceId),
    });
  const selected = (o: Option) => matchesModel(o, current);
  const matches = options.filter((o) => matchesModelSearch(o, query, isApi));
  const groupedApi = isApi
    ? (() => {
        const order: string[] = [];
        const byKey = new Map<string, { label: string; items: Option[] }>();
        for (const m of matches) {
          const key = m.profileId || m.profileName || "_default";
          let bucket = byKey.get(key);
          if (!bucket) {
            bucket = {
              label: m.profileName || (zh ? "API 配置" : "API Profile"),
              items: [],
            };
            byKey.set(key, bucket);
            order.push(key);
          }
          bucket.items.push(m);
        }
        return order.map((key) => ({ key, ...byKey.get(key)! }));
      })()
    : [];
  const pick = (o: Option, hover = false) => {
    const next: Selection = {
      model: o.id || undefined,
      profileId: o.profileId,
      instanceId: o.instanceId ?? (isApi ? undefined : value.instanceId),
    };
    if (
      value.reasoningEffort &&
      efforts(agent, next, options).includes(value.reasoningEffort)
    )
      next.reasoningEffort = value.reasoningEffort;
    if (hover) return preview?.(next);
    (commit ?? onChange)(next);
    setQuery("");
  };
  const row = (o: Option) => (
    <Action
      type="button"
      key={JSON.stringify([o.profileId, o.id])}
      className="model-row"
      title={o.id || detectedDefault || undefined}
      aria-pressed={selected(o)}
      data-browsing={matchesModel(o, browsing) || undefined}
      data-submenu={!!commit && efforts(agent, o.id ? { model: o.id, profileId: o.profileId } : {}, options).length > 0 || undefined}
      onPointerMove={(e) => {
        if (preview && e.pointerType === "mouse" && innerWidth >= 820)
          pick(o, true);
      }}
      onPointerLeave={cancel}
      onClick={() => {
        cancel?.();
        pick(o);
      }}
    >
      <span className="model-name">
        {o.id || (zh ? "使用助手默认模型" : "Agent default")}
        {!o.id && detectedDefault && (
          <small>
            {zh ? `当前: ${detectedDefault}` : `Current: ${detectedDefault}`}
          </small>
        )}
        {o.id && o.profileName && (
          <small className={isApi ? "sr-only" : undefined}>{isApi ? `api/${o.profileName}` : o.profileName}</small>
        )}
        {o.id && !o.profileName && (o.isDefault || o.id === detectedDefault) && (
          <small>{zh ? "主机当前默认" : "Host default"}</small>
        )}
      </span>
      {selected(o) && <Check size={16} />}
      {commit &&
        efforts(agent, { model: o.id, profileId: o.profileId }, options)
          .length > 0 && <ChevronRight size={15} />}
    </Action>
  );
  return (
    <div className="catalog">
      <div className="catalog-filter">
        <Search size={16} />
        <Field
          type="search"
          value={query}
          maxLength={256}
          placeholder={zh ? "搜索模型" : "Search models"}
          aria-label={zh ? "搜索模型" : "Search models"}
          onFocus={cancel}
          onChange={(e) => {
            cancel?.();
            resetPreview?.();
            setQuery(e.target.value);
          }}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              if (needle && matches.length === 1) pick(matches[0]);
            }
          }}
        />
        <Action
          type="button"
          title={zh ? "刷新列表" : "Refresh list"}
          disabled={loading}
          onClick={() => {
            cancel?.();
            resetPreview?.();
            refresh();
          }}
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
        </Action>
      </div>
      <div className="catalog-items" key={needle}>
        {!needle && !isApi && row({ id: "" })}
        {isApi
          ? groupedApi.map((group) => (
              <div key={group.key} className="catalog-group space-y-0.5">
                <div className="sticky top-0 z-[1] truncate bg-[var(--bg-surface)] px-2 pt-1.5 pb-1 text-[11.5px] font-medium text-[var(--text-secondary)]" title={group.label}>
                  api/{group.label}
                </div>
                {group.items.map(row)}
              </div>
            ))
          : matches.map(row)}
        {needle && !matches.length && !loading && (
          <p>{zh ? "未找到匹配的模型" : "No matching models"}</p>
        )}
      </div>
      {loading && (
        <p role="status">{zh ? "正在读取主机模型…" : "Reading host models…"}</p>
      )}
      {failed && (
        <p role="status">
          {zh
            ? "读取失败，可刷新重试"
            : "Model discovery failed. Refresh to retry."}
        </p>
      )}
      {!loading && !matches.length && commit && (
        <Action
          className="wb-secondary"
          type="button"
          onClick={() => {
            close?.();
            useModelSettings.setState({ provider });
            useWorkbenchStore.getState().openSettings("models");
          }}
        >
          {zh ? "配置模型" : "Configure models"}
        </Action>
      )}
    </div>
  );
}

export interface ModelFieldProps extends Props {
  /** Optional fixed API profile filter (only show models for this profileId). */
  filterProfileId?: string;
  /** Optional manual model ID fallback input inside the expanded picker. */
  allowManual?: boolean;
  /** Hide the reasoning effort selector (e.g. for Swarm/Bots/Automations/AgentSettings). */
  hideEffort?: boolean;
  /** Compact visual styling for dense inline forms. */
  compact?: boolean;
  /** Optional placeholder when no model is chosen. */
  placeholder?: string;
  /** Optional field prefix label (defaults to Model / 模型; pass "" to omit). */
  label?: string;
  /** Disable opening the picker. */
  disabled?: boolean;
}

// Reusable catalog-backed model picker for forms (Handoff, Swarm, Bots, Automations, AgentSettings).
export function ModelField(props: ModelFieldProps) {
  const {
    provider,
    threadId,
    value,
    onChange,
    filterProfileId,
    allowManual,
    hideEffort,
    compact,
    placeholder,
    label,
    disabled,
  } = props;
  const [expanded, expand] = useState(false);
  const [manualDraft, setManualDraft] = useState(value.model ?? "");
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === provider),
  );
  const effectiveProfileId = filterProfileId ?? value.profileId;
  const profile = useWorkbenchStore((s) =>
    s.apiProfiles.find((p) => p.id === effectiveProfileId),
  );
  const isApi = provider === "api" || agent?.protocol === "api";
  const catalog = useCatalog(
    expanded ? provider : "",
    threadId,
    value.instanceId,
  );
  const choices = hideEffort ? [] : efforts(agent, value, catalog.options);
  useEffect(() => {
    setManualDraft(value.model ?? "");
  }, [value.model]);
  const fallbackEmpty =
    placeholder ??
    (isApi
      ? zh
        ? "自动选用目录首个"
        : "Auto-pick first model"
      : zh
        ? "助手默认"
        : "Agent default");
  const fieldModelLabel = isApi
    ? value.model
      ? formatApiModelLabel(profile?.name, value.model)
      : profile?.name
        ? `api/${profile.name}/${profile.model || fallbackEmpty}`
        : fallbackEmpty
    : value.model || fallbackEmpty;
  const prefixLabel = label === undefined ? (zh ? "模型" : "Model") : label;

  const handleSelect = (next: Selection) => {
    onChange({
      ...next,
      profileId: filterProfileId ?? next.profileId,
    });
    expand(false);
  };

  const applyManual = () => {
    const clean = manualDraft.trim();
    onChange({
      ...value,
      model: clean || undefined,
      profileId: filterProfileId ?? value.profileId,
    });
    expand(false);
  };

  return (
    <div className="min-w-0">
      <Action
        type="button"
        disabled={disabled}
        className={
          compact
            ? "prism-focus flex w-full min-w-0 items-center justify-between gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-left text-[12px] text-[var(--text-primary)] hover:border-[var(--border-strong)] disabled:opacity-50"
            : "model-field"
        }
        aria-expanded={expanded}
        onClick={() => expand(!expanded)}
      >
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <Layers3 size={compact ? 14 : 16} className="shrink-0 text-[var(--text-muted)]" />
          {prefixLabel && <span className="shrink-0">{prefixLabel}</span>}
          <strong className="min-w-0 flex-1 truncate font-mono-num font-medium">
            {fieldModelLabel}
          </strong>
        </span>
        <ChevronDown size={14} className="shrink-0 text-[var(--text-muted)]" />
      </Action>
      {expanded && (
        <div className="mt-1.5 space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 shadow-sm">
          <ModelList
            provider={provider}
            threadId={threadId}
            value={value}
            onChange={handleSelect}
            catalog={catalog}
            filterProfileId={filterProfileId}
          />
          {allowManual && (
            <div className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2">
              <Field
                value={manualDraft}
                onChange={(e) => setManualDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229
                  ) {
                    e.preventDefault();
                    applyManual();
                  }
                }}
                placeholder={
                  zh
                    ? "手动输入自定义 Model ID（兜底）"
                    : "Manual custom Model ID (fallback)"
                }
                className="font-mono-num min-w-0 flex-1 text-[11px]"
              />
              <Action
                type="button"
                onClick={applyManual}
                className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                {zh ? "应用" : "Apply"}
              </Action>
            </div>
          )}
          {!!choices.length && (
            <label className="manual-line mt-2">
              {zh ? "思考强度" : "Reasoning effort"}
              <Choice
                value={value.reasoningEffort ?? ""}
                onChange={(e) =>
                  onChange({
                    ...value,
                    reasoningEffort: e.target.value || undefined,
                  })
                }
              >
                {["", ...choices].map((id) => (
                  <option key={id} value={id}>
                    {effortLabel(zh, id)}
                  </option>
                ))}
              </Choice>
            </label>
          )}
        </div>
      )}
    </div>
  );
}

type Page = "agent" | "model" | "effort";
interface PickerProps extends Omit<Props, "onChange"> {
  worktreeId?:string;
  allowFull?: boolean;
  apply: (provider: string, v: Selection) => Promise<boolean>;
  disabled?: boolean;
  locked?: boolean;
  fanOutTargets?: FanOutTarget[];
  onFanOutChange?: (targets?: FanOutTarget[]) => void;
  onModeChange?: (mode: "plan" | "execute") => void;
}

export function ModelPicker({
  worktreeId,
  allowFull,
  provider,
  threadId,
  value,
  apply,
  disabled,
  locked,
  fanOutTargets,
  onFanOutChange,
  onModeChange,
}: PickerProps) {
  const fanOutMode = fanOutTargets !== undefined;
  const [savingPreset, setSavingPreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const customPresets = useModelPresets((s) => s.customPresets).filter(p => !p.host || p.host === host);
  const trigger = useRef<HTMLButtonElement>(null);
  const savePreset = useModelPresets((s) => s.savePreset);
  const deletePreset = useModelPresets((s) => s.deletePreset);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents);
  const providerInstances = useWorkbenchStore((s) => s.providerInstances);
  const worktree = useWorkbenchStore((s) => worktreeId ?? (threadId && s.threads.find(t=>t.id===threadId)?.worktreeId) ?? s.activeWorktreeId);
  const current = agents.find((a) => a.id === provider);
  const [menu, setMenu] = useState<{
    page: Page;
    hover?: boolean;
    preview?: Selection;
    anchor: HTMLElement;
    target?: string;
    targetInstanceId?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const [pending, setPending] = useState<Selection>({});
  const target = menu?.target ?? provider;
  const targetInstanceId = menu ? menu.targetInstanceId : value.instanceId;
  const agent = agents.find((a) => a.id === target);
  const catalog = useCatalog(menu?.target ?? "", threadId, targetInstanceId);
  const candidate = menu?.preview ?? pending;
  const choices = efforts(agent, candidate, catalog.options);
  const profile = useWorkbenchStore((s) =>
    s.apiProfiles.find((p) => p.id === value.profileId),
  );
  const isApi = provider === "api" || current?.protocol === "api";
  // A profile with an inherited model and its host mirror are the same
  // selection. A named instance always has a separate catalog.
  const applied = isApi && !value.model && profile?.model
    ? { ...value, model: profile.model }
    : value;
  const activeEffort = (level: string) =>
    target === provider &&
    sameModel(candidate, applied) &&
    level === (value.reasoningEffort ?? "");
  const blocked = disabled || locked;
  const timer = useRef<number | undefined>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, [menu, busy, blocked]);
  const hover = (fn: () => void) => {
    cancel();
    if (!blocked && !busy) timer.current = window.setTimeout(fn, 130);
  };
  const close = (restore = true) => {
    setMenu(null);
    if (restore) menu?.anchor.focus({ preventScroll: true });
  };
  const toggle = (page: Page, anchor: HTMLElement) => {
    setPending({
      model: value.model,
      profileId: value.profileId,
      instanceId: value.instanceId,
      reasoningEffort: value.reasoningEffort,
    });
    setMenu(menu?.anchor === anchor ? null : { page, anchor });
  };
  function canUse(to:string, id?:string) {
    const a = agents.find(x => x.id === to);
    if (!a || (a.roleAccess === "full" && !allowFull)) return false;
    const inst = id ? providerInstances.find(i => i.id === id && i.driver === to && i.enabled) : undefined;
    if (id && !inst) return false;
    if (!id && providerInstances.some(i=>i.id==="inst_default_"+to && !i.enabled)) return false;
    if (inst?.apiProfileId && !profileAvailable(inst.apiProfileId, providerInstances)) return false;
    // A binary override can supply a missing executable, never workspace consent.
    return agentAvailable(a, worktree) || (!!inst?.binaryOverride && a.id !== "agy" &&
      agentAvailable({ ...a, available: true }, worktree));
  }
  const commit = async (next: Selection, to = target) => {
    if (busy || blocked) return false;
    const normalized: Selection = {
      model: next.model || undefined,
      profileId: next.profileId || undefined,
      reasoningEffort: next.reasoningEffort || undefined,
      instanceId: next.instanceId || undefined,
    };
    if (!canUse(to, normalized.instanceId) ||
      (normalized.profileId && (!profileAvailable(normalized.profileId,providerInstances) || !useWorkbenchStore.getState().apiProfiles.some(p => p.id === normalized.profileId)))) {
      useWorkbenchStore.getState().showToast(zh ? "助手或配置不可用，请重新选择" : "Agent or profile unavailable. Choose another.", "error");
      return false;
    }
    if (fanOutMode && onFanOutChange) {
      const list = fanOutTargets ?? [];
      const keyOf = (t: Omit<FanOutTarget, "label">) =>
        JSON.stringify([t.provider, t.instanceId, t.profileId, t.model, t.reasoningEffort]);
      const candKey = keyOf({provider: to, ...normalized});
      if (list.some((x) => keyOf(x) === candKey)) {
        onFanOutChange(list.filter((x) => keyOf(x) !== candKey));
      } else if (list.length < 4) {
        const instObj = normalized.instanceId
          ? providerInstances.find((i) => i.id === normalized.instanceId)
          : undefined;
        const profObj = normalized.profileId
          ? useWorkbenchStore.getState().apiProfiles.find((p) => p.id === normalized.profileId)
          : undefined;
        const label =
          to === "api"
            ? formatApiModelLabel(profObj?.name, normalized.model || profObj?.model || "default")
            : instObj
              ? `${to}/${instObj.name}/${normalized.model || instObj.defaultModel || "default"}`
              : `${to}/${normalized.model || "default"}`;
        onFanOutChange([
          ...list,
          {
            provider: to,
            ...normalized,
            label: normalized.reasoningEffort
              ? label + " · " + effortLabel(zh, normalized.reasoningEffort)
              : label,
          },
        ]);
      }
      return false;
    }
    if (
      provider === to &&
      sameModel(value, normalized) &&
      value.reasoningEffort === normalized.reasoningEffort
    ) {
      close();
      return true;
    }
    setBusy(true);
    try {
      if (!await apply(to, normalized)) return false;
      close();
      return true;
    } finally {
      setBusy(false);
    }
  };
  const applyPreset = async (preset: ModelPreset) => {
    if (busy || blocked) return;
    const targetProv = preset.provider || provider;
    const nextSel: Selection = {
      model: preset.provider ? preset.model : (preset.model ?? value.model),
      profileId: preset.provider ? preset.profileId : (preset.profileId ?? value.profileId),
      instanceId: preset.provider ? preset.instanceId : (preset.instanceId ?? value.instanceId),
      reasoningEffort: preset.provider ? preset.reasoningEffort : (preset.reasoningEffort ?? value.reasoningEffort),
    };
    if (await commit(nextSel, targetProv) && preset.builtin && preset.mode === "plan") {
      onModeChange?.("plan");
    }
  };
  const handleSaveCurrentPreset = () => {
    const clean = presetName.trim();
    if (!clean) return;
    savePreset({
      host: host || undefined,
      name: clean,
      provider: provider as AgentProvider,
      model: value.model,
      profileId: value.profileId,
      instanceId: value.instanceId,
      reasoningEffort: value.reasoningEffort,
    });
    setPresetName("");
    setSavingPreset(false);
  };
  useEffect(() => {
    if (blocked) setMenu(null);
  }, [blocked]);
  const back = () => {
    if (!menu) return;
    setMenu(
      menu.page === "effort"
        ? { ...menu, page: "model", hover: false, preview: undefined }
        : { page: "agent", anchor: menu.anchor },
    );
  };
  const popup = useAnchoredMenu(menu, () => setMenu(null), back, catalog.loading);
  useKeyActions(({action,slot}) => {
    const anchor = trigger.current;
    if (blocked || busy || !anchor?.closest(".prompt-box") || !anchor.getClientRects().length) return false;
    if (action === "model" || action === "effort") {
      cancel();
      if (menu?.page === action) {
        close();
        return true;
      }
      const page = action === "model" && !current?.supportsModel ? "agent" : action;
      if (page === "effort" && !efforts(current, value, catalog.options).length) {
        useWorkbenchStore.getState().showToast(zh ? "当前模型未提供思考强度选项" : "No effort options for this model");
        return true;
      }
      setPending(value);
      setMenu(page === "agent" ? { page, anchor } : { page, anchor, target: provider, targetInstanceId: value.instanceId });
      return true;
    }
    if (action === "effort.up" || action === "effort.down") {
      const options = efforts(current, value, catalog.options);
      if (!options.length || fanOutMode) return false;
      const levels = ["", ...options];
      const index = levels.indexOf(value.reasoningEffort || "");
      const next = Math.max(0, Math.min(levels.length-1, index + (action === "effort.up" ? 1 : -1)));
      if (index !== next)
        void commit({ ...value, reasoningEffort: levels[next] || undefined }, provider);
      return true;
    }
    if (!menu || !popup.current) return false;
    if (action === "model.slot" && slot) {
      cancel();
      const row = popup.current.querySelectorAll<HTMLButtonElement>(".runtime-detail .catalog-items .model-row:enabled")[slot-1];
      // The slot is always in the filtered model list, even after hovering an effort.
      if (row && row.getClientRects().length) row.click();
      return true;
    }
    if (action === "provider.next" || action === "provider.previous") {
      cancel();
      const list = Array.from(popup.current.querySelectorAll<HTMLButtonElement>(".runtime-agents .model-row[data-provider]:enabled"));
      if (!list.length) return true;
      const selected = list.findIndex(el => el.dataset.browsing || (!menu.target && el.getAttribute("aria-pressed") === "true"));
      const dir = action === "provider.next" ? 1 : -1;
      const next = list[((selected < 0 && dir < 0 ? 0 : selected) + list.length + dir) % list.length];
      next.scrollIntoView({block:"nearest"});
      next.click();
      return true;
    }
    return false;
  });
  const labels = {
    agent: zh ? "选择助手" : "Choose agent",
    model: zh ? "选择模型" : "Choose model",
    effort: zh ? "思考强度" : "Reasoning effort",
  };
  const cliInstancesForDriver = providerInstances.filter(
    (inst) =>
      inst.driver === provider &&
      inst.enabled &&
      !inst.id.startsWith("inst_api_") &&
      !inst.id.startsWith("inst_default_"),
  );
  const activeInstance = value.instanceId
    ? providerInstances.find((inst) => inst.id === value.instanceId)
    : undefined;
  const resolvedProfileName =
    profile?.name?.trim() ||
    (value.profileId
      ? catalog.options
          .find((o) => o.profileId === value.profileId)
          ?.profileName?.trim()
      : "") ||
    "";
  // Opening a catalog is a preview and must not change the trigger.
  const detectedHostModel =
    activeInstance?.defaultModel ||
    (!namedInstance(value.instanceId) ? current?.defaultModel : undefined) ||
    "";
  const fallbackLabel = zh ? "默认模型" : "Default model";
  const providerAvailable = current ? canUse(provider, value.instanceId) : !agents.length;
  const retained = resolveRetainedModelState({
    provider,
    selectedModel: applied.model,
    selectedInstanceId: value.instanceId,
    providerAvailable,
    instanceExists: (!value.instanceId || !!activeInstance?.enabled) && (!value.profileId || profileAvailable(value.profileId,providerInstances)),
    detectedDefault: detectedHostModel,
    fallbackModelLabel: fallbackLabel,
  });
  const effort = value.reasoningEffort
    ? effortLabel(zh, value.reasoningEffort)
    : "";
  const chip = formatModelPickerChip({
    isApi,
    driver: provider,
    providerLabel: current?.label || provider,
    profileName: resolvedProfileName,
    instanceName: activeInstance?.name,
    useNamedInstanceFormat:
      !isApi && (!!activeInstance || cliInstancesForDriver.length >= 2),
    model: isApi || current?.supportsModel || applied.model ? retained.model : undefined,
    supportsModel: !!current?.supportsModel,
    effort,
    fallbackModelLabel: fallbackLabel,
    unavailable: retained.unavailable,
  });
  // A path-like ID can have several namespaces. Let the button shrink the
  // vendor/path before it truncates the model name itself.
  const model = chip.modelSegment ?? "";
  const slash = model.endsWith("/") ? -1 : model.lastIndexOf("/");
  const enabledNamedInstances = providerInstances.filter(
    (inst) =>
      inst.enabled &&
      inst.driver !== "api" &&
      !inst.id.startsWith("inst_api_") &&
      !inst.id.startsWith("inst_default_"),
  );
  const targetInstanceObj = targetInstanceId
    ? providerInstances.find((i) => i.id === targetInstanceId)
    : undefined;
  return (
    <>
      <Action
        type="button"
        ref={trigger}
        className="wb-chip agent-choice"
        aria-label={labels.agent}
        aria-description={fanOutMode ? undefined : chip.summary}
        title={
          locked
            ? zh
              ? "本轮结束后可切换"
              : "Switch after this turn"
            : chip.unavailable
              ? `${chip.summary} (${zh ? "当前不可用" : "Unavailable"})`
              : chip.summary
        }
        aria-expanded={!!menu}
        aria-controls={menu ? id : undefined}
        disabled={blocked || busy}
        onClick={(e) => toggle("agent", e.currentTarget)}
      >
        {fanOutMode ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-[var(--accent-sky)]">
            <Sparkles size={12} />
            <span className="truncate">
              {zh
                ? `并行 ${fanOutTargets.length} 个模型`
                : `Fan-Out (${fanOutTargets.length})`}
            </span>
          </span>
        ) : chip.modelSegment ? (
          <span className="active-model-label">
            <span className="active-model-source">
              <span className="truncate">{chip.prefix}{slash >= 0 && "/" + model.slice(0, slash)}</span>/
            </span>
            <span className="active-model-name truncate">{chip.modelSegment.slice(slash + 1)}</span>
          </span>
        ) : (
          <span className="truncate">{chip.prefix}</span>
        )}
        {chip.unavailable && !fanOutMode && (
          <small className="text-[var(--accent-amber)]">
            {zh ? "(不可用)" : "(offline)"}
          </small>
        )}
        {effort && !fanOutMode && <small>{effort}</small>}
        <ChevronDown size={13} />
      </Action>
      {menu &&
        createPortal(
          <div
            id={id}
            ref={popup}
            tabIndex={-1}
            className="runtime-menu runtime-picker"
            onKeyDown={cancel}
            data-page={menu.page}
            data-nested={menu.target ? "" : undefined}
            role="group"
            aria-label={labels[menu.page]}
          >
            <fieldset disabled={busy || blocked} className="runtime-agents">
              <header>{labels.agent}</header>
              {agents
                .filter((a) => agentAvailable(a, worktree))
                .map((a) => (
                  <Action
                    type="button"
                    key={a.id}
                    disabled={!canUse(a.id)}
                    data-provider={a.supportsModel ? a.id : undefined}
                    className="model-row"
                    aria-pressed={a.id === provider && !namedInstance(value.instanceId)}
                    data-browsing={
                      (menu.target === a.id && !menu.targetInstanceId) ||
                      undefined
                    }
                    onPointerMove={(e) => {
                      if (
                        !canUse(a.id) ||
                        e.pointerType !== "mouse" ||
                        innerWidth < 640 ||
                        (a.id === menu.target && !menu.targetInstanceId)
                      )
                        return;
                      hover(() => {
                        setPending(
                          a.id === provider && !namedInstance(value.instanceId)
                            ? value
                            : { instanceId: undefined },
                        );
                        setMenu({
                          anchor: menu.anchor,
                          hover: true,
                          ...(a.supportsModel
                            ? {
                                target: a.id,
                                targetInstanceId: undefined,
                                page: "model",
                              }
                            : { page: "agent" }),
                        });
                      });
                    }}
                    onPointerLeave={cancel}
                    onClick={() => {
                      cancel();
                      if (!a.supportsModel)
                        return void commit({ instanceId: undefined }, a.id);
                      setPending(
                        a.id === provider && !namedInstance(value.instanceId)
                          ? value
                          : { instanceId: undefined },
                      );
                      setMenu({
                        anchor: menu.anchor,
                        target: a.id,
                        targetInstanceId: undefined,
                        page: "model",
                      });
                    }}
                  >
                    <span className="model-name">
                      {a.label}
                      {a.roleAccess==="full" ? <small>{zh?"仅限完全访问 · 助手管理原生工具":"Full access only"}</small> : a.readOnly ? (
                        <small>{zh ? "只读模式" : "Read-only"}</small>
                      ) : (
                        !a.supportsPolicy && (
                          <small>
                            {zh ? "自行管理权限" : "Agent-managed permissions"}
                          </small>
                        )
                      )}
                    </span>
                    {a.id === provider && !namedInstance(value.instanceId) && <Check size={15} />}
                    {a.supportsModel && <ChevronRight size={15} />}
                  </Action>
                ))}
              {enabledNamedInstances.length > 0 && (
                <>
                  <header className="mt-1">
                    {zh ? "命名实例" : "Named instances"}
                  </header>
                  {enabledNamedInstances.map((inst) => {
                    const baseAgent = agents.find((a) => a.id === inst.driver);
                    if (baseAgent && !agentAvailable(baseAgent, worktree) && !inst.binaryOverride)
                      return null;
                    const isActiveInst =
                      provider === inst.driver && value.instanceId === inst.id;
                    return (
                      <Action
                        type="button"
                        key={inst.id}
                        disabled={!canUse(inst.driver, inst.id)}
                        data-provider={inst.id}
                        onPointerLeave={cancel}
                        onPointerMove={(e)=>{
                          if(e.pointerType!=="mouse" || innerWidth<640 || menu.targetInstanceId===inst.id || !canUse(inst.driver,inst.id))return;
                          hover(()=>{
                            setPending(isActiveInst?value:{instanceId:inst.id,model:inst.defaultModel||undefined});
                            setMenu({anchor:menu.anchor,hover:true,target:inst.driver,targetInstanceId:inst.id,page:"model"});
                          });
                        }}
                        className="model-row"
                        aria-pressed={isActiveInst}
                        data-browsing={
                          menu.targetInstanceId === inst.id || undefined
                        }
                        onClick={() => {
                          cancel();
                          setPending(
                            isActiveInst
                              ? value
                              : {
                                  instanceId: inst.id,
                                  model: inst.defaultModel || undefined,
                                },
                          );
                          setMenu({
                            anchor: menu.anchor,
                            target: inst.driver,
                            targetInstanceId: inst.id,
                            page: "model",
                          });
                        }}
                      >
                        <span className="model-name">
                          <span>
                            {inst.driver}/{inst.name}
                          </span>
                          <small>
                            {inst.configHome ||
                              inst.defaultModel ||
                              (zh ? "独立实例" : "Custom instance")}
                          </small>
                        </span>
                        {isActiveInst && <Check size={15} />}
                        <ChevronRight size={15} />
                      </Action>
                    );
                  })}
                </>
              )}
              <div data-current-model="">
                <span>{zh ? "当前模型" : "Current model"}</span>
                {chip.summary}
              </div>
              {onFanOutChange && (
                <div className="runtime-parallel">
                  <div className="flex items-center justify-between gap-2">
                    <Action
                      type="button"
                      aria-pressed={fanOutMode}
                      onClick={() => onFanOutChange(fanOutMode ? undefined : [])}
                      className="parallel-toggle"
                    >
                      <Sparkles size={15} />
                      <span>{zh ? "多模型并行" : "Multi-model"}</span>
                      {(fanOutTargets?.length ?? 0) > 0 && (
                        <span className="font-mono-num">({fanOutTargets!.length}/4)</span>
                      )}
                    </Action>
                    {(fanOutTargets?.length ?? 0) > 0 && (
                      <Action
                        type="button"
                        onClick={() => onFanOutChange(undefined)}
                        className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        {zh ? "清空" : "Clear"}
                      </Action>
                    )}
                  </div>
                  {(fanOutTargets?.length ?? 0) > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {fanOutTargets!.map((t, idx) => (
                        <span
                          key={`${t.provider}:${t.instanceId ?? ""}:${t.profileId ?? ""}:${t.model ?? ""}:${idx}`}
                          className="inline-flex max-w-full items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 font-mono-num text-[10px] text-[var(--text-primary)]"
                        >
                          <span className="truncate">{t.label}</span>
                          <Action
                            type="button"
                            aria-label={(zh ? "移除 " : "Remove ") + t.label}
                            onClick={() =>
                              onFanOutChange(fanOutTargets!.filter((_, i) => i !== idx))
                            }
                            className="text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                          >
                            <X size={14} />
                          </Action>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <div className="runtime-presets">
                <header>{zh ? "模型预设" : "Presets"}</header>
                <div className="preset-list">
                  {[...getBuiltinModelPresets(zh), ...customPresets].map((preset) => (
                    <span className="preset-entry" key={preset.id}>
                      <button
                        type="button"
                        onClick={() => void applyPreset(preset)}
                        title={preset.name}
                        className="truncate"
                      >
                        {preset.name}
                      </button>
                      {!preset.builtin && (
                        <button
                          type="button"
                          aria-label={zh ? `删除预设 ${preset.name}` : `Delete preset ${preset.name}`}
                          onClick={() => deletePreset(preset.id)}
                          className="text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                        >
                          <X size={14} />
                        </button>
                      )}
                    </span>
                  ))}
                  {!savingPreset && (
                    <button
                      type="button"
                      onClick={() => setSavingPreset(true)}
                      className="preset-add"
                    >
                      {zh ? "+ 保存当前" : "+ Save"}
                    </button>
                  )}
                </div>
                {savingPreset && (
                  <div className="flex items-center gap-1">
                    <Field
                      autoFocus
                      data-menu-escape=""
                      maxLength={120}
                      value={presetName}
                      onChange={(e) => setPresetName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleSaveCurrentPreset();
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          setSavingPreset(false);
                          setPresetName("");
                        }
                      }}
                      placeholder={zh ? "预设名称…" : "Preset name…"}
                      className="min-w-0 flex-1 px-1.5 text-xs"
                    />
                    <Action
                      type="button"
                      disabled={!presetName.trim()}
                      onClick={handleSaveCurrentPreset}
                      className="rounded bg-[var(--btn-primary-bg)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                    >
                      {zh ? "保存" : "Save"}
                    </Action>
                  </div>
                )}
              </div>
            </fieldset>
            {menu.target && (
              <fieldset className="runtime-detail" disabled={busy || blocked}>
                <header>
                  <Action
                    type="button"
                    title={zh ? "返回助手" : "Back to agents"}
                    onClick={() =>
                      setMenu({ page: "agent", anchor: menu.anchor })
                    }
                  >
                    <ChevronLeft size={17} />
                  </Action>
                  <span className="truncate">
                    {targetInstanceObj
                      ? `${targetInstanceObj.driver}/${targetInstanceObj.name}`
                      : agent?.label}
                  </span>
                  <small>{labels.model}</small>
                </header>
                <ModelList
                  key={`${target}:${targetInstanceId ?? ""}`}
                  close={() => close(false)}
                  provider={target}
                  value={pending}
                  applied={
                    target === provider &&
                    namedInstance(targetInstanceId) === namedInstance(value.instanceId)
                      ? applied
                      : null
                  }
                  browsing={menu.page === "effort" ? candidate : undefined}
                  onChange={(v) => {
                    setPending(v);
                    if (menu.page === "effort") back();
                  }}
                  catalog={catalog}
                  cancel={cancel}
                  resetPreview={() => {
                    if (menu.page === "effort") {
                      setMenu({ ...menu, hover: true, page: "model", preview: undefined });
                    }
                  }}
                  preview={(v) =>
                    hover(() => {
                      const page = efforts(agent, v, catalog.options).length
                        ? "effort"
                        : "model";
                      setMenu({
                        ...menu,
                        page,
                        hover: true,
                        preview: page === "effort" ? v : undefined,
                      });
                    })
                  }
                  commit={(v) => {
                    if (fanOutMode && onFanOutChange) {
                      void commit(v);
                      return;
                    }
                    if (!efforts(agent, v, catalog.options).length) {
                      void commit(v);
                      return;
                    }
                    setPending(v);
                    setMenu({
                      ...menu,
                      page: "effort",
                      hover: false,
                      preview: undefined,
                    });
                  }}
                />
              </fieldset>
            )}
            {menu.page === "effort" && (
              <fieldset className="runtime-effort" disabled={busy || blocked}>
                <header>
                  <Action
                    type="button"
                    title={zh ? "返回模型" : "Back to models"}
                    onClick={back}
                  >
                    <ChevronLeft size={17} />
                  </Action>
                  {labels.effort}
                </header>
                <p
                  className="truncate px-2 pb-2 text-xs text-[var(--text-muted)]"
                  title={candidate.model}
                >
                  {candidate.model || (zh ? "默认模型" : "Agent default")}
                </p>
                {["", ...choices].map((level) => (
                  <Action
                    key={level}
                    type="button"
                    className="model-row"
                    aria-pressed={activeEffort(level)}
                    onClick={() =>
                      void commit({
                        ...candidate,
                        reasoningEffort: level || undefined,
                      })
                    }
                  >
                    {effortLabel(zh, level)}
                    {activeEffort(level) && <Check size={16} />}
                  </Action>
                ))}
                {target === "api" && (
                  <small>
                    {zh
                      ? "需服务端支持 reasoning_effort"
                      : "Requires API support for reasoning_effort"}
                  </small>
                )}
              </fieldset>
            )}
          </div>,
          menu.anchor.closest(".rover-root") ?? document.body,
        )}
    </>
  );
}
