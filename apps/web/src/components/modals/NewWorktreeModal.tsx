import { agentAvailable } from "@/store/agentAvailability";
import { ModelField, type Selection } from "@/components/ui/ModelPicker";
import { Checkbox } from "@crackrammer/prism-design-react";
import { Action, Field, Choice } from "@/components/ui/Controls";
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import type { AgentProvider, PermissionPolicy } from "@prism-rover/protocol";
import { Modal } from "@/components/ui/Modal";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

const POLICIES: Array<{
  id: PermissionPolicy;
  labelKey:
    | "thread.policy.request_review"
    | "thread.policy.auto"
    | "thread.policy.turbo";
}> = [
  { id: "request_review", labelKey: "thread.policy.request_review" },
  { id: "auto", labelKey: "thread.policy.auto" },
  { id: "turbo", labelKey: "thread.policy.turbo" },
];

export function NewWorktreeModal() {
  const open = useWorkbenchStore((s) => s.newWorktreeOpen);
  const repo = useWorkbenchStore(
    (s) => s.worktrees.find((wt) => wt.id === s.activeWorktreeId)?.repoId,
  );
  return open ? <NewWorktreeForm key={repo} initialRepo={repo} /> : null;
}

function NewWorktreeForm({ initialRepo }: { initialRepo?: string }) {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const agents = useWorkbenchStore((s) => s.agents).filter((a) => agentAvailable(a, null));
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const setModal = useWorkbenchStore((s) => s.setModal);
  const repos = useWorkbenchStore((s) => s.repos).filter(r=>!r.kind || r.kind==="git");
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const createWorktreeAndThread = useWorkbenchStore(
    (s) => s.createWorktreeAndThread,
  );

  const [repoId, setRepoId] = useState(repos.find(r=>r.id===initialRepo)?.id ?? repos[0]?.id ?? "");
  const [branch, setBranch] = useState("");
  const [baseBranch, setBaseBranch] = useState<string>();

  const [provider, setProvider] = useState<AgentProvider | "">("");
  const [model, setModel] = useState<Selection>({});
  const [policy, setPolicy] = useState<PermissionPolicy>("auto");
  const [runSetup, setRunSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = agents.find((a) => a.id === provider);
  const repo = repos.find((r) => r.id === repoId);
  const defaultBranch = repo?.defaultBranch || "main";
  const setup = repo?.config?.worktree?.setupCommands ?? [];
  const disabled =
    viewOnly || busy || !repo || !branch.trim() || (!!provider && !selected);
  const effTargetId = activeNodeId || nodes[0]?.id || "";

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (disabled) return;
    setBusy(true);
    setError(null);
    try {
      await createWorktreeAndThread({
        repoId,
        branch: branch.trim(),
        baseBranch: baseBranch?.trim() || defaultBranch,
        targetId: effTargetId,
        provider: selected?.id,
        ...(selected?.supportsModel ? model : {}),
        policy: selected?.readOnly
          ? "request_review"
          : selected?.supportsPolicy
            ? policy
            : "auto",
        runSetupCommands: runSetup,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => !busy && setModal("newWorktreeOpen", false)}
      title={t("modal.worktree.title")}
    >
      <form onSubmit={onSubmit}>
        <fieldset className="min-w-0 space-y-3" disabled={busy || viewOnly}>
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {t("modal.worktree.repo")}
              </label>
              <Choice
                aria-label={t("modal.worktree.repo")}
                value={repoId}
                onChange={(e) => {
                  setRepoId(e.target.value);
                  setBaseBranch(undefined);
                  setRunSetup(false);
                  setPolicy("auto");
                  setError(null);
                }}
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              >
                {repos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Choice>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {t("modal.worktree.baseBranch")}
              </label>
              <Field
                type="text"
                aria-label={t("modal.worktree.baseBranch")}
                value={baseBranch ?? defaultBranch}
                onChange={(e) => setBaseBranch(e.target.value)}
                className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
              {t("modal.worktree.branch")}
            </label>
            <Field
              type="text"
              required
              autoFocus
              aria-label={t("modal.worktree.branch")}
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="wt/fix-pty-ringbuffer"
              className="font-mono-num prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {t("modal.worktree.target")}
              </label>
              <Choice
                aria-label={t("modal.worktree.target")}
                value={effTargetId}
                disabled
                className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              >
                {nodes
                  .filter((n) => n.id === activeNodeId)
                  .map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.host})
                    </option>
                  ))}
              </Choice>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {t("modal.worktree.agent")}
              </label>
              <Choice
                aria-label={t("modal.worktree.agent")}
                value={provider}
                onChange={(e) => {
                  setProvider(e.target.value);
                  setPolicy("auto");
                  setModel({});
                }}
                className="prism-focus w-full rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)]"
              >
                <option value="">Git · {t("inspector.pty")}</option>
                {provider && !selected && (
                  <option value={provider} disabled>
                    {zh ? "助手不可用" : "Agent unavailable"}
                  </option>
                )}
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </Choice>
            </div>
          </div>

          {selected?.supportsModel && (
            <ModelField
              key={selected.id}
              value={model}
              provider={selected.id}
              onChange={setModel}
            />
          )}
          {selected?.readOnly ? (
            <p>{zh ? "只读模式" : "Read-only"}</p>
          ) : (
            selected &&
            !selected.supportsPolicy && (
              <p className="text-xs text-[var(--accent-amber)]">
                {zh
                  ? "此助手自行管理工具权限。"
                  : "This agent manages its own tool permissions."}
              </p>
            )
          )}
          {!selected?.readOnly && selected?.supportsPolicy && (
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                {t("modal.worktree.policy")}
              </label>
              <div className="grid grid-cols-3 gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1 text-[11.5px]">
                {POLICIES.map((p) => (
                  <Action
                    key={p.id}
                    type="button"
                    aria-pressed={policy === p.id}
                    onClick={() => setPolicy(p.id)}
                    className={`rounded-md py-1 font-medium transition-colors ${
                      policy === p.id
                        ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {t(p.labelKey)}
                  </Action>
                ))}
              </div>
            </div>
          )}

          {setup.length > 0 && (
            <>
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
                <Checkbox
                  wrapLabel={false}
                  checked={runSetup}
                  onChange={(e) => setRunSetup(e.target.checked)}
                />
                <span>{t("modal.worktree.runSetup")}</span>
              </label>
              <pre className="max-h-28 overflow-auto rounded-lg bg-[var(--bg-code)] p-3 text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                {setup.join("\n")}
              </pre>
            </>
          )}
        </fieldset>

        {error && (
          <div className="rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-3 py-2 text-[11.5px] text-[var(--accent-rose)]">
            {error}
          </div>
        )}

        <div className="mt-3 flex justify-end gap-2 pt-2">
          <Action
            type="button"
            disabled={busy}
            onClick={() => setModal("newWorktreeOpen", false)}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-1.5 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            {t("modal.cancel")}
          </Action>
          <Action
            type="submit"
            disabled={disabled}
            className="prism-focus inline-flex items-center gap-1.5 rounded-md bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-50"
          >
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{t("modal.create")}</span>
          </Action>
        </div>
      </form>
    </Modal>
  );
}
