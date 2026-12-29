import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Cpu, HardDrive, KeyRound, Plus, RefreshCw, Search, Trash2, X, Zap } from "lucide-react";
import type { ApiProfile, ApiProfileProtocol, McpPoolSnapshot } from "@prism-rover/protocol";
import { Checkbox } from "@crackrammer/prism-design-react";
import { ExtensionAccess } from "@/platform/Access";
import { Outlet } from "@/platform/Outlet";
import { features } from "@/platform/workspaces";
import { Action, Choice, Field } from "@/components/ui/Controls";
const HostSettings = lazy(() =>
  import("./HostSettings").then((m) => ({ default: m.HostSettings })),
);
import { Sessions } from "./SessionSettings";
import { DictationSettings } from "./DictationSettings";
import { ContinueSetting } from "./ContinueSetting";
import { Shortcuts } from "./Shortcuts";
import { WorktreeCleanupModal } from "./WorktreeCleanupModal";
import { UtilityModelSection } from "./UtilitySettings";
import { QuotaWindows } from "@/components/workspaces/QuotaWindows";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

import { settingsPage } from "@/store/navigation.logic";
import { SettingsFrame } from "./SettingsFrame";
import { GeneralSettings, SendKeySetting } from "./GeneralSettings";
import { useSettingsEditor } from "./useSettingsEditor";

const PluginSettings = lazy(() =>
  import("../plugins/PluginSettings").then((m) => ({ default: m.PluginSettings })),
);
const AgentSettings = lazy(() =>
  import("./AgentSettings").then((m) => ({ default: m.AgentSettings })),
);
const AppearancePanel = lazy(() =>
  import("./AppearancePanel").then((m) => ({ default: m.AppearancePanel })),
);
const SkillsMcpHubPanel = lazy(() =>
  import("./SkillsMcpHubPanel").then((m) => ({ default: m.SkillsMcpHubPanel })),
);
const EnvironmentDoctorPanel = lazy(() =>
  import("./EnvironmentDoctorPanel").then((m) => ({ default: m.EnvironmentDoctorPanel })),
);
const TelemetryPolicyTab = lazy(() =>
  import("./TelemetryPolicyTab").then((m) => ({ default: m.TelemetryPolicyTab })),
);
const ModelSettings = lazy(() =>
  import("./ModelSettings").then((m) => ({ default: m.ModelSettings })),
);
const UsageWorkspace = lazy(() =>
  import("../workspaces/UsageWorkspace").then((m) => ({ default: m.UsageWorkspace })),
);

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

const KNOWN_PRESET_NAMES = new Set<string>(API_PROVIDER_PRESETS.map((p) => p.label.toLowerCase()));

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
// Sub-component: Shared MCP Pool & Worktree Disk Cleanup (Settings → doctor)
// ============================================================================
function McpPoolAndCleanupCard({ zh }: { zh: boolean }) {
  const readOnly = useWorkbenchStore((s) => s.access === "view");
  const [mcpPool, setMcpPool] = useState<McpPoolSnapshot | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  const loadPool = useCallback(async () => {
    try {
      const pool = await useWorkbenchStore.getState().transport.call("mcp.poolStatus", undefined);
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
            <span>{zh ? "Worktree 空间分析与安全清理" : "Worktree Disk Space & Cleanup"}</span>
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
                <span className="font-medium text-[var(--text-primary)]">{entry.name}</span>{" "}
                <span className="text-[var(--text-muted)]">
                  ({entry.state}
                  {entry.pid ? ` · pid ${entry.pid}` : ""} · {entry.totalRequests} reqs)
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Action
                  type="button"
                  disabled={readOnly}
                  onClick={async () => {
                    await useWorkbenchStore.getState().transport.call("mcp.poolRestart", {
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
                    await useWorkbenchStore.getState().transport.call("mcp.poolEvict", {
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

      <WorktreeCleanupModal open={cleanupOpen} onClose={() => setCleanupOpen(false)} />
    </section>
  );
}

export function SettingsManagementModal() {
  const tab = useWorkbenchStore((s) => s.settingsTab);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const owner = useWorkbenchStore((s) => s.canManageAgents && s.access === "control");
  const locked = useWorkbenchStore((s) => s.profileStoreLocked);
  const page = settingsPage(tab);
  // Forget transient credentials and unconfirmed grants when the trust boundary changes.
  return (
    <SettingsFrame key={JSON.stringify([host, owner, locked])}>
      <SettingsPageBody key={page} />
    </SettingsFrame>
  );
}

function SettingsPageBody() {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const zh = locale === "zh";
  const removed = useWorkbenchStore((s) => s.removedProjects);
  const canRestore = useWorkbenchStore((s) => s.access === "control");
  const activeHost = useWorkbenchStore((s) => s.activeNodeId);
  const managesHost = useWorkbenchStore((s) => s.canManageAgents);
  const locked = useWorkbenchStore((s) => s.profileStoreLocked);
  const canEditProfiles = managesHost && canRestore && !locked;
  const [deletingProfile, setDeletingProfile] = useState<ApiProfile | null>(null);
  const [baseProfile, setBaseProfile] = useState<ApiProfile>();
  const [clearKey, setClearKey] = useState(false);
  const [clearConfirmed, confirmClear] = useState(false);
  const [profileChanged, setProfileChanged] = useState(false);
  const [allowEnv, confirmEnv] = useState(false);
  const rawTab = useWorkbenchStore((s) => s.settingsTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const showToast = useWorkbenchStore((s) => s.showToast);

  // API Profiles state
  const apiProfiles = useWorkbenchStore((s) => s.apiProfiles);
  const refreshApiProfiles = useWorkbenchStore((s) => s.refreshApiProfiles);
  const deleteApiProfile = useWorkbenchStore((s) => s.deleteApiProfile);
  const probeApiProfileModels = useWorkbenchStore((s) => s.probeApiProfileModels);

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
  const [testResults, setTestResults] = useState<Record<string, ProfileTestBanner>>({});
  const probeSeqRef = useRef(0);

  const activeGroup = settingsPage(rawTab);

  useEffect(() => {
    if (activeGroup === "models" || activeGroup === "sessions") void refreshApiProfiles();
  }, [activeGroup, activeHost, refreshApiProfiles]);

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
  const staleProfile = !!baseProfile && baseProfile.updatedAt !== savedEndpoint?.updatedAt;
  const unsafeEnv = pPassthrough && !baseProfile?.cliPassthrough && !allowEnv;
  const needsEndpointKey =
    !clearKey &&
    !!savedEndpoint?.hasApiKey &&
    !pApiKey.trim() &&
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

  const resetProfileForm = () => {
    probeSeqRef.current += 1;
    setDeletingProfile(null);
    setBaseProfile(undefined);
    setClearKey(false);
    confirmClear(false);
    confirmEnv(false);
    setProfileChanged(false);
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
    setBaseProfile(prof);
    setClearKey(false);
    confirmClear(false);
    confirmEnv(false);
    setProfileChanged(false);
    setEditingProfileId(prof.id);
    setPName(prof.name);
    setPProto(prof.protocol);
    setPBaseUrl(prof.baseUrl);
    setPApiKey("");
    setPModel(prof.model);
    setPMaxTokens(prof.maxTokens > 0 ? String(prof.maxTokens) : "");
    setPContextWindow(prof.contextWindow > 0 ? String(prof.contextWindow) : "");
    setPPassthrough(prof.cliPassthrough);
    setPInputPrice(prof.inputPricePerMtok !== undefined ? String(prof.inputPricePerMtok) : "");
    setPCachedPrice(
      prof.cachedInputPricePerMtok !== undefined ? String(prof.cachedInputPricePerMtok) : "",
    );
    setPOutputPrice(prof.outputPricePerMtok !== undefined ? String(prof.outputPricePerMtok) : "");
    setPMultiplier(prof.priceMultiplier !== undefined ? String(prof.priceMultiplier) : "");
    setProbedModels([]);
    setModelSearch("");
    setProbeMessage(null);
    setProfileError("");
    setShowProfileForm(true);
  };

  const applyPreset = (preset: ApiPreset) => {
    setPApiKey("");
    setProfileChanged(true);
    setPProto(preset.protocol);
    setPBaseUrl(preset.baseUrl);
    if (!pName.trim() || KNOWN_PRESET_NAMES.has(pName.trim().toLowerCase())) {
      setPName(preset.label);
    }
  };

  const handleProtocolChange = (nextProto: ApiProfileProtocol) => {
    setPApiKey("");
    setProfileChanged(true);
    setPProto(nextProto);
    const trimmed = pBaseUrl.trim();
    if (!trimmed || KNOWN_DEFAULT_URLS.has(trimmed)) {
      setPBaseUrl(CANONICAL_PROTOCOL_URL[nextProto]);
    }
  };

  const handleSaveProfile = async () => {
    if (
      savingProfile ||
      !canEditProfiles ||
      staleProfile ||
      needsEndpointKey ||
      (clearKey && !clearConfirmed) ||
      unsafeEnv
    )
      return false;
    if (
      [pMaxTokens, pContextWindow].some(
        (v) => v && (!/^\d+$/.test(v) || Number(v) > 2_147_483_647),
      ) ||
      [pInputPrice, pCachedPrice, pOutputPrice, pMultiplier].some(
        (v) => v.trim() && parseOptionalNumber(v) === null,
      )
    ) {
      setProfileError(
        zh ? "请输入有效的非负价格与整数限制" : "Use non-negative prices and integer limits.",
      );
      return false;
    }
    if (!pName.trim()) {
      setProfileError(zh ? "配置名称不能为空" : "Profile name is required");
      return false;
    }
    if (!pBaseUrl.trim()) {
      setProfileError(zh ? "服务地址不能为空" : "Base URL is required");
      return false;
    }
    setSavingProfile(true);
    setProfileError("");
    try {
      const storeState = useWorkbenchStore.getState();
      if (storeState.activeNodeId !== activeHost || !storeState.canManageAgents) return false;
      const maxTokensNum = parseOptionalNumber(pMaxTokens);
      const contextWindowNum = parseOptionalNumber(pContextWindow);
      const res = await storeState.transport.call("provider.upsertProfile", {
        id: editingProfileId || undefined,
        expectedUpdatedAt: baseProfile?.updatedAt,
        clearApiKey: clearKey || undefined,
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
      if (useWorkbenchStore.getState().transport !== storeState.transport) return false;
      if (clearKey && res.profile.hasApiKey) {
        setProfileError(
          zh ? "主机未清除密钥，请更新主机。" : "The host kept the credential. Update the host.",
        );
        return false;
      }
      useWorkbenchStore.setState((s) => ({
        apiProfiles: [...s.apiProfiles.filter((p) => p.id !== res.profile.id), res.profile],
      }));
      void useWorkbenchStore.getState().refreshAgents();
      showToast(
        zh ? `已保存配置「${res.profile.name}」` : `Profile "${res.profile.name}" saved`,
        "success",
      );
      resetProfileForm();
      setShowProfileForm(false);
      return true;
    } catch (error) {
      if (/changed or was removed/i.test(String(error))) void refreshApiProfiles();
      setProfileError(
        zh
          ? "保存失败，请检查地址、授权与配置版本。"
          : "Unable to save. Check the endpoint, permissions and profile version.",
      );
      return false;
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
              bannerMsg || (zh ? `连接成功 (${res.rttMs}ms)` : `Connected (${res.rttMs}ms)`);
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
          (zh ? `测试失败 (HTTP ${res.statusCode})` : `Test failed (HTTP ${res.statusCode})`);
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

  const close = () => setModal("settingsOpen", false);

  useSettingsEditor(showProfileForm && profileChanged, {
    label: zh ? "API 配置" : "API profile",
    save:
      !staleProfile && (!clearKey || clearConfirmed) && !unsafeEnv && !needsEndpointKey
        ? handleSaveProfile
        : undefined,
    busy: savingProfile,
    discard: resetProfileForm,
  });
  return (
    <>
      {activeGroup === "general" && (
        <>
          <GeneralSettings />

          {!!removed.length && canRestore && (
            <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] p-3.5 text-sm">
              <h3>{zh ? "从本机列表移除的项目" : "Projects removed from this device"}</h3>
              {removed.map((r) => (
                <div className="flex items-center gap-3" key={r.id}>
                  <span className="min-w-0 flex-1 truncate" title={r.path}>
                    {r.name}
                  </span>
                  <Action
                    className="wb-secondary"
                    onClick={() => void useWorkbenchStore.getState().changeProject(r.id)}
                  >
                    {zh ? "恢复项目" : "Restore project"}
                  </Action>
                </div>
              ))}
            </div>
          )}
        </>
      )}
      {activeGroup === "appearance" && <AppearancePanel />}
      {activeGroup === "shortcuts" && (
        <div id="settings-shortcuts">
          <Shortcuts />
        </div>
      )}
      {activeGroup === "sessions" && (
        <>
          <SendKeySetting />
          <ContinueSetting />
          {managesHost && canRestore && <DictationSettings />}
          <section id="settings-archive">
            <h2>{zh ? "归档与回收站 · 主机" : "Archive & trash · Host"}</h2>
            <Sessions key={activeHost} />
          </section>
        </>
      )}
      {activeGroup === "agents" && (
        <section id="settings-cli-agents">
          <AgentSettings key={activeHost} />
        </section>
      )}
      {activeGroup === "usage" && (
        <div id="settings-usage">
          <UsageWorkspace />
        </div>
      )}
      {activeGroup === "models" && (
        <div className="space-y-5">
          {canEditProfiles && (
            <section id="settings-models">
              <ModelSettings key={activeHost} />
            </section>
          )}
          {!canEditProfiles && (
            <section
              id="settings-api-profiles"
              className="space-y-2 rounded-xl border border-[var(--border-subtle)] p-4"
            >
              <h3 className="flex items-center gap-2 text-sm font-semibold">
                <KeyRound size={15} />
                {zh ? "API 端点" : "API profiles"}
              </h3>
              <p role="status" className="text-xs leading-relaxed text-[var(--text-secondary)]">
                {locked
                  ? zh
                    ? "API 配置已锁定。请在主机上检查密钥环和配置文件，确认任务已保存后重启引擎。"
                    : "API settings are locked. Check the host keyring and profile file. Save active work before restarting the engine."
                  : zh
                    ? "模型可在会话中选择。请在主机上管理端点和密钥。"
                    : "Choose a model in chat. Manage endpoints and keys on the host."}
              </p>
              {apiProfiles.map((p) => (
                <div key={p.id} className="flex flex-wrap justify-between gap-2 text-xs">
                  <span>{p.name}</span>
                  <span className="text-[var(--text-secondary)]">{p.model || p.protocol}</span>
                </div>
              ))}
            </section>
          )}
          {canEditProfiles && (
            <>
              <section id="settings-api-profiles">
                <header className="settings-entity-header">
                  <h2>{zh ? "API 配置" : "API profiles"}</h2>
                  {!showProfileForm && (
                    <Action
                      type="button"
                      className="wb-secondary"
                      onClick={() => {
                        resetProfileForm();
                        setShowProfileForm(true);
                      }}
                    >
                      <Plus size={14} />
                      {zh ? "新增配置" : "New Profile"}
                    </Action>
                  )}
                </header>

                {showProfileForm && (
                  <div
                    className="profile-editor space-y-3"
                    onChangeCapture={() => setProfileChanged(true)}
                  >
                    {staleProfile && (
                      <div role="alert">
                        {zh
                          ? "主机配置已有变化，当前草稿未覆盖。"
                          : "Profile changed on the host. Your draft is unchanged."}
                        {savedEndpoint && (
                          <details>
                            <summary>{zh ? "比较主机版本" : "Compare host version"}</summary>
                            <div>
                              {[
                                savedEndpoint.name,
                                savedEndpoint.protocol,
                                savedEndpoint.baseUrl,
                                savedEndpoint.model,
                              ].join(" · ")}
                            </div>
                            <Action
                              className="wb-secondary"
                              onClick={() => openEditProfile(savedEndpoint)}
                            >
                              {zh ? "放弃草稿并重新载入" : "Discard draft and reload"}
                            </Action>
                          </details>
                        )}
                      </div>
                    )}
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
                            handleProtocolChange(e.target.value as ApiProfileProtocol)
                          }
                          className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                        >
                          <option value="openai_compat">
                            OpenAI-Compatible (/v1/chat/completions)
                          </option>
                          <option value="anthropic">Anthropic (/v1/messages)</option>
                          <option value="gemini">Gemini (generateContent)</option>
                        </Choice>
                      </label>
                    </div>

                    {/* 3. Base URL -> 4. API Key */}
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      <label className="text-[11px] text-[var(--text-secondary)]">
                        {zh ? "服务地址 (Base URL) *" : "Base URL *"}
                        <Field
                          value={pBaseUrl}
                          onChange={(e) => {
                            setPApiKey("");
                            setPBaseUrl(e.target.value);
                          }}
                          placeholder={CANONICAL_PROTOCOL_URL[pProto]}
                          className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                        />
                      </label>
                      <label className="text-[11px] text-[var(--text-secondary)]">
                        {zh ? "API 密钥或环境变量引用" : "API Key or Env Variable"}
                        <Field
                          type="password"
                          autoComplete="new-password"
                          spellCheck={false}
                          disabled={clearKey}
                          value={pApiKey}
                          onChange={(e) => setPApiKey(e.target.value)}
                          placeholder={
                            needsEndpointKey
                              ? zh
                                ? "请为新地址输入密钥"
                                : "Enter a key for the new endpoint"
                              : editingProfileId
                                ? zh
                                  ? "留空保持已保存密钥"
                                  : "Leave empty to keep stored key"
                                : "sk-... or ${OPENAI_API_KEY}"
                          }
                          className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                        />
                      </label>
                    </div>

                    {baseProfile?.hasApiKey && (
                      <div className="grid gap-2">
                        <label className="flex items-center gap-2">
                          <Checkbox
                            wrapLabel={false}
                            checked={clearKey}
                            onChange={(e) => {
                              setClearKey(e.target.checked);
                              setPApiKey("");
                              confirmClear(false);
                              setProfileChanged(true);
                            }}
                          />
                          {zh ? "清除主机保存的密钥" : "Clear stored credential"}
                        </label>
                        {clearKey && (
                          <label className="flex items-center gap-2 text-[var(--accent-amber)]">
                            <Checkbox
                              wrapLabel={false}
                              checked={clearConfirmed}
                              onChange={(e) => confirmClear(e.target.checked)}
                            />
                            {zh
                              ? "确认清除「" +
                                baseProfile.name +
                                "」密钥。保存后，依赖此密钥的请求可能失败。"
                              : "Confirm clearing the credential for " +
                                baseProfile.name +
                                ". Future requests may fail."}
                          </label>
                        )}
                      </div>
                    )}
                    {needsEndpointKey && (
                      <p role="status" className="text-xs text-[var(--text-secondary)]">
                        {zh
                          ? "服务地址或协议已更改。请重新输入密钥，旧密钥仅用于原地址。"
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
                                aria-label={zh ? "清空默认模型" : "Clear default model"}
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
                          disabled={
                            probingModels ||
                            staleProfile ||
                            clearKey ||
                            needsEndpointKey ||
                            !pBaseUrl.trim()
                          }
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
                              onChange={(e) => setModelSearch(e.target.value)}
                              placeholder={
                                zh
                                  ? `搜索 ${probedModels.length} 个模型…`
                                  : `Search ${probedModels.length} detected models…`
                              }
                              className="w-full py-1 pl-6 text-[11px]"
                            />
                          </div>
                          <div className="flex max-h-32 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
                            {filteredProbedModels.slice(0, 60).map((mid) => (
                              <Action
                                key={mid}
                                type="button"
                                onClick={() => {
                                  setPModel(mid);
                                  setProfileChanged(true);
                                }}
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
                            {zh ? "手动 Model ID（无 /models 兜底）" : "Manual Model ID (fallback)"}
                            <Field
                              value={pModel}
                              onChange={(e) => setPModel(e.target.value)}
                              placeholder={zh ? "可选，留空自动选用" : "Optional"}
                              className="font-mono-num mt-1 w-full text-[11.5px]"
                            />
                          </label>
                          <label className="text-[11px] text-[var(--text-secondary)]">
                            {zh ? "最大输出 Tokens" : "Max Output Tokens"}
                            <Field
                              type="number"
                              min="0"
                              value={pMaxTokens}
                              onChange={(e) => setPMaxTokens(e.target.value)}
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
                              onChange={(e) => setPContextWindow(e.target.value)}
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
                                onChange={(e) => setPInputPrice(e.target.value)}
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
                                onChange={(e) => setPCachedPrice(e.target.value)}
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
                                onChange={(e) => setPOutputPrice(e.target.value)}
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
                                onChange={(e) => setPMultiplier(e.target.value)}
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
                            onChange={(e) => {
                              setPPassthrough(e.target.checked);
                              confirmEnv(false);
                              setProfileChanged(true);
                            }}
                          />
                          <span>
                            {zh
                              ? "将配置传入 Claude Code 或 Codex 的子进程环境 (cliPassthrough)"
                              : "Inject into Claude Code / Codex CLI subprocess env (cliPassthrough)"}
                          </span>
                        </label>
                      </div>
                    </details>

                    {pPassthrough && !baseProfile?.cliPassthrough && (
                      <label className="flex gap-2 items-center text-[var(--accent-amber)]">
                        <Checkbox
                          wrapLabel={false}
                          checked={allowEnv}
                          onChange={(e) => confirmEnv(e.target.checked)}
                        />
                        {zh
                          ? "允许在下次使用该配置时，向支持的 CLI 传入端点与凭据。"
                          : "Allow passing this endpoint and credential to supported CLIs on next use."}
                      </label>
                    )}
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
                          savingProfile ||
                          needsEndpointKey ||
                          staleProfile ||
                          unsafeEnv ||
                          (clearKey && !clearConfirmed) ||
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

                {!showProfileForm &&
                  apiProfiles.map((prof) => (
                    <div className="settings-entity" key={prof.id}>
                      <span className="entity-icon">
                        <KeyRound size={17} />
                      </span>
                      <div>
                        <strong>{prof.name}</strong>
                        <p>
                          {testResults[prof.id]?.message ||
                            (prof.hasApiKey
                              ? zh
                                ? "已配置 · 密钥由主机保管"
                                : "Configured · Host-managed credential"
                              : zh
                                ? "未设置密钥"
                                : "No stored credential")}
                        </p>
                      </div>
                      <Action className="wb-secondary" onClick={() => openEditProfile(prof)}>
                        {zh ? "查看配置" : "View profile"}
                      </Action>
                    </div>
                  ))}
                {baseProfile && (
                  <div className="profile-actions">
                    <p>
                      {baseProfile.protocol} · {baseProfile.baseUrl}
                    </p>
                    <Action
                      disabled={staleProfile || savingProfile || profileChanged}
                      className="wb-secondary"
                      onClick={() => void handleTestProfile(baseProfile)}
                    >
                      <Zap size={14} />
                      {zh ? "测试已保存的端点" : "Test saved endpoint"}
                    </Action>
                    <Action
                      disabled={staleProfile || savingProfile}
                      className="wb-secondary"
                      onClick={() => setDeletingProfile(baseProfile)}
                    >
                      <Trash2 size={14} />
                      {zh ? "删除配置" : "Delete profile"}
                    </Action>
                    {testResults[baseProfile.id] && (
                      <p role="status">{testResults[baseProfile.id].message}</p>
                    )}
                    {deletingProfile?.id === baseProfile.id && (
                      <div className="profile-removal">
                        <p>
                          {zh
                            ? "删除「" +
                              baseProfile.name +
                              "」和密钥？使用此配置的会话需要重新选择模型。"
                            : "Delete " +
                              baseProfile.name +
                              " and its key? Affected chats will need a new model."}
                        </p>
                        <Action className="wb-secondary" onClick={() => setDeletingProfile(null)}>
                          {zh ? "保留配置" : "Keep profile"}
                        </Action>
                        <Action
                          className="wb-secondary"
                          disabled={staleProfile || savingProfile}
                          onClick={async () => {
                            setSavingProfile(true);
                            try {
                              await deleteApiProfile(baseProfile.id, deletingProfile.updatedAt);
                              resetProfileForm();
                              setShowProfileForm(false);
                            } catch {
                              void refreshApiProfiles();
                              showToast(
                                zh
                                  ? "删除配置失败，请核对主机版本后重试。"
                                  : "Unable to delete. Check the host version and retry.",
                                "error",
                              );
                            } finally {
                              setSavingProfile(false);
                              setDeletingProfile(null);
                            }
                          }}
                        >
                          {zh ? "确认删除" : "Confirm deletion"}
                        </Action>
                      </div>
                    )}
                  </div>
                )}
                {!apiProfiles.length && !showProfileForm && (
                  <p className="wb-note">
                    {zh
                      ? "需要连接自定义端点时再添加配置。已安装的 CLI 可独立使用。"
                      : "Add a profile for a custom endpoint. Installed CLIs work independently."}
                  </p>
                )}
              </section>

              {/* Section B: Auxiliary Summary Model */}
              <div id="settings-utility">
                <UtilityModelSection zh={zh} />
              </div>
            </>
          )}
        </div>
      )}

      {/* ============================================================
                  GROUP 3: Skills & MCP (Unified Hub only — no legacy duplicate)
              ============================================================ */}
      {activeGroup === "plugins" && (
        <div id="settings-plugins">
          <PluginSettings />
        </div>
      )}
      {activeGroup === "skills" && (
        <div className="space-y-4">
          <div id="settings-skills">
            <SkillsMcpHubPanel key={activeHost} />
          </div>
          <ExtensionAccess />
          <Outlet at="settings" />
        </div>
      )}

      {/* ============================================================
                  GROUP 4: Policy & Guardrails
              ============================================================ */}
      {activeGroup === "policy" && (
        <>
          <TelemetryPolicyTab />
          <section>
            <QuotaWindows settings zh={zh} />
          </section>
        </>
      )}

      {/* ============================================================
                  GROUP 5: Host & Connectivity
              ============================================================ */}
      {features.remoteAccess && activeGroup === "host" && <HostSettings />}
      {/* ============================================================
                  GROUP 6: Diagnostics (Pure Doctor + MCP Pool + Worktree Cleanup)
              ============================================================ */}
      {activeGroup === "doctor" && (
        <>
          <EnvironmentDoctorPanel key={activeHost} close={close} />
          {managesHost && canRestore && <McpPoolAndCleanupCard zh={zh} />}
        </>
      )}
    </>
  );
}
