import { useState, type FormEvent } from "react";
import { ExternalLink, Globe, Plus, Trash2 } from "lucide-react";
import { platform } from "@/platform";
import { mockPreviewHtml } from "@/transport";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function PortPreviewPanel() {
  const t = useT();
  const transportKind = useWorkbenchStore((s) => s.transportKind);
  const portForwards = useWorkbenchStore((s) => s.portForwards);
  const activePortId = useWorkbenchStore((s) => s.activePortId);
  const setActivePortId = useWorkbenchStore((s) => s.setActivePortId);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const forwardPort = useWorkbenchStore((s) => s.forwardPort);
  const closePort = useWorkbenchStore((s) => s.closePort);

  const [adding, setAdding] = useState(false);
  const [remotePort, setRemotePort] = useState("3000");
  const [localPort, setLocalPort] = useState("");
  const [label, setLabel] = useState("");

  const activePort = portForwards.find((p) => p.id === activePortId) ?? portForwards[0];

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const rp = Number(remotePort);
    if (!Number.isFinite(rp) || rp <= 0 || rp > 65535) return;
    const lp = localPort.trim() ? Number(localPort) : undefined;
    await forwardPort({
      targetId: activeNodeId ?? nodes[0]?.id ?? "mac-studio",
      worktreeId: activeWorktreeId ?? undefined,
      remotePort: rp,
      localPort: lp && Number.isFinite(lp) ? lp : undefined,
      label: label.trim() || `Service :${rp}`,
    });
    setAdding(false);
    setLabel("");
    setLocalPort("");
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#09090B]">
      {/* Header + Add port button */}
      <div className="flex items-center justify-between border-b border-[#27272A] bg-[#111114] px-3 py-1.5">
        <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-300">
          <Globe className="h-3.5 w-3.5 text-sky-400" />
          <span>{t("inspector.ports")}</span>
          <span className="font-mono-num rounded bg-[#09090B] px-1.5 py-px text-[10.5px] text-zinc-400">
            {portForwards.length}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setAdding((v) => !v)}
          className="prism-focus inline-flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-2 py-0.5 text-[11px] text-zinc-200 hover:border-[#3F3F46]"
        >
          <Plus className="h-3 w-3" />
          <span>{t("ports.forward")}</span>
        </button>
      </div>

      {/* Add port inline form */}
      {adding && (
        <form onSubmit={(e) => void onSubmit(e)} className="grid grid-cols-3 gap-2 border-b border-[#27272A] bg-[#111114] p-2.5">
          <input
            type="number"
            min={1}
            max={65535}
            required
            value={remotePort}
            onChange={(e) => setRemotePort(e.target.value)}
            placeholder={t("ports.remotePort")}
            className="font-mono-num prism-focus rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[11.5px] text-zinc-100"
          />
          <input
            type="number"
            min={1}
            max={65535}
            value={localPort}
            onChange={(e) => setLocalPort(e.target.value)}
            placeholder={t("ports.localPort")}
            className="font-mono-num prism-focus rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[11.5px] text-zinc-100"
          />
          <div className="flex gap-1">
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t("ports.label")}
              className="prism-focus min-w-0 flex-1 rounded border border-[#27272A] bg-[#09090B] px-2 py-1 text-[11.5px] text-zinc-100"
            />
            <button
              type="submit"
              className="prism-focus rounded bg-zinc-100 px-2.5 py-1 text-[11px] font-semibold text-[#09090B]"
            >
              OK
            </button>
          </div>
        </form>
      )}

      {/* Port list */}
      <div className="max-h-36 overflow-y-auto border-b border-[#27272A] bg-[#111114]/60 p-1.5">
        {portForwards.length === 0 ? (
          <div className="p-3 text-center text-[11.5px] text-zinc-500">{t("ports.empty")}</div>
        ) : (
          <div className="space-y-1">
            {portForwards.map((pf) => {
              const selected = activePort?.id === pf.id;
              const node = nodes.find((n) => n.id === pf.targetId);
              return (
                <div
                  key={pf.id}
                  className={`flex items-center justify-between gap-2 rounded px-2 py-1.5 text-[11.5px] ${
                    selected ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:bg-[#18181B]/50"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActivePortId(pf.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#10B981]" />
                    <span className="font-mono-num shrink-0 text-sky-300">
                      :{pf.remotePort} → :{pf.localPort}
                    </span>
                    <span className="truncate text-zinc-200">{pf.label ?? pf.proxyUrl}</span>
                    {node && <span className="font-mono-num hidden truncate text-[10px] text-zinc-500 sm:inline">{node.name}</span>}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      title={t("ports.openExternal")}
                      onClick={() => void platform.openExternal(pf.proxyUrl)}
                      className="flex h-6 w-6 items-center justify-center rounded text-zinc-400 hover:bg-[#27272A] hover:text-zinc-100"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      title={t("ports.close")}
                      onClick={() => void closePort(pf.id)}
                      className="flex h-6 w-6 items-center justify-center rounded text-zinc-500 hover:bg-[#27272A] hover:text-[#F43F5E]"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Live Preview Iframe */}
      {activePort ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-[#27272A] bg-[#111114] px-3 py-1 text-[11px]">
            <span className="font-mono-num truncate text-zinc-400">{activePort.proxyUrl}</span>
            <button
              type="button"
              onClick={() => void platform.openExternal(activePort.proxyUrl)}
              className="inline-flex shrink-0 items-center gap-1 text-sky-300 hover:text-sky-200"
            >
              <ExternalLink className="h-3 w-3" />
              <span>{t("ports.openExternal")}</span>
            </button>
          </div>
          {transportKind === "mock" ? (
            <iframe
              title={activePort.label ?? `Port ${activePort.remotePort}`}
              sandbox="allow-scripts"
              srcDoc={mockPreviewHtml(
                activePort.remotePort,
                activePort.label ?? `Port ${activePort.remotePort}`,
                nodes.find((n) => n.id === activePort.targetId)?.host ?? "127.0.0.1",
              )}
              className="h-full w-full flex-1 border-0 bg-[#09090B]"
            />
          ) : (
            <iframe
              title={activePort.label ?? `Port ${activePort.remotePort}`}
              src={activePort.proxyUrl}
              className="h-full w-full flex-1 border-0 bg-[#09090B]"
            />
          )}
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-zinc-500">
          {t("ports.previewNotice")}
        </div>
      )}
    </div>
  );
}
