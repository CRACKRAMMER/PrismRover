import { useState, type FormEvent } from "react";
import { Checkbox } from "@crackrammer/prism-design-react";
import { GitBranch, Loader2, FolderGit2 } from "lucide-react";
import { Action, Choice, Field } from "../ui/Controls";
import { Modal } from "../ui/Modal";
import { useT, useWorkbenchStore as store } from "@/store/useWorkbenchStore";

export function NewWorktreeModal() {
  const open = store((s) => s.newWorktreeOpen);
  const host=store(s=>s.activeNodeId);
  return open ? <WorktreeForm key={host}/> : null;
}

function WorktreeForm() {
  const t = useT();
  const zh = store((s) => s.locale === "zh");
  const repos = store((s) => s.repos).filter(
    (r) => !r.kind || r.kind === "git",
  );
  const trees = store((s) => s.worktrees);
  const active = store((s) => s.activeWorktreeId);
  const host = store((s) => s.activeNodeId);
  const node = store((s) => s.nodes.find((n) => n.id === host));
  const viewOnly = store((s) => s.access === "view");
  const maySetup = store(s => s.canManageAgents && s.access==="control");
  const intent = store((s) => s.branchIntent);
  const [id, choose] = useState(intent?.repoId ?? trees.find((w) => w.id === active)?.repoId);
  const repo = repos.find((r) => r.id === id) ?? (intent ? undefined : repos[0]);
  const [branch, setBranch] = useState(intent?.branch ?? "");
  const [base, setBase] = useState<string>();
  const [setup, run] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [pendingTrust, setPendingTrust] = useState<{
    worktreeId: string;
    repoId: string;
    sha256: string;
    commands: string[];
  } | null>(null);
  const commands = repo?.config?.worktree?.setupCommands ?? [];
  const links = repo?.config?.worktree?.sharedDirectories ?? [];
  const name = branch.trim();
  const used = trees.some((w) => w.repoId === repo?.id && w.branch === name);
  const problem = used
    ? zh
      ? "该分支已在工作树中打开"
      : "Branch already checked out"
    : name &&
        (/[\s~^:?*\[\\]/.test(name) ||
          name.startsWith("-") ||
          name.endsWith("/") ||
          name.includes("..") ||
          name.includes("//"))
      ? zh
        ? "请检查分支名称"
        : "Check the branch name"
      : "";
  const disabled = busy || viewOnly || !repo || !name || !!problem || !host;
  const close = () => store.getState().setModal("newWorktreeOpen", false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || !repo || !host) return;
    wait(true);
    fail("");
    try {
      const outcome = await store
        .getState()
        .createWorktree({
          repoId: repo.id,
          branch: name,
          baseBranch: base?.trim() || repo.defaultBranch || "main",
          targetId: host,
          runSetupCommands: maySetup && commands.length>0 && setup,
        });
      if (outcome?.setupTrustRequired) {
        setPendingTrust({
          worktreeId: outcome.worktreeId,
          ...outcome.setupTrustRequired,
        });
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      wait(false);
    }
  }
  async function confirmTrust() {
    if (!pendingTrust || busy || !maySetup) return;
    wait(true);
    fail("");
    try {
      await store.getState().trustRepoSetup(pendingTrust);
      setPendingTrust(null);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      wait(false);
    }
  }
  if (pendingTrust && maySetup) {
    return (
      <Modal
        open
        onClose={() => !busy && close()}
        title={zh ? "确认信任 prover.yaml 初始化脚本" : "Trust prover.yaml setup commands"}
        maxWidthClass="max-w-lg"
      >
        <div className="roots-form">
          <p>
            {zh
              ? "工作树已创建，但该仓库的 prover.yaml 尚未信任或内容已变更。确认后将按 SHA-256 哈希记住信任并执行以下命令："
              : "Worktree created, but this repository's prover.yaml is not trusted yet or changed. Confirm to pin its SHA-256 hash and run:"}
          </p>
          <p className="font-mono text-xs opacity-75">
            SHA-256: {pendingTrust.sha256.slice(0, 16)}…
          </p>
          <pre>{pendingTrust.commands.join("\n")}</pre>
          {error && <p role="alert">{error}</p>}
          <footer>
            <Action type="button" onClick={close} disabled={busy}>
              {zh ? "暂不执行" : "Skip"}
            </Action>
            <Action type="button" className="wb-primary" onClick={confirmTrust} disabled={busy}>
              {busy ? <Loader2 className="animate-spin" size={15} /> : <GitBranch size={15} />}
              {zh ? "信任并执行初始化" : "Trust & Run Setup"}
            </Action>
          </footer>
        </div>
      </Modal>
    );
  }
  return (
    <Modal
      open
      onClose={() => !busy && close()}
      title={t("modal.worktree.title")}
      maxWidthClass="max-w-lg"
    >
      <form className="roots-form" onSubmit={submit}>
        <fieldset disabled={busy || viewOnly}>
          <div className="root-meta">
            <FolderGit2 size={16} />
            <b>{t("modal.worktree.repo")}</b>
            <span>{node?.name}</span>
          </div>
          <Choice
            aria-label={t("modal.worktree.repo")}
            value={repo?.id}
            disabled={busy || viewOnly}
            onChange={(e) => {
              choose(e.target.value);
              setBase(undefined);
              run(false);
              fail("");
            }}
          >
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </Choice>
          <div className="root-fields">
            <label>
              {zh ? "工作树分支" : "Branch"}
              <Field
                type="text"
                aria-label={t("modal.worktree.branch")}
                required
                autoFocus
                value={branch}
                onChange={(e) => {
                  setBranch(e.target.value);
                  fail("");
                }}
                placeholder="feature/search"
              />
            </label>
            <label>
              {t("modal.worktree.baseBranch")}
              <Field
                type="text"
                aria-label={t("modal.worktree.baseBranch")}
                value={base ?? repo?.defaultBranch ?? "main"}
                onChange={(e) => setBase(e.target.value)}
              />
            </label>
          </div>
          <p>
            {zh
              ? "已有分支直接检出，新分支从基准分支创建。发送第一条消息时才创建会话。"
              : "Existing branches are checked out directly. A chat starts with your first message."}
          </p>
          {links.length > 0 && (
            <p>
              {zh ? "共享目录 · " : "Shared folders · "}
              {links.join(", ")}
            </p>
          )}
          {!maySetup && commands.length>0 && <small>{zh?"请在主机上确认和运行初始化脚本":"Review and run setup commands on the host"}</small>}
          {maySetup && commands.length > 0 && (
            <details>
              <summary>{zh ? "初始化选项" : "Setup options"}</summary>
              <pre>{commands.join("\n")}</pre>
              <label className="root-meta">
                <Checkbox
                  wrapLabel={false}
                  checked={setup}
                  onChange={(e) => run(e.target.checked)}
                />
                {t("modal.worktree.runSetup")}
              </label>
            </details>
          )}
        </fieldset>
        {(problem || error) && <p role="alert">{problem || error}</p>}
        <footer>
          <Action type="button" onClick={close} disabled={busy}>
            {t("modal.cancel")}
          </Action>
          <Action type="submit" className="wb-primary" disabled={disabled}>
            {busy ? (
              <Loader2 className="animate-spin" size={15} />
            ) : (
              <GitBranch size={15} />
            )}
            {t("modal.create")}
          </Action>
        </footer>
      </form>
    </Modal>
  );
}
