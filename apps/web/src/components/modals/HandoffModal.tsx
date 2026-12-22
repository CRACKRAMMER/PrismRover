import { brandName } from "@/platform/workspaces";
import { agentAvailable } from "@/store/agentAvailability";
import { useEffect, useState, type FormEvent } from "react";
import { ArrowRightLeft, Check, Copy, Globe, Settings, Unlock } from "lucide-react";
import type { PeerThreadHandoffBundle } from "@prism-rover/protocol";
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
  const [tab, setTab] = useState<"provider" | "peer">("provider");
  const [targetNodeName, setTargetNodeName] = useState("");
  const [exportedBundle, setExportedBundle] = useState<PeerThreadHandoffBundle | null>(null);
  const [importJson, setImportJson] = useState("");
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeRepoId = useWorkbenchStore(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId ?? s.repos[0]?.id ?? null,
  );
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
      setTab("provider");
      setExportedBundle(null);
      setImportJson("");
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
      <div className="mb-3 flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-1 text-xs">
        <Action
          type="button"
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
          onClick={() => setTab("peer")}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 font-medium ${
            tab === "peer"
              ? "bg-[var(--bg-surface)] text-[var(--accent-sky)] shadow-xs"
              : "text-[var(--text-muted)]"
          }`}
        >
          <Globe size={13} />
          <span>{zh ? "跨宿主机热迁移 (Peer Handoff)" : "Cross-Host Peer Handoff"}</span>
        </Action>
      </div>

      {tab === "peer" && thread ? (
        <div className="space-y-3 text-xs">
          <p className="text-[11.5px] text-[var(--text-muted)]">
            {zh
              ? "单活状态机锁定源线程（自动拒绝 .lfsconfig 外部拉取与路径穿越），打包对话历史 + 未提交 Git 补丁包迁往另一台宿主机。"
              : "Single-Live Lock exports transcript + uncommitted Git patch bundle (blocking .lfsconfig & path traversal) for another host."}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={targetNodeName}
              onChange={(e) => setTargetNodeName(e.target.value)}
              className="flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-2 text-xs"
            >
              <option value="">{zh ? "选择目标节点（或通用导出）" : "Target node (or portable export)"}</option>
              {nodes
                .filter((n) => n.id !== host)
                .map((n) => (
                  <option key={n.id} value={n.name}>
                    {n.name} ({n.kind})
                  </option>
                ))}
            </select>
            <Action
              type="button"
              disabled={busy || viewOnly}
              onClick={async () => {
                setBusy(true);
                try {
                  const res = await store().transport.call("thread.handoffExport", {
                    threadId: thread.id,
                    targetNode: targetNodeName || "remote-peer",
                    includeGitChanges: true,
                  });
                  setExportedBundle(res.bundle);
                  store().showToast(
                    zh ? "已锁定源线程并导出校验迁移包" : "Thread locked & handoff bundle exported",
                    "success",
                  );
                } catch (err) {
                  store().showToast(err instanceof Error ? err.message : String(err), "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-2 text-[var(--btn-primary-fg)] disabled:opacity-50"
            >
              {zh ? "锁定并导出迁移包" : "Lock & Export Bundle"}
            </Action>
            <Action
              type="button"
              disabled={busy || viewOnly}
              onClick={async () => {
                await store().transport.call("thread.handoffAbort", { threadId: thread.id });
                setExportedBundle(null);
                store().showToast(zh ? "已释放源线程单活锁" : "Released Single-Live lock", "info");
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] px-2.5 py-2 text-[var(--text-secondary)]"
            >
              <Unlock size={12.5} />
              <span>{zh ? "释放锁" : "Unlock"}</span>
            </Action>
          </div>
          {exportedBundle && (
            <div className="space-y-1.5 rounded-lg border border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/8 p-2.5">
              <div className="flex items-center justify-between font-mono-num text-[11px]">
                <span>SHA-256: {exportedBundle.checksumSha256.slice(0, 16)}…</span>
                <Action
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(JSON.stringify(exportedBundle));
                    store().showToast(zh ? "已复制迁移包 JSON" : "Copied bundle JSON", "success");
                  }}
                  className="inline-flex items-center gap-1 text-[var(--accent-sky)] underline"
                >
                  <Copy size={11} />
                  <span>{zh ? "复制迁移包" : "Copy bundle"}</span>
                </Action>
              </div>
              <div className="text-[10.5px] text-[var(--text-muted)]">
                {zh
                  ? `含 ${exportedBundle.events.length} 条事件${exportedBundle.gitBundle?.lfsBlocked ? "（已拦截 .lfsconfig）" : ""}`
                  : `${exportedBundle.events.length} events packaged`}
              </div>
            </div>
          )}
          <div className="space-y-1.5 border-t border-[var(--border-subtle)] pt-3">
            <div className="font-medium text-[var(--text-primary)]">
              {zh ? "或粘贴来自源宿主机的迁移包 JSON 导入到当前 Worktree" : "Or paste a bundle JSON to import into current worktree"}
            </div>
            <TextField
              rows={3}
              value={importJson}
              onChange={(e) => setImportJson(e.target.value)}
              placeholder='{"bundleVersion":1,...}'
              className={`${input} font-mono-num`}
            />
            <div className="flex justify-end gap-2">
              <Action type="button" onClick={close}>{t("modal.cancel")}</Action>
              <Action
                type="button"
                disabled={busy || viewOnly || !importJson.trim() || !activeRepoId || !activeWorktreeId}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const parsed = JSON.parse(importJson) as PeerThreadHandoffBundle;
                    const res = await store().transport.call("thread.handoffImport", {
                      repoId: activeRepoId!,
                      worktreeId: activeWorktreeId!,
                      bundle: parsed,
                    });
                    store().showToast(
                      zh
                        ? `已导入线程「${res.thread.title}」(${res.importedEvents} 条事件)`
                        : `Imported thread "${res.thread.title}"`,
                      "success",
                    );
                    await store().selectThread(res.thread.id);
                    close();
                  } catch (err) {
                    store().showToast(err instanceof Error ? err.message : String(err), "error");
                  } finally {
                    setBusy(false);
                  }
                }}
                className="rounded-md bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[var(--btn-primary-fg)] disabled:opacity-50"
              >
                {zh ? "校验并导入本机" : "Verify & Import"}
              </Action>
            </div>
          </div>
        </div>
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
              thread?.status === "blocked"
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
