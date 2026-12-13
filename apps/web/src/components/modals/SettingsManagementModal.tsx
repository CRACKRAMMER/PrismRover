import { useEffect, useState } from "react";
import {
  CheckCircle2,
  Copy,
  KeyRound,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  ShieldOff,
  Terminal,
  Trash2,
  Wifi,
  Zap,
} from "lucide-react";
import type { ApiProfileProtocol, CoordPairingToken } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { platform, type DeviceIdentitySummary, type StunProbeResult } from "@/platform";
import { useT, useWorkbenchStore, type SettingsTab } from "@/store/useWorkbenchStore";

export function SettingsManagementModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.settingsOpen);
  const tab = useWorkbenchStore((s) => s.settingsTab);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const setSettingsTab = useWorkbenchStore((s) => s.setSettingsTab);
  const showToast = useWorkbenchStore((s) => s.showToast);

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
      showToast("Rotated ECDSA P-256 DTLS certificate", "success");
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
      showToast("Generated 5-minute single-use pairing token", "success");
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

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof ShieldCheck }> = [
    { id: "coord", label: t("settings.tab.coord"), icon: ShieldCheck },
    { id: "profiles", label: t("settings.tab.profiles"), icon: KeyRound },
    { id: "ssh", label: t("settings.tab.ssh"), icon: Server },
  ];

  const copyText = async (txt: string) => {
    try {
      await platform.clipboard.writeText(txt);
      showToast("Copied to clipboard", "success");
    } catch {
      showToast("Clipboard unavailable", "error");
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
      <div className="mb-4 flex items-center gap-1 rounded border border-[#27272A] bg-[#09090B] p-1">
        {tabs.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSettingsTab(item.id)}
              className={`flex flex-1 items-center justify-center gap-1.5 rounded px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                active ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab 1: Citadel & prover-coord */}
      {tab === "coord" && (
        <div className="space-y-4">
          {/* Local Native Cryptographic Identity */}
          <div className="rounded border border-[#27272A] bg-[#09090B] p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-zinc-100">
                <ShieldCheck className="h-4 w-4 text-[#10B981]" />
                <span>Device Identity (Ed25519 + ECDSA P-256 Pin)</span>
              </div>
              <button
                type="button"
                onClick={() => void handleRotateCert()}
                className="inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2 py-1 text-[11px] text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
              >
                <RefreshCw className="h-3 w-3" />
                <span>Rotate DTLS Cert</span>
              </button>
            </div>
            {identity && (
              <div className="font-mono-num space-y-1 text-[11px] text-zinc-400">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Ed25519:</span>
                  <span className="truncate text-zinc-200">{identity.ed25519Pubkey}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">DTLS Pin:</span>
                  <span className="truncate text-emerald-300">{identity.dtlsFingerprint}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Expires:</span>
                  <span>{identity.dtlsExpiresAt.slice(0, 10)}</span>
                </div>
              </div>
            )}
          </div>

          {/* Coord URL + Direct UDP STUN Probe */}
          <div className="rounded border border-[#27272A] bg-[#09090B] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-zinc-100">prover-coord & Direct UDP STUN</span>
              <span className="font-mono-num inline-flex items-center gap-1 rounded border border-[#10B981]/35 bg-[#10B981]/10 px-2 py-0.5 text-[10px] text-[#10B981]">
                <ShieldCheck className="h-3 w-3" />
                TURN Disabled (Fail-Closed)
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <label className="block text-[11px] text-zinc-400">
                Signaling Base URL (TCP 443 WSS)
                <input
                  value={coordUrl}
                  onChange={(e) => setCoordUrl(e.target.value)}
                  className="font-mono-num mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
                />
              </label>
              <label className="block text-[11px] text-zinc-400">
                Direct UDP STUN (Never behind Nginx/Tunnel)
                <div className="mt-1 flex gap-1.5">
                  <input
                    value={stunAddr}
                    onChange={(e) => setStunAddr(e.target.value)}
                    className="font-mono-num min-w-0 flex-1 rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
                  />
                  <button
                    type="button"
                    disabled={probingStun}
                    onClick={() => void handleProbeStun()}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2.5 py-1 text-[11px] text-zinc-200 hover:border-[#3F3F46]"
                  >
                    <Wifi className="h-3 w-3 text-sky-400" />
                    <span>{probingStun ? "…" : "Probe"}</span>
                  </button>
                </div>
              </label>
            </div>
            {stunRes && (
              <div
                className={`font-mono-num rounded border px-2.5 py-1.5 text-[11px] ${
                  stunRes.reachable
                    ? "border-[#10B981]/35 bg-[#10B981]/10 text-emerald-200"
                    : "border-[#F43F5E]/40 bg-[#F43F5E]/10 text-rose-200"
                }`}
              >
                {stunRes.reachable
                  ? `STUN OK · Reflexive ${stunRes.mappedIp}:${stunRes.mappedPort} · ${stunRes.rttMs}ms`
                  : `STUN Failed · ${stunRes.error}`}
              </div>
            )}
          </div>

          {/* 5-Minute Single-Use Pairing Token Generator */}
          <div className="rounded border border-[#27272A] bg-[#09090B] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-zinc-100">Single-Use Pairing Token (5m TTL)</span>
              <div className="flex items-center gap-1.5">
                <select
                  value={pairRole}
                  onChange={(e) => setPairRole(e.target.value as "host" | "client")}
                  className="rounded border border-[#27272A] bg-[#111114] px-2 py-1 text-[11px] text-zinc-200"
                >
                  <option value="host">Role: Host (proverd)</option>
                  <option value="client">Role: Client (Tauri)</option>
                </select>
                <button
                  type="button"
                  onClick={() => void handleGenToken()}
                  className="inline-flex items-center gap-1 rounded bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-[#09090B] hover:bg-white"
                >
                  <Plus className="h-3 w-3" />
                  <span>Generate Token</span>
                </button>
              </div>
            </div>
            {pairingTok && (
              <div className="space-y-1.5 rounded border border-[#38BDF8]/35 bg-[#111114] p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <code className="font-mono-num truncate text-[11px] text-sky-300">{pairingTok.token}</code>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(`prover login --coord ${coordUrl} --pairing-token ${pairingTok.token}`)
                    }
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[10.5px] text-zinc-200 hover:border-[#3F3F46]"
                  >
                    <Copy className="h-3 w-3" />
                    <span>Copy CLI Cmd</span>
                  </button>
                </div>
                <pre className="font-mono-num overflow-x-auto text-[10.5px] text-zinc-400">
                  prover login --coord {coordUrl} --pairing-token {pairingTok.token}
                </pre>
              </div>
            )}
          </div>

          {/* Bound Devices Table (Embedded Admin Panel) */}
          <div className="rounded border border-[#27272A] bg-[#09090B] p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-[12px] font-medium text-zinc-100">
                Bound Devices ({coordDevices.length})
              </span>
              <span className="text-[10.5px] text-zinc-500">Dual-Auth: Citadel Admin + Ed25519</span>
            </div>
            <div className="divide-y divide-[#27272A]">
              {coordDevices.map((d) => (
                <div key={d.deviceId} className="flex items-center justify-between gap-3 py-2 text-[11.5px]">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-zinc-100">{d.alias}</span>
                      <span className="font-mono-num rounded border border-[#27272A] bg-[#18181B] px-1.5 py-px text-[10px] text-zinc-400">
                        {d.role}
                      </span>
                      {d.revoked && (
                        <span className="rounded bg-[#F43F5E]/15 px-1.5 py-px text-[10px] text-[#F43F5E]">
                          Revoked
                        </span>
                      )}
                    </div>
                    <div className="font-mono-num mt-0.5 truncate text-[10.5px] text-zinc-500">
                      {d.dtlsFingerprint}
                    </div>
                  </div>
                  {!d.revoked && (
                    <button
                      type="button"
                      onClick={() => void revokeCoordDevice(d.deviceId)}
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-[#F43F5E]/35 bg-[#F43F5E]/10 px-2 py-1 text-[10.5px] text-[#F43F5E] hover:bg-[#F43F5E]/20"
                    >
                      <ShieldOff className="h-3 w-3" />
                      <span>Revoke</span>
                    </button>
                  )}
                </div>
              ))}
              {coordDevices.length === 0 && (
                <div className="py-4 text-center text-[11.5px] text-zinc-500">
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
          <div className="flex items-center justify-between">
            <p className="text-[11.5px] text-zinc-400">
              API keys are stored strictly on the host (`0600`), masked in UI responses, and never sent to `prover-coord`.
            </p>
            <button
              type="button"
              onClick={() => setShowProfileForm((v) => !v)}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-[#09090B] hover:bg-white"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Profile</span>
            </button>
          </div>

          {showProfileForm && (
            <div className="space-y-2.5 rounded border border-[#38BDF8]/40 bg-[#09090B] p-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <label className="text-[11px] text-zinc-400">
                  Profile Name
                  <input
                    value={pName}
                    onChange={(e) => setPName(e.target.value)}
                    placeholder="e.g. DeepSeek Reasoner"
                    className="mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[12px] text-zinc-100"
                  />
                </label>
                <label className="text-[11px] text-zinc-400">
                  Protocol
                  <select
                    value={pProto}
                    onChange={(e) => setPProto(e.target.value as ApiProfileProtocol)}
                    className="mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[12px] text-zinc-100"
                  >
                    <option value="openai_compat">OpenAI-Compatible (/v1/chat/completions)</option>
                    <option value="anthropic">Anthropic (/v1/messages)</option>
                    <option value="gemini">Gemini (generateContent)</option>
                  </select>
                </label>
                <label className="text-[11px] text-zinc-400">
                  Base URL
                  <input
                    value={pBaseUrl}
                    onChange={(e) => setPBaseUrl(e.target.value)}
                    className="font-mono-num mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
                  />
                </label>
                <label className="text-[11px] text-zinc-400">
                  Model ID
                  <input
                    value={pModel}
                    onChange={(e) => setPModel(e.target.value)}
                    className="font-mono-num mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
                  />
                </label>
              </div>
              <label className="block text-[11px] text-zinc-400">
                API Key or `${"{ENV_VAR}"}` Reference
                <input
                  value={pApiKey}
                  onChange={(e) => setPApiKey(e.target.value)}
                  placeholder="sk-... or ${OPENAI_API_KEY} (optional for local Ollama/vLLM)"
                  className="font-mono-num mt-1 w-full rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[11.5px] text-zinc-100"
                />
              </label>
              <label className="flex items-center gap-2 text-[11.5px] text-zinc-300">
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
                  className="rounded border border-[#27272A] px-2.5 py-1 text-[11px] text-zinc-400"
                >
                  {t("modal.cancel")}
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateProfile()}
                  className="rounded bg-zinc-100 px-3 py-1 text-[11px] font-semibold text-[#09090B]"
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
                <div key={prof.id} className="rounded border border-[#27272A] bg-[#09090B] p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12.5px] font-semibold text-zinc-100">{prof.name}</span>
                        <span className="font-mono-num rounded border border-[#27272A] bg-[#18181B] px-1.5 py-px text-[10px] text-sky-300">
                          {prof.protocol}
                        </span>
                        {prof.cliPassthrough && (
                          <span className="font-mono-num rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-px text-[10px] text-violet-300">
                            CLI Env Passthrough
                          </span>
                        )}
                      </div>
                      <div className="font-mono-num mt-1 text-[11px] text-zinc-400">
                        {prof.baseUrl} · <span className="text-zinc-200">{prof.model}</span>
                      </div>
                      <div className="font-mono-num mt-0.5 text-[10.5px] text-zinc-500">
                        Key: {prof.apiKeyMasked || "(none / local model)"}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handleTestProfile(prof.id)}
                        className="inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2 py-1 text-[11px] text-zinc-200 hover:border-[#3F3F46]"
                      >
                        <Zap className="h-3 w-3 text-[#10B981]" />
                        <span>Test</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteApiProfile(prof.id)}
                        className="rounded border border-[#27272A] bg-[#18181B] p-1 text-zinc-400 hover:border-[#F43F5E]/40 hover:text-[#F43F5E]"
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
                          ? "border-[#10B981]/35 bg-[#10B981]/10 text-emerald-200"
                          : "border-[#F43F5E]/40 bg-[#F43F5E]/10 text-rose-200"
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
          </div>
        </div>
      )}

      {/* Tab 3: SSH Targets & Remote proverd Lifecycle */}
      {tab === "ssh" && (
        <div className="space-y-3">
          <p className="text-[11.5px] text-zinc-400">
            Lightweight SSH gateway & Auto-Bootstrap lifecycle (`ssh.manageRemote`). Private keys stay strictly local on each client/host.
          </p>
          <div className="space-y-2">
            {sshTargets.map((s) => (
              <div key={s.id} className="rounded border border-[#27272A] bg-[#09090B] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <Terminal className="h-3.5 w-3.5 text-sky-400" />
                      <span className="font-semibold text-zinc-100">{s.name}</span>
                      <span className="font-mono-num text-[11px] text-zinc-400">
                        {s.user}@{s.hostname}:{s.port}
                      </span>
                    </div>
                    <div className="font-mono-num mt-0.5 text-[10.5px] text-zinc-500">
                      {s.remoteOs ?? "linux"}/{s.remoteArch ?? "amd64"} · proverd {s.remoteVersion ?? "unbootstrapped"}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    {(["status", "upgrade", "stop", "clean"] as const).map((act) => (
                      <button
                        key={act}
                        type="button"
                        onClick={() => void handleSshAction(s.id, act)}
                        className={`rounded border px-2 py-1 text-[10.5px] font-medium capitalize ${
                          act === "stop" || act === "clean"
                            ? "border-[#F43F5E]/35 bg-[#F43F5E]/10 text-[#F43F5E] hover:bg-[#F43F5E]/20"
                            : "border-[#27272A] bg-[#18181B] text-zinc-200 hover:border-[#3F3F46]"
                        }`}
                      >
                        {act}
                      </button>
                    ))}
                  </div>
                </div>
                {sshOutput[s.id] && (
                  <pre className="font-mono-num mt-2 overflow-x-auto rounded border border-[#27272A] bg-[#111114] px-2.5 py-1.5 text-[10.5px] text-zinc-300">
                    {sshOutput[s.id]}
                  </pre>
                )}
              </div>
            ))}
            {sshTargets.length === 0 && (
              <div className="rounded border border-[#27272A] bg-[#09090B] p-4 text-center text-[12px] text-zinc-500">
                No SSH hosts configured yet. Use "+ Add Node → SSH Config" to connect & auto-bootstrap.
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
