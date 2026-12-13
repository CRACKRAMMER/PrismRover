import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import type { AgentProvider, PermissionPolicy } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const AGENTS: Array<{ id: AgentProvider; label: string }> = [
  { id: "codex", label: "Codex" },
  { id: "claude_code", label: "Claude Code" },
  { id: "api", label: "Native API" },
];

const POLICIES: Array<{ id: PermissionPolicy; labelKey: "thread.policy.request_review" | "thread.policy.auto" | "thread.policy.turbo" }> = [
  { id: "request_review", labelKey: "thread.policy.request_review" },
  { id: "auto", labelKey: "thread.policy.auto" },
  { id: "turbo", labelKey: "thread.policy.turbo" },
];

export function NewWorktreeModal() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.newWorktreeOpen);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const repos = useWorkbenchStore((s) => s.repos);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const createWorktreeAndThread = useWorkbenchStore((s) => s.createWorktreeAndThread);

  const [repoId, setRepoId] = useState("");
  const [branch, setBranch] = useState("wt/feat-");
  const [baseBranch, setBaseBranch] = useState("main");
  const [targetId, setTargetId] = useState("");
  const [provider, setProvider] = useState<AgentProvider>("codex");
  const [policy, setPolicy] = useState<PermissionPolicy>("auto");
  const [runSetup, setRunSetup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effRepoId = repoId || repos[0]?.id || "";
  const effTargetId = targetId || activeNodeId || nodes[0]?.id || "";

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!effRepoId || !branch.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await createWorktreeAndThread({
        repoId: effRepoId,
        branch: branch.trim(),
        baseBranch: baseBranch.trim() || "main",
        targetId: effTargetId,
        provider,
        policy,
        runSetupCommands: runSetup,
      });
      setBranch("wt/feat-");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={() => setModal("newWorktreeOpen", false)} title={t("modal.worktree.title")}>
      <form onSubmit={(e) => void onSubmit(e)} className="space-y-3">
        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.repo")}</label>
            <select
              value={effRepoId}
              onChange={(e) => setRepoId(e.target.value)}
              className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            >
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.baseBranch")}</label>
            <input
              type="text"
              value={baseBranch}
              onChange={(e) => setBaseBranch(e.target.value)}
              className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            />
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.branch")}</label>
          <input
            type="text"
            required
            autoFocus
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            placeholder="wt/fix-pty-ringbuffer"
            className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.target")}</label>
            <select
              value={effTargetId}
              onChange={(e) => setTargetId(e.target.value)}
              className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            >
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} ({n.host})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.agent")}</label>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as AgentProvider)}
              className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            >
              {AGENTS.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">{t("modal.worktree.policy")}</label>
          <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[11.5px]">
            {POLICIES.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setPolicy(p.id)}
                className={`rounded-md py-1 font-medium transition-colors ${
                  policy === p.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                {t(p.labelKey)}
              </button>
            ))}
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
          <input type="checkbox" checked={runSetup} onChange={(e) => setRunSetup(e.target.checked)} />
          <span>{t("modal.worktree.runSetup")}</span>
        </label>

        {error && (
          <div className="rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-3 py-2 text-[11.5px] text-[var(--accent-rose)]">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={() => setModal("newWorktreeOpen", false)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("modal.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy || !branch.trim()}
            className="prism-focus inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t("modal.create")}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
}
