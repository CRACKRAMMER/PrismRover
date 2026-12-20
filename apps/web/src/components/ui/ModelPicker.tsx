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
} from "lucide-react";
import type { AgentInfo } from "@prism-rover/protocol";
import { Action, Choice, Field } from "./Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

export interface Selection {
  model?: string;
  profileId?: string;
  reasoningEffort?: string;
}
interface Option {
  id: string;
  profileId?: string;
  profileName?: string;
  reasoningEfforts?: string[];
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

function useCatalog(provider: string, threadId?: string) {
  const transport = useWorkbenchStore((s) => s.transport);
  const [attempt, retry] = useState(0);
  const [data, setData] = useState<{
    provider: string;
    options: Option[];
    failed?: boolean;
  }>();
  useEffect(() => {
    let active = true;
    setData(undefined);
    if (provider)
      void transport
        .call("agent.listModels", { provider, threadId })
        .then(({ models }) => {
          if (active) setData({ provider, options: models ?? [] });
        })
        .catch(() => {
          if (active) setData({ provider, options: [], failed: true });
        });
    return () => {
      active = false;
    };
  }, [provider, threadId, transport, attempt]);
  return {
    options: data?.provider === provider ? data.options : [],
    loading: !!provider && data?.provider !== provider,
    failed: data?.failed,
    refresh: () => retry((n) => n + 1),
  };
}

function efforts(
  agent: AgentInfo | undefined,
  value: Selection,
  options: Option[],
) {
  const option = options.find(
    (o) =>
      o.profileId === value.profileId &&
      (o.id === value.model || !!value.profileId),
  );
  return option?.reasoningEfforts ?? agent?.reasoningEfforts ?? [];
}

function sameModel(a: Selection, b: Selection) {
  return (
    (a.model || "") === (b.model || "") &&
    (a.profileId || "") === (b.profileId || "")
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
  preview,
  cancel,
}: Props & {
  applied?: Selection | null;
  browsing?: Selection;
  catalog: ReturnType<typeof useCatalog>;
  preview?: (v: Selection) => void;
  cancel?: () => void;
  commit?: (v: Selection) => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const threads = useWorkbenchStore((s) => s.threads);
  const agent = useWorkbenchStore((s) =>
    s.agents.find((a) => a.id === provider),
  );
  const [query, setQuery] = useState("");
  const [typing, setTyping] = useState(false);
  const { options, loading, failed, refresh } = catalog;
  const recent =
    provider === "api"
      ? []
      : [
          ...new Set(
            threads
              .filter((t) => t.provider === provider && t.model)
              .map((t) => t.model),
          ),
        ]
          .slice(0, 8)
          .filter((id) => !options.some((o) => o.id === id));
  const needle = query.trim().toLowerCase();
  const matches = [...options, ...recent.map((id): Option => ({ id }))].filter(
    (o) => (o.id + " " + (o.profileName ?? "")).toLowerCase().includes(needle),
  );
  const current = applied === undefined ? value : applied;
  const matchesModel = (o: Option, selection?: Selection | null) =>
    !!selection &&
    sameModel(selection, { model: o.id, profileId: o.profileId });
  const selected = (o: Option) => matchesModel(o, current);
  const pick = (o: Option, hover = false) => {
    const next: Selection = {
      model: o.id || undefined,
      profileId: o.profileId,
    };
    if (
      value.reasoningEffort &&
      efforts(agent, next, options).includes(value.reasoningEffort)
    )
      next.reasoningEffort = value.reasoningEffort;
    if (hover) return preview?.(next);
    setTyping(false);
    (commit ?? onChange)(next);
    setQuery("");
  };
  const row = (o: Option) => (
    <Action
      type="button"
      key={JSON.stringify([o.profileId, o.id])}
      className="model-row"
      aria-pressed={selected(o)}
      data-browsing={matchesModel(o, browsing) || undefined}
      onPointerEnter={(e) => {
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
        {o.profileName && <small>{o.profileName}</small>}
      </span>
      {recent.includes(o.id) && <small>{zh ? "最近使用" : "Recent"}</small>}
      {selected(o) && <Check size={16} />}
      {commit &&
        efforts(agent, { model: o.id, profileId: o.profileId }, options)
          .length > 0 && <ChevronRight size={15} />}
    </Action>
  );
  const custom =
    !!value.model && (typing || !options.some((o) => matchesModel(o, value)));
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
          onChange={(e) => setQuery(e.target.value)}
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
        {!needle && row({ id: "" })}
        {matches.map(row)}
        {needle && !matches.length && !loading && (
          <Action
            type="button"
            className="model-row"
            onClick={() =>
              pick({ id: query.trim(), profileId: value.profileId })
            }
          >
            {zh ? "使用 ID" : "Use ID"} · {query.trim()}
          </Action>
        )}
      </div>
      {(loading || failed || !options.length || provider === "claude_code") && (
        <p role="status">
          {loading
            ? zh
              ? "读取主机模型中…"
              : "Reading host models…"
            : failed
              ? zh
                ? "读取失败，可重试或输入 ID"
                : "Retry or enter a model ID."
              : !options.length
                ? zh
                  ? "可使用默认模型或输入 ID"
                  : "Use the default or enter an ID."
                : zh
                  ? "可用模型取决于账号"
                  : "Availability depends on your account."}
        </p>
      )}
      {provider === "api" && (
        <Choice
          className="manual-model"
          aria-label={zh ? "API 配置" : "API profile"}
          disabled={loading}
          value={value.profileId ?? ""}
          onChange={(e) => {
            const profile = options.find((o) => o.profileId === e.target.value);
            onChange({
              profileId: profile?.profileId,
              model: custom ? value.model : profile?.id,
            });
          }}
        >
          <option value="">
            {zh ? "默认 API 配置" : "Default API profile"}
          </option>
          {value.profileId &&
            !options.some((o) => o.profileId === value.profileId) && (
              <option disabled value={value.profileId}>
                {loading
                  ? zh
                    ? "读取中…"
                    : "Loading…"
                  : zh
                    ? "配置不可用"
                    : "Profile unavailable"}
              </option>
            )}
          {options.map((o) => (
            <option key={o.profileId} value={o.profileId}>
              {o.profileName}
            </option>
          ))}
        </Choice>
      )}
      <div className="manual-line">
        <Field
          className="manual-model"
          placeholder={zh ? "输入完整模型 ID" : "Full model ID"}
          aria-label={zh ? "自定义模型 ID" : "Custom model ID"}
          maxLength={256}
          value={custom ? value.model : ""}
          onChange={(e) => {
            setQuery("");
            setTyping(true);
            onChange({
              model: e.target.value.trim() || undefined,
              profileId: value.profileId,
            });
          }}
          onKeyDown={(e) => {
            if (
              commit &&
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.preventDefault();
              if (custom) commit(value);
            }
          }}
        />
        {commit && (
          <Action
            type="button"
            className="wb-secondary"
            onClick={() => commit(value)}
          >
            {zh ? "应用" : "Apply"}
          </Action>
        )}
      </div>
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
  const catalog = useCatalog(expanded ? props.provider : "", props.threadId);
  const choices = efforts(agent, props.value, catalog.options);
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
        <strong className="truncate">
          {props.value.model || (zh ? "助手默认" : "Agent default")}
        </strong>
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
  apply: (provider: string, v: Selection) => Promise<boolean>;
  disabled?: boolean;
  locked?: boolean;
}

export function ModelPicker({
  provider,
  threadId,
  value,
  apply,
  disabled,
  locked,
}: PickerProps) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents);
  const worktree = useWorkbenchStore((s) => s.activeWorktreeId);
  const current = agents.find((a) => a.id === provider);
  const [menu, setMenu] = useState<{
    page: Page;
    hover?: boolean;
    preview?: Selection;
    anchor: HTMLElement;
    target?: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const [pending, setPending] = useState<Selection>({});
  const target = menu?.target ?? provider;
  const agent = agents.find((a) => a.id === target);
  const catalog = useCatalog(menu?.target ?? "", threadId);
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
      reasoningEffort: value.reasoningEffort,
    });
    setMenu(menu?.anchor === anchor ? null : { page, anchor });
  };
  const commit = async (next: Selection, to = target) => {
    if (busy || blocked) return;
    if (
      provider === to &&
      sameModel(value, next) &&
      value.reasoningEffort === next.reasoningEffort
    ) {
      close();
      return;
    }
    setBusy(true);
    try {
      if (await apply(to, next)) close();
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
  const name = profile?.name || current?.label || provider;
  const model =
    value.model || profile?.model || (zh ? "默认模型" : "Default model");
  const effort = value.reasoningEffort
    ? effortLabel(zh, value.reasoningEffort)
    : current?.reasoningEfforts?.length
      ? effortLabel(zh, "")
      : "";
  const summary =
    (current?.supportsModel || value.model ? name + "/" + model : name) +
    (effort ? " " + effort : "");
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
            : summary
        }
        aria-expanded={!!menu}
        aria-controls={menu ? id : undefined}
        disabled={blocked || busy}
        onClick={(e) => toggle("agent", e.currentTarget)}
      >
        <span className="truncate">
          {name}
          {(current?.supportsModel || value.model) && (
            <>
              /<span>{model}</span>
            </>
          )}
        </span>
        {effort && <small>{effort}</small>}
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
                    className="model-row"
                    aria-pressed={a.id === provider}
                    data-browsing={menu.target === a.id || undefined}
                    onPointerEnter={(e) => {
                      if (
                        e.pointerType !== "mouse" ||
                        innerWidth < 640 ||
                        a.id === menu.target
                      )
                        return;
                      hover(() => {
                        setPending(a.id === provider ? value : {});
                        setMenu({
                          anchor: menu.anchor,
                          hover: true,
                          ...(a.supportsModel
                            ? { target: a.id, page: "model" }
                            : { page: "agent" }),
                        });
                      });
                    }}
                    onPointerLeave={cancel}
                    onClick={() => {
                      cancel();
                      if (!a.supportsModel) return void commit({}, a.id);
                      setPending(a.id === provider ? value : {});
                      setMenu({
                        anchor: menu.anchor,
                        target: a.id,
                        page: "model",
                      });
                    }}
                  >
                    <span className="model-name">
                      {a.label}
                      {a.readOnly ? (
                        <small>{zh ? "只读模式" : "Read-only"}</small>
                      ) : (
                        !a.supportsPolicy && (
                          <small>
                            {zh ? "自行管理权限" : "Agent-managed permissions"}
                          </small>
                        )
                      )}
                    </span>
                    {a.id === provider && <Check size={15} />}
                    {a.supportsModel && <ChevronRight size={15} />}
                  </Action>
                ))}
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
                  <span className="truncate">{agent?.label}</span>
                  <small>{labels.model}</small>
                </header>
                <ModelList
                  key={target}
                  provider={target}
                  value={pending}
                  applied={target === provider ? value : null}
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
