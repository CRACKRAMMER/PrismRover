import { brandName } from "@/platform/workspaces";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowRightLeft, Check, Globe, Settings } from "lucide-react";
import {PeerTransfer} from "./PeerTransfer";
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
  const lease = useWorkbenchStore(s => thread && s.handoffs[thread.id]);
  const locked = !!lease && lease.state !== "idle";
  const [chosenTab, setTab] = useState<"provider" | "peer">("provider");
  const tab = locked ? "peer" : chosenTab;
  const open = handoff && !!thread;
  const stillWaiting = useWorkbenchStore(s =>
    s.questions.some(q => q.threadId === thread?.id && q.status === "pending")
    || s.permissions.some(p => p.threadId === thread?.id && p.status === "pending"));
  const suggested = useWorkbenchStore(s => {
    if (!thread || thread.status !== "blocked") return undefined;
    const last = s.threadEvents[thread.id]?.findLast(e => e.kind === "error");
    return last?.kind === "error" && last.turn === thread.turnCount && last.payload.quotaExhausted
      ? s.apiProfiles.find(p => p.id === last.payload.failoverProfileId && p.id !== thread.profileId)
      : undefined;
  });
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
      setTab("provider");
    } else {
      void store().refreshAgents();
      if (suggested) {
        setId("api");
        setModel({ profileId:suggested.id, model:suggested.model });
      }
    }
  }, [open, store, host, thread?.id, suggested?.id, suggested?.model]);
  useEffect(() => {
    if (open && locked) setTab("peer");
  }, [open, locked]);
  if (!open) return null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (
      viewOnly ||
      !selected ||
      busy ||
      thread?.status === "working" ||
      stillWaiting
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
          undefined,
          selected.supportsModel ? model.instanceId : undefined,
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
      subtitle={tab==="provider"?t("thread.handoffDesc"):undefined}
    >
      {suggested && tab === "provider" && (
        <p className="mb-3 text-xs text-[var(--text-secondary)]" data-testid="suggested-profile">
          {zh ? "备用配置建议 " : "Suggested API profile "}<b>{suggested.name}</b>
          {zh ? "。仅在你确认后切换，已发送的请求不会自动重试。" : ". Confirm to switch. The original request will not be retried."}
        </p>
      )}
      <div className="mb-3 flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 text-xs">
        <Action
          type="button"
          disabled={busy || locked}
          onClick={() => setTab("provider")}
          className={`flex-1 rounded-md px-2.5 py-1.5 font-medium ${
            tab === "provider"
              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
              : "text-[var(--text-muted)]"
          }`}
        >
          {zh ? "同机切换助手" : "Switch Provider"}
        </Action>
        <Action
          type="button"
          disabled={busy}
          onClick={() => setTab("peer")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium ${
            tab === "peer"
              ? "bg-[var(--bg-surface)] text-[var(--accent-sky)] shadow-xs"
              : "text-[var(--text-muted)]"
          }`}
        >
          <Globe size={13} />
          <span>{zh ? "跨主机迁移" : "Transfer session"}</span>
        </Action>
      </div>

      {tab === "peer" && thread ? (
        <PeerTransfer key={host+":"+thread.id} thread={thread} busy={busy} setBusy={setBusy} />
      ) : (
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
              stillWaiting
            }
            className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-2 text-[var(--btn-primary-fg)] disabled:opacity-50"
          >
            {t("thread.handoff")}
          </Action>
        </div>
      </form>
      )}
    </Modal>
  );
}
