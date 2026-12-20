import { Action } from "@/components/ui/Controls";
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { NodeStatusDot } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function NodeManagerModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.nodeManagerOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const removeNode = useWorkbenchStore((s) => s.removeNode);
  const transport = useWorkbenchStore((s) => s.transport);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const runBootstrap = async (targetId: string) => {
    try {
      const res = await transport.call("ssh.bootstrap", { targetId });
      showToast(`proverd ${res.version} (${res.remoteOs}/${res.remoteArch}) ✓`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  return (
    <Modal open={open} onClose={() => setModal("nodeManagerOpen", false)} title={t("modal.nodes.title")}>
      <div className="space-y-2.5">
        {nodes.map((n) => {
          const active = n.id === activeNodeId;
          return (
            <div
              key={n.id}
              className={`relative overflow-hidden rounded-lg border p-3 ${
                active
                  ? "border-[var(--border-strong)] bg-[var(--bg-elevated)]"
                  : "border-[var(--border-subtle)] bg-[var(--bg-canvas)]"
              }`}
            >
              {active && <span aria-hidden="true" className="prism-indicator absolute inset-y-0 left-0 w-[2.5px]" />}
              <div className="flex items-start justify-between gap-2 pl-1">
                <Action
                  type="button"
                  onClick={() => {
                    selectNode(n.id);
                    setModal("nodeManagerOpen", false);
                  }}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex items-center gap-2">
                    <NodeStatusDot status={n.status} />
                    <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">{n.name}</span>
                    <span className="font-mono-num rounded border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-px text-[10px] uppercase text-[var(--text-secondary)]">
                      {n.kind}
                    </span>
                    {n.rttMs !== undefined && (
                      <span className="font-mono-num text-[11px] text-[var(--accent-emerald)]">{n.rttMs}ms</span>
                    )}
                  </div>
                  <div className="font-mono-num mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--text-secondary)]">
                    <span>{n.host}</span>
                    {n.os && n.arch && (
                      <span>
                        {n.os}/{n.arch}
                      </span>
                    )}
                    {n.cpuPercent !== undefined && <span>CPU {n.cpuPercent}%</span>}
                    {n.memoryPercent !== undefined && <span>MEM {n.memoryPercent}%</span>}
                  </div>
                </Action>

                <div className="flex shrink-0 items-center gap-1">
                  {n.kind === "ssh" && n.sshTargetId && (
                    <Action
                      type="button"
                      onClick={() => void runBootstrap(n.sshTargetId!)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>{t("modal.nodes.bootstrap")}</span>
                    </Action>
                  )}
                  <Action
                    type="button"
                    title={t("modal.nodes.remove")}
                    onClick={() => void removeNode(n.id)}
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Action>
                </div>
              </div>
            </div>
          );
        })}

        <div className="flex justify-between pt-2">
          <Action
            type="button"
            onClick={() => {
              setModal("nodeManagerOpen", false);
              setModal("addNodeOpen", true);
            }}
            className="prism-focus inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>{t("sidebar.addNode")}</span>
          </Action>
          <Action
            type="button"
            onClick={() => setModal("nodeManagerOpen", false)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("modal.close")}
          </Action>
        </div>
      </div>
    </Modal>
  );
}
