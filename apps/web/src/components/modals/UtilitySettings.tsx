import { useRef, useState, useMemo, useEffect } from "react";
import { Loader2, RefreshCw, Search } from "lucide-react";
import type { ApiProfile, UtilityModelConfig, UtilityModelTarget } from "@prism-rover/protocol";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { usePromptPredictionPrefs } from "@/store/promptPredictionPrefs";
import { ModelField } from "@/components/ui/ModelPicker";
import { Action, Choice, Field } from "../ui/Controls";
import { useSettingsEditor } from "./useSettingsEditor";
import { SettingsRow } from "./GeneralSettings";

function UtilityTargetEditor({
  zh,
  target,
  onChange,
  apiProfiles,
  cliProviders,
  disabled,
  compact,
}: {
  zh: boolean;
  target: UtilityModelTarget;
  onChange: (next: UtilityModelTarget) => void;
  apiProfiles: ApiProfile[];
  cliProviders: Array<{ id: string; label: string }>;
  disabled?: boolean;
  compact?: boolean;
}) {
  const transport = useWorkbenchStore((s) => s.transport);
  const [probed, setProbed] = useState<string[]>([]);
  const [probing, setProbing] = useState(false);
  const [filter, setFilter] = useState("");

  const [probeError, setProbeError] = useState(false);
  const sequence = useRef(0);
  const profile = apiProfiles.find((p) => p.id === target.profileId);
  useEffect(() => {
    setProbed([]);
    setProbing(false);
    setProbeError(false);
    setFilter("");
    return () => {
      sequence.current++;
    };
  }, [target.mode, target.profileId, transport, profile?.updatedAt, disabled]);

  const loadModels = async () => {
    if (!profile || disabled || probing) return;
    const id = ++sequence.current;
    const current = () =>
      id === sequence.current && transport === useWorkbenchStore.getState().transport;
    setProbing(true);
    setProbeError(false);
    try {
      const result = await transport.call("provider.probeProfileModels", { id: profile.id });
      if (!current()) return;
      const list = result.ok ? result.models : [];
      setProbed(list);
      setProbeError(!list.length);
    } catch {
      if (current()) {
        setProbed([]);
        setProbeError(true);
      }
    } finally {
      if (current()) setProbing(false);
    }
  };

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return probed;
    return probed.filter((m) => m.toLowerCase().includes(q));
  }, [probed, filter]);

  const label = compact
    ? zh
      ? "单独指定来源"
      : "Override source"
    : zh
      ? "处理方式"
      : "Processing";
  return (
    <div className={compact ? "space-y-2" : "space-y-2.5"}>
      <SettingsRow
        label={label}
        detail={
          target.mode === "local"
            ? zh
              ? "使用主机内置规则，不消耗额度。"
              : "Local rules use no tokens."
            : profile?.baseUrl
        }
      >
        <Choice
          disabled={disabled}
          aria-label={label}
          value={target.mode}
          onChange={(e) => {
            if (e.target.value === "api") {
              const p = apiProfiles[0];
              onChange({
                mode: "api",
                provider: "api",
                profileId: p?.id,
                model: p?.model || undefined,
              });
            } else if (e.target.value === "cli") {
              onChange({ mode: "cli", provider: cliProviders[0]?.id });
            } else onChange({ mode: "local" });
          }}
        >
          <option value="local">{zh ? "本地规则" : "Local rules"}</option>
          <option value="api">{zh ? "API 配置" : "API profile"}</option>
          <option value="cli">{zh ? "CLI 助手" : "CLI assistant"}</option>
        </Choice>
      </SettingsRow>
      {target.mode === "api" && (
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-[13px] text-[var(--text-secondary)]">
              <span>{zh ? "API Profile" : "API Profile"}</span>
              <Choice
                disabled={disabled}
                value={target.profileId ?? ""}
                onChange={(e) => {
                  const pid = e.target.value;
                  const prof = apiProfiles.find((p) => p.id === pid);
                  onChange({
                    mode: "api",
                    provider: "api",
                    profileId: pid || undefined,
                    model: prof?.model || undefined,
                  });
                }}
              >
                <option value="">{zh ? "选择 API Profile…" : "Select API Profile…"}</option>
                {apiProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.model ? ` (${p.model})` : ""}
                  </option>
                ))}
              </Choice>
            </label>
            <label className="space-y-1 text-[13px] text-[var(--text-secondary)]">
              <span className="flex items-center justify-between gap-1">
                <span>{zh ? "模型（可点选或留空自动）" : "Model (pick or auto)"}</span>
                {probing && <Loader2 size={11} className="animate-spin text-[var(--accent-sky)]" />}
              </span>
              <Field
                disabled={disabled}
                value={target.model ?? ""}
                onChange={(e) =>
                  onChange({
                    ...target,
                    mode: "api",
                    provider: "api",
                    model: e.target.value || undefined,
                  })
                }
                placeholder={
                  zh
                    ? "留空则使用该 Profile 默认/首个模型"
                    : "Optional — defaults to profile/first model"
                }
                className="font-mono-num text-[13px]"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Action
              type="button"
              disabled={disabled || !profile || probing}
              onClick={() => void loadModels()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-canvas)] px-2 py-1 text-xs"
            >
              <RefreshCw size={13} />
              {zh ? "读取此端点的模型" : "Load models from endpoint"}
            </Action>
            {probeError && (
              <span role="status" className="text-[13px]">
                {zh
                  ? "未读到模型，可以手动填写。"
                  : "No models returned. You can enter an ID above."}
              </span>
            )}
          </div>
          {probed.length > 0 && (
            <div className="space-y-1.5">
              <div className="relative">
                <Search
                  size={12}
                  className="pointer-events-none absolute top-2 left-2 text-[var(--text-muted)]"
                />
                <Field
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder={
                    zh
                      ? `筛选已探测的 ${probed.length} 个模型…`
                      : `Filter ${probed.length} detected models…`
                  }
                  className="w-full py-1 pl-6 text-[13px]"
                />
              </div>
              <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                {filteredModels.slice(0, 40).map((mid) => (
                  <Action
                    key={mid}
                    type="button"
                    disabled={disabled}
                    onClick={() =>
                      onChange({
                        ...target,
                        mode: "api",
                        provider: "api",
                        model: mid,
                      })
                    }
                    className={`font-mono-num rounded border px-1.5 py-0.5 text-[13px] ${
                      (target.model ?? "") === mid
                        ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {mid}
                  </Action>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {target.mode === "cli" && (
        <div className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 sm:grid-cols-2">
          <label className="space-y-1 text-[13px] text-[var(--text-secondary)]">
            <span>{zh ? "CLI 引擎" : "CLI Provider"}</span>
            <Choice
              disabled={disabled}
              value={target.provider ?? ""}
              onChange={(e) =>
                onChange({
                  mode: "cli",
                  provider: e.target.value,
                  model: undefined,
                })
              }
            >
              {!cliProviders.some((c) => c.id === target.provider) && (
                <option value={target.provider ?? ""}>
                  {zh ? "选择支持的 CLI" : "Select a supported CLI"}
                </option>
              )}
              {cliProviders.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </Choice>
          </label>
          <div className="space-y-1 text-[13px] text-[var(--text-secondary)]">
            <span className="block">
              {zh ? "轻量模型（可选）" : "Lightweight model (optional)"}
            </span>
            <ModelField
              provider={target.provider ?? cliProviders[0]?.id ?? "codex"}
              value={{ model: target.model }}
              onChange={(sel) =>
                onChange({
                  ...target,
                  mode: "cli",
                  provider: target.provider ?? cliProviders[0]?.id ?? "codex",
                  model: sel.model,
                })
              }
              hideEffort
              compact
              label=""
              disabled={disabled}
            />
          </div>
        </div>
      )}
    </div>
  );
}

const cliProviders = [
  { id: "codex", label: "Codex" },
  { id: "claude_code", label: "Claude Code" },
];

function normalize(value?: UtilityModelConfig): UtilityModelConfig {
  const target = (t?: UtilityModelTarget): UtilityModelTarget =>
    t?.mode === "api"
      ? { mode: t.mode, provider: "api", profileId: t.profileId, model: t.model || undefined }
      : t?.mode === "cli"
        ? { mode: t.mode, provider: t.provider, model: t.model || undefined }
        : { mode: "local" };
  return {
    ...target(value),
    autoTitleEnabled: value?.autoTitleEnabled ?? true,
    promptPredictionEnabled: value?.promptPredictionEnabled ?? true,
    titleOverride: value?.titleOverride ? target(value.titleOverride) : null,
    predictionOverride: value?.predictionOverride ? target(value.predictionOverride) : null,
  };
}

export function UtilityModelSection({ zh }: { zh: boolean }) {
  const t = (a: string, b: string) => (zh ? a : b);
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const rules = useV2Store((s) => s.policyRules);
  const refresh = useV2Store((s) => s.refreshPolicyRules);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const transport = useWorkbenchStore((s) => s.transport);
  const [edit, begin] = useState<{
    revision?: string;
    base: UtilityModelConfig;
    draft: UtilityModelConfig;
  }>();
  const [saving, setSaving] = useState(false);
  const [error, fail] = useState(false);
  const [allowed, confirm] = useState("");
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const cfg = edit?.draft ?? normalize(rules?.utilityModel);
  const dirty = !!edit;
  const stale = !!edit && (!rules || edit.revision !== rules.revision);
  const unavailable = [cfg, cfg.titleOverride, cfg.predictionOverride].some(
    (x) =>
      (x?.mode === "api" && !apiProfiles.some((p) => p.id === x.profileId)) ||
      (x?.mode === "cli" && !cliProviders.some((c) => c.id === x.provider)) ||
      !!(x?.model && (/\s/.test(x.model) || x.model.length > 256)),
  );
  const update = (partial: Partial<UtilityModelConfig>) => {
    const base = edit?.base ?? normalize(rules?.utilityModel);
    const draft = normalize({ ...cfg, ...partial });
    begin(
      JSON.stringify(draft) === JSON.stringify(base)
        ? undefined
        : { revision: edit ? edit.revision : rules?.revision, base, draft },
    );
    confirm("");
    fail(false);
  };
  const cancel = () => {
    begin(undefined);
    confirm("");
    fail(false);
  };
  const destinations = [
    cfg.autoTitleEnabled && (cfg.titleOverride ?? cfg),
    cfg.promptPredictionEnabled && (cfg.predictionOverride ?? cfg),
  ].flatMap((x) => {
    if (!x || x.mode === "local") return [];
    const p = apiProfiles.find((p) => p.id === x.profileId);
    const name =
      x.mode === "api"
        ? p?.name + " · " + p?.baseUrl
        : cliProviders.find((c) => c.id === x.provider)?.label;
    return [{ name: [name, x.model].filter(Boolean).join(" / "), version: p?.updatedAt }];
  });
  const scope = JSON.stringify(destinations);
  const consent = dirty && destinations.length > 0 && !unavailable;
  const ready =
    dirty && !!rules && !stale && !saving && !unavailable && (!consent || allowed === scope);
  const disabled = !rules || saving;
  async function save() {
    const current = () => {
      const s = useWorkbenchStore.getState();
      return (
        s.canManageAgents &&
        s.access === "control" &&
        s.transport === transport &&
        s.activeNodeId === host
      );
    };
    if (!ready || !current() || !edit) return false;
    setSaving(true);
    fail(false);
    try {
      const result = await transport.call("usage.setBudget", {
        revision: edit.revision,
        utilityModel: {
          ...cfg,
          provider: cfg.provider ?? "",
          profileId: cfg.profileId ?? "",
          model: cfg.model ?? "",
        },
      });
      if (!result.saved) throw Error();
      if (!current()) return false;
      const prefs = usePromptPredictionPrefs.getState();
      prefs.setEnabled(cfg.promptPredictionEnabled);
      prefs.setModelEnhanced(
        cfg.promptPredictionEnabled && (cfg.predictionOverride?.mode ?? cfg.mode) !== "local",
      );
      cancel();
      await refresh();
      if (!current()) return false;
      useWorkbenchStore
        .getState()
        .showToast(t("已保存标题与输入建议", "Title and suggestion settings saved"), "success");
      return true;
    } catch {
      if (current()) {
        fail(true);
        void refresh();
      }
      return false;
    } finally {
      setSaving(false);
    }
  }
  const heading = t("标题与输入建议", "Titles and suggestions");
  useSettingsEditor(dirty || saving, {
    label: heading,
    busy: saving,
    save: ready ? save : undefined,
    discard: cancel,
  });
  const targetEditor = (
    target: UtilityModelTarget,
    onChange: (next: UtilityModelTarget) => void,
    compact = false,
  ) => (
    <UtilityTargetEditor
      {...{ zh, apiProfiles, cliProviders, target, onChange, disabled, compact }}
    />
  );
  const toggle = (label: string, on: boolean, change: (on: boolean) => void) => (
    <Action
      type="button"
      className="settings-toggle"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={() => change(!on)}
    />
  );
  const title = t("自动生成会话标题", "Automatic chat titles");
  const suggest = t("预测下一条输入", "Prompt suggestions");
  return (
    <section data-testid="utility-model-section">
      <h2>{heading}</h2>
      {targetEditor(cfg, ({ mode, provider, profileId, model }) =>
        update({ mode, provider, profileId, model }),
      )}
      <SettingsRow
        label={title}
        detail={t("保留手动修改的标题。", "Keeps your manually edited titles.")}
      >
        {toggle(title, cfg.autoTitleEnabled, (v) => update({ autoTitleEnabled: v }))}
      </SettingsRow>
      <SettingsRow label={suggest}>
        {toggle(suggest, cfg.promptPredictionEnabled, (v) =>
          update({ promptPredictionEnabled: v }),
        )}
      </SettingsRow>
      <details className="settings-advanced">
        <summary>
          {t("为标题或输入建议单独选择模型", "Use different models for each feature")}
        </summary>
        {(["titleOverride", "predictionOverride"] as const).map((key, i) => {
          const label = i
            ? t("单独选择输入建议模型", "Override suggestions")
            : t("单独选择标题模型", "Override titles");
          const value = cfg[key];
          return (
            <div key={key}>
              <SettingsRow label={label}>
                {toggle(label, !!value, (on) => update({ [key]: on ? { mode: "local" } : null }))}
              </SettingsRow>
              {value && targetEditor(value, (v) => update({ [key]: v }), true)}
            </div>
          );
        })}
      </details>
      {consent && (
        <label className="settings-disclosure">
          <input
            type="checkbox"
            checked={allowed === scope}
            disabled={disabled}
            onChange={(e) => confirm(e.target.checked ? scope : "")}
          />
          {t(
            "同意向以下模型发送相关对话片段以生成标题或输入建议，可能产生费用。",
            "Allow conversation excerpts to be sent for titles or suggestions. Charges may apply.",
          )}{" "}
          {[...new Set(destinations.map((d) => d.name))].join(", ")}
        </label>
      )}
      {unavailable && (
        <p role="alert">
          {t(
            "来源或模型 ID 不可用。请检查分项配置或选择本地规则。",
            "Check the provider, model ID and overrides, or use local rules.",
          )}
        </p>
      )}
      {(stale || error || !rules) && (
        <div role="alert">
          {stale
            ? t(
                "主机策略已变化。取消编辑可载入主机版本。",
                "Host policy changed. Cancel editing to load the host version.",
              )
            : t("未能确认主机配置。", "Could not confirm the host configuration.")}
          <Action disabled={saving} onClick={() => void refresh()} className="wb-secondary">
            {t("刷新", "Refresh")}
          </Action>
        </div>
      )}
      {(dirty || saving) && (
        <footer className="profile-actions">
          <Action disabled={saving} className="wb-secondary" onClick={cancel}>
            {t("取消", "Cancel")}
          </Action>
          <Action disabled={!ready} className="wb-primary" onClick={() => void save()}>
            {t("保存", "Save")}
          </Action>
        </footer>
      )}
    </section>
  );
}
