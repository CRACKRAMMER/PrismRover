import { AutomationButton } from "../Automation";
import { Action, Field } from "@/components/ui/Controls";
import { useEffect, useState, type FormEvent } from "react";
import { ExternalLink, Globe, Plus, Radar, RefreshCw, Trash2 } from "lucide-react";
import { platform } from "@/platform";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function PortPreviewPanel() {
  const t = useT();
  const forwards = useWorkbenchStore((s) => s.portForwards);
  const activePortId = useWorkbenchStore((s) => s.activePortId);
  const openPreview = useWorkbenchStore((s) => s.openPortPreview);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const forwardPort = useWorkbenchStore((s) => s.forwardPort);
  const closePort = useWorkbenchStore((s) => s.closePort);

  const [adding, setAdding] = useState(false);
  const [remotePort, setRemotePort] = useState("3000");
  const [localPort, setLocalPort] = useState("");
  const [label, setLabel] = useState("");
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const discoveredPorts = useV2Store((s) => s.discoveredPorts);
  const discoverPorts = useV2Store((s) => s.discoverPorts);

  useEffect(() => {
    void discoverPorts();
  }, [discoverPorts, activeNodeId]);

  const portForwards = forwards.filter(
    (p) =>
      p.status !== "closed" &&
      (!p.worktreeId || p.worktreeId === activeWorktreeId),
  );
  const activePort =
    portForwards.find((p) => p.id === activePortId) ?? portForwards[0];

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const rp = Number(remotePort);
    if (!Number.isFinite(rp) || rp <= 0 || rp > 65535) return;
    const lp = localPort.trim() ? Number(localPort) : undefined;
    await forwardPort({
      targetId: activeNodeId ?? nodes[0]?.id ?? "local",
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
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      <div className="flex items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1.5">
        <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-secondary)]">
          <Globe className="h-3.5 w-3.5 text-[var(--accent-sky)]" />
          <span>{t("inspector.ports")}</span>
          <span className="font-mono-num rounded bg-[var(--bg-elevated)] px-1.5 py-px text-[10.5px] text-[var(--text-muted)]">
            {portForwards.length}
          </span>
        </div>
        <Action
          className="wb-automation-trigger"
          onClick={() =>
            useWorkbenchStore.getState().openBrowser(activePort?.proxyUrl)
          }
        >
          <Globe size={14} />
          {useWorkbenchStore.getState().locale === "zh" ? "浏览器" : "Browser"}
        </Action>
        <AutomationButton
          compact
          port={activePort?.localPort || activePort?.remotePort}
        />
        <Action
          type="button"
          onClick={() => setAdding((v) => !v)}
          className="prism-focus inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[11px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
        >
          <Plus className="h-3 w-3" />
          <span>{t("ports.forward")}</span>
        </Action>
      </div>

      {adding && (
        <form
          onSubmit={(e) => void onSubmit(e)}
          className="grid grid-cols-3 gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-2.5"
        >
          <Field
            type="number"
            min={1}
            max={65535}
            required
            value={remotePort}
            onChange={(e) => setRemotePort(e.target.value)}
            placeholder={t("ports.remotePort")}
            className="font-mono-num prism-focus rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11.5px] text-[var(--text-primary)]"
          />
          <Field
            type="number"
            min={1}
            max={65535}
            value={localPort}
            onChange={(e) => setLocalPort(e.target.value)}
            placeholder={t("ports.localPort")}
            className="font-mono-num prism-focus rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11.5px] text-[var(--text-primary)]"
          />
          <div className="flex gap-1">
            <Field
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={t("ports.label")}
              className="prism-focus min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1 text-[11.5px] text-[var(--text-primary)]"
            />
            <Action
              type="submit"
              className="prism-focus rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
            >
              OK
            </Action>
          </div>
        </form>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 p-1.5">
        {/* Auto-Discovered Dev Server Ports */}
        {discoveredPorts.length > 0 && (
          <div className="mb-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2">
            <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
              <span className="flex items-center gap-1.5">
                <Radar className="h-3.5 w-3.5 text-[var(--accent-emerald)]" />
                <span>{zh ? "自动发现的 Dev Server 端口" : "Auto-Discovered Dev Ports"}</span>
              </span>
              <Action
                type="button"
                title={zh ? "重新探测" : "Re-scan"}
                onClick={() => void discoverPorts()}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className="h-3 w-3" />
              </Action>
            </div>
            <div className="space-y-1">
              {discoveredPorts.map((dp) => (
                <div
                  key={dp.port}
                  className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-[11.5px] hover:bg-[var(--bg-hover)]"
                >
                  <span className="font-mono-num truncate text-[var(--text-primary)]">
                    :{dp.port} {dp.process ? `(${dp.process})` : ""} · {dp.url}
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Action
                      type="button"
                      onClick={() =>
                        void forwardPort({
                          targetId: activeNodeId ?? nodes[0]?.id ?? "local",
                          worktreeId: activeWorktreeId ?? undefined,
                          remotePort: dp.port,
                          label: dp.process || `Dev :${dp.port}`,
                        })
                      }
                      className="rounded border border-[var(--accent-sky)]/40 bg-[var(--accent-sky)]/10 px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-sky)]"
                    >
                      {zh ? "转发预览" : "Forward"}
                    </Action>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {portForwards.length === 0 ? (
          <div className="p-3 text-center text-[11.5px] text-[var(--text-muted)]">
            {t("ports.empty")}
          </div>
        ) : (
          <div className="space-y-1">
            {portForwards.map((pf) => {
              const selected = activePort?.id === pf.id;
              const node = nodes.find((n) => n.id === pf.targetId);
              return (
                <div
                  key={pf.id}
                  className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11.5px] ${
                    selected
                      ? "bg-[var(--bg-hover)] text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60"
                  }`}
                >
                  <Action
                    type="button"
                    onClick={() => openPreview(pf.id)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-emerald)]" />
                    <span className="font-mono-num shrink-0 text-[var(--accent-sky)]">
                      :{pf.remotePort} → :{pf.localPort}
                    </span>
                    <span className="truncate text-[var(--text-primary)]">
                      {pf.label ?? pf.proxyUrl}
                    </span>
                    {node && (
                      <span className="font-mono-num hidden truncate text-[10px] text-[var(--text-muted)] sm:inline">
                        {node.name}
                      </span>
                    )}
                  </Action>
                  <div className="flex shrink-0 items-center gap-1">
                    <Action
                      type="button"
                      title={t("ports.openExternal")}
                      onClick={() => void platform.openExternal(pf.proxyUrl)}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </Action>
                    <Action
                      type="button"
                      title={t("ports.close")}
                      onClick={() => void closePort(pf.id)}
                      className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--accent-rose)]"
                    >
                      <Trash2 className="h-3 w-3" />
                    </Action>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function PortPreview({ id }: { id: string }) {
  const t = useT();
  const activePort = useWorkbenchStore((s) =>
    s.portForwards.find((p) => p.id === id),
  );
  return activePort ? (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1 text-[11px]">
        <span className="font-mono-num truncate text-[var(--text-secondary)]">
          {activePort.proxyUrl}
        </span>
        <Action
          type="button"
          onClick={() => void platform.openExternal(activePort.proxyUrl)}
          className="inline-flex shrink-0 items-center gap-1 text-[var(--accent-sky)] hover:underline"
        >
          <ExternalLink className="h-3 w-3" />
          <span>{t("ports.openExternal")}</span>
        </Action>
      </div>
      <iframe
        sandbox="allow-forms allow-scripts"
        referrerPolicy="no-referrer"
        title={activePort.label ?? `Port ${activePort.remotePort}`}
        src={activePort.proxyUrl}
        className="h-full w-full flex-1 border-0 bg-[var(--bg-canvas)]"
      />
    </div>
  ) : (
    <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-[var(--text-muted)]">
      {t("ports.empty")}
    </div>
  );
}
