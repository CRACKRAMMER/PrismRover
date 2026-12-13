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
      <div className="space-y-4">
        {/* Strict Zero-Relay Policy Banner */}
        <div className="flex items-start gap-2.5 rounded border border-[#10B981]/35 bg-[#10B981]/10 p-3 text-[12px] text-emerald-100">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" />
          <div>
            <div className="font-semibold">Fail-Closed No-TURN Enforced</div>
            <p className="mt-0.5 text-[11.5px] text-emerald-200/80">
              Code, Git diffs, PTY streams, and approvals NEVER traverse public relay servers. Direct LAN / Tailscale /
              ZeroTier routes and IPv6/STUN pure-P2P DataChannels are the only permitted data planes.
            </p>
          </div>
        </div>

        {/* Direct UDP STUN Target Input */}
        <div className="flex items-end gap-2">
          <label className="flex-1 text-[11px] text-zinc-400">
            Direct UDP STUN Endpoint (host:3478)
            <input
              value={stunAddr}
              onChange={(e) => setStunAddr(e.target.value)}
              className="font-mono-num mt-1 w-full rounded border border-[#27272A] bg-[#09090B] px-2.5 py-1.5 text-[12px] text-zinc-100"
            />
          </label>
          <button
            type="button"
            disabled={running}
            onClick={() => void run()}
            className="inline-flex items-center gap-1.5 rounded bg-zinc-100 px-3 py-1.5 text-[11.5px] font-semibold text-[#09090B] hover:bg-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${running ? "animate-spin" : ""}`} />
            <span>Retry Direct / ICE</span>
          </button>
        </div>

        {/* Diagnostic Results */}
        {lastDiagnosis && (
          <div className="space-y-2.5 rounded border border-[#27272A] bg-[#09090B] p-3">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded border border-[#27272A] bg-[#111114] p-2">
                <div className="text-[10px] text-zinc-500">TURN Relay</div>
                <div className="font-mono-num mt-0.5 text-[12px] font-semibold text-[#10B981]">DISABLED</div>
              </div>
              <div className="rounded border border-[#27272A] bg-[#111114] p-2">
                <div className="text-[10px] text-zinc-500">IPv6 Socket</div>
                <div
                  className={`font-mono-num mt-0.5 text-[12px] font-semibold ${
                    lastDiagnosis.ipv6Available ? "text-[#10B981]" : "text-[#F59E0B]"
                  }`}
                >
                  {lastDiagnosis.ipv6Available ? "AVAILABLE" : "UNAVAILABLE"}
                </div>
              </div>
              <div className="rounded border border-[#27272A] bg-[#111114] p-2">
                <div className="text-[10px] text-zinc-500">UDP STUN</div>
                <div
                  className={`font-mono-num mt-0.5 text-[12px] font-semibold ${
                    lastDiagnosis.stun?.reachable ? "text-[#10B981]" : "text-[#F43F5E]"
                  }`}
                >
                  {lastDiagnosis.stun?.reachable ? `${lastDiagnosis.stun.rttMs}ms` : "BLOCKED"}
                </div>
              </div>
            </div>

            <div className="flex items-start gap-2 text-[11.5px] text-zinc-200">
              {lastDiagnosis.stun?.reachable ? (
                <Wifi className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#10B981]" />
              ) : (
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#F59E0B]" />
              )}
              <span>{lastDiagnosis.summary}</span>
            </div>

            <ul className="space-y-1 pl-5 text-[11px] text-zinc-400 list-disc">
              {lastDiagnosis.recommendations.map((rec, i) => (
                <li key={i}>{rec}</li>
              ))}
            </ul>
          </div>
        )}

        {/* 3 Explicit Recovery Actions (SPEC.md §6.5) */}
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <button
            type="button"
            onClick={() => void run()}
            className="flex items-center justify-center gap-1.5 rounded border border-[#27272A] bg-[#18181B] px-2.5 py-2 text-[11.5px] font-medium text-zinc-100 hover:border-[#3F3F46]"
          >
            <RefreshCw className="h-3.5 w-3.5 text-sky-400" />
            <span>Retry ICE Probe</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setModal("diagnosticsOpen", false);
              setModal("addNodeOpen", true);
            }}
            className="flex items-center justify-center gap-1.5 rounded border border-[#27272A] bg-[#18181B] px-2.5 py-2 text-[11.5px] font-medium text-zinc-100 hover:border-[#3F3F46]"
          >
            <Plus className="h-3.5 w-3.5 text-[#10B981]" />
            <span>Direct LAN / TS / ZT</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setModal("diagnosticsOpen", false);
              openSettings("coord");
            }}
            className="flex items-center justify-center gap-1.5 rounded border border-[#27272A] bg-[#18181B] px-2.5 py-2 text-[11.5px] font-medium text-zinc-100 hover:border-[#3F3F46]"
          >
            <Smartphone className="h-3.5 w-3.5 text-violet-400" />
            <span>5G IPv6 / Coord Setup</span>
          </button>
        </div>
      </div>
    </Modal>
  );
}
