import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Blocks,
  CheckCircle2,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  KeyRound,
  Layers3,
  Loader2,
  Mic,
  Monitor,
  Moon,
  Palette,
  PanelLeft,
  Play,
  Plus,
  Puzzle,
  Power as PowerIcon,
  RefreshCw,
  Save,
  Search,
  Server,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Sparkles,
  Stethoscope,
  Sun,
  Terminal,
  Trash2,
  Wifi,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import type {
  ApiProfile,
  ApiProfileProtocol,
  CoordPairingToken,
  McpPoolSnapshot,
  SpeechDictationConfig,
  UtilityModelConfig,
  UtilityModelTarget,
} from "@prism-rover/protocol";
import { Checkbox, Dialog } from "@crackrammer/prism-design-react";
import { PluginSettings } from "../plugins/PluginSettings";
import { ExtensionAccess } from "@/platform/Access";
import { Outlet } from "@/platform/Outlet";
import { features } from "@/platform/workspaces";
import {
  platform,
  type DeviceIdentitySummary,
  type StunProbeResult,
} from "@/platform";
import {useAttention} from "@/store/attention";
import {modeFor} from "@/store/attention.logic";
import { Action, Choice, Field } from "@/components/ui/Controls";
import { ModelField } from "@/components/ui/ModelPicker";
import { EngineCard } from "../Automation";
import { AgentSettings } from "./AgentSettings";
import { AppearancePanel } from "./AppearancePanel";
import { EnvironmentDoctorPanel } from "./EnvironmentDoctorPanel";
import { ModelSettings } from "./ModelSettings";
import { ManageDevices } from "./HostDevices";
import { Power, Sessions } from "./SessionSettings";
import { Shortcuts } from "./Shortcuts";
import { SkillsMcpHubPanel } from "./SkillsMcpHubPanel";
import { TelemetryPolicyTab } from "./TelemetryPolicyTab";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
import { chooseDelivery, useOutbox } from "@/store/outbox";
import { usePromptPredictionPrefs } from "@/store/promptPredictionPrefs";
import {QuotaWindows} from "@/components/workspaces/QuotaWindows";
import { useV2Store } from "@/store/useV2Store";
import {
  useT,
  useWorkbenchStore,
} from "@/store/useWorkbenchStore";
import { useResolvedTheme, type ThemePreference } from "@/theme/useTheme";

export type SettingsGroup =
  | "general"
  | "models"
  | "skills"
  | "plugins"
  | "policy"
  | "host"
  | "doctor";

export function normalizeSettingsGroup(raw?: string): SettingsGroup {
  switch (raw) {
    case "general":
    case "appearance":
    case "shortcuts":
    case "sessions":
    case "archive":
    case "schedules":
      return "general";
    case "models":
    case "profiles":
    case "agents":
      return "models";
    case "plugins":
      return "plugins";
    case "skills":
    case "extensions":
      return "skills";
    case "policy":
    case "guardrails":
    case "budget":
      return "policy";
    case "host":
    case "coord":
    case "ssh":
    case "local":
      return "host";
    case "doctor":
      return "doctor";
    default:
      return "general";
  }
}

const CANONICAL_PROTOCOL_URL: Record<ApiProfileProtocol, string> = {
  openai_compat: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
};

interface ApiPreset {
  id: string;
  label: string;
  protocol: ApiProfileProtocol;
  baseUrl: string;
}

const API_PROVIDER_PRESETS: readonly ApiPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    protocol: "openai_compat",
    baseUrl: "https://api.openai.com/v1",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
  },
  {
    id: "gemini",
    label: "Gemini",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    protocol: "openai_compat",
    baseUrl: "https://api.deepseek.com/v1",
  },
  {
    id: "ollama",
    label: "Ollama",
    protocol: "openai_compat",
    baseUrl: "http://127.0.0.1:11434/v1",
  },
];

const KNOWN_DEFAULT_URLS = new Set<string>([
  ...Object.values(CANONICAL_PROTOCOL_URL),
  ...API_PROVIDER_PRESETS.map((p) => p.baseUrl),
]);

const KNOWN_PRESET_NAMES = new Set<string>(
  API_PROVIDER_PRESETS.map((p) => p.label.toLowerCase()),
);

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

interface ProfileTestBanner {
  ok: boolean;
  rttMs: number;
  statusCode: number;
  modelListed?: boolean;
  modelsCount?: number;
  suggestedModel?: string;
  model?: string;
  message: string;
}

// ============================================================================
// Sub-component: Speech Dictation Config (moved into Settings → general)
// ============================================================================
function SpeechConfigCard({ zh }: { zh: boolean }) {
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const profiles = useWorkbenchStore((s) => s.apiProfiles);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const [speechCfg, setSpeechCfg] = useState<SpeechDictationConfig | null>(
    null,
  );

  useEffect(() => {
    let alive = true;
    void useWorkbenchStore
      .getState()
      .transport.call("speech.getConfig", undefined)
      .then((cfg) => {
        if (alive) setSpeechCfg(cfg);
      })
      .catch(() => {
        // ignore if unavailable
      });
    return () => {
      alive = false;
    };
  }, []);

  const updateSpeech = async (next: SpeechDictationConfig) => {
    if (readOnly) return;
    try {
      const saved = await useWorkbenchStore
        .getState()
        .transport.call("speech.setConfig", next);
      setSpeechCfg(saved);
      showToast(
        zh ? "已保存语音听写配置" : "Speech dictation config saved",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  if (!speechCfg) return null;
  const openaiProfiles = profiles.filter((p) => p.protocol === "openai_compat");

  return (
    <div
      id="settings-speech"
      className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs"
    >
      <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
        <Mic size={14} className="text-[var(--accent-sky)]" />
        <span>
          {zh
            ? "语音听写与口语清洗"
            : "Voice Dictation & Speech Glossary"}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Choice
          disabled={readOnly}
          value={speechCfg.mode}
          onChange={(e) =>
            void updateSpeech({
              ...speechCfg,
              mode: e.target.value as SpeechDictationConfig["mode"],
            })
          }
        >
          <option value="hybrid">
            {zh ? "混合双模（优先端侧）" : "Hybrid (Web Speech + Whisper)"}
          </option>
          <option value="web_speech">
            {zh ? "仅端侧 Web Speech" : "Web Speech only"}
          </option>
          <option value="whisper_api">
            {zh ? "仅 Whisper API 转写" : "Whisper API only"}
          </option>
        </Choice>

        <Choice
          disabled={readOnly}
          value={speechCfg.whisperProfileId}
          onChange={(e) =>
            void updateSpeech({
              ...speechCfg,
              whisperProfileId: e.target.value,
            })
          }
        >
          <option value="">
            {zh ? "选择 Whisper API Profile…" : "Select Whisper API Profile…"}
          </option>
          {openaiProfiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Choice>

        <Field
          disabled={readOnly}
          value={speechCfg.whisperModel}
          onChange={(e) =>
            setSpeechCfg({ ...speechCfg, whisperModel: e.target.value })
          }
          onBlur={() => void updateSpeech(speechCfg)}
          placeholder="whisper-1"
          className="font-mono-num rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px]"
        />
      </div>
      <label className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
        <span>
          {zh
            ? "自动清洗中英文口语废话并纠偏技术词汇（PrismRover / Worktree / WebRTC / DTLS 等）"
            : "Clean CN/EN filler words and normalize technical glossary"}
        </span>
        <Checkbox
          wrapLabel={false}
          disabled={readOnly}
          checked={speechCfg.fillerCleanup}
          onChange={(e) =>
            void updateSpeech({
              ...speechCfg,
              fillerCleanup: e.target.checked,
            })
          }
        />
      </label>
    </div>
  );
}

// ============================================================================
// Sub-component: Auxiliary Summary Model Section (Settings → models Section B)
// ============================================================================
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
    return () => { sequence.current++; };
  }, [target.mode, target.profileId, transport, profile?.updatedAt, disabled]);

  const loadModels = async () => {
    if (!profile || disabled || probing) return;
    const id = ++sequence.current;
    const current = () => id === sequence.current &&
      transport === useWorkbenchStore.getState().transport;
    setProbing(true);
    setProbeError(false);
    try {
      const result = await transport.call("provider.probeProfileModels", {id:profile.id});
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

  const modes: Array<{ id: UtilityModelTarget["mode"]; label: string }> = [
    {
      id: "local",
      label: zh ? "零 Token 本地规则 (local)" : "Zero-Token Local (local)",
    },
    {
      id: "api",
      label: zh ? "指定 API Profile (api)" : "API Profile Model (api)",
    },
    {
      id: "cli",
      label: zh ? "轻量 CLI 模型 (cli)" : "Lightweight CLI (cli)",
    },
  ];

  return (
    <div className={compact ? "space-y-2" : "space-y-2.5"}>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        {modes.map((m) => {
          const active = target.mode === m.id;
          return (
            <Action
              key={m.id}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              onClick={() => {
                if (m.id === "local") {
                  onChange({ mode: "local" });
                } else if (m.id === "api") {
                  const firstProf =
                    apiProfiles.find((p) => p.id === target.profileId) ??
                    apiProfiles[0];
                  onChange({
                    mode: "api",
                    provider: "api",
                    profileId: firstProf?.id ?? "",
                    model: target.profileId === firstProf?.id
                      ? target.model
                      : firstProf?.model || undefined,
                  });
                } else {
                  const firstCli =
                    cliProviders.find((c) => c.id === target.provider)?.id ??
                    cliProviders[0]?.id ??
                    "codex";
                  onChange({
                    mode: "cli",
                    provider: firstCli,
                    model:
                      target.provider === firstCli ? target.model : undefined,
                  });
                }
              }}
              className={`rounded-lg border px-2.5 py-1.5 text-left text-[11.5px] font-medium transition-colors ${
                active
                  ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/12 text-[var(--text-primary)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              {m.label}
            </Action>
          );
        })}
      </div>

      {target.mode === "api" && (
        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-[11px] text-[var(--text-secondary)]">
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
                <option value="">
                  {zh ? "选择 API Profile…" : "Select API Profile…"}
                </option>
                {apiProfiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.model ? ` (${p.model})` : ""}
                  </option>
                ))}
              </Choice>
            </label>
            <label className="space-y-1 text-[11px] text-[var(--text-secondary)]">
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
                className="font-mono-num text-[11.5px]"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Action type="button" disabled={disabled || !profile || probing}
              onClick={() => void loadModels()}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-canvas)] px-2 py-1 text-xs">
              <RefreshCw size={13} />
              {zh ? "读取此端点的模型" : "Load models from endpoint"}
            </Action>
            {probeError && <span role="status" className="text-[11px]">
              {zh ? "未读到模型，可以手动填写。" : "No models returned. You can enter an ID above."}
            </span>}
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
                  className="w-full py-1 pl-6 text-[11px]"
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
                    className={`font-mono-num rounded border px-1.5 py-0.5 text-[10.5px] ${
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
          <label className="space-y-1 text-[11px] text-[var(--text-secondary)]">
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
                <option value={target.provider ?? ""}>{zh ? "选择支持的 CLI" : "Select a supported CLI"}</option>
              )}
              {cliProviders.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </Choice>
          </label>
          <div className="space-y-1 text-[11px] text-[var(--text-secondary)]">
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
              allowManual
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

function UtilityModelSection({ zh }: { zh: boolean }) {
  const readOnly = useWorkbenchStore((s) => s.access !== "control" || !s.canManageAgents);
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const showToast = useWorkbenchStore((s) => s.showToast);
  const policyRules = useV2Store((s) => s.policyRules);
  const refreshPolicyRules = useV2Store((s) => s.refreshPolicyRules);
  const setPredEnabled = usePromptPredictionPrefs((s) => s.setEnabled);
  const setPredModelEnhanced = usePromptPredictionPrefs(
    (s) => s.setModelEnhanced,
  );

  const [cfg, setCfg] = useState<UtilityModelConfig>({
    mode: "local",
    autoTitleEnabled: true,
    promptPredictionEnabled: true,
    titleOverride: null,
    predictionOverride: null,
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void refreshPolicyRules();
  }, [refreshPolicyRules]);

  useEffect(() => {
    if (!policyRules?.utilityModel) return;
    setCfg({
      mode: policyRules.utilityModel.mode ?? "local",
      provider: policyRules.utilityModel.provider,
      profileId: policyRules.utilityModel.profileId,
      model: policyRules.utilityModel.model,
      autoTitleEnabled: policyRules.utilityModel.autoTitleEnabled ?? true,
      promptPredictionEnabled:
        policyRules.utilityModel.promptPredictionEnabled ?? true,
      titleOverride: policyRules.utilityModel.titleOverride ?? null,
      predictionOverride: policyRules.utilityModel.predictionOverride ?? null,
    });
  }, [policyRules?.utilityModel]);

  // Only these providers implement a non-interactive JSON utility runner.
  const cliProviders = [
    { id: "codex", label: "Codex" },
    { id: "claude_code", label: "Claude Code" },
  ];
  const unavailable = [cfg, cfg.titleOverride, cfg.predictionOverride].some(
    (t) => (t?.mode === "api" && !apiProfiles.some((p) => p.id === t.profileId)) ||
      (t?.mode === "cli" && !cliProviders.some((c) => c.id === t.provider)),
  );

  const handleSave = async () => {
    if (readOnly || unavailable || saving || !policyRules) return;
    const {transport,activeNodeId}=useWorkbenchStore.getState();
    const current=()=>transport===useWorkbenchStore.getState().transport &&
      activeNodeId===useWorkbenchStore.getState().activeNodeId;
    setSaving(true);
    try {
      const payload: UtilityModelConfig = {
        mode: cfg.mode,
        provider: cfg.mode === "local" ? undefined : cfg.provider,
        profileId: cfg.mode === "api" ? cfg.profileId || undefined : undefined,
        model: cfg.mode === "local" ? undefined : cfg.model || undefined,
        autoTitleEnabled: cfg.autoTitleEnabled,
        promptPredictionEnabled: cfg.promptPredictionEnabled,
        titleOverride: cfg.titleOverride ?? null,
        predictionOverride: cfg.predictionOverride ?? null,
      };
      await transport.call("usage.setBudget", {
        revision:policyRules.revision,
        utilityModel:{...payload,provider:payload.provider??"",profileId:payload.profileId??"",model:payload.model??""},
      });
      if(!current())return;
      await refreshPolicyRules();
      if(!current())return;
      // Keep local composer prediction prefs aligned with daemon policy
      setPredEnabled(payload.promptPredictionEnabled);
      const effectivePredMode =
        payload.predictionOverride?.mode ?? payload.mode;
      setPredModelEnhanced(
        payload.promptPredictionEnabled && effectivePredMode !== "local",
      );
      showToast(
        zh ? "已保存辅助总结模型设置" : "Saved auxiliary utility model settings",
        "success",
      );
    } catch (err) {
      if(current()) showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const sharedTarget: UtilityModelTarget = {
    mode: cfg.mode,
    provider: cfg.provider,
    profileId: cfg.profileId,
    model: cfg.model,
  };

  return (
    <section
      data-testid="utility-model-section"
      className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
            <Sparkles size={14} className="text-[var(--accent-violet)]" />
            <span>
              {zh
                ? "辅助总结模型（标题整理 & 输入预测）"
                : "Auxiliary Utility Model (Auto-Title & Prediction)"}
            </span>
          </div>
          <p className="text-[11px] text-[var(--text-muted)]">
            {zh
              ? "默认在本地生成标题和输入建议。选择 API 或 CLI 后，会把相关对话片段发送给所选模型并消耗额度。"
              : "Titles and suggestions use local rules by default. API and CLI modes share excerpts of your conversation with the selected model and may incur charges."}
          </p>
        </div>
        {!readOnly && (
          <Action
            type="button"
            disabled={saving || !policyRules || unavailable}
            onClick={() => void handleSave()}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-50"
          >
            {saving ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Save size={12} />
            )}
            <span>{zh ? "保存配置" : "Save"}</span>
          </Action>
        )}
      </div>

      {unavailable && <p role="alert" className="text-xs text-[var(--accent-amber)]">
        {zh ? "请选择可用的辅助模型来源，或改用本地规则。来源缺失时只使用本地规则。" :
          "Choose an available utility provider or switch to local rules. Missing providers use local rules only."}
      </p>}
      <UtilityTargetEditor
        zh={zh}
        target={sharedTarget}
        disabled={readOnly}
        apiProfiles={apiProfiles}
        cliProviders={cliProviders}
        onChange={(next) =>
          setCfg((prev) => ({
            ...prev,
            mode: next.mode,
            provider: next.provider,
            profileId: next.profileId,
            model: next.model,
          }))
        }
      />

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
          <span>
            <strong className="block font-medium text-[var(--text-primary)]">
              {zh ? "会话标题自动整理" : "Auto-summarize thread titles"}
            </strong>
            <small className="text-[10.5px] text-[var(--text-muted)]">
              {zh
                ? "自动精炼未手动改名的会话标题"
                : "Refine unlocked thread titles automatically"}
            </small>
          </span>
          <Checkbox
            wrapLabel={false}
            disabled={readOnly}
            checked={cfg.autoTitleEnabled}
            onChange={(e) =>
              setCfg((prev) => ({
                ...prev,
                autoTitleEnabled: e.target.checked,
              }))
            }
          />
        </label>

        <label className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
          <span>
            <strong className="block font-medium text-[var(--text-primary)]">
              {zh ? "输入框灰色预测" : "Ghost-text prompt prediction"}
            </strong>
            <small className="text-[10.5px] text-[var(--text-muted)]">
              {zh
                ? "空闲时在输入框展示下一步建议，按 Tab 采纳"
                : "Show contextual Tab-to-accept suggestions"}
            </small>
          </span>
          <Checkbox
            wrapLabel={false}
            disabled={readOnly}
            checked={cfg.promptPredictionEnabled}
            onChange={(e) =>
              setCfg((prev) => ({
                ...prev,
                promptPredictionEnabled: e.target.checked,
              }))
            }
          />
        </label>
      </div>

      {/* Optional per-task overrides */}
      <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        <summary className="cursor-pointer text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
          {zh
            ? "按任务单独覆盖（标题整理 / 输入预测，可选）"
            : "Per-task overrides (Auto-title / Prompt prediction, optional)"}
        </summary>
        <div className="mt-2.5 space-y-3">
          {/* Title override */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                {zh ? "标题整理覆盖" : "Title summarization override"}
              </span>
              <Action
                type="button"
                disabled={readOnly}
                onClick={() =>
                  setCfg((prev) => ({
                    ...prev,
                    titleOverride: prev.titleOverride ? null : { mode: "local" },
                  }))
                }
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {cfg.titleOverride
                  ? zh
                    ? "恢复跟随共享设置"
                    : "Inherit shared"
                  : zh
                    ? "自定义覆盖"
                    : "Customize"}
              </Action>
            </div>
            {cfg.titleOverride && (
              <UtilityTargetEditor
                zh={zh}
                compact
                disabled={readOnly}
                target={cfg.titleOverride}
                apiProfiles={apiProfiles}
                cliProviders={cliProviders}
                onChange={(next) =>
                  setCfg((prev) => ({ ...prev, titleOverride: next }))
                }
              />
            )}
          </div>

          {/* Prediction override */}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                {zh ? "输入预测覆盖" : "Prompt prediction override"}
              </span>
              <Action
                type="button"
                disabled={readOnly}
                onClick={() =>
                  setCfg((prev) => ({
                    ...prev,
                    predictionOverride: prev.predictionOverride
                      ? null
                      : { mode: "local" },
                  }))
                }
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {cfg.predictionOverride
                  ? zh
                    ? "恢复跟随共享设置"
                    : "Inherit shared"
                  : zh
                    ? "自定义覆盖"
                    : "Customize"}
              </Action>
            </div>
            {cfg.predictionOverride && (
              <UtilityTargetEditor
                zh={zh}
                compact
                disabled={readOnly}
                target={cfg.predictionOverride}
                apiProfiles={apiProfiles}
                cliProviders={cliProviders}
                onChange={(next) =>
                  setCfg((prev) => ({ ...prev, predictionOverride: next }))
                }
              />
            )}
          </div>
        </div>
      </details>
    </section>
  );
}

// ============================================================================
// Sub-component: Passive 429 Rate-Limit Guard (Settings → policy)
// ============================================================================
// ============================================================================
// Sub-component: Shared MCP Pool & Worktree Disk Cleanup (Settings → doctor)
// ============================================================================
function McpPoolAndCleanupCard({ zh }: { zh: boolean }) {
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const [mcpPool, setMcpPool] = useState<McpPoolSnapshot | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  const loadPool = useCallback(async () => {
    try {
      const pool = await useWorkbenchStore
        .getState()
        .transport.call("mcp.poolStatus", undefined);
      setMcpPool(pool);
    } catch {
      // ignore if offline
    }
  }, []);

  useEffect(() => {
    void loadPool();
  }, [loadPool]);

  return (
    <section className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <Cpu size={14} className="text-[var(--accent-sky)]" />
          <span>
            {zh
              ? "共享 MCP 进程池与 Worktree 磁盘清理"
              : "Shared MCP Process Pool & Worktree Disk Cleanup"}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Action
            type="button"
            onClick={() => void loadPool()}
            aria-label={zh ? "刷新 MCP 进程池" : "Refresh MCP pool"}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw size={12} />
          </Action>
          <Action
            type="button"
            onClick={() => setCleanupOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <HardDrive size={12.5} />
            <span>
              {zh ? "Worktree 空间分析与安全清理" : "Worktree Disk Space & Cleanup"}
            </span>
          </Action>
        </div>
      </div>

      {mcpPool && mcpPool.entries.length > 0 ? (
        <div className="space-y-1.5">
          {mcpPool.entries.map((entry) => (
            <div
              key={entry.fingerprint}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 font-mono-num text-[11px]"
            >
              <div>
                <span className="font-medium text-[var(--text-primary)]">
                  {entry.name}
                </span>{" "}
                <span className="text-[var(--text-muted)]">
                  ({entry.state}
                  {entry.pid ? ` · pid ${entry.pid}` : ""} ·{" "}
                  {entry.totalRequests} reqs)
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  disabled={readOnly}
                  onClick={async () => {
                    await useWorkbenchStore
                      .getState()
                      .transport.call("mcp.poolRestart", {
                        fingerprint: entry.fingerprint,
                      });
                    await loadPool();
                  }}
                  className="rounded border border-[var(--border-subtle)] px-2 py-0.5 text-[10.5px]"
                >
                  {zh ? "重启" : "Restart"}
                </Action>
                <Action
                  type="button"
                  disabled={readOnly}
                  onClick={async () => {
                    await useWorkbenchStore
                      .getState()
                      .transport.call("mcp.poolEvict", {
                        fingerprint: entry.fingerprint,
                      });
                    await loadPool();
                  }}
                  aria-label={zh ? "停止进程" : "Evict MCP process"}
                  className="rounded border border-[var(--accent-rose)]/40 p-1 text-[var(--accent-rose)]"
                >
                  <Trash2 size={11} />
                </Action>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-[11px] text-[var(--text-muted)]">
          {zh
            ? "当前无常驻共享 MCP 子进程（多 Worktree/竞速调用同配置 MCP 时自动按 sha256 复用并自带 10s 失败熔断）。"
            : "No active shared MCP processes yet. Identical MCP configs share one stdio process with 10s failed-start circuit breaking."}
        </p>
      )}

      <WorktreeCleanupModal
        open={cleanupOpen}
        onClose={() => setCleanupOpen(false)}
      />
    </section>
  );
}

// ============================================================================
// Outer Zero-Hook Early-Return Shell
// ============================================================================
export function SettingsManagementModal({
  initialTab,
}: { initialTab?: string } = {}) {
  const open = useWorkbenchStore((s) => s.settingsOpen);
  if (!open) return null;
  return <SettingsModalBody initialTab={initialTab} />;
}

// ============================================================================
// Inner Body (Mounted only while Settings dialog is open)
// ============================================================================
function SettingsModalBody({ initialTab }: { initialTab?: string }) {
  const delivery = useOutbox((s) => s.delivery);
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const zh = locale === "zh";
  const noticeMode=useAttention(s=>s.mode);
  const removed = useWorkbenchStore((s) => s.removedProjects);
  const canRestore = useWorkbenchStore((s) => s.access === "control");
  const [expanded, setExpanded] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const setLocale = useWorkbenchStore((s) => s.setLocale);
  const activeHost = useWorkbenchStore((s) => s.activeNodeId);
  const managesHost = useWorkbenchStore((s) => s.canManageAgents);
  const locked = useWorkbenchStore((s) => s.profileStoreLocked);
  const canEditProfiles = managesHost && !locked;
  const [deletingProfile, setDeletingProfile] = useState<string | null>(null);
  const agents = useWorkbenchStore((s) => s.agents);
  const rawTab = useWorkbenchStore((s) => s.settingsTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const setSettingsTab = useWorkbenchStore((s) => s.setSettingsTab);
  const showToast = useWorkbenchStore((s) => s.showToast);

  // Appearance & local/remote control state
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const { systemTheme } = useResolvedTheme(themePreference);
  const localEnv = useWorkbenchStore((s) => s.localEnv);
  const probingEnv = useWorkbenchStore((s) => s.probingEnv);
  const probeLocalEnv = useWorkbenchStore((s) => s.probeLocalEnv);

  // Coord state
  const coordUrl = useWorkbenchStore((s) => s.coordUrl);
  const setCoordUrl = useWorkbenchStore((s) => s.setCoordUrl);
  const coordDevices = useWorkbenchStore((s) => s.coordDevices);
  const refreshCoordDevices = useWorkbenchStore((s) => s.refreshCoordDevices);
  const createPairingToken = useWorkbenchStore((s) => s.createPairingToken);
  const revokeCoordDevice = useWorkbenchStore((s) => s.revokeCoordDevice);

  // API Profiles state
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const refreshApiProfiles = useWorkbenchStore((s) => s.refreshApiProfiles);
  const deleteApiProfile = useWorkbenchStore((s) => s.deleteApiProfile);
  const probeApiProfileModels = useWorkbenchStore(
    (s) => s.probeApiProfileModels,
  );

  // SSH & WOL state
  const sshTargets = useWorkbenchStore((s) => s.sshTargets);
  const refreshSshTargets = useWorkbenchStore((s) => s.refreshSshTargets);
  const manageRemoteSsh = useWorkbenchStore((s) => s.manageRemoteSsh);
  const wakeHost = useV2Store((s) => s.wakeHost);

  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>(null);
  const [stunAddr, setStunAddr] = useState("stun.example.com:3478");
  const [stunRes, setStunRes] = useState<StunProbeResult | null>(null);
  const [probingStun, setProbingStun] = useState(false);
  const [pairingTok, setPairingTok] = useState<CoordPairingToken | null>(null);
  const [pairRole, setPairRole] = useState<"host" | "client">("host");

  // Wake-on-LAN state (moved here from ConnectorsPanel)
  const [wolMac, setWolMac] = useState("");
  const [wolBroadcast, setWolBroadcast] = useState("255.255.255.255:9");
  const [wolProbeHost, setWolProbeHost] = useState("");

  // Credentials only go to an endpoint after explicit model discovery or use.
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [showProfileForm, setShowProfileForm] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string>("");
  const [pName, setPName] = useState("");
  const [pProto, setPProto] = useState<ApiProfileProtocol>("openai_compat");
  const [pBaseUrl, setPBaseUrl] = useState(CANONICAL_PROTOCOL_URL.openai_compat);
  const [pApiKey, setPApiKey] = useState("");
  const [pModel, setPModel] = useState("");
  const [pMaxTokens, setPMaxTokens] = useState("");
  const [pContextWindow, setPContextWindow] = useState("");
  const [pPassthrough, setPPassthrough] = useState(false);
  const [pInputPrice, setPInputPrice] = useState("");
  const [pCachedPrice, setPCachedPrice] = useState("");
  const [pOutputPrice, setPOutputPrice] = useState("");
  const [pMultiplier, setPMultiplier] = useState("");
  const [probingModels, setProbingModels] = useState(false);
  const [probedModels, setProbedModels] = useState<string[]>([]);
  const [modelSearch, setModelSearch] = useState("");
  const [probeMessage, setProbeMessage] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, ProfileTestBanner>
  >({});
  const probeSeqRef = useRef(0);

  // SSH probe state
  const [sshConfirm, askSsh] = useState<{id:string, action:"stop"|"clean"|"upgrade"}>();
  const [sshBusy, setSshBusy] = useState("");
  const [sshOutput, setSshOutput] = useState<Record<string, string>>({});

  // Android UnifiedPush & optional foreground keep-alive state
  const [pushStatus, setPushStatus] = useState(
    document.documentElement.dataset.pushSync,
  );
  const [androidHasEndpoint, setAndroidHasEndpoint] = useState(
    Boolean(window.AndroidPush?.getEndpoint()),
  );
  const [androidRegistered, setAndroidRegistered] = useState(
    window.AndroidPush?.isRegistered() ?? false,
  );
  const [androidPushDistributor, setAndroidPushDistributor] = useState(() =>
    typeof window !== "undefined"
      ? window.AndroidPush?.getDistributor() || "io.heckel.ntfy"
      : "io.heckel.ntfy",
  );
  const [androidKeepAlive, setAndroidKeepAlive] = useState(() =>
    typeof window !== "undefined"
      ? window.AndroidPush?.isKeepAliveEnabled() ?? false
      : false,
  );
  const [androidNotifGranted, setAndroidNotifGranted] = useState(() =>
    typeof window !== "undefined"
      ? window.AndroidPush?.hasNotificationPermission?.() ?? true
      : true,
  );

  // Apply initialTab override once if supplied
  const appliedInitialRef = useRef(false);
  useEffect(() => {
    if (initialTab && !appliedInitialRef.current) {
      appliedInitialRef.current = true;
      const mapped = normalizeSettingsGroup(initialTab);
      setSettingsTab(mapped);
    }
  }, [initialTab, setSettingsTab]);

  const activeGroup = normalizeSettingsGroup(rawTab);

  useEffect(() => {
    if (typeof window === "undefined" || !window.AndroidPush) return;
    const status = () =>
      setPushStatus(document.documentElement.dataset.pushSync);
    window.addEventListener("prismrover-push-status", status);
    const bridge = window.AndroidPush;
    const onState = () => {
      setAndroidHasEndpoint(Boolean(bridge.getEndpoint()));
      setAndroidRegistered(bridge.isRegistered());
      setAndroidNotifGranted(bridge.hasNotificationPermission?.() ?? false);
      setAndroidKeepAlive(bridge.isKeepAliveEnabled());
    };
    window.addEventListener("prismrover-push-state", onState);
    onState();
    return () => {
      window.removeEventListener("prismrover-push-status", status);
      window.removeEventListener("prismrover-push-state", onState);
    };
  }, []);

  useEffect(() => {
    setExpanded(false);
    pane.current?.scrollTo(0, 0);
    if (activeGroup === "host") {
      void platform.native.getDeviceIdentity().then(setIdentity).catch(()=>setIdentity(null));
      void refreshCoordDevices();
      void refreshSshTargets();
    }
    if (activeGroup === "models" || activeGroup === "general") {
      void refreshApiProfiles();
    }
  }, [
    activeGroup,
    activeHost,
    refreshCoordDevices,
    refreshApiProfiles,
    refreshSshTargets,
  ]);

  // Gently scroll to legacy sub-section anchor when opened via legacy tab key
  useEffect(() => {
    const anchorMap: Record<string, string> = {
      appearance: "settings-appearance",
      shortcuts: "settings-shortcuts",
      sessions: "settings-archive",
      archive: "settings-archive",
      agents: "settings-cli-agents",
      profiles: "settings-api-profiles",
      ssh: "settings-ssh-targets",
      coord: "settings-coord",
    };
    const targetId = anchorMap[rawTab];
    if (!targetId) return;
    const raf = requestAnimationFrame(() => {
      document.getElementById(targetId)?.scrollIntoView({ block: "start" });
    });
    return () => cancelAnimationFrame(raf);
  }, [rawTab]);

  useEffect(() => {
    setPApiKey("");
    setEditingProfileId("");
    setProbedModels([]);
    setModelSearch("");
    setProbeMessage(null);
    setProfileError("");
    setShowProfileForm(false);
    setTestResults({});
    setPairingTok(null);
    setSshOutput({});
    askSsh(undefined);
  }, [activeHost]);

  const runProbeModels = useCallback(
    async (opts: {
      id?: string;
      protocol: ApiProfileProtocol;
      baseUrl: string;
      apiKey?: string;
    }) => {
      const cleanUrl = opts.baseUrl.trim();
      if (!cleanUrl) return;
      const seq = ++probeSeqRef.current;
      setProbingModels(true);
      setProbeMessage(null);
      try {
        const res = await probeApiProfileModels({
          id: opts.id || undefined,
          protocol: opts.protocol,
          baseUrl: cleanUrl,
          apiKey: opts.apiKey?.trim() || undefined,
        });
        if (seq !== probeSeqRef.current) return;
        const models = res.models ?? [];
        setProbedModels(models);
        if (res.ok && models.length > 0) {
          setProbeMessage({
            ok: true,
            text: zh
              ? `已自动探测到 ${models.length} 个模型 (${res.rttMs}ms)，点选下方模型或留空按目录首个自动选用`
              : `Auto-detected ${models.length} models (${res.rttMs}ms). Click one below or leave blank to auto-pick first.`,
          });
        } else {
          setProbeMessage({
            ok: false,
            text: zh
              ? `${res.message || "网关未返回模型目录"} (${res.rttMs}ms) — 可在下方「高级选项」手动填入 Model ID`
              : `${res.message || "Gateway did not return /models"} (${res.rttMs}ms) — enter Model ID manually under Advanced`,
          });
        }
      } catch (err) {
        if (seq !== probeSeqRef.current) return;
        setProbeMessage({
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (seq === probeSeqRef.current) setProbingModels(false);
      }
    },
    [probeApiProfileModels, zh],
  );

  const savedEndpoint = apiProfiles.find((profile) => profile.id === editingProfileId);
  const needsEndpointKey = !!savedEndpoint?.hasApiKey && !pApiKey.trim() &&
    (pProto !== savedEndpoint.protocol ||
      pBaseUrl.trim().replace(/\/+$/, "") !== savedEndpoint.baseUrl.trim().replace(/\/+$/, ""));

  // Invalidate a prior request immediately when the user changes host, URL or protocol.
  useEffect(() => {
    ++probeSeqRef.current;
    setProbingModels(false);
    setProbeMessage(null);
    setProbedModels([]);
  }, [activeHost, showProfileForm, pBaseUrl, pApiKey, pProto, editingProfileId]);

  const filteredProbedModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return probedModels;
    return probedModels.filter((m) => m.toLowerCase().includes(q));
  }, [probedModels, modelSearch]);

  const handleRotateCert = async () => {
    const next = await platform.native.rotateDtlsCert().catch(() => {
      showToast(zh ? "无法轮换证书，请检查安全存储" : "Unable to rotate certificate. Check secure storage.", "error");
      return null;
    });
    if (next) {
      setIdentity(next);
      showToast(
        zh
          ? "已轮换 ECDSA P-256 DTLS 证书"
          : "Rotated ECDSA P-256 DTLS certificate",
        "success",
      );
    }
  };

  const handleProbeStun = async () => {
    setProbingStun(true);
    try {
      const res = await platform.native.probeStun(stunAddr);
      setStunRes(res);
    } finally {
      setProbingStun(false);
    }
  };

  const handleGenToken = async () => {
    try {
      const tok = await createPairingToken(pairRole);
      setPairingTok(tok);
      showToast(
        zh
          ? "已生成 5 分钟一次性配对码"
          : "Generated 5-minute single-use pairing token",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const resetProfileForm = () => {
    probeSeqRef.current += 1;
    setEditingProfileId("");
    setPName("");
    setPProto("openai_compat");
    setPBaseUrl(CANONICAL_PROTOCOL_URL.openai_compat);
    setPApiKey("");
    setPModel("");
    setPMaxTokens("");
    setPContextWindow("");
    setPPassthrough(false);
    setPInputPrice("");
    setPCachedPrice("");
    setPOutputPrice("");
    setPMultiplier("");
    setProbedModels([]);
    setModelSearch("");
    setProbeMessage(null);
    setProfileError("");
  };

  const openEditProfile = (prof: ApiProfile) => {
    setEditingProfileId(prof.id);
    setPName(prof.name);
    setPProto(prof.protocol);
    setPBaseUrl(prof.baseUrl);
    setPApiKey("");
    setPModel(prof.model);
    setPMaxTokens(prof.maxTokens > 0 ? String(prof.maxTokens) : "");
    setPContextWindow(prof.contextWindow > 0 ? String(prof.contextWindow) : "");
    setPPassthrough(prof.cliPassthrough);
    setPInputPrice(
      prof.inputPricePerMtok !== undefined ? String(prof.inputPricePerMtok) : "",
    );
    setPCachedPrice(
      prof.cachedInputPricePerMtok !== undefined
        ? String(prof.cachedInputPricePerMtok)
        : "",
    );
    setPOutputPrice(
      prof.outputPricePerMtok !== undefined
        ? String(prof.outputPricePerMtok)
        : "",
    );
    setPMultiplier(
      prof.priceMultiplier !== undefined ? String(prof.priceMultiplier) : "",
    );
    setProbedModels([]);
    setModelSearch("");
    setProbeMessage(null);
    setProfileError("");
    setShowProfileForm(true);
  };

  const applyPreset = (preset: ApiPreset) => {
    setPApiKey("");
    setPProto(preset.protocol);
    setPBaseUrl(preset.baseUrl);
    if (
      !pName.trim() ||
      KNOWN_PRESET_NAMES.has(pName.trim().toLowerCase())
    ) {
      setPName(preset.label);
    }
  };

  const handleProtocolChange = (nextProto: ApiProfileProtocol) => {
    setPApiKey("");
    setPProto(nextProto);
    const trimmed = pBaseUrl.trim();
    if (!trimmed || KNOWN_DEFAULT_URLS.has(trimmed)) {
      setPBaseUrl(CANONICAL_PROTOCOL_URL[nextProto]);
    }
  };

  const handleSaveProfile = async () => {
    if (savingProfile || !canEditProfiles || needsEndpointKey) return;
    if (!pName.trim()) {
      setProfileError(
        zh ? "配置名称不能为空" : "Profile name is required",
      );
      return;
    }
    if (!pBaseUrl.trim()) {
      setProfileError(zh ? "服务地址不能为空" : "Base URL is required");
      return;
    }
    setSavingProfile(true);
    setProfileError("");
    try {
      const storeState = useWorkbenchStore.getState();
      if (storeState.activeNodeId !== activeHost || !storeState.canManageAgents) return;
      const maxTokensNum = parseOptionalNumber(pMaxTokens);
      const contextWindowNum = parseOptionalNumber(pContextWindow);
      const res = await storeState.transport.call("provider.upsertProfile", {
        id: editingProfileId || undefined,
        name: pName.trim(),
        protocol: pProto,
        baseUrl: pBaseUrl.trim(),
        apiKey: pApiKey.trim() || undefined,
        model: pModel.trim(),
        maxTokens: maxTokensNum ?? undefined,
        contextWindow: contextWindowNum ?? undefined,
        cliPassthrough: pPassthrough,
        inputPricePerMtok: parseOptionalNumber(pInputPrice),
        cachedInputPricePerMtok: parseOptionalNumber(pCachedPrice),
        outputPricePerMtok: parseOptionalNumber(pOutputPrice),
        priceMultiplier: parseOptionalNumber(pMultiplier),
      });
      if (useWorkbenchStore.getState().transport !== storeState.transport) return;
      useWorkbenchStore.setState((s) => ({
        apiProfiles: [
          ...s.apiProfiles.filter((p) => p.id !== res.profile.id),
          res.profile,
        ],
      }));
      void useWorkbenchStore.getState().refreshAgents();
      showToast(
        zh
          ? `已保存配置「${res.profile.name}」`
          : `Profile "${res.profile.name}" saved`,
        "success",
      );
      resetProfileForm();
      setShowProfileForm(false);
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleTestProfile = async (prof: ApiProfile) => {
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("provider.testProfile", { id: prof.id });
      const configuredModel = (res.model ?? prof.model ?? "").trim();
      let bannerMsg = (res.message || res.error || "").trim();
      if (res.ok) {
        if (!configuredModel) {
          if (res.modelsCount && res.modelsCount > 0) {
            bannerMsg = zh
              ? `连接成功 (${res.rttMs}ms) · 发现 ${res.modelsCount} 个模型${
                  res.suggestedModel ? `（建议默认：${res.suggestedModel}）` : ""
                }`
              : res.message ||
                `Connected (${res.rttMs}ms) · detected ${res.modelsCount} models${
                  res.suggestedModel ? ` (suggested: ${res.suggestedModel})` : ""
                }`;
          } else {
            bannerMsg =
              bannerMsg ||
              (zh
                ? `连接成功 (${res.rttMs}ms)`
                : `Connected (${res.rttMs}ms)`);
          }
        } else if (!bannerMsg) {
          bannerMsg =
            res.modelListed === true
              ? zh
                ? `连接成功 (${res.rttMs}ms) · 模型 ${configuredModel} 可用`
                : `Connected (${res.rttMs}ms) · model '${configuredModel}' verified`
              : zh
                ? `连接成功 (${res.rttMs}ms) · HTTP ${res.statusCode}`
                : `Connected (${res.rttMs}ms) · HTTP ${res.statusCode}`;
        }
      } else {
        bannerMsg =
          bannerMsg ||
          (zh
            ? `测试失败 (HTTP ${res.statusCode})`
            : `Test failed (HTTP ${res.statusCode})`);
      }

      setTestResults((m) => ({
        ...m,
        [prof.id]: {
          ok: res.ok,
          rttMs: res.rttMs,
          statusCode: res.statusCode,
          modelListed: res.modelListed,
          modelsCount: res.modelsCount,
          suggestedModel: res.suggestedModel,
          model: configuredModel,
          message: bannerMsg,
        },
      }));
    } catch (err) {
      setTestResults((m) => ({
        ...m,
        [prof.id]: {
          ok: false,
          rttMs: 0,
          statusCode: 0,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const handleSshAction = async (
    targetId: string,
    action: "status" | "upgrade" | "stop" | "clean",
  ) => {
    if (sshBusy) return;
    if (action !== "status" && !(sshConfirm?.id === targetId && sshConfirm.action === action)) {
      askSsh({id:targetId,action});
      return;
    }
    const origin = useWorkbenchStore.getState().transport;
    setSshBusy(targetId);
    askSsh(undefined);
    try {
      const out = await manageRemoteSsh(targetId, action);
      if(useWorkbenchStore.getState().transport===origin) setSshOutput((m) => ({ ...m, [targetId]: out }));
    } catch (err) {
      if(useWorkbenchStore.getState().transport===origin) setSshOutput((m) => ({
        ...m,
        [targetId]: err instanceof Error ? err.message : String(err),
      }));
    } finally {
      setSshBusy("");
    }
  };

  const groups: Array<{
    id: SettingsGroup;
    label: string;
    icon: typeof Sliders;
  }> = [
    {
      id: "general",
      label: zh ? "通用与外观" : "General & Appearance",
      icon: Sliders,
    },
    {
      id: "models",
      label: zh ? "模型与引擎" : "Models & Engines",
      icon: Layers3,
    },
    {
      id: "skills",
      label: zh ? "技能与 MCP" : "Skills & MCP",
      icon: Blocks,
    },
    {
      id: "plugins",
      label: zh ? "插件" : "Plugins",
      icon: Puzzle,
    },
    {
      id: "policy",
      label: zh ? "策略与预算" : "Policy & Guardrails",
      icon: ShieldCheck,
    },
    ...(features.remoteAccess
      ? [
          {
            id: "host" as const,
            label: zh ? "宿主机与互联" : "Host & Connectivity",
            icon: Server,
          },
        ]
      : []),
    {
      id: "doctor",
      label: zh ? "环境诊断" : "Diagnostics",
      icon: Stethoscope,
    },
  ];

  const themeOptions: Array<{
    id: ThemePreference;
    label: string;
    icon: typeof Sun;
  }> = [
    {
      id: "system",
      label: `${t("settings.theme.system")} (${
        systemTheme === "dark"
          ? t("settings.theme.dark")
          : t("settings.theme.light")
      })`,
      icon: Monitor,
    },
    { id: "light", label: t("settings.theme.light"), icon: Sun },
    { id: "dark", label: t("settings.theme.dark"), icon: Moon },
  ];

  const copyText = async (txt: string) => {
    try {
      await platform.clipboard.writeText(txt);
      showToast(
        zh ? "已复制到剪贴板" : "Copied to clipboard",
        "success",
      );
    } catch {
      showToast(zh ? "剪贴板不可用" : "Clipboard unavailable", "error");
    }
  };

  const close = () => setModal("settingsOpen", false);

  return (
    <Dialog.Root
      open
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Dialog.Content
        className="prism-modal settings-center"
        aria-label={t("settings.title")}
      >
        <nav
          className="settings-nav"
          aria-label={t("settings.title")}
          data-expanded={expanded}
          data-testid="settings-nav-groups"
        >
          <div className="settings-heading">
            <Action
              type="button"
              title={zh ? "展开或收起设置导航" : "Toggle settings navigation"}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <PanelLeft size={18} />
            </Action>
            <strong>{t("settings.title")}</strong>
          </div>
          {groups.map(({ id, label, icon: Icon }) => (
            <Action
              key={id}
              title={label}
              aria-label={label}
              type="button"
              data-testid={`settings-group-${id}`}
              aria-current={activeGroup === id ? "page" : undefined}
              data-group={id === "host" ? "" : undefined}
              onClick={() => {
                setSettingsTab(id);
                setExpanded(false);
              }}
            >
              <Icon size={17} />
              <span>{label}</span>
            </Action>
          ))}
        </nav>
        {expanded && (
          <Action
            className="settings-shade"
            tabIndex={-1}
            aria-label={zh ? "收起导航" : "Hide navigation"}
            onClick={() => setExpanded(false)}
          />
        )}
        <div className="settings-content">
          <header>
            <h1 id="settings-page">
              {groups.find((item) => item.id === activeGroup)?.label}
            </h1>
            <Action type="button" aria-label={t("modal.close")} onClick={close}>
              <X size={18} />
            </Action>
          </header>
          <section
            ref={pane}
            className="settings-scroll"
            aria-labelledby="settings-page"
          >
            <div className="settings-body">
              {/* ============================================================
                  GROUP 1: General & Appearance
              ============================================================ */}
              {activeGroup === "general" && (
                <div className="space-y-5">
                  <div className="settings-general">
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                      <div className="min-w-0 flex-1 text-[12.5px]">
                        <strong>{zh?"待办系统通知":"System notices"}</strong>
                        <p className="text-[11.5px] text-[var(--text-muted)]">{zh?"仅提示有新待办，不含内容。关闭后仍可在应用内查看。":"Generic alerts only. In-app requests remain available when muted."}</p>
                      </div>
                      <Choice aria-label={zh?"待办系统通知":"System notices"} value={noticeMode} onChange={e=>{
                        const mode=modeFor(e.target.value);
                        useAttention.getState().configure(mode);
                        if(mode!=="off"&&"Notification" in window&&Notification.permission==="default"&&platform.kind==="dev")void Notification.requestPermission().catch(()=>{});
                      }}>
                        <option value="background">{zh?"仅后台":"In background"}</option>
                        <option value="always">{zh?"始终提醒":"Always"}</option>
                        <option value="off">{zh?"静音":"Muted"}</option>
                      </Choice>
                    </div>
                    {/* Language */}
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                      <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                        <Globe className="h-4 w-4 text-[var(--text-muted)]" />
                        <span>{t("settings.lang.title")}</span>
                      </div>
                      <div className="flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                        {(
                          [
                            { id: "zh", label: "简体中文" },
                            { id: "en", label: "English" },
                          ] as const
                        ).map((item) => (
                          <Action
                            key={item.id}
                            type="button"
                            aria-pressed={locale === item.id}
                            onClick={() => setLocale(item.id)}
                            className={`rounded-md px-3 py-1 text-[11.5px] font-medium transition-colors ${
                              locale === item.id
                                ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {item.label}
                          </Action>
                        ))}
                      </div>
                    </div>

                    <Power />

                    <label className="delivery-setting">
                      <span>
                        {zh ? "任务运行时发送消息" : "When sending during a task"}
                        <small>
                          {delivery === "queue"
                            ? zh
                              ? "当前轮次完成后依次发送，关闭应用后暂停。"
                              : "Send in order after this turn. Closing the app pauses the queue."
                            : zh
                              ? "优先使用原生引导，不支持时自动排队。"
                              : "Use live steering where supported, otherwise queue."}
                        </small>
                      </span>
                      <Choice
                        aria-label={zh ? "消息发送方式" : "Message delivery"}
                        value={delivery}
                        onChange={(e) =>
                          chooseDelivery(
                            e.target.value === "steer" ? "steer" : "queue",
                          )
                        }
                      >
                        <option value="queue">{zh ? "排队" : "Queue"}</option>
                        <option value="steer">{zh ? "引导" : "Steer"}</option>
                      </Choice>
                    </label>

                    {!!removed.length && canRestore && (
                      <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3.5 text-sm">
                        <h3>
                          {zh
                            ? "从本机列表移除的项目"
                            : "Projects removed from this device"}
                        </h3>
                        {removed.map((r) => (
                          <div className="flex items-center gap-3" key={r.id}>
                            <span
                              className="min-w-0 flex-1 truncate"
                              title={r.path}
                            >
                              {r.name}
                            </span>
                            <Action
                              className="wb-secondary"
                              onClick={() =>
                                void useWorkbenchStore
                                  .getState()
                                  .changeProject(r.id)
                              }
                            >
                              {zh ? "恢复项目" : "Restore project"}
                            </Action>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Appearance & Theme */}
                  <div
                    id="settings-appearance"
                    className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[var(--text-primary)]">
                      <Palette className="h-4 w-4 text-[var(--accent-sky)]" />
                      <span>{t("settings.theme.title")}</span>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {themeOptions.map((opt) => {
                        const Icon = opt.icon;
                        const active = themePreference === opt.id;
                        return (
                          <Action
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setThemePreference(opt.id)}
                            className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-[12px] font-medium transition-colors ${
                              active
                                ? "border-[var(--border-strong)] bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)]"
                                : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                              {zh && opt.id === "system" ? "系统" : opt.label}
                            </span>
                          </Action>
                        );
                      })}
                    </div>
                    <AppearancePanel />
                  </div>

                  {/* Voice Dictation / Speech Config */}
                  <SpeechConfigCard zh={zh} />

                  {/* Shortcuts */}
                  <details
                    id="settings-shortcuts"
                    open={rawTab === "shortcuts"}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <summary className="cursor-pointer text-[12.5px] font-semibold text-[var(--text-primary)]">
                      {zh ? "快捷键与前缀" : "Shortcuts & Prefixes"}
                    </summary>
                    <div className="mt-3">
                      <Shortcuts />
                    </div>
                  </details>

                  {/* Archive & Trash */}
                  <details
                    id="settings-archive"
                    open={rawTab === "sessions" || rawTab === "archive"}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <summary className="flex cursor-pointer items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                      <Archive size={14} className="text-[var(--text-muted)]" />
                      <span>{zh ? "归档与回收站" : "Archive & Trash"}</span>
                    </summary>
                    <div className="mt-3">
                      <Sessions key={activeHost} />
                    </div>
                  </details>
                </div>
              )}

              {/* ============================================================
                  GROUP 2: Models & Engines
              ============================================================ */}
              {activeGroup === "models" && (
                <div className="space-y-5">
                  {!canEditProfiles && (
                    <section id="settings-api-profiles" className="space-y-2 rounded-xl border border-[var(--border-subtle)] p-4">
                      <h3 className="flex items-center gap-2 text-sm font-semibold">
                        <KeyRound size={15} />{zh ? "API 端点" : "API profiles"}
                      </h3>
                      <p role="status" className="text-xs leading-relaxed text-[var(--text-secondary)]">
                        {locked ? (zh
                          ? "API 配置已锁定。请在主机上检查密钥环和配置文件，确认任务已保存后重启引擎。"
                          : "API settings are locked. Check the host keyring and profile file. Save active work before restarting the engine.")
                        : (zh ? "模型可在会话中选择。请在主机上管理端点和密钥。"
                          : "Choose a model in chat. Manage endpoints and keys on the host.")}
                      </p>
                      {apiProfiles.map(p => (
                        <div key={p.id} className="flex flex-wrap justify-between gap-2 text-xs">
                          <span>{p.name}</span><span className="text-[var(--text-secondary)]">{p.model || p.protocol}</span>
                        </div>
                      ))}
                    </section>
                  )}
                  {canEditProfiles && <>
                  <section
                    id="settings-api-profiles"
                    className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                          <KeyRound
                            size={14}
                            className="text-[var(--accent-sky)]"
                          />
                          <span>
                            {zh
                              ? "API 端点"
                              : "API profiles"}
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          {zh
                            ? "密钥由主机安全存储。核对服务地址后，点击「探测模型」获取可用模型。"
                            : "Keys stay in secure storage on the host. Verify the endpoint, then choose Detect Models."}
                        </p>
                      </div>
                      <Action
                        type="button"
                        onClick={() => {
                          if (showProfileForm && !editingProfileId) {
                            setShowProfileForm(false);
                          } else {
                            resetProfileForm();
                            setShowProfileForm(true);
                          }
                        }}
                        className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        <span>{zh ? "新增配置" : "New Profile"}</span>
                      </Action>
                    </div>

                    {showProfileForm && (
                      <div className="space-y-3 rounded-lg border border-[var(--accent-sky)]/40 bg-[var(--bg-surface)] p-3.5">
                        {/* Quick one-click preset pills */}
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="text-[var(--text-muted)]">
                            {zh ? "快捷模板：" : "Quick presets:"}
                          </span>
                          {API_PROVIDER_PRESETS.map((preset) => (
                            <Action
                              key={preset.id}
                              type="button"
                              onClick={() => applyPreset(preset)}
                              className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                                pBaseUrl.trim() === preset.baseUrl
                                  ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/12 text-[var(--accent-sky)]"
                                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {preset.label}
                            </Action>
                          ))}
                        </div>

                        {/* 1. Name -> 2. Protocol */}
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <label className="text-[11px] text-[var(--text-secondary)]">
                            {zh ? "配置名称 *" : "Profile Name *"}
                            <Field
                              required
                              value={pName}
                              onChange={(e) => setPName(e.target.value)}
                              placeholder="e.g. OpenAI / DeepSeek / Ollama"
                              className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                            />
                          </label>
                          <label className="text-[11px] text-[var(--text-secondary)]">
                            {zh ? "协议" : "Protocol"}
                            <Choice
                              value={pProto}
                              onChange={(e) =>
                                handleProtocolChange(
                                  e.target.value as ApiProfileProtocol,
                                )
                              }
                              className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                            >
                              <option value="openai_compat">
                                OpenAI-Compatible (/v1/chat/completions)
                              </option>
                              <option value="anthropic">
                                Anthropic (/v1/messages)
                              </option>
                              <option value="gemini">
                                Gemini (generateContent)
                              </option>
                            </Choice>
                          </label>
                        </div>

                        {/* 3. Base URL -> 4. API Key */}
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <label className="text-[11px] text-[var(--text-secondary)]">
                            {zh ? "服务地址 (Base URL) *" : "Base URL *"}
                            <Field
                              value={pBaseUrl}
                              onChange={(e) => { setPApiKey(""); setPBaseUrl(e.target.value); }}
                              placeholder={CANONICAL_PROTOCOL_URL[pProto]}
                              className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                            />
                          </label>
                          <label className="text-[11px] text-[var(--text-secondary)]">
                            {zh
                              ? "API 密钥或环境变量引用"
                              : "API Key or Env Variable"}
                            <Field
                              type="password"
                              autoComplete="new-password"
                              spellCheck={false}
                              value={pApiKey}
                              onChange={(e) => setPApiKey(e.target.value)}
                              placeholder={
                                needsEndpointKey ? (zh ? "请为新地址输入密钥" : "Enter a key for the new endpoint") :
                                editingProfileId
                                  ? zh
                                    ? "留空保持已保存密钥"
                                    : "Leave empty to keep stored key"
                                  : "sk-... or ${OPENAI_API_KEY}"
                              }
                              className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                            />
                          </label>
                        </div>

                        {needsEndpointKey && (
                          <p role="status" className="text-xs text-[var(--text-secondary)]">
                            {zh ? "服务地址或协议已更改。请重新输入密钥，旧密钥仅用于原地址。"
                              : "The address or protocol changed. Enter a new key to connect. Your saved key stays with the original endpoint."}
                          </p>
                        )}

                        {/* 5. Auto-Detected Model Picker */}
                        <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="font-medium text-[var(--text-primary)]">
                                {zh ? "默认模型（点选）" : "Default Model (Pick)"}
                              </span>
                              {pModel.trim() ? (
                                <span className="inline-flex items-center gap-1 rounded border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-1.5 py-0.5 font-mono-num text-[10.5px] text-[var(--accent-sky)]">
                                  <span>{pModel.trim()}</span>
                                  <button
                                    type="button"
                                    aria-label={
                                      zh ? "清空默认模型" : "Clear default model"
                                    }
                                    onClick={() => setPModel("")}
                                    className="hover:text-[var(--accent-rose)]"
                                  >
                                    <X size={10} />
                                  </button>
                                </span>
                              ) : (
                                <span className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  {zh
                                    ? "留空则按目录首个自动选用"
                                    : "Optional — auto-picks first catalog model"}
                                </span>
                              )}
                            </div>
                            <Action
                              type="button"
                              disabled={probingModels || needsEndpointKey || !pBaseUrl.trim()}
                              onClick={() =>
                                void runProbeModels({
                                  id: editingProfileId || undefined,
                                  protocol: pProto,
                                  baseUrl: pBaseUrl,
                                  apiKey: pApiKey,
                                })
                              }
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-sky)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-2.5 w-2.5 ${probingModels ? "animate-spin" : ""}`}
                              />
                              <span>
                                {probingModels
                                  ? zh
                                    ? "探测中…"
                                    : "Detecting…"
                                  : zh
                                    ? "探测模型"
                                    : "Detect Models"}
                              </span>
                            </Action>
                          </div>

                          {probeMessage && (
                            <p
                              className={`text-[11px] ${
                                probeMessage.ok
                                  ? "text-[var(--accent-emerald)]"
                                  : "text-[var(--text-secondary)]"
                              }`}
                            >
                              {probeMessage.text}
                            </p>
                          )}

                          {probedModels.length > 0 && (
                            <div className="space-y-1.5">
                              <div className="relative">
                                <Search
                                  size={12}
                                  className="pointer-events-none absolute top-2 left-2 text-[var(--text-muted)]"
                                />
                                <Field
                                  type="search"
                                  value={modelSearch}
                                  onChange={(e) =>
                                    setModelSearch(e.target.value)
                                  }
                                  placeholder={
                                    zh
                                      ? `搜索 ${probedModels.length} 个模型…`
                                      : `Search ${probedModels.length} detected models…`
                                  }
                                  className="w-full py-1 pl-6 text-[11px]"
                                />
                              </div>
                              <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
                                {filteredProbedModels
                                  .slice(0, 60)
                                  .map((mid) => (
                                    <Action
                                      key={mid}
                                      type="button"
                                      onClick={() => setPModel(mid)}
                                      className={`font-mono-num rounded border px-1.5 py-0.5 text-[10.5px] ${
                                        pModel.trim() === mid
                                          ? "border-[var(--accent-sky)] bg-[var(--accent-sky)]/15 text-[var(--accent-sky)]"
                                          : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                      }`}
                                    >
                                      {mid}
                                    </Action>
                                  ))}
                                {filteredProbedModels.length === 0 && (
                                  <span className="px-1 text-[11px] text-[var(--text-muted)]">
                                    {zh ? "无匹配模型" : "No matching models"}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>

                        {/* 6. Optional Advanced Collapsible */}
                        <details className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-[11.5px]">
                          <summary className="cursor-pointer font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                            {zh
                              ? "高级选项（手动 Model ID / 上下文窗口 / CLI 透传 / 自定义定价）"
                              : "Advanced (Manual Model ID / Context Window / CLI Passthrough / Custom Pricing)"}
                          </summary>
                          <div className="mt-2.5 space-y-2.5">
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                              <label className="text-[11px] text-[var(--text-secondary)]">
                                {zh
                                  ? "手动 Model ID（无 /models 兜底）"
                                  : "Manual Model ID (fallback)"}
                                <Field
                                  value={pModel}
                                  onChange={(e) => setPModel(e.target.value)}
                                  placeholder={
                                    zh ? "可选，留空自动选用" : "Optional"
                                  }
                                  className="font-mono-num mt-1 w-full text-[11.5px]"
                                />
                              </label>
                              <label className="text-[11px] text-[var(--text-secondary)]">
                                {zh ? "最大输出 Tokens" : "Max Output Tokens"}
                                <Field
                                  type="number"
                                  min="0"
                                  value={pMaxTokens}
                                  onChange={(e) =>
                                    setPMaxTokens(e.target.value)
                                  }
                                  placeholder="8192"
                                  className="font-mono-num mt-1 w-full text-[11.5px]"
                                />
                              </label>
                              <label className="text-[11px] text-[var(--text-secondary)]">
                                {zh ? "上下文窗口 Tokens" : "Context Window"}
                                <Field
                                  type="number"
                                  min="0"
                                  value={pContextWindow}
                                  onChange={(e) =>
                                    setPContextWindow(e.target.value)
                                  }
                                  placeholder="128000"
                                  className="font-mono-num mt-1 w-full text-[11.5px]"
                                />
                              </label>
                            </div>

                            <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-2">
                              <div className="text-[11px] font-medium text-[var(--text-primary)]">
                                {zh
                                  ? "自定义计费单价与倍率（覆盖内置价目表，留空使用内置价）"
                                  : "Custom Pricing USD / 1M & Multiplier (optional)"}
                              </div>
                              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                                <label className="text-[10.5px] text-[var(--text-secondary)]">
                                  {zh ? "输入单价 $/1M" : "Input $/1M"}
                                  <Field
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={pInputPrice}
                                    onChange={(e) =>
                                      setPInputPrice(e.target.value)
                                    }
                                    placeholder="e.g. 2.50"
                                    className="font-mono-num mt-1 w-full text-[11px]"
                                  />
                                </label>
                                <label className="text-[10.5px] text-[var(--text-secondary)]">
                                  {zh ? "缓存命中 $/1M" : "Cached $/1M"}
                                  <Field
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={pCachedPrice}
                                    onChange={(e) =>
                                      setPCachedPrice(e.target.value)
                                    }
                                    placeholder="e.g. 0.25"
                                    className="font-mono-num mt-1 w-full text-[11px]"
                                  />
                                </label>
                                <label className="text-[10.5px] text-[var(--text-secondary)]">
                                  {zh ? "输出单价 $/1M" : "Output $/1M"}
                                  <Field
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={pOutputPrice}
                                    onChange={(e) =>
                                      setPOutputPrice(e.target.value)
                                    }
                                    placeholder="e.g. 10.00"
                                    className="font-mono-num mt-1 w-full text-[11px]"
                                  />
                                </label>
                                <label className="text-[10.5px] text-[var(--text-secondary)]">
                                  {zh ? "中转倍率 ×" : "Multiplier ×"}
                                  <Field
                                    type="number"
                                    step="0.1"
                                    min="0"
                                    value={pMultiplier}
                                    onChange={(e) =>
                                      setPMultiplier(e.target.value)
                                    }
                                    placeholder="1.0"
                                    className="font-mono-num mt-1 w-full text-[11px]"
                                  />
                                </label>
                              </div>
                            </div>

                            <label className="flex items-center gap-2 border-t border-[var(--border-subtle)] pt-2 text-[11.5px] text-[var(--text-secondary)]">
                              <Checkbox
                                wrapLabel={false}
                                checked={pPassthrough}
                                onChange={(e) =>
                                  setPPassthrough(e.target.checked)
                                }
                              />
                              <span>
                                {zh
                                  ? "将配置传入 Claude Code 或 Codex 的子进程环境 (cliPassthrough)"
                                  : "Inject into Claude Code / Codex CLI subprocess env (cliPassthrough)"}
                              </span>
                            </label>
                          </div>
                        </details>

                        {profileError && (
                          <p role="alert" className="text-[var(--accent-rose)]">
                            {profileError}
                          </p>
                        )}
                        <div className="flex justify-end gap-2">
                          <Action
                            type="button"
                            disabled={savingProfile}
                            onClick={() => {
                              resetProfileForm();
                              setShowProfileForm(false);
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                          >
                            {t("modal.cancel")}
                          </Action>
                          <Action
                            type="button"
                            disabled={
                              savingProfile || needsEndpointKey ||
                              !pName.trim() ||
                              !pBaseUrl.trim()
                            }
                            onClick={() => void handleSaveProfile()}
                            className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-50"
                          >
                            {editingProfileId
                              ? zh
                                ? "更新配置"
                                : "Update Profile"
                              : zh
                                ? "保存配置"
                                : "Save Profile"}
                          </Action>
                        </div>
                      </div>
                    )}

                    <div className="space-y-2">
                      {apiProfiles.map((prof) => {
                        const test = testResults[prof.id];
                        const hasCustomPricing =
                          prof.inputPricePerMtok !== undefined ||
                          prof.outputPricePerMtok !== undefined ||
                          prof.priceMultiplier !== undefined;
                        return (
                          <div
                            key={prof.id}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                                    {prof.name}
                                  </span>
                                  <span className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--accent-sky)]">
                                    {prof.protocol}
                                  </span>
                                  {prof.cliPassthrough && (
                                    <span className="font-mono-num rounded border border-[var(--accent-violet)]/35 bg-[var(--accent-violet)]/10 px-1.5 py-px text-[10px] text-[var(--accent-violet)]">
                                      CLI Env Passthrough
                                    </span>
                                  )}
                                  {hasCustomPricing && (
                                    <span className="font-mono-num rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-1.5 py-px text-[10px] text-[var(--accent-emerald)]">
                                      {prof.priceMultiplier !== undefined
                                        ? `${prof.priceMultiplier}×`
                                        : zh
                                          ? "自定义单价"
                                          : "Custom price"}
                                    </span>
                                  )}
                                </div>
                                <div className="font-mono-num mt-1 text-[11px] text-[var(--text-secondary)]">
                                  {prof.baseUrl} ·{" "}
                                  <span className="text-[var(--text-primary)]">
                                    {prof.model ||
                                      (zh
                                        ? "自动选用目录首个"
                                        : "Auto-pick first catalog model")}
                                  </span>
                                </div>
                                <div className="font-mono-num mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                                  Key:{" "}
                                  {prof.apiKeyMasked || "(none / local model)"}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                <Action
                                  type="button"
                                  onClick={() => openEditProfile(prof)}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                >
                                  <span>{zh ? "编辑" : "Edit"}</span>
                                </Action>
                                <Action
                                  type="button"
                                  onClick={() => void handleTestProfile(prof)}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                >
                                  <Zap className="h-3 w-3 text-[var(--accent-emerald)]" />
                                  <span>{zh ? "测试" : "Test"}</span>
                                </Action>
                                <Action
                                  type="button"
                                  onClick={() => setDeletingProfile(prof.id)}
                                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 text-[var(--text-muted)] hover:border-[var(--accent-rose)]/40 hover:text-[var(--accent-rose)]"
                                  aria-label={
                                    zh ? "删除配置" : "Delete profile"
                                  }
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </Action>
                              </div>
                            </div>
                            {deletingProfile === prof.id && (
                              <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                                <span className="mr-auto">{zh ? "删除端点和密钥？使用此配置的会话需要重新选择模型。" : "Delete this profile and key? Affected chats will need a new model."}</span>
                                <Action onClick={() => setDeletingProfile(null)}>{t("modal.cancel")}</Action>
                                <Action className="text-[var(--accent-rose)]" onClick={() => {
                                  setDeletingProfile(null);
                                  void deleteApiProfile(prof.id).then(() => {
                                    if (editingProfileId === prof.id) { resetProfileForm(); setShowProfileForm(false); }
                                  }).catch(() => showToast(zh ? "删除配置失败，请刷新后重试。" : "Unable to delete profile. Refresh and try again.", "error"));
                                }}>{zh ? "确认删除" : "Confirm deletion"}</Action>
                              </div>
                            )}
                            {test && (
                              <div
                                className={`font-mono-num mt-2 flex items-center gap-1.5 rounded border px-2 py-1 text-[10.5px] ${
                                  test.ok
                                    ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                                    : "border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                                }`}
                              >
                                {test.ok ? (
                                  <CheckCircle2 className="h-3 w-3 shrink-0" />
                                ) : (
                                  <XCircle className="h-3 w-3 shrink-0" />
                                )}
                                <span className="wrap-anywhere">
                                  {test.message}
                                </span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                      {apiProfiles.length === 0 && !showProfileForm && (
                        <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                          {zh
                            ? "暂无自定义 API Profile。可直接用本机 Codex / Claude CLI，或点击右上角新增 OpenAI / Anthropic / Gemini / DeepSeek / Ollama 端点。"
                            : "No custom API profiles yet. Use your installed Codex / Claude CLI directly or add an OpenAI / Anthropic / Gemini / DeepSeek / Ollama endpoint."}
                        </div>
                      )}
                    </div>
                  </section>

                  {/* Section B: Auxiliary Summary Model */}
                  <UtilityModelSection zh={zh} />
                  </>}

                  {/* Section C: Installed CLI Agents & Named Instances */}
                  <section
                    id="settings-cli-agents"
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <AgentSettings key={activeHost} />
                  </section>

                  {/* Section D: Collapsed Manual Model ID Overrides Fallback */}
                  {canEditProfiles && <details className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <summary className="cursor-pointer text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
                      {zh
                        ? "手动补充自定义 Model ID（仅无 /models 网关使用）"
                        : "Manual Custom Model IDs (Only for gateways without /models)"}
                    </summary>
                    <div className="mt-3">
                      <ModelSettings key={activeHost} />
                    </div>
                  </details>}
                </div>
              )}

              {/* ============================================================
                  GROUP 3: Skills & MCP (Unified Hub only — no legacy duplicate)
              ============================================================ */}
              {activeGroup === "plugins" && <PluginSettings key={JSON.stringify([activeHost,useWorkbenchStore.getState().activeWorktreeId])}/>}
              {activeGroup === "skills" && (
                <div className="space-y-4">
                  <SkillsMcpHubPanel key={`hub-${activeHost}`} />
                  <ExtensionAccess />
                  <Outlet at="settings" />
                </div>
              )}

              {/* ============================================================
                  GROUP 4: Policy & Guardrails
              ============================================================ */}
              {activeGroup === "policy" && (
                <div className="space-y-4">
                  <TelemetryPolicyTab />
                  <section className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <QuotaWindows settings zh={zh}/>
                  </section>
                </div>
              )}

              {/* ============================================================
                  GROUP 5: Host & Connectivity
              ============================================================ */}
              {activeGroup === "host" && (
                <div className="space-y-4">
                  {/* Top Network Diagnostics shortcut */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                        <Wifi size={14} className="text-[var(--accent-sky)]" />
                        <span>
                          {zh
                            ? "宿主机连通性与零中继网络体检"
                            : "Host Connectivity & Zero-Relay Network Check"}
                        </span>
                      </div>
                      <p className="text-[11px] text-[var(--text-muted)]">
                        {zh
                          ? "检测 IPv6 / UDP STUN / 局域网直连状态，严禁任何业务数据经过公网中继。"
                          : "Verify IPv6, UDP STUN, and direct LAN/Tailscale routes with strict Fail-Closed No-TURN."}
                      </p>
                    </div>
                    <Action
                      type="button"
                      data-testid="settings-open-diagnostics-btn"
                      onClick={() => setModal("diagnosticsOpen", true)}
                      className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
                    >
                      <Wifi size={13} />
                      <span>{zh ? "网络诊断" : "Network Diagnostics"}</span>
                    </Action>
                  </div>

                  {!platform.isMobileOS && (
                    <>
                      <EngineCard key={activeHost} />
                      <div className="space-y-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                        <ManageDevices />

                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                          <div className="font-mono-num flex flex-wrap items-center gap-2 text-[11px]">
                            {[
                              {
                                name: "git",
                                ok: localEnv?.git.installed,
                              },
                              ...agents
                                .filter((a) => a.available)
                                .map((a) => ({
                                  name: a.label,
                                  ok: true,
                                })),
                              {
                                name: "proverd",
                                ok:
                                  localEnv?.daemon.binaryFound ||
                                  localEnv?.daemon.running,
                              },
                            ].map((item) => (
                              <span
                                key={item.name}
                                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 ${
                                  item.ok
                                    ? "border-[var(--accent-emerald)]/30 bg-[var(--accent-emerald)]/8 text-[var(--text-primary)]"
                                    : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                                }`}
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-full ${
                                    item.ok
                                      ? "bg-[var(--accent-emerald)]"
                                      : "bg-[var(--text-muted)]"
                                  }`}
                                />
                                <span>{item.name}</span>
                              </span>
                            ))}
                          </div>
                          <Action
                            type="button"
                            disabled={probingEnv}
                            onClick={() => void probeLocalEnv()}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <RefreshCw
                              className={`h-3 w-3 ${probingEnv ? "animate-spin" : ""}`}
                            />
                            <span>{t("onboarding.rescan")}</span>
                          </Action>
                        </div>
                      </div>
                    </>
                  )}

                  {/* Citadel Coordinator & P2P Identity */}
                  <div id="settings-coord" className="space-y-3">
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
                          <ShieldCheck className="h-4 w-4 text-[var(--accent-emerald)]" />
                          <span>
                            {zh
                              ? "设备身份 (Ed25519 + DTLS Pin)"
                              : "Device Identity (Ed25519 + ECDSA P-256 Pin)"}
                          </span>
                        </div>
                        <Action
                          type="button"
                          onClick={() => void handleRotateCert()}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <RefreshCw className="h-3 w-3" />
                          <span>
                            {zh ? "轮换 DTLS 证书" : "Rotate DTLS Cert"}
                          </span>
                        </Action>
                      </div>
                      {identity && (
                        <div className="font-mono-num space-y-1 text-[11px] text-[var(--text-secondary)]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[var(--text-muted)]">
                              Ed25519:
                            </span>
                            <span className="truncate text-[var(--text-primary)]">
                              {identity.ed25519Pubkey}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[var(--text-muted)]">
                              DTLS Pin:
                            </span>
                            <span className="truncate text-[var(--accent-emerald)]">
                              {identity.dtlsFingerprint}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[var(--text-muted)]">
                              Expires:
                            </span>
                            <span>{identity.dtlsExpiresAt.slice(0, 10)}</span>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-[var(--text-primary)]">
                          {zh
                            ? "Citadel 协调服务与 UDP STUN 直连检测"
                            : "prover-coord & Direct UDP STUN"}
                        </span>
                        <span className="font-mono-num inline-flex items-center gap-1 rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-2 py-0.5 text-[10px] text-[var(--accent-emerald)]">
                          <ShieldCheck className="h-3 w-3" />
                          {zh
                            ? "已禁用 TURN 中继"
                            : "TURN Disabled (Fail-Closed)"}
                        </span>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="block text-[11px] text-[var(--text-secondary)]">
                          {zh
                            ? "信令服务地址（WSS）"
                            : "Signaling Base URL (TCP 443 WSS)"}
                          <Field
                            value={coordUrl}
                            onChange={(e) => setCoordUrl(e.target.value)}
                            placeholder="https://coord.example.com"
                            className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                          />
                        </label>
                        <label className="block text-[11px] text-[var(--text-secondary)]">
                          {zh
                            ? "STUN 地址（UDP 直连）"
                            : "Direct UDP STUN (Never behind Nginx/Tunnel)"}
                          <div className="mt-1 flex gap-1.5">
                            <Field
                              value={stunAddr}
                              onChange={(e) => setStunAddr(e.target.value)}
                              className="font-mono-num prism-focus min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                            />
                            <Action
                              type="button"
                              disabled={probingStun}
                              onClick={() => void handleProbeStun()}
                              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                            >
                              <Wifi className="h-3 w-3 text-[var(--accent-sky)]" />
                              <span>{probingStun ? "…" : "Probe"}</span>
                            </Action>
                          </div>
                        </label>
                      </div>
                      {stunRes && (
                        <div
                          className={`font-mono-num rounded-md border px-2.5 py-1.5 text-[11px] ${
                            stunRes.reachable
                              ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                              : "border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                          }`}
                        >
                          {stunRes.reachable
                            ? `STUN OK · Reflexive ${stunRes.mappedIp}:${stunRes.mappedPort} · ${stunRes.rttMs}ms`
                            : `STUN Failed · ${stunRes.error}`}
                        </div>
                      )}
                    </div>

                    {typeof window !== "undefined" && window.AndroidPush && (
                      <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[12px] font-medium text-[var(--text-primary)]">
                            {zh
                              ? "Android 离线盲推送 (UnifiedPush / ntfy) 与保活"
                              : "Android Offline Blind Wakeup (UnifiedPush) & Keep-Alive"}
                          </span>
                          <span className="font-mono-num rounded border border-[var(--accent-sky)]/35 bg-[var(--accent-sky)]/10 px-2 py-0.5 text-[10px] text-[var(--accent-sky)]">
                            {zh ? "零业务内容" : "Zero-Content"}
                          </span>
                        </div>
                        <p className="text-[11px] text-[var(--text-muted)]">
                          {zh
                            ? "UnifiedPush 只发送主机标识和事件类型。点按通知后，应用会直连已配对主机读取最新审批。"
                            : "Sends zero-content wakeup pings via UnifiedPush when backgrounded; tapping reconnects P2P to fetch the approval card."}
                        </p>
                        {!androidNotifGranted && (
                          <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2.5 py-2 text-[11px] text-[var(--accent-amber)]">
                            <span>
                              {zh
                                ? "Android 13+ 需要授予通知权限（POST_NOTIFICATIONS）才能弹出审批唤醒提醒。"
                                : "Android 13+ requires POST_NOTIFICATIONS permission to display wakeup alerts."}
                            </span>
                            <Action
                              type="button"
                              onClick={() =>
                                window.AndroidPush?.requestNotificationPermission?.()
                              }
                              className="shrink-0 rounded border border-[var(--accent-amber)]/50 bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)]"
                            >
                              {zh ? "授予权限" : "Grant"}
                            </Action>
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <Field
                            value={androidPushDistributor}
                            onChange={(e) =>
                              setAndroidPushDistributor(e.target.value)
                            }
                            placeholder="io.heckel.ntfy"
                            className="font-mono-num prism-focus min-w-[160px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                          />
                          <Action
                            type="button"
                            onClick={() => {
                              if (!window.AndroidPush?.registerUnifiedPush(androidPushDistributor)) {
                                showToast(
                                  zh ? "请检查分发器包名，或稍后重试" : "Check the distributor package or retry later",
                                  "error",
                                );
                                return;
                              }
                              showToast(
                                zh
                                  ? "已向 UnifiedPush 分发器发起注册"
                                  : "Requested UnifiedPush endpoint registration",
                                "info",
                              );
                            }}
                            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                          >
                            {zh ? "注册 UnifiedPush" : "Register Push"}
                          </Action>
                          {androidRegistered && (
                            <Action
                              type="button"
                              onClick={() => {
                                window.AndroidPush?.unregisterUnifiedPush();
                              }}
                              className="rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10"
                            >
                              {zh ? "注销" : "Unregister"}
                            </Action>
                          )}
                        </div>
                        {androidHasEndpoint && (
                          <div className="font-mono-num truncate rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-2.5 py-1 text-[10.5px] text-[var(--accent-emerald)]">
                            {pushStatus === "synced"
                              ? zh
                                ? "已同步"
                                : "Synced"
                              : pushStatus === "failed"
                                ? zh
                                  ? "同步失败，正在重试"
                                  : "Sync failed, retrying"
                                : zh
                                  ? "仅本机注册"
                                  : "Registered locally"}
                          </div>
                        )}
                        <label className="flex items-center justify-between gap-2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] text-[var(--text-primary)]">
                          <div>
                            <div>
                              {zh
                                ? "Android 前台保活服务（可选）"
                                : "Android Foreground Keep-Alive (Optional)"}
                            </div>
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              {zh
                                ? "在后台保持直连。系统限制或超时后会自动关闭，不影响主机任务。"
                                : "Keep the direct connection in the background. System limits can turn this off without stopping host tasks."}
                            </div>
                          </div>
                          <Checkbox
                            wrapLabel={false}
                            checked={androidKeepAlive}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setAndroidKeepAlive(checked);
                              window.AndroidPush?.setKeepAlive(checked);
                            }}
                          />
                        </label>
                      </div>
                    )}

                    {/* Pairing token & bound devices */}
                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-[var(--text-primary)]">
                          {zh
                            ? "一次性配对码（5 分钟有效）"
                            : "Single-Use Pairing Token (5m TTL)"}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Choice
                            value={pairRole}
                            onChange={(e) =>
                              setPairRole(e.target.value as "host" | "client")
                            }
                            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                          >
                            <option value="host">
                              {zh ? "主机（proverd）" : "Role: Host (proverd)"}
                            </option>
                            <option value="client">
                              {zh ? "客户端（Tauri）" : "Role: Client (Tauri)"}
                            </option>
                          </Choice>
                          <Action
                            type="button"
                            onClick={() => void handleGenToken()}
                            className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
                          >
                            <Plus className="h-3 w-3" />
                            <span>
                              {zh ? "生成配对码" : "Generate Token"}
                            </span>
                          </Action>
                        </div>
                      </div>
                      {pairingTok && (
                        <div className="space-y-1.5 rounded-md border border-[var(--accent-sky)]/35 bg-[var(--bg-code)] p-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <code className="font-mono-num truncate text-[11px] text-[var(--accent-sky)]">
                              {pairingTok.token}
                            </code>
                            <Action
                              type="button"
                              onClick={() =>
                                void copyText(
                                  `prover login --coord ${coordUrl} --pairing-token ${pairingTok.token}`,
                                )
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                            >
                              <Copy className="h-3 w-3" />
                              <span>{zh ? "复制命令" : "Copy CLI Cmd"}</span>
                            </Action>
                          </div>
                          <pre className="font-mono-num overflow-x-auto text-[10.5px] text-[var(--text-secondary)]">
                            prover login --coord {coordUrl} --pairing-token{" "}
                            {pairingTok.token}
                          </pre>
                        </div>
                      )}

                      <div className="border-t border-[var(--border-subtle)] pt-2.5">
                        <div className="mb-1.5 flex items-center justify-between">
                          <span className="text-[12px] font-medium text-[var(--text-primary)]">
                            {zh ? "已绑定设备" : "Bound Devices"} (
                            {coordDevices.length})
                          </span>
                          <span className="text-[10.5px] text-[var(--text-muted)]">
                            {zh
                              ? "管理员与设备双重认证"
                              : "Dual-Auth: Citadel Admin + Ed25519"}
                          </span>
                        </div>
                        <div className="divide-y divide-[var(--border-subtle)]">
                          {coordDevices.map((d) => (
                            <div
                              key={d.deviceId}
                              className="flex items-center justify-between gap-3 py-2 text-[11.5px]"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="font-medium text-[var(--text-primary)]">
                                    {d.alias}
                                  </span>
                                  <span className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                                    {d.role}
                                  </span>
                                  {d.revoked && (
                                    <span className="rounded bg-[var(--accent-rose)]/15 px-1.5 py-px text-[10px] text-[var(--accent-rose)]">
                                      {zh ? "已撤销" : "Revoked"}
                                    </span>
                                  )}
                                </div>
                                <div className="font-mono-num mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                                  {d.dtlsFingerprint}
                                </div>
                              </div>
                              {!d.revoked && (
                                <Action
                                  type="button"
                                  onClick={() =>
                                    void revokeCoordDevice(d.deviceId)
                                  }
                                  className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 px-2 py-1 text-[10.5px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20"
                                >
                                  <ShieldOff className="h-3 w-3" />
                                  <span>{zh ? "撤销" : "Revoke"}</span>
                                </Action>
                              )}
                            </div>
                          ))}
                          {coordDevices.length === 0 && (
                            <div className="py-3 text-center text-[11.5px] text-[var(--text-muted)]">
                              {zh
                                ? "暂未绑定设备，可继续使用直连模式。"
                                : "No devices registered on prover-coord (direct-only mode active)."}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* SSH Targets */}
                  <section
                    id="settings-ssh-targets"
                    className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5"
                  >
                    <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--text-primary)]">
                      <Terminal
                        size={14}
                        className="text-[var(--accent-sky)]"
                      />
                      <span>
                        {zh
                          ? "SSH 远程主机与 proverd 生命周期"
                          : "SSH Targets & Remote proverd Lifecycle"}
                      </span>
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      {zh
                        ? "在远程主机上管理会话服务。SSH 私钥保留在本机。"
                        : "Manage the remote session service. SSH private keys stay on this device."}
                    </p>
                    <div className="space-y-2">
                      {sshTargets.map((s) => (
                        <div
                          key={s.id}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="flex items-center gap-2">
                                <Terminal className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
                                <span className="font-semibold text-[var(--text-primary)]">
                                  {s.name}
                                </span>
                                <span className="font-mono-num text-[11px] text-[var(--text-secondary)]">
                                  {s.user}@{s.hostname}:{s.port}
                                </span>
                              </div>
                              <div className="font-mono-num mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                                {[s.remoteOs, s.remoteArch, s.remoteVersion].filter(Boolean).join(" · ") ||
                                 (s.status === "online" ? (zh ? "已连接" : "Connected") : (zh ? "未连接" : "Disconnected"))}
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-1">
                              {(
                                ["status", "upgrade", "stop", "clean"] as const
                              ).map((act) => (
                                <Action
                                  key={act}
                                  type="button"
                                  disabled={!!sshBusy}
                                  onClick={() => void handleSshAction(s.id, act)}
                                  className={`rounded-md border px-2 py-1 text-[10.5px] font-medium capitalize ${
                                    act === "stop" || act === "clean"
                                      ? "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20"
                                      : "border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                  }`}
                                >
                                  {zh ? {status:"检查状态",upgrade:"安装或升级",stop:"停止服务",clean:"清理旧日志"}[act] :
                                    {status:"Check status",upgrade:"Install or upgrade",stop:"Stop service",clean:"Clear old log"}[act]}
                                </Action>
                              ))}
                            </div>
                          </div>
                          {sshBusy === s.id && <p role="status">{zh ? "正在核验远端服务…" : "Checking the remote service…"}</p>}
                          {sshConfirm?.id === s.id && (
                            <div className="mt-2 rounded-lg bg-[var(--bg-canvas)] p-2 text-xs">
                              <p>{sshConfirm.action === "clean"
                                ? (zh?"仅清理已停止服务的旧启动日志，保留项目与对话。":"Clear the stopped host’s old launcher log. Projects and chats are kept.")
                                : sshConfirm.action === "stop" ?
                                  (zh?"仅在服务空闲时停止。定时任务或活动会话会阻止停止。":"Stop this host only if idle. Schedules and active tasks prevent shutdown.")
                                  : (zh?"上传当前主机的 proverd 并在远端启动。请先停止已有服务。":"Upload this host’s proverd and launch it remotely. Stop the existing service first.")}</p>
                              <div className="mt-2 flex justify-end gap-2">
                                <Action type="button" onClick={()=>askSsh(undefined)}>{zh?"取消":"Cancel"}</Action>
                                <Action type="button" onClick={()=>void handleSshAction(s.id,sshConfirm.action)}>{zh?"确认":"Confirm"}</Action>
                              </div>
                            </div>
                          )}
                          {sshOutput[s.id] && (
                            <pre className="font-mono-num mt-2 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-secondary)]">
                              {sshOutput[s.id]}
                            </pre>
                          )}
                        </div>
                      ))}
                      {sshTargets.length === 0 && (
                        <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                          {zh
                            ? "尚未配置 SSH 主机。请通过「添加节点 → SSH」打开远端终端。"
                            : 'No SSH hosts configured yet. Use “Add Node → SSH” to open a terminal first.'}
                        </div>
                      )}
                    </div>
                  </section>

                  {/* Wake-on-LAN (moved cleanly from ConnectorsPanel) */}
                  <section
                    data-testid="settings-wol-section"
                    className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs"
                  >
                    <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                      <PowerIcon className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
                      <span>
                        {zh
                          ? "局域网远程唤醒 (Wake-on-LAN)"
                          : "Wake-on-LAN (Sleeping Host Wakeup)"}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                      <Field
                        value={wolMac}
                        onChange={(e) => setWolMac(e.target.value)}
                        placeholder="AA:BB:CC:DD:EE:FF"
                        className="font-mono-num"
                      />
                      <Field
                        value={wolBroadcast}
                        onChange={(e) => setWolBroadcast(e.target.value)}
                        placeholder="255.255.255.255:9"
                        className="font-mono-num"
                      />
                      <Field
                        value={wolProbeHost}
                        onChange={(e) => setWolProbeHost(e.target.value)}
                        placeholder={
                          zh ? "可选探测 IP（如 192.168.1.20）" : "Optional probe IP"
                        }
                        className="font-mono-num"
                      />
                    </div>
                    <Action
                      type="button"
                      disabled={!wolMac.trim()}
                      onClick={() =>
                        void wakeHost(
                          wolMac.trim(),
                          wolBroadcast.trim(),
                          wolProbeHost.trim() || undefined,
                          7420,
                        )
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/10 px-3 py-1 text-[11.5px] font-medium text-[var(--accent-emerald)] hover:bg-[var(--accent-emerald)]/18 disabled:opacity-40"
                    >
                      <Play className="h-3.5 w-3.5" />
                      <span>
                        {zh
                          ? "发送 WOL 魔术包唤醒宿主机"
                          : "Send WOL Magic Packet"}
                      </span>
                    </Action>
                  </section>
                </div>
              )}

              {/* ============================================================
                  GROUP 6: Diagnostics (Pure Doctor + MCP Pool + Worktree Cleanup)
              ============================================================ */}
              {activeGroup === "doctor" && (
                <div className="space-y-4">
                  {managesHost ? (
                    <>
                      <EnvironmentDoctorPanel key={activeHost} close={close} />
                      <McpPoolAndCleanupCard zh={zh} />
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {zh ? "请在主机上打开环境诊断，查看工具路径和配置。" : "Open Diagnostics on the host to inspect tool paths and configuration."}
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
