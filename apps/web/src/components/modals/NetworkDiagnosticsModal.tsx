import {platform, type NativeStatus} from "@/platform";
import { Action, Field } from "@/components/ui/Controls";
import { useEffect, useState } from "react";
import { AlertTriangle, Plus, RefreshCw, ShieldCheck, Smartphone, Wifi } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function NetworkDiagnosticsModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.diagnosticsOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const lastDiagnosis = useWorkbenchStore((s) => s.lastDiagnosis);
  const runNetworkDiagnostics = useWorkbenchStore((s) => s.runNetworkDiagnostics);

  const [stunAddr, setStunAddr] = useState("stun.example.com:3478");
  const [native, setNative] = useState<NativeStatus>();
  const zh = useWorkbenchStore(s=>s.locale==="zh");
  const report = (err:unknown) => useWorkbenchStore.getState().showToast(String(err),"error");
  useEffect(() => {
    if (open) void platform.secureStore.status?.().then(setNative).catch(report);
  },[open]);
  const [running, setRunning] = useState(false);

  const run = async () => {
    setRunning(true);
    try {
      await runNetworkDiagnostics(stunAddr);
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    if (open && !lastDiagnosis) {
      void run();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <Modal
      open={open}
      onClose={() => setModal("diagnosticsOpen", false)}
      title={t("diag.title")}
      subtitle={t("diag.subtitle")}
      maxWidthClass="max-w-[580px]"
    >
      {native && <section className="space-y-2 px-3 py-2 text-xs">
        {native.integrations && <div>{[["托盘","Tray",native.integrations.tray],["全局快捷键","Shortcut",native.integrations.shortcut]].map(([cn,en,ok]) =>
          <span key={String(en)} className="mr-4">{zh ? cn : en} · {ok ? "✓" : en==="Shortcut" ? (zh ? "未启用" : "Inactive") : zh ? "不可用" : "Unavailable"}</span>)}</div>}
        <div>{zh ? "客户端凭据存储" : "Client credential storage"} · {native.storage}</div>
        {native.integrations && native.storage==="session-only" && <>
          <p>{zh ? "系统密钥环不可用。新凭据默认仅本次有效。启用文件存储会将密钥与加密文件保存在本机同一目录。" : "Only this session is retained. File storage keeps the key beside the encrypted file on this device."}</p>
          <Action onClick={async()=>{try{await platform.secureStore.allowFile?.();setNative(await platform.secureStore.status?.());}catch(e){report(e);}}}>{zh ? "允许使用加密文件存储" : "Allow encrypted file storage"}</Action>
        </>}
      </section>}
      <div className="space-y-4">
        {/* Strict Zero-Relay Policy Banner */}
        <div className="flex items-start gap-2.5 rounded-lg border border-[var(--accent-emerald)]/35 bg-[var(--accent-emerald)]/10 p-3 text-[12px] text-[var(--text-primary)]">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-emerald)]" />
          <div>
            <div className="font-semibold text-[var(--accent-emerald)]">Fail-Closed No-TURN Enforced</div>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">
              Code, Git diffs, PTY streams, and approvals NEVER traverse public relay servers. Direct LAN / Tailscale /
              ZeroTier routes and IPv6/STUN pure-P2P DataChannels are the only permitted data planes.
            </p>
          </div>
        </div>

        {/* Direct UDP STUN Target Input */}
        <div className="flex items-end gap-2">
          <label className="flex-1 text-[11px] text-[var(--text-secondary)]">
            Direct UDP STUN Endpoint (host:3478)
            <Field
              value={stunAddr}
              onChange={(e) => setStunAddr(e.target.value)}
              className="font-mono-num prism-focus mt-1 w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            />
          </label>
          <Action
            type="button"
            disabled={running}
            onClick={() => void run()}
            className="inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${running ? "animate-spin" : ""}`} />
            <span>Retry Direct / ICE</span>
          </Action>
        </div>

        {/* Diagnostic Results */}
        {lastDiagnosis && (
          <div className="space-y-2.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">TURN Relay</div>
                <div className="font-mono-num mt-0.5 text-[12px] font-semibold text-[var(--accent-emerald)]">
                  DISABLED
                </div>
              </div>
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">IPv6 Socket</div>
                <div
                  className={`font-mono-num mt-0.5 text-[12px] font-semibold ${
                    lastDiagnosis.ipv6Available ? "text-[var(--accent-emerald)]" : "text-[var(--accent-amber)]"
                  }`}
                >
                  {lastDiagnosis.ipv6Available ? "AVAILABLE" : "UNAVAILABLE"}
                </div>
              </div>
              <div className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
                <div className="text-[10px] text-[var(--text-muted)]">UDP STUN</div>
                <div
                  className={`font-mono-num mt-0.5 text-[12px] font-semibold ${
                    lastDiagnosis.stun?.reachable ? "text-[var(--accent-emerald)]" : "text-[var(--accent-rose)]"
                  }`}
                >
                  {lastDiagnosis.stun?.reachable ? `${lastDiagnosis.stun.rttMs}ms` : "BLOCKED"}
                </div>
              </div>
            </div>

            <div className="flex items-start gap-2 text-[11.5px] text-[var(--text-primary)]">
              {lastDiagnosis.stun?.reachable ? (
                <Wifi className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-emerald)]" />
              ) : (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-amber)]" />
              )}
              <span>{lastDiagnosis.summary}</span>
            </div>

            <ul className="list-disc space-y-1 pl-5 text-[11px] text-[var(--text-secondary)]">
              {lastDiagnosis.recommendations.map((rec, i) => (
                <li key={i}>{rec}</li>
              ))}
            </ul>
          </div>
        )}

        {/* 3 Explicit Recovery Actions */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <Action
            type="button"
            onClick={() => void run()}
            className="flex items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
            <span>Retry ICE Probe</span>
          </Action>
          <Action
            type="button"
            onClick={() => {
              setModal("diagnosticsOpen", false);
              setModal("addNodeOpen", true);
            }}
            className="flex items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Plus className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
            <span>Direct LAN / TS / ZT</span>
          </Action>
          <Action
            type="button"
            onClick={() => {
              setModal("diagnosticsOpen", false);
              openSettings("coord");
            }}
            className="flex items-center justify-center gap-1.5 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
          >
            <Smartphone className="h-3.5 w-3.5 text-[var(--accent-violet)]" />
            <span>5G IPv6 / Coord Setup</span>
          </Action>
        </div>
      </div>
    </Modal>
  );
}
