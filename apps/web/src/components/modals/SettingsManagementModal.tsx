import {ExtensionAccess} from "@/platform/Access";
import {features} from "@/platform/workspaces";
import {Outlet} from "@/platform/Outlet";
import { ModelSettings } from "./ModelSettings";
import { Layers3 } from "lucide-react";
import {Schedules,Sessions,Power} from "./SessionSettings";
import {Shortcuts} from "./Shortcuts";
import {Archive,CalendarClock,Keyboard} from "lucide-react";
import {useOutbox,chooseDelivery} from "@/store/outbox";
import {Extensions} from "./Extensions";
import { EngineCard } from "../Automation";
import { AgentSettings } from "./AgentSettings";
import { EnvironmentDoctorPanel } from "./EnvironmentDoctorPanel";
import { EcosystemSettingsPanel } from "./EcosystemSettingsPanel";
import { TelemetryPolicyTab } from "./TelemetryPolicyTab";
import { Checkbox, Dialog } from "@crackrammer/prism-design-react";
import { Action, Field, Choice } from "@/components/ui/Controls";
import { AppearancePanel } from "./AppearancePanel";
import { Palette, PanelLeft, X, Bot, Blocks, Stethoscope } from "lucide-react";
import { ManageDevices } from "./Pairing";
import { Activity, useEffect, useState, useRef } from "react";
import {
  CheckCircle2,
  Copy,
  Globe,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  Plus,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Sun,
  Terminal,
  Trash2,
  Wifi,
  Zap,
} from "lucide-react";
import type {
  ApiProfileProtocol,
  CoordPairingToken,
} from "@prism-rover/protocol";

import {
  platform,
  type DeviceIdentitySummary,
  type StunProbeResult,
} from "@/platform";
import {
  useT,
  useWorkbenchStore,
  type SettingsTab,
} from "@/store/useWorkbenchStore";
import { useResolvedTheme, type ThemePreference } from "@/theme/useTheme";


export function SettingsManagementModal() {
 const delivery=useOutbox(s=>s.delivery);
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const zh = locale === "zh";
  const removed = useWorkbenchStore((s) => s.removedProjects);
  const canRestore = useWorkbenchStore((s) => s.access === "control");
  const [expanded, setExpanded] = useState(false);
  const pane = useRef<HTMLElement>(null);
  const setLocale = useWorkbenchStore((s) => s.setLocale);
  const open = useWorkbenchStore((s) => s.settingsOpen);
  const activeHost = useWorkbenchStore((s) => s.activeNodeId);
  const agents = useWorkbenchStore((s) => s.agents);
  const tab = useWorkbenchStore((s) => s.settingsTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const setSettingsTab = useWorkbenchStore((s) => s.setSettingsTab);
  const showToast = useWorkbenchStore((s) => s.showToast);

  // Appearance, prefix & local/remote control state
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const { systemTheme } = useResolvedTheme(themePreference);
  const localEnv = useWorkbenchStore((s) => s.localEnv);
  const probingEnv = useWorkbenchStore((s) => s.probingEnv);
  const probeLocalEnv = useWorkbenchStore((s) => s.probeLocalEnv);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const remoteControlBusy = useWorkbenchStore((s) => s.remoteControlBusy);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);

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
  const upsertApiProfile = useWorkbenchStore((s) => s.upsertApiProfile);
  const deleteApiProfile = useWorkbenchStore((s) => s.deleteApiProfile);
  const testApiProfile = useWorkbenchStore((s) => s.testApiProfile);
  const probeApiProfileModels = useWorkbenchStore((s) => s.probeApiProfileModels);

  // SSH state
  const sshTargets = useWorkbenchStore((s) => s.sshTargets);
  const refreshSshTargets = useWorkbenchStore((s) => s.refreshSshTargets);
  const manageRemoteSsh = useWorkbenchStore((s) => s.manageRemoteSsh);

  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>(null);
  const [stunAddr, setStunAddr] = useState("stun.example.com:3478");
  const [stunRes, setStunRes] = useState<StunProbeResult | null>(null);
  const [probingStun, setProbingStun] = useState(false);
  const [pairingTok, setPairingTok] = useState<CoordPairingToken | null>(null);
  const [pairRole, setPairRole] = useState<"host" | "client">("host");

  // New / Edit API Profile form
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState("");
  const [showProfileForm, setShowProfileForm] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string>("");
  const [pName, setPName] = useState("");
  const [pProto, setPProto] = useState<ApiProfileProtocol>("openai_compat");
  const [pBaseUrl, setPBaseUrl] = useState("https://api.deepseek.com/v1");
  const [pApiKey, setPApiKey] = useState("");
  const [pModel, setPModel] = useState("");
  const [pPassthrough, setPPassthrough] = useState(false);
  const [probingModels, setProbingModels] = useState(false);
  const [probedModels, setProbedModels] = useState<string[]>([]);
  const [probeMessage, setProbeMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, { ok: boolean; rttMs: number; message: string }>
  >({});

  // SSH probe state
  const [sshOutput, setSshOutput] = useState<Record<string, string>>({});

  // Android UnifiedPush & optional foreground keep-alive state
  const [pushStatus, setPushStatus] = useState(document.documentElement.dataset.pushSync);
  const [androidPushEndpoint, setAndroidPushEndpoint] = useState(() =>
    typeof window !== "undefined" ? window.AndroidPush?.getEndpoint() ?? "" : "",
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

  useEffect(() => {
    if (typeof window === "undefined" || !window.AndroidPush) return;
    const status = () => setPushStatus(document.documentElement.dataset.pushSync);
    window.addEventListener("prismrover-push-status", status);
    const onEp = (e: Event) => {
      setAndroidPushEndpoint(
        (e as CustomEvent<{ endpoint?: string }>).detail?.endpoint ?? "",
      );
    };
    const onPerm = (e: Event) => {
      setAndroidNotifGranted(
        Boolean((e as CustomEvent<{ granted?: boolean }>).detail?.granted),
      );
    };
    window.addEventListener("prismrover-push-endpoint", onEp);
    window.addEventListener("prismrover-notification-permission", onPerm);
    return () => {
      window.removeEventListener("prismrover-push-status", status);
      window.removeEventListener("prismrover-push-endpoint", onEp);
      window.removeEventListener("prismrover-notification-permission", onPerm);
    };
  }, []);



  useEffect(() => {
    setExpanded(false);
    pane.current?.scrollTo(0, 0);
    if (!open) return;
    if (tab === "coord") {
      void platform.native.getDeviceIdentity().then(setIdentity);
      void refreshCoordDevices();
    }
    if (tab === "profiles") void refreshApiProfiles();
    if (tab === "ssh") void refreshSshTargets();
  }, [
    open,
    tab,
    activeHost,
    refreshCoordDevices,
    refreshApiProfiles,
    refreshSshTargets,
  ]);

  useEffect(() => {
    setPApiKey("");
    setEditingProfileId("");
    setProbedModels([]);
    setProbeMessage(null);
    setProfileError("");
    setShowProfileForm(false);
    setTestResults({});
    setPairingTok(null);
    setSshOutput({});
  }, [activeHost]);

  const handleRotateCert = async () => {
    const next = await platform.native.rotateDtlsCert();
    if (next) {
      setIdentity(next);
      showToast(
        locale === "zh"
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
        locale === "zh"
          ? "已生成 5 分钟一次性配对码"
          : "Generated 5-minute single-use pairing token",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const resetProfileForm = () => {
    setEditingProfileId("");
    setPName("");
    setPProto("openai_compat");
    setPBaseUrl("https://api.deepseek.com/v1");
    setPApiKey("");
    setPModel("");
    setPPassthrough(false);
    setProbedModels([]);
    setProbeMessage(null);
    setProfileError("");
  };

  const openEditProfile = (prof: (typeof apiProfiles)[number]) => {
    setEditingProfileId(prof.id);
    setPName(prof.name);
    setPProto(prof.protocol);
    setPBaseUrl(prof.baseUrl);
    setPApiKey("");
    setPModel(prof.model);
    setPPassthrough(prof.cliPassthrough);
    setProbedModels([]);
    setProbeMessage(null);
    setProfileError("");
    setShowProfileForm(true);
  };

  const handleProbeProfileModels = async () => {
    if (probingModels || !pBaseUrl.trim()) return;
    setProbingModels(true);
    setProbeMessage(null);
    try {
      const res = await probeApiProfileModels({
        id: editingProfileId || undefined,
        protocol: pProto,
        baseUrl: pBaseUrl.trim(),
        apiKey: pApiKey.trim() || undefined,
      });
      setProbedModels(res.models ?? []);
      if (res.ok && res.models.length > 0) {
        if (!pModel.trim()) setPModel(res.models[0]);
        setProbeMessage({
          ok: true,
          text:
            locale === "zh"
              ? `已探测到 ${res.models.length} 个模型 (${res.rttMs}ms)，可点击下方标签填入或留空按会话选择`
              : `Detected ${res.models.length} models (${res.rttMs}ms). Click a chip or leave empty to pick per session.`,
        });
      } else {
        setProbeMessage({
          ok: false,
          text:
            locale === "zh"
              ? `${res.message || "网关未返回模型列表"} (${res.rttMs}ms) — 请直接手动填写 Model ID 兜底`
              : `${res.message || "Gateway did not return models"} (${res.rttMs}ms) — enter Model ID manually`,
        });
      }
    } catch (err) {
      setProbeMessage({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbingModels(false);
    }
  };

  const handleCreateProfile = async () => {
    if (savingProfile) return;
    if (!pName.trim()) {
      setProfileError(
        locale === "zh" ? "配置名称不能为空" : "Profile name is required",
      );
      return;
    }
    if (!pBaseUrl.trim()) {
      setProfileError(
        locale === "zh" ? "服务地址不能为空" : "Base URL is required",
      );
      return;
    }
    setSavingProfile(true);
    setProfileError("");
    try {
      await upsertApiProfile({
        id: editingProfileId || undefined,
        name: pName.trim(),
        protocol: pProto,
        baseUrl: pBaseUrl.trim(),
        apiKey: pApiKey.trim() || undefined,
        model: pModel.trim(),
        cliPassthrough: pPassthrough,
      });
      resetProfileForm();
      setShowProfileForm(false);
    } catch (error) {
      setProfileError(error instanceof Error ? error.message : String(error));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleTestProfile = async (id: string) => {
    try {
      const res = await testApiProfile(id);
      setTestResults((m) => ({
        ...m,
        [id]: {
          ok: res.ok,
          rttMs: res.rttMs,
          message: res.ok
            ? (locale === "zh" ? "接口可访问" : "Endpoint accessible") +
              " · " +
              (res.modelListed === true
                ? locale === "zh"
                  ? "模型已列出"
                  : "Model listed"
                : res.modelListed === false
                  ? locale === "zh"
                    ? "返回的目录中没有此模型"
                    : "Model absent from this catalog"
                  : locale === "zh"
                    ? "模型权限未确认"
                    : "Model access unverified")
            : res.message,
        },
      }));
    } catch (err) {
      setTestResults((m) => ({
        ...m,
        [id]: {
          ok: false,
          rttMs: 0,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  };

  const handleSshAction = async (
    targetId: string,
    action: "status" | "upgrade" | "stop" | "clean",
  ) => {
    try {
      const out = await manageRemoteSsh(targetId, action);
      setSshOutput((m) => ({ ...m, [targetId]: out }));
    } catch (err) {
      setSshOutput((m) => ({
        ...m,
        [targetId]: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Sliders }> =
    [
      { id: "general", label: t("settings.tab.general"), icon: Sliders },
      {
        id: "appearance",
        label: locale === "zh" ? "外观" : "Appearance",
        icon: Palette,
      },
      {id:"shortcuts",label:zh?"快捷键":"Shortcuts",icon:Keyboard},
      {id:"sessions",label:zh?"归档与回收站":"Archive & trash",icon:Archive},
      {id:"schedules",label:zh?"定时任务":"Schedules",icon:CalendarClock},
      {id:"models",label:zh?"模型":"Models",icon:Layers3},
      { id: "agents", label: zh ? "助手" : "Agents", icon: Bot },
      { id: "doctor", label: zh ? "环境医生" : "Doctor", icon: Stethoscope },
      {id:"extensions",label:zh?"技能与 MCP":"Skills & MCP",icon:Blocks},
      { id: "profiles", label: t("settings.tab.profiles"), icon: KeyRound },
      { id: "guardrails", label: zh ? "成本与安全护栏" : "Budget & Guardrails", icon: ShieldCheck },
      ...(!platform.isMobileOS
        ? [
            {
              id: "host" as const,
              label: zh ? "本机与远程控制" : "Local host",
              icon: Monitor,
            },
          ]
        : []),
      { id: "coord", label: t("settings.tab.coord"), icon: ShieldCheck },
      { id: "ssh", label: t("settings.tab.ssh"), icon: Server },
    ];

  const themeOptions: Array<{
    id: ThemePreference;
    label: string;
    icon: typeof Sun;
  }> = [
    {
      id: "system",
      label: `${t("settings.theme.system")} (${systemTheme === "dark" ? t("settings.theme.dark") : t("settings.theme.light")})`,
      icon: Monitor,
    },
    { id: "light", label: t("settings.theme.light"), icon: Sun },
    { id: "dark", label: t("settings.theme.dark"), icon: Moon },
  ];

  const copyText = async (txt: string) => {
    try {
      await platform.clipboard.writeText(txt);
      showToast(
        locale === "zh" ? "已复制到剪贴板" : "Copied to clipboard",
        "success",
      );
    } catch {
      showToast(
        locale === "zh" ? "剪贴板不可用" : "Clipboard unavailable",
        "error",
      );
    }
  };

  if (!open) return null;
  const close = () => setModal("settingsOpen", false);
  return (
    <Dialog.Root
      open={open}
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
          {tabs.filter(({id})=>features.remoteAccess || !["host","coord","ssh"].includes(id)).map(({ id, label, icon: Icon }) => (
            <Action
              key={id}
              title={label}
              aria-label={label}
              type="button"
              aria-current={tab === id ? "page" : undefined}
              data-group={
                id === "agents" ||
                id === (platform.isMobileOS ? "coord" : "host") ||
                undefined
              }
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
              {tabs.find((item) => item.id === tab)?.label}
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
              {tab==="sessions"&&<Sessions key={activeHost}/>}
              {tab==="schedules"&&<Schedules key={activeHost}/>}
              {tab==="shortcuts"&&<Shortcuts/>}
              {tab==="models"&&<ModelSettings key={activeHost}/>}
              {tab==="extensions"&&<><ExtensionAccess/><Outlet at="settings"/></>}
              {tab==="extensions"&&<Extensions key={activeHost} close={close}/>}
              <Activity mode={tab === "agents" ? "visible" : "hidden"}>
                <AgentSettings key={activeHost} />
              </Activity>
              {tab === "doctor" && (
                <div className="space-y-4">
                  <EnvironmentDoctorPanel key={activeHost} close={close} />
                  <EcosystemSettingsPanel key={`eco-${activeHost}`} />
                </div>
              )}
              {tab === "appearance" && (
                <div className="space-y-4">
                  {/* Theme 3-state selector */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
                    <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                      {t("settings.theme.title")}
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
                              {locale === "zh" && opt.id === "system"
                                ? "系统"
                                : opt.label}
                            </span>
                          </Action>
                        );
                      })}
                    </div>
                  </div>

                  <AppearancePanel />
                </div>
              )}
              {tab === "general" && (
                <div className="settings-general">
                  <Power/><label className="delivery-setting">
                <span>{zh?"任务运行时发送消息":"When sending during a task"}
                <small>{delivery==="queue"?(zh?"当前轮次完成后依次发送，关闭应用后暂停。":"Send in order after this turn. Closing the app pauses the queue."):(zh?"优先使用原生引导，不支持时自动排队。":"Use live steering where supported, otherwise queue.")}</small></span>
                <Choice aria-label={zh?"消息发送方式":"Message delivery"} value={delivery} onChange={e=>chooseDelivery(e.target.value==="steer"?"steer":"queue")}>
                <option value="queue">{zh?"排队":"Queue"}</option><option value="steer">{zh?"引导":"Steer"}</option></Choice>
                </label>
                  {/* Language */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 flex items-center justify-between gap-3">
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
              )}
              {tab === "host" && (
                <div className="space-y-4">
                  <EngineCard key={activeHost} />
                  {/* Local Environment & Explicit Remote Control Gate */}
                  {!platform.isMobileOS && (
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                            <Radio
                              className={`h-4 w-4 ${
                                remoteControlEnabled
                                  ? "text-[var(--accent-emerald)]"
                                  : "text-[var(--text-muted)]"
                              }`}
                            />
                            <span>{t("settings.remote.title")}</span>
                            <span
                              className={`font-mono-num rounded-full border px-2 py-px text-[10px] ${
                                remoteControlEnabled
                                  ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                                  : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]"
                              }`}
                            >
                              {remoteControlEnabled
                                ? t("sidebar.remoteOn")
                                : t("sidebar.remoteOff")}
                            </span>
                          </div>
                          <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                            {remoteControlEnabled
                              ? t("settings.remote.onDesc")
                              : t("settings.remote.offDesc")}
                          </p>
                        </div>

                        <Action
                          type="button"
                          disabled={remoteControlBusy}
                          onClick={() =>
                            void toggleRemoteControl(!remoteControlEnabled)
                          }
                          className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                            remoteControlEnabled
                              ? "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/15"
                              : "border-transparent bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] hover:opacity-90"
                          }`}
                        >
                          {remoteControlBusy && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          <span>
                            {remoteControlEnabled
                              ? t("settings.remote.disable")
                              : t("settings.remote.enable")}
                          </span>
                        </Action>
                      </div>

                      {remoteControlEnabled && <ManageDevices />}
                      {/* Compact local CLI & daemon probe badges */}
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                        <div className="font-mono-num flex flex-wrap items-center gap-2 text-[11px]">
                          {[
                            {
                              name: "git",
                              ok: localEnv?.git.installed,
                              ver: localEnv?.git.version,
                            },
                            ...agents
                              .filter((a) => a.available)
                              .map((a) => ({
                                name: a.label,
                                ok: true,
                                ver: a.version,
                              })),
                            {
                              name: "proverd",
                              ok:
                                localEnv?.daemon.binaryFound ||
                                localEnv?.daemon.running,
                              ver: localEnv?.daemon.mode,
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
                  )}
                </div>
              )}

              {/* Tab 1: Citadel & prover-coord */}
              {tab === "coord" && (
                <div className="space-y-4">
                  {/* Local Native Cryptographic Identity */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
                        <ShieldCheck className="h-4 w-4 text-[var(--accent-emerald)]" />
                        <span>
                          {zh
                            ? "设备身份"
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

                  {/* Coord URL + Direct UDP STUN Probe */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[var(--text-primary)]">
                        {zh
                          ? "协调服务与直连检测"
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

                  {/* Android UnifiedPush Offline Blind Wakeup + Optional Keep-Alive */}
                  {typeof window !== "undefined" && window.AndroidPush && (
                    <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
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
                          : "Sends zero-content wakeup pings via UnifiedPush (ntfy/NextPush compatible) when backgrounded; tapping reconnects P2P to fetch the approval card."}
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
                            onClick={() => window.AndroidPush?.requestNotificationPermission?.()}
                            className="shrink-0 rounded border border-[var(--accent-amber)]/50 bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)]"
                          >
                            {zh ? "授予权限" : "Grant"}
                          </Action>
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <Field
                          value={androidPushDistributor}
                          onChange={(e) => setAndroidPushDistributor(e.target.value)}
                          placeholder="io.heckel.ntfy"
                          className="font-mono-num prism-focus min-w-[160px] flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                        />
                        <Action
                          type="button"
                          onClick={() => {
                            window.AndroidPush?.registerUnifiedPush(androidPushDistributor);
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
                        {androidPushEndpoint && (
                          <Action
                            type="button"
                            onClick={() => {
                              window.AndroidPush?.unregisterUnifiedPush();
                              setAndroidPushEndpoint("");
                            }}
                            className="rounded-md border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/10"
                          >
                            {zh ? "注销" : "Unregister"}
                          </Action>
                        )}
                      </div>
                      {androidPushEndpoint && (
                        <div className="font-mono-num truncate rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-2.5 py-1 text-[10.5px] text-[var(--accent-emerald)]">
                          {pushStatus === "synced" ? (locale==="zh" ? "已同步" : "Synced") : pushStatus === "failed" ? (locale==="zh" ? "同步失败，正在重试" : "Sync failed, retrying") : (locale==="zh" ? "仅本机注册" : "Registered locally")}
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
                              ? "无自建 ntfy 时可开启常驻通知保活直连通道"
                              : "Keeps direct LAN/P2P socket active without UnifiedPush"}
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

                  {/* 5-Minute Single-Use Pairing Token Generator */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2">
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
                          <span>{zh ? "生成配对码" : "Generate Token"}</span>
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
                  </div>

                  {/* Bound devices */}
                  <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
                    <div className="mb-2 flex items-center justify-between">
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
                              onClick={() => void revokeCoordDevice(d.deviceId)}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 px-2 py-1 text-[10.5px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20"
                            >
                              <ShieldOff className="h-3 w-3" />
                              <span>{zh ? "撤销" : "Revoke"}</span>
                            </Action>
                          )}
                        </div>
                      ))}
                      {coordDevices.length === 0 && (
                        <div className="py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                          {zh
                            ? "暂未绑定设备，可继续使用直连模式。"
                            : "No devices registered on prover-coord (direct-only mode active)."}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Tab 2: Host-Local API Profiles (0600) */}
              {tab === "profiles" && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-[11.5px] text-[var(--text-secondary)]">
                      {zh
                        ? "密钥保存在当前主机，界面只显示脱敏值。"
                        : "Keys stay on this host and are masked in the interface."}
                    </p>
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
                    <div className="space-y-2.5 rounded-lg border border-[var(--accent-sky)]/40 bg-[var(--bg-canvas)] p-3.5">
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label className="text-[11px] text-[var(--text-secondary)]">
                          {zh ? "配置名称 *" : "Profile Name *"}
                          <Field
                            required
                            value={pName}
                            onChange={(e) => setPName(e.target.value)}
                            placeholder="e.g. DeepSeek"
                            className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                          />
                        </label>
                        <label className="text-[11px] text-[var(--text-secondary)]">
                          {zh ? "协议" : "Protocol"}
                          <Choice
                            value={pProto}
                            onChange={(e) =>
                              setPProto(e.target.value as ApiProfileProtocol)
                            }
                            className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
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
                        <label className="text-[11px] text-[var(--text-secondary)]">
                          {zh ? "服务地址" : "Base URL"}
                          <Field
                            value={pBaseUrl}
                            onChange={(e) => setPBaseUrl(e.target.value)}
                            className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                          />
                        </label>
                        <label className="text-[11px] text-[var(--text-secondary)]">
                          <span className="flex items-center justify-between gap-2">
                            <span>
                              {zh
                                ? "默认模型 ID（可选）"
                                : "Default Model ID (optional)"}
                            </span>
                            <Action
                              type="button"
                              disabled={probingModels || !pBaseUrl.trim()}
                              onClick={() => void handleProbeProfileModels()}
                              className="inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-sky)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                            >
                              <RefreshCw
                                className={`h-2.5 w-2.5 ${probingModels ? "animate-spin" : ""}`}
                              />
                              <span>{zh ? "探测模型" : "Detect"}</span>
                            </Action>
                          </span>
                          <Field
                            value={pModel}
                            onChange={(e) => setPModel(e.target.value)}
                            placeholder={
                              zh
                                ? "留空则按会话选择；网关无 /models 时手动填写"
                                : "Optional; enter manually if gateway omits /models"
                            }
                            className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                          />
                        </label>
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
                        <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1.5">
                          {probedModels.slice(0, 32).map((mid) => (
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
                        </div>
                      )}
                      <label className="block text-[11px] text-[var(--text-secondary)]">
                        {zh
                          ? "API 密钥或环境变量引用"
                          : "API key or environment variable"}
                        <Field
                          type="password"
                          autoComplete="new-password"
                          spellCheck={false}
                          value={pApiKey}
                          onChange={(e) => setPApiKey(e.target.value)}
                          placeholder="sk-... or ${OPENAI_API_KEY} (optional for local Ollama/vLLM)"
                          className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                        />
                      </label>
                      <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                        <Checkbox
                          wrapLabel={false}
                          checked={pPassthrough}
                          onChange={(e) => setPPassthrough(e.target.checked)}
                        />
                        <span>
                          {zh
                            ? "将配置传入 Claude Code 或 Codex 的子进程环境"
                            : "Inject into Claude Code / Codex CLI subprocess env (`cliPassthrough`)"}
                        </span>
                      </label>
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
                            !pName.trim() ||
                            !pBaseUrl.trim()
                          }
                          onClick={() => void handleCreateProfile()}
                          className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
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
                      return (
                        <div
                          key={prof.id}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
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
                              </div>
                              <div className="font-mono-num mt-1 text-[11px] text-[var(--text-secondary)]">
                                {prof.baseUrl} ·{" "}
                                <span className="text-[var(--text-primary)]">
                                  {prof.model ||
                                    (zh
                                      ? "未设默认模型（按会话选择）"
                                      : "No default model")}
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
                                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              >
                                <span>{zh ? "编辑" : "Edit"}</span>
                              </Action>
                              <Action
                                type="button"
                                onClick={() => void handleTestProfile(prof.id)}
                                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                              >
                                <Zap className="h-3 w-3 text-[var(--accent-emerald)]" />
                                <span>{zh ? "测试" : "Test"}</span>
                              </Action>
                              <Action
                                type="button"
                                onClick={() => void deleteApiProfile(prof.id)}
                                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-muted)] hover:border-[var(--accent-rose)]/40 hover:text-[var(--accent-rose)]"
                                aria-label={zh ? "删除配置" : "Delete profile"}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Action>
                            </div>
                          </div>
                          {test && (
                            <div
                              className={`font-mono-num mt-2 flex items-center gap-1.5 rounded border px-2 py-1 text-[10.5px] ${
                                test.ok
                                  ? "border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 text-[var(--accent-emerald)]"
                                  : "border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)]"
                              }`}
                            >
                              <CheckCircle2 className="h-3 w-3 shrink-0" />
                              <span>
                                {test.message} ({test.rttMs}ms)
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {apiProfiles.length === 0 && !showProfileForm && (
                      <div className="rounded-lg border border-dashed border-[var(--border-subtle)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                        {locale === "zh"
                          ? "暂无自定义 API Profile。可直接用本机 Codex / Claude CLI，或点击右上角新增 OpenAI / Anthropic / Gemini / Ollama 端点。"
                          : "No custom API profiles yet. Use your installed Codex / Claude CLI directly or add an OpenAI / Anthropic / Gemini / Ollama endpoint."}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {tab === "guardrails" && <TelemetryPolicyTab />}
              {/* Tab 3: SSH Targets & Remote proverd Lifecycle */}
              {tab === "ssh" && (
                <div className="space-y-3">
                  <p className="text-[11.5px] text-[var(--text-secondary)]">
                    {zh
                      ? "在远程主机上管理会话服务。SSH 私钥保留在本机。"
                      : "Manage the remote session service. SSH private keys stay on this device."}
                  </p>
                  <div className="space-y-2">
                    {sshTargets.map((s) => (
                      <div
                        key={s.id}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3"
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
                              {s.remoteOs ?? "linux"}/{s.remoteArch ?? "amd64"}{" "}
                              · proverd {s.remoteVersion ?? "unbootstrapped"}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {(
                              ["status", "upgrade", "stop", "clean"] as const
                            ).map((act) => (
                              <Action
                                key={act}
                                type="button"
                                onClick={() => void handleSshAction(s.id, act)}
                                className={`rounded-md border px-2 py-1 text-[10.5px] font-medium capitalize ${
                                  act === "stop" || act === "clean"
                                    ? "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20"
                                    : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                                }`}
                              >
                                {act}
                              </Action>
                            ))}
                          </div>
                        </div>
                        {sshOutput[s.id] && (
                          <pre className="font-mono-num mt-2 overflow-x-auto rounded-md border border-[var(--border-subtle)] bg-[var(--bg-code)] px-2.5 py-1.5 text-[10.5px] text-[var(--text-secondary)]">
                            {sshOutput[s.id]}
                          </pre>
                        )}
                      </div>
                    ))}
                    {sshTargets.length === 0 && (
                      <div className="rounded-lg border border-dashed border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 text-center text-[12px] text-[var(--text-muted)]">
                        {zh
                          ? "尚未配置 SSH 主机。请通过「添加节点 → SSH 配置」连接。"
                          : 'No SSH hosts configured yet. Use "+ Add Node \u2192 SSH Config" to connect & auto-bootstrap.'}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      </Dialog.Content>
    </Dialog.Root>
  );
}
