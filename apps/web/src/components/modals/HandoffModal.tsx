import { brandName } from "@/platform/workspaces";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowRightLeft, Check, Settings } from "lucide-react";
import { ModelField, type Selection } from "@/components/ui/ModelPicker";
import { Action, TextField } from "@/components/ui/Controls";
import { Modal } from "@/components/ui/Modal";
import { ProviderBadge } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const input =
  "prism-focus w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs";

export function HandoffModal() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const thread = useWorkbenchStore((s) =>
    s.threads.find((x) => x.id === s.activeThreadId),
  );
  const handoff = useWorkbenchStore((s) => s.handoffOpen);
  const available = useWorkbenchStore((s) => s.agents).filter(
    (a) => agentAvailable(a, thread?.worktreeId),
  );
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const scanning = useWorkbenchStore((s) => s.scanningAgents);
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const [id, setId] = useState("");
  const [model, setModel] = useState<Selection>({});
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const open = handoff && !!thread;
  const selected = id
    ? available.find((a) => a.id === id)
    : (available.find((a) => a.id !== thread?.provider) ?? available[0]);
  const store = useWorkbenchStore.getState;
  const close = () => {
    if (busy) return;
    store().setModal("handoffOpen", false);
  };
  useEffect(() => {
    if (!open) {
      setId("");
      setModel({});
      setNotes("");
    } else void store().refreshAgents();
  }, [open, store, host]);
  if (!open) return null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      viewOnly ||
      !selected ||
      busy ||
      thread?.status === "working" ||
      thread?.status === "blocked"
    )
      return;
    setBusy(true);
    const targetModel = selected.supportsModel ? model.model : undefined;
    try {
      if (thread)
        await store().handoffThread(
          thread.id,
          selected.id,
          targetModel,
          notes.trim() || undefined,
          selected.supportsModel ? model.profileId : undefined,
          model.reasoningEffort,
        );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={close}
      title={t("thread.handoffTitle")}
      subtitle={t("thread.handoffDesc")}
    >
      <form onSubmit={submit} className="text-sm">
        <fieldset className="min-w-0 space-y-4" disabled={busy || viewOnly}>
          {thread && selected && (
            <div className="flex items-center gap-2">
              <ProviderBadge provider={thread.provider} full />
              <ArrowRightLeft size={14} />
              <ProviderBadge provider={selected.id} full />
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {available.map((a) => (
              <Action
                type="button"
                key={a.id}
                aria-pressed={a.id === selected?.id}
                onClick={() => {
                  if (a.id !== selected?.id) setModel({});
                  setId(a.id);
                }}
                className={`prism-focus flex min-w-0 items-center justify-between rounded-lg border p-3 text-left ${a.id === selected?.id ? "border-[var(--accent-sky)] bg-[var(--bg-elevated)]" : "border-[var(--border-subtle)]"}`}
              >
                <span className="min-w-0">
                  <span className="block truncate font-medium">{a.label}</span>
                  <span className="block text-[10px] text-[var(--text-muted)]">
                    {a.protocol.toUpperCase()} {a.version}
                  </span>
                </span>
                {a.id === selected?.id && (
                  <Check
                    size={14}
                    className="shrink-0 text-[var(--accent-sky)]"
                  />
                )}
              </Action>
            ))}
          </div>
          {id && !selected && available.length > 0 && (
            <p role="alert">
              {zh
                ? "所选助手已不可用，请重新选择。"
                : "Selected agent is no longer available. Choose another."}
            </p>
          )}
          {!available.length && (
            <p>
              {scanning
                ? zh
                  ? "正在检测…"
                  : "Scanning…"
                : zh
                  ? "当前主机没有可用助手。"
                  : "No agents available on this host."}
            </p>
          )}
          {selected?.readOnly ? (
            <p>{zh ? "只读模式" : "Read-only"}</p>
          ) : (
            selected &&
            !selected.supportsPolicy && (
              <p className="text-[var(--accent-amber)]">
                {zh
                  ? `此助手自行管理工具权限，${brandName} 无法拦截所有操作。`
                  : "This agent manages its own permissions. Rover cannot intercept every operation."}
              </p>
            )
          )}
          {selected?.supportsModel && (
            <ModelField
              key={selected.id}
              provider={selected.id}
              value={model}
              onChange={(next) => {
                setId(selected.id);
                setModel(next);
              }}
            />
          )}
          <label className="block space-y-1.5">
            <span>{zh ? "交接说明（可选）" : "Handoff notes (optional)"}</span>
            <TextField
              className={input}
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </label>
        </fieldset>
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Action
            type="button"
            disabled={busy}
            className="mr-auto flex items-center gap-1"
            onClick={() => {
              close();
              store().openSettings("agents");
            }}
          >
            <Settings size={14} />
            {zh ? "管理助手" : "Manage agents"}
          </Action>
          <Action type="button" disabled={busy} onClick={close}>
            {t("modal.cancel")}
          </Action>
          <Action
            type="submit"
            disabled={
              !selected ||
              busy ||
              viewOnly ||
              thread?.status === "working" ||
              thread?.status === "blocked"
            }
            className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-2 text-[var(--btn-primary-fg)] disabled:opacity-50"
          >
            {t("thread.handoff")}
          </Action>
        </div>
      </form>
    </Modal>
  );
}
