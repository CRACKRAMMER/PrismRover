import {
  useConfiguredModels,
  useModelSettings,
} from "@/store/configuredModels";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useId, useState, useRef } from "react";
import { useAnchoredMenu } from "./useAnchoredMenu";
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
  label: string;
}
interface Option {
  id: string;
  name?: string;
  profileId?: string;
  profileName?: string;
  instanceId?: string;
  instanceName?: string;
  reasoningEfforts?: string[];
  isDefault?: boolean;
}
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
  const api=useWorkbenchStore(s=>s.agents.some(a=>a.id===provider&&a.protocol==="api"));
  const profiles = useWorkbenchStore((s) => s.apiProfiles);
  const { models } = useConfiguredModels(host, provider);
  const [attempt, retry] = useState(0);
  const cacheTag = `${provider}:${instanceId ?? ""}`;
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
    if (provider)
      void transport
        .call("agent.listModels", {
          provider,
          instanceId: instanceId || undefined,
          threadId,
          refresh: attempt > 0,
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
  const options: Option[] =
    data?.tag === cacheTag ? [...data.options] : [];
  for (const m of models) {
    const profile = profiles.find((p) => p.id === m.profileId);
    if (api && !profile) continue;
    if (!options.some((o) => o.id === m.id && o.profileId === m.profileId))
      options.push({ ...m, profileName: profile?.name });
  }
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
    (o) => o.profileId === value.profileId && o.id === value.model,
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
    (a.instanceId || "") === (b.instanceId || "")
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
}: Props & {
  applied?: Selection | null;
  browsing?: Selection;
  catalog: ReturnType<typeof useCatalog>;
  preview?: (v: Selection) => void;
  cancel?: () => void;
  commit?: (v: Selection) => void;
  close?: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === provider),
  );
  const [query, setQuery] = useState("");
  const { options, currentModel, loading, failed, refresh } = catalog;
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
      instanceId: o.instanceId ?? value.instanceId,
    });
  const selected = (o: Option) => matchesModel(o, current);
  const matches = options.filter((o) => matchesModelSearch(o, query, isApi));
  const pick = (o: Option, hover = false) => {
    const next: Selection = {
      model: o.id || undefined,
      profileId: o.profileId,
      instanceId: o.instanceId ?? value.instanceId,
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
          <small>{isApi ? `api/${o.profileName}` : o.profileName}</small>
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
          onClick={refresh}
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
        </Action>
      </div>
      <div className="catalog-items" key={needle}>
        {!needle && !isApi && row({ id: "" })}
        {matches.map(row)}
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

// Used inside the worktree form and the explicit /handoff command with notes.
export function ModelField(props: Props) {
  const [expanded, expand] = useState(false);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === props.provider),
  );
  const profile = useWorkbenchStore((s) =>
    s.apiProfiles.find((p) => p.id === props.value.profileId),
  );
  const isApi = props.provider === "api" || agent?.protocol === "api";
  const catalog = useCatalog(expanded ? props.provider : "", props.threadId);
  const choices = efforts(agent, props.value, catalog.options);
  const fieldModelLabel = isApi
    ? formatApiModelLabel(
        profile?.name,
        props.value.model || profile?.model || (zh ? "默认模型" : "Default model"),
      )
    : props.value.model || (zh ? "助手默认" : "Agent default");
  return (
    <div>
      <Action
        type="button"
        className="model-field"
        aria-expanded={expanded}
        onClick={() => expand(!expanded)}
      >
        <Layers3 size={16} />
        {zh ? "模型" : "Model"}
        <strong className="truncate">{fieldModelLabel}</strong>
        <ChevronDown size={15} />
      </Action>
      {expanded && (
        <>
          <ModelList {...props} catalog={catalog} />
          {!!choices.length && (
            <label className="manual-line mt-2">
              {zh ? "思考强度" : "Reasoning effort"}
              <Choice
                value={props.value.reasoningEffort ?? ""}
                onChange={(e) =>
                  props.onChange({
                    ...props.value,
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
        </>
      )}
    </div>
  );
}

type Page = "agent" | "model" | "effort";
interface PickerProps extends Omit<Props, "onChange"> {
  allowFull?: boolean;
  apply: (provider: string, v: Selection) => Promise<boolean>;
  disabled?: boolean;
  locked?: boolean;
  fanOutTargets?: FanOutTarget[];
  onFanOutChange?: (targets: FanOutTarget[]) => void;
}

export function ModelPicker({
  allowFull,
  provider,
  threadId,
  value,
  apply,
  disabled,
  locked,
  fanOutTargets,
  onFanOutChange,
}: PickerProps) {
  const [fanOutMode, setFanOutMode] = useState(false);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents);
  const providerInstances = useWorkbenchStore((s) => s.providerInstances);
  const worktree = useWorkbenchStore((s) => s.activeWorktreeId);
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
  const activeEffort = (level: string) =>
    target === provider &&
    sameModel(candidate, value) &&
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
  const commit = async (next: Selection, to = target) => {
    if (busy || blocked) return;
    const normalized: Selection = {
      ...next,
      instanceId: next.instanceId ?? targetInstanceId,
    };
    if (fanOutMode && onFanOutChange) {
      const list = fanOutTargets ?? [];
      const keyOf = (t: Pick<FanOutTarget, "provider" | "model" | "profileId" | "instanceId">) =>
        `${t.provider}|${t.instanceId ?? ""}|${t.profileId ?? ""}|${t.model ?? ""}`;
      const candKey = keyOf({
        provider: to,
        model: normalized.model,
        profileId: normalized.profileId,
        instanceId: normalized.instanceId,
      });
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
            model: normalized.model,
            profileId: normalized.profileId,
            instanceId: normalized.instanceId,
            label,
          },
        ]);
      }
      return;
    }
    if (
      provider === to &&
      sameModel(value, normalized) &&
      value.reasoningEffort === normalized.reasoningEffort
    ) {
      close();
      return;
    }
    setBusy(true);
    try {
      if (await apply(to, normalized)) close();
    } finally {
      setBusy(false);
    }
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
  const popup = useAnchoredMenu(menu, () => setMenu(null), back);
  const labels = {
    agent: zh ? "选择助手" : "Choose agent",
    model: zh ? "选择模型" : "Choose model",
    effort: zh ? "思考强度" : "Reasoning effort",
  };
  const profile = useWorkbenchStore((s) =>
    s.apiProfiles.find((p) => p.id === value.profileId),
  );
  const isApi = provider === "api" || current?.protocol === "api";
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
  const detectedHostModel =
    (target === provider ? catalog.currentModel : undefined) ||
    activeInstance?.defaultModel ||
    current?.defaultModel ||
    "";
  const fallbackLabel = zh ? "默认模型" : "Default model";
  const providerAvailable = !current || agentAvailable(current, worktree);
  const retained = resolveRetainedModelState({
    provider,
    selectedModel: value.model || profile?.model,
    selectedInstanceId: value.instanceId,
    providerAvailable,
    instanceExists: !value.instanceId || !!activeInstance,
    detectedDefault: detectedHostModel,
    fallbackModelLabel: fallbackLabel,
  });
  const effort = value.reasoningEffort
    ? effortLabel(zh, value.reasoningEffort)
    : current?.reasoningEfforts?.length
      ? effortLabel(zh, "")
      : "";
  const chip = formatModelPickerChip({
    isApi,
    driver: provider,
    providerLabel: current?.label || provider,
    profileName: resolvedProfileName,
    instanceName: activeInstance?.name,
    useNamedInstanceFormat:
      !isApi && (!!activeInstance || cliInstancesForDriver.length >= 2),
    model: retained.model,
    supportsModel: !!current?.supportsModel,
    effort,
    fallbackModelLabel: fallbackLabel,
    unavailable: retained.unavailable,
  });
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
        className="wb-chip agent-choice"
        aria-label={labels.agent}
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
        <span className="truncate">
          {fanOutTargets && fanOutTargets.length >= 2 ? (
            <span className="inline-flex items-center gap-1 text-[var(--accent-sky)]">
              <Sparkles size={12} />
              <span>
                {zh
                  ? `并行 ${fanOutTargets.length} 个模型`
                  : `Fan-Out (${fanOutTargets.length})`}
              </span>
            </span>
          ) : (
            <>
              {chip.prefix}
              {chip.modelSegment && (
                <>
                  /<span>{chip.modelSegment}</span>
                </>
              )}
            </>
          )}
        </span>
        {chip.unavailable && !(fanOutTargets && fanOutTargets.length >= 2) && (
          <small className="text-[var(--accent-amber)]">
            {zh ? "(不可用)" : "(offline)"}
          </small>
        )}
        {effort && !(fanOutTargets && fanOutTargets.length >= 2) && <small>{effort}</small>}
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
              {onFanOutChange && (
                <div className="mb-1.5 space-y-1.5 border-b border-[var(--border-subtle)] px-2 pb-2">
                  <div className="flex items-center justify-between gap-2">
                    <Action
                      type="button"
                      onClick={() => {
                        const nextMode = !fanOutMode;
                        setFanOutMode(nextMode);
                        if (!nextMode && fanOutTargets?.length) {
                          onFanOutChange([]);
                        }
                      }}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                        fanOutMode || (fanOutTargets?.length ?? 0) >= 2
                          ? "border-[var(--accent-sky)]/50 bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                          : "border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <Sparkles size={11} />
                      <span>{zh ? "多模型并行" : "Multi-model"}</span>
                      {(fanOutTargets?.length ?? 0) > 0 && (
                        <span className="font-mono-num">({fanOutTargets!.length}/4)</span>
                      )}
                    </Action>
                    {(fanOutTargets?.length ?? 0) > 0 && (
                      <Action
                        type="button"
                        onClick={() => {
                          onFanOutChange([]);
                          setFanOutMode(false);
                        }}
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
                            onClick={() =>
                              onFanOutChange(fanOutTargets!.filter((_, i) => i !== idx))
                            }
                            className="text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                          >
                            <X size={10} />
                          </Action>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <header>{labels.agent}</header>
              {agents
                .filter((a) => agentAvailable(a, worktree))
                .map((a) => (
                  <Action
                    type="button"
                    key={a.id}
                    disabled={a.roleAccess==="full"&&!allowFull}
                    className="model-row"
                    aria-pressed={a.id === provider && !value.instanceId}
                    data-browsing={
                      (menu.target === a.id && !menu.targetInstanceId) ||
                      undefined
                    }
                    onPointerMove={(e) => {
                      if (
                        e.pointerType !== "mouse" ||
                        innerWidth < 640 ||
                        (a.id === menu.target && !menu.targetInstanceId)
                      )
                        return;
                      hover(() => {
                        setPending(
                          a.id === provider && !value.instanceId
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
                        a.id === provider && !value.instanceId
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
                    {a.id === provider && !value.instanceId && <Check size={15} />}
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
                    (targetInstanceId ?? "") === (value.instanceId ?? "")
                      ? value
                      : null
                  }
                  browsing={menu.page === "effort" ? candidate : undefined}
                  onChange={(v) => {
                    setPending(v);
                    if (menu.page === "effort") back();
                  }}
                  catalog={catalog}
                  cancel={cancel}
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
