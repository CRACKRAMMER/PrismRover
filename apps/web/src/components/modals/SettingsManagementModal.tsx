import { useEffect, useState } from "react";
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
import type { ApiProfileProtocol, CoordPairingToken } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { platform, type DeviceIdentitySummary, type StunProbeResult } from "@/platform";
import { useT, useWorkbenchStore, type SettingsTab } from "@/store/useWorkbenchStore";
import { useResolvedTheme, type ThemePreference } from "@/theme/useTheme";

const PRESET_PREFIXES = ["!", ":", ">", "$"];

export function SettingsManagementModal() {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const setLocale = useWorkbenchStore((s) => s.setLocale);
  const open = useWorkbenchStore((s) => s.settingsOpen);
  const tab = useWorkbenchStore((s) => s.settingsTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const setSettingsTab = useWorkbenchStore((s) => s.setSettingsTab);
  const showToast = useWorkbenchStore((s) => s.showToast);

  // Appearance, prefix & local/remote control state
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const { systemTheme } = useResolvedTheme(themePreference);
  const workbenchPrefix = useWorkbenchStore((s) => s.workbenchPrefix);
  const setWorkbenchPrefix = useWorkbenchStore((s) => s.setWorkbenchPrefix);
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

  // SSH state
  const sshTargets = useWorkbenchStore((s) => s.sshTargets);
  const refreshSshTargets = useWorkbenchStore((s) => s.refreshSshTargets);
  const manageRemoteSsh = useWorkbenchStore((s) => s.manageRemoteSsh);

  const [customPrefix, setCustomPrefix] = useState(workbenchPrefix);
  const [identity, setIdentity] = useState<DeviceIdentitySummary | null>(null);
  const [stunAddr, setStunAddr] = useState("stun.example.com:3478");
  const [stunRes, setStunRes] = useState<StunProbeResult | null>(null);
  const [probingStun, setProbingStun] = useState(false);
  const [pairingTok, setPairingTok] = useState<CoordPairingToken | null>(null);
  const [pairRole, setPairRole] = useState<"host" | "client">("host");

  // New API Profile form
  const [showProfileForm, setShowProfileForm] = useState(false);
  const [pName, setPName] = useState("");
  const [pProto, setPProto] = useState<ApiProfileProtocol>("openai_compat");
  const [pBaseUrl, setPBaseUrl] = useState("https://api.deepseek.com/v1");
  const [pApiKey, setPApiKey] = useState("");
  const [pModel, setPModel] = useState("deepseek-reasoner");
  const [pPassthrough, setPPassthrough] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; rttMs: number; message: string }>>({});

  // SSH probe state
  const [sshOutput, setSshOutput] = useState<Record<string, string>>({});

  useEffect(() => {
    setCustomPrefix(workbenchPrefix);
  }, [workbenchPrefix]);

  useEffect(() => {
    if (!open) return;
    void platform.native.getDeviceIdentity().then(setIdentity);
    void refreshCoordDevices();
    void refreshApiProfiles();
    void refreshSshTargets();
  }, [open, refreshCoordDevices, refreshApiProfiles, refreshSshTargets]);

  const handleRotateCert = async () => {
    const next = await platform.native.rotateDtlsCert();
    if (next) {
      setIdentity(next);
      showToast(locale === "zh" ? "已轮换 ECDSA P-256 DTLS 证书" : "Rotated ECDSA P-256 DTLS certificate", "success");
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
        locale === "zh" ? "已生成 5 分钟一次性配对码" : "Generated 5-minute single-use pairing token",
        "success",
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleCreateProfile = async () => {
    if (!pName.trim() || !pBaseUrl.trim() || !pModel.trim()) return;
    await upsertApiProfile({
      name: pName.trim(),
      protocol: pProto,
      baseUrl: pBaseUrl.trim(),
      apiKey: pApiKey.trim() || undefined,
      model: pModel.trim(),
      cliPassthrough: pPassthrough,
    });
    setPName("");
    setPApiKey("");
    setShowProfileForm(false);
  };

  const handleTestProfile = async (id: string) => {
    try {
      const res = await testApiProfile(id);
      setTestResults((m) => ({ ...m, [id]: { ok: res.ok, rttMs: res.rttMs, message: res.message } }));
    } catch (err) {
      setTestResults((m) => ({
        ...m,
        [id]: { ok: false, rttMs: 0, message: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  const handleSshAction = async (targetId: string, action: "status" | "upgrade" | "stop" | "clean") => {
    try {
      const out = await manageRemoteSsh(targetId, action);
      setSshOutput((m) => ({ ...m, [targetId]: out }));
    } catch (err) {
      setSshOutput((m) => ({ ...m, [targetId]: err instanceof Error ? err.message : String(err) }));
    }
  };

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Sliders }> = [
    { id: "general", label: t("settings.tab.general"), icon: Sliders },
    { id: "profiles", label: t("settings.tab.profiles"), icon: KeyRound },
    { id: "coord", label: t("settings.tab.coord"), icon: ShieldCheck },
    { id: "ssh", label: t("settings.tab.ssh"), icon: Server },
  ];

  const themeOptions: Array<{ id: ThemePreference; label: string; icon: typeof Sun }> = [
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
      showToast(locale === "zh" ? "已复制到剪贴板" : "Copied to clipboard", "success");
    } catch {
      showToast(locale === "zh" ? "剪贴板不可用" : "Clipboard unavailable", "error");
    }
  };

  const applyCustomPrefix = (raw: string) => {
    setCustomPrefix(raw);
    const ch = raw.trim().slice(0, 1);
    if (ch && ch !== "/" && ch !== "@") {
      setWorkbenchPrefix(ch);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => setModal("settingsOpen", false)}
      title={t("settings.title")}
      subtitle={t("settings.subtitle")}
      maxWidthClass="max-w-[740px]"
    >
      {/* Tabs */}
      <div className="mb-4 flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1">
        {tabs.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSettingsTab(item.id)}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                active
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 0: General & Appearance */}
      {tab === "general" && (
        <div className="space-y-4">
          {/* Theme 3-state selector */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
            <div className="text-[12.5px] font-medium text-[var(--text-primary)]">{t("settings.theme.title")}</div>
            <div className="grid grid-cols-3 gap-1.5">
              {themeOptions.map((opt) => {
                const Icon = opt.icon;
                const active = themePreference === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setThemePreference(opt.id)}
                    className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-[12px] font-medium transition-colors ${
                      active
                        ? "border-[var(--border-strong)] bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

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
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setLocale(item.id)}
                  className={`rounded-md px-3 py-1 text-[11.5px] font-medium transition-colors ${
                    locale === item.id
                      ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>

          {/* Customizable PrismRover Workbench Command Prefix */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[12.5px] font-medium text-[var(--text-primary)]">{t("settings.prefix.title")}</div>
              <div className="flex items-center gap-1.5">
                {PRESET_PREFIXES.map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => setWorkbenchPrefix(ch)}
                    className={`font-mono-num h-7 w-7 rounded-md border text-[13px] font-semibold transition-colors ${
                      workbenchPrefix === ch
                        ? "border-[var(--border-strong)] bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    {ch}
                  </button>
                ))}
                <input
                  value={customPrefix}
                  onChange={(e) => applyCustomPrefix(e.target.value)}
                  maxLength={1}
                  aria-label="Custom workbench prefix"
                  placeholder="?"
                  className="font-mono-num prism-focus h-7 w-10 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-center text-[13px] font-semibold text-[var(--text-primary)]"
                />
              </div>
            </div>
            <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">{t("settings.prefix.hint")}</p>
            <div className="font-mono-num flex flex-wrap gap-1.5 text-[11px]">
              {["grill-me", "handoff", "diff", "raw", "theme"].map((cmd) => (
                <span
                  key={cmd}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[var(--text-primary)]"
                >
                  {workbenchPrefix}
                  {cmd}
                </span>
              ))}
            </div>
          </div>

          {/* Local Environment & Explicit Remote Control Gate */}
          {!platform.isMobileOS && (
            <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                    <Radio
                      className={`h-4 w-4 ${
                        remoteControlEnabled ? "text-[var(--accent-emerald)]" : "text-[var(--text-muted)]"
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
                      {remoteControlEnabled ? t("sidebar.remoteOn") : t("sidebar.remoteOff")}
                    </span>
                  </div>
                  <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {remoteControlEnabled ? t("settings.remote.onDesc") : t("settings.remote.offDesc")}
                  </p>
                </div>

                <button
                  type="button"
                  disabled={remoteControlBusy}
                  onClick={() => void toggleRemoteControl(!remoteControlEnabled)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[11.5px] font-medium transition-colors disabled:opacity-50 ${
                    remoteControlEnabled
                      ? "border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/15"
                      : "border-transparent bg-[var(--btn-primary-bg)] text-[var(--btn-primary-fg)] hover:opacity-90"
                  }`}
                >
                  {remoteControlBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>{remoteControlEnabled ? t("settings.remote.disable") : t("settings.remote.enable")}</span>
                </button>
              </div>

              {/* Compact local CLI & daemon probe badges */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5">
                <div className="font-mono-num flex flex-wrap items-center gap-2 text-[11px]">
                  {[
                    { name: "git", ok: localEnv?.git.installed, ver: localEnv?.git.version },
                    { name: "codex", ok: localEnv?.codex.installed, ver: localEnv?.codex.version },
                    { name: "claude", ok: localEnv?.claude.installed, ver: localEnv?.claude.version },
                    { name: "proverd", ok: localEnv?.daemon.binaryFound || localEnv?.daemon.running, ver: localEnv?.daemon.mode },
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
                          item.ok ? "bg-[var(--accent-emerald)]" : "bg-[var(--text-muted)]"
                        }`}
                      />
                      <span>{item.name}</span>
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={probingEnv}
                  onClick={() => void probeLocalEnv()}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <RefreshCw className={`h-3 w-3 ${probingEnv ? "animate-spin" : ""}`} />
                  <span>{t("onboarding.rescan")}</span>
                </button>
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
                <span>Device Identity (Ed25519 + ECDSA P-256 Pin)</span>
              </div>
              <button
                type="button"
                onClick={() => void handleRotateCert()}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Rotate DTLS Cert</span>
              </button>
            </div>
            {identity && (
              <div className="font-mono-num space-y-1 text-[11px] text-[var(--text-secondary)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">Ed25519:</span>
                  <span className="truncate text-[var(--text-primary)]">{identity.ed25519Pubkey}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">DTLS Pin:</span>
                  <span className="truncate text-[var(--accent-emerald)]">{identity.dtlsFingerprint}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">Expires:</span>
                  <span>{identity.dtlsExpiresAt.slice(0, 10)}</span>
                </div>
              </div>
            )}
          </div>

          {/* Coord URL + Direct UDP STUN Probe */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-[var(--text-primary)]">prover-coord & Direct UDP STUN</span>
              <span className="font-mono-num inline-flex items-center gap-1 rounded border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 px-2 py-0.5 text-[10px] text-[var(--accent-emerald)]">
                <ShieldCheck className="h-3 w-3" />
                TURN Disabled (Fail-Closed)
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="block text-[11px] text-[var(--text-secondary)]">
                Signaling Base URL (TCP 443 WSS)
                <input
                  value={coordUrl}
                  onChange={(e) => setCoordUrl(e.target.value)}
                  placeholder="https://coord.example.com"
                  className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                />
              </label>
              <label className="block text-[11px] text-[var(--text-secondary)]">
                Direct UDP STUN (Never behind Nginx/Tunnel)
                <div className="mt-1 flex gap-1.5">
                  <input
                    value={stunAddr}
                    onChange={(e) => setStunAddr(e.target.value)}
                    className="font-mono-num prism-focus min-w-0 flex-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                  />
                  <button
                    type="button"
                    disabled={probingStun}
                    onClick={() => void handleProbeStun()}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Wifi className="h-3 w-3 text-[var(--accent-sky)]" />
                    <span>{probingStun ? "…" : "Probe"}</span>
                  </button>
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

          {/* 5-Minute Single-Use Pairing Token Generator */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-[var(--text-primary)]">Single-Use Pairing Token (5m TTL)</span>
              <div className="flex items-center gap-1.5">
                <select
                  value={pairRole}
                  onChange={(e) => setPairRole(e.target.value as "host" | "client")}
                  className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
                >
                  <option value="host">Role: Host (proverd)</option>
                  <option value="client">Role: Client (Tauri)</option>
                </select>
                <button
                  type="button"
                  onClick={() => void handleGenToken()}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
                >
                  <Plus className="h-3 w-3" />
                  <span>Generate Token</span>
                </button>
              </div>
            </div>
            {pairingTok && (
              <div className="space-y-1.5 rounded-md border border-[var(--accent-sky)]/35 bg-[var(--bg-code)] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono-num truncate text-[11px] text-[var(--accent-sky)]">{pairingTok.token}</code>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(`prover login --coord ${coordUrl} --pairing-token ${pairingTok.token}`)
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    <Copy className="h-3 w-3" />
                    <span>Copy CLI Cmd</span>
                  </button>
                </div>
                <pre className="font-mono-num overflow-x-auto text-[10.5px] text-[var(--text-secondary)]">
                  prover login --coord {coordUrl} --pairing-token {pairingTok.token}
                </pre>
              </div>
            )}
          </div>

          {/* Bound Devices Table (Embedded Admin Panel) */}
          <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-medium text-[var(--text-primary)]">
                Bound Devices ({coordDevices.length})
              </span>
              <span className="text-[10.5px] text-[var(--text-muted)]">Dual-Auth: Citadel Admin + Ed25519</span>
            </div>
            <div className="divide-y divide-[var(--border-subtle)]">
              {coordDevices.map((d) => (
                <div key={d.deviceId} className="flex items-center justify-between gap-3 py-2 text-[11.5px]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-[var(--text-primary)]">{d.alias}</span>
                      <span className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-px text-[10px] text-[var(--text-secondary)]">
                        {d.role}
                      </span>
                      {d.revoked && (
                        <span className="rounded bg-[var(--accent-rose)]/15 px-1.5 py-px text-[10px] text-[var(--accent-rose)]">
                          Revoked
                        </span>
                      )}
                    </div>
                    <div className="font-mono-num mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]">
                      {d.dtlsFingerprint}
                    </div>
                  </div>
                  {!d.revoked && (
                    <button
                      type="button"
                      onClick={() => void revokeCoordDevice(d.deviceId)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--accent-rose)]/35 bg-[var(--accent-rose)]/10 px-2 py-1 text-[10.5px] text-[var(--accent-rose)] hover:bg-[var(--accent-rose)]/20"
                    >
                      <ShieldOff className="h-3 w-3" />
                      <span>Revoke</span>
                    </button>
                  )}
                </div>
              ))}
              {coordDevices.length === 0 && (
                <div className="py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                  No devices registered on prover-coord (direct-only mode active).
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
              API keys are stored strictly on the host (`0600`), masked in UI responses, and never sent to `prover-coord`.
            </p>
            <button
              type="button"
              onClick={() => setShowProfileForm((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Profile</span>
            </button>
          </div>

          {showProfileForm && (
            <div className="space-y-2.5 rounded-lg border border-[var(--accent-sky)]/40 bg-[var(--bg-canvas)] p-3.5">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="text-[11px] text-[var(--text-secondary)]">
                  Profile Name
                  <input
                    value={pName}
                    onChange={(e) => setPName(e.target.value)}
                    placeholder="e.g. DeepSeek Reasoner"
                    className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                  />
                </label>
                <label className="text-[11px] text-[var(--text-secondary)]">
                  Protocol
                  <select
                    value={pProto}
                    onChange={(e) => setPProto(e.target.value as ApiProfileProtocol)}
                    className="prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
                  >
                    <option value="openai_compat">OpenAI-Compatible (/v1/chat/completions)</option>
                    <option value="anthropic">Anthropic (/v1/messages)</option>
                    <option value="gemini">Gemini (generateContent)</option>
                  </select>
                </label>
                <label className="text-[11px] text-[var(--text-secondary)]">
                  Base URL
                  <input
                    value={pBaseUrl}
                    onChange={(e) => setPBaseUrl(e.target.value)}
                    className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                  />
                </label>
                <label className="text-[11px] text-[var(--text-secondary)]">
                  Model ID
                  <input
                    value={pModel}
                    onChange={(e) => setPModel(e.target.value)}
                    className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                  />
                </label>
              </div>
              <label className="block text-[11px] text-[var(--text-secondary)]">
                API Key or `${"{ENV_VAR}"}` Reference
                <input
                  value={pApiKey}
                  onChange={(e) => setPApiKey(e.target.value)}
                  placeholder="sk-... or ${OPENAI_API_KEY} (optional for local Ollama/vLLM)"
                  className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-primary)]"
                />
              </label>
              <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={pPassthrough}
                  onChange={(e) => setPPassthrough(e.target.checked)}
                />
                <span>Inject into Claude Code / Codex CLI subprocess env (`cliPassthrough`)</span>
              </label>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowProfileForm(false)}
                  className="rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                >
                  {t("modal.cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateProfile()}
                  className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
                >
                  Save Profile
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            {apiProfiles.map((prof) => {
              const test = testResults[prof.id];
              return (
                <div key={prof.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">{prof.name}</span>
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
                        {prof.baseUrl} · <span className="text-[var(--text-primary)]">{prof.model}</span>
                      </div>
                      <div className="font-mono-num mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                        Key: {prof.apiKeyMasked || "(none / local model)"}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleTestProfile(prof.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                      >
                        <Zap className="h-3 w-3 text-[var(--accent-emerald)]" />
                        <span>Test</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteApiProfile(prof.id)}
                        className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 text-[var(--text-muted)] hover:border-[var(--accent-rose)]/40 hover:text-[var(--accent-rose)]"
                        aria-label="Delete profile"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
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

      {/* Tab 3: SSH Targets & Remote proverd Lifecycle */}
      {tab === "ssh" && (
        <div className="space-y-3">
          <p className="text-[11.5px] text-[var(--text-secondary)]">
            Lightweight SSH gateway & Auto-Bootstrap lifecycle (`ssh.manageRemote`). Private keys stay strictly local on each client/host.
          </p>
          <div className="space-y-2">
            {sshTargets.map((s) => (
              <div key={s.id} className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <Terminal className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
                      <span className="font-semibold text-[var(--text-primary)]">{s.name}</span>
                      <span className="font-mono-num text-[11px] text-[var(--text-secondary)]">
                        {s.user}@{s.hostname}:{s.port}
                      </span>
                    </div>
                    <div className="font-mono-num mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                      {s.remoteOs ?? "linux"}/{s.remoteArch ?? "amd64"} · proverd {s.remoteVersion ?? "unbootstrapped"}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {(["status", "upgrade", "stop", "clean"] as const).map((act) => (
                      <button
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
                      </button>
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
                No SSH hosts configured yet. Use "+ Add Node → SSH Config" to connect & auto-bootstrap.
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
