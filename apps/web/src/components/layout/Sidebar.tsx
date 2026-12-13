import { FolderGit2, GitBranch, Plus, Server, TerminalSquare } from "lucide-react";
import type { TargetKind } from "@prism-rover/protocol";
import { NodeStatusDot, ProviderBadge, ThreadStatusDot } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT();
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const repos = useWorkbenchStore((s) => s.repos);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const createThread = useWorkbenchStore((s) => s.createThread);
  const setModal = useWorkbenchStore((s) => s.setModal);

  const groups: Array<{ kind: TargetKind; label: string }> = [
    { kind: "local", label: t("sidebar.group.local") },
    { kind: "tailscale", label: t("sidebar.group.tailscale") },
    { kind: "ssh", label: t("sidebar.group.ssh") },
  ];

  return (
    <aside className="flex h-full flex-col bg-[#111114] text-zinc-200 select-none">
      {/* Compute Nodes Section */}
      <div className="border-b border-[#27272A] px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            <Server className="h-3 w-3" />
            <span>{t("sidebar.nodes")}</span>
          </div>
          <button
            type="button"
            onClick={() => setModal("addNodeOpen", true)}
            className="prism-focus flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
          >
            <Plus className="h-3 w-3" />
            <span>{t("sidebar.addNode")}</span>
          </button>
        </div>

        <div className="space-y-2.5">
          {groups.map(({ kind, label }) => {
            const list = nodes.filter((n) => n.kind === kind);
            if (list.length === 0) return null;
            return (
              <div key={kind}>
                <div className="mb-1 px-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">{label}</div>
                <div className="space-y-0.5">
                  {list.map((node) => {
                    const active = node.id === activeNodeId;
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() => {
                          selectNode(node.id);
                          onNavigate?.();
                        }}
                        className={`group relative flex w-full items-center justify-between gap-2 overflow-hidden rounded px-2 py-1.5 text-left transition-colors ${
                          active ? "bg-[#18181B] text-zinc-100" : "text-zinc-400 hover:bg-[#18181B]/60 hover:text-zinc-200"
                        }`}
                      >
                        {/* Prismatic hairline ONLY on active node left indicator bar */}
                        {active && <span aria-hidden="true" className="prism-indicator absolute inset-y-0.5 left-0 w-[2.5px] rounded-r" />}
                        <div className="min-w-0 flex-1 pl-0.5">
                          <div className="flex items-center gap-1.5">
                            <NodeStatusDot status={node.status} />
                            <span className="truncate text-[12px] font-medium text-zinc-100">{node.name}</span>
                            {node.pendingPermissions > 0 && (
                              <span className="font-mono-num rounded bg-[#F59E0B]/15 px-1 text-[9.5px] font-semibold text-[#F59E0B]">
                                {node.pendingPermissions}
                              </span>
                            )}
                          </div>
                          <div className="font-mono-num mt-0.5 flex items-center gap-1.5 truncate text-[10.5px] text-zinc-500">
                            <span className="truncate">{node.host}</span>
                            {node.rttMs !== undefined && <span className="shrink-0 text-zinc-400">{node.rttMs}ms</span>}
                          </div>
                        </div>
                        {node.activeAgents > 0 && (
                          <span className="font-mono-num shrink-0 rounded border border-[#27272A] bg-[#09090B] px-1.5 py-px text-[10px] text-zinc-400">
                            {node.activeAgents}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Repos & Parallel Worktree Tree */}
      <div className="flex-1 overflow-y-auto px-3 py-2.5">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-zinc-400">
            <FolderGit2 className="h-3 w-3" />
            <span>{t("sidebar.repos")}</span>
          </div>
          <button
            type="button"
            onClick={() => setModal("newWorktreeOpen", true)}
            className="prism-focus flex items-center gap-1 rounded border border-[#27272A] bg-[#18181B] px-1.5 py-0.5 text-[10.5px] font-medium text-zinc-300 hover:border-[#3F3F46] hover:text-zinc-100"
          >
            <Plus className="h-3 w-3" />
            <span>{t("sidebar.newWorktree")}</span>
          </button>
        </div>

        <div className="space-y-3">
          {repos.map((repo) => {
            const repoWts = worktrees.filter((w) => w.repoId === repo.id);
            return (
              <div key={repo.id} className="space-y-1">
                <div className="flex items-center justify-between px-1 text-[11.5px] font-semibold text-zinc-200">
                  <span className="font-mono-num truncate">{repo.name}</span>
                  <span className="font-mono-num text-[10px] font-normal text-zinc-500">{repo.defaultBranch}</span>
                </div>

                {repoWts.length === 0 ? (
                  <div className="px-2 py-1 text-[11px] text-zinc-500">{t("sidebar.noWorktrees")}</div>
                ) : (
                  <div className="space-y-1.5">
                    {repoWts.map((wt) => {
                      const wtThreads = threads.filter((th) => th.worktreeId === wt.id);
                      const wtActive = wt.id === activeWorktreeId;
                      const hostNode = nodes.find((n) => n.id === wt.targetId);
                      return (
                        <div key={wt.id} className="rounded border border-[#27272A]/80 bg-[#09090B]/60 p-1">
                          <div
                            className={`flex items-center justify-between gap-1 rounded px-1.5 py-1 ${
                              wtActive ? "bg-[#18181B]/90 text-zinc-100" : "text-zinc-400 hover:bg-[#18181B]/40 hover:text-zinc-200"
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                void selectWorktree(wt.id);
                                onNavigate?.();
                              }}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                            >
                              <GitBranch className="h-3 w-3 shrink-0 text-zinc-500" />
                              <span className="font-mono-num truncate text-[11.5px] font-medium">{wt.branch}</span>
                            </button>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {(wt.additions > 0 || wt.deletions > 0) && (
                                <span className="font-mono-num text-[10px]">
                                  <span className="text-[#10B981]">+{wt.additions}</span>{" "}
                                  <span className="text-[#F43F5E]">-{wt.deletions}</span>
                                </span>
                              )}
                              <button
                                type="button"
                                title={t("sidebar.newThread")}
                                onClick={() => void createThread(wt.id)}
                                className="flex h-4 w-4 items-center justify-center rounded text-zinc-500 hover:bg-[#27272A] hover:text-zinc-100"
                              >
                                <Plus className="h-3 w-3" />
                              </button>
                            </div>
                          </div>

                          {hostNode && (
                            <div className="font-mono-num flex items-center gap-1 px-2 pt-0.5 text-[10px] text-zinc-500">
                              <TerminalSquare className="h-2.5 w-2.5" />
                              <span className="truncate">{hostNode.name}</span>
                            </div>
                          )}

                          {/* Threads inside worktree */}
                          {wtThreads.length > 0 && (
                            <div className="mt-1 space-y-0.5 border-t border-[#27272A]/60 pt-1">
                              {wtThreads.map((th) => {
                                const selected = th.id === activeThreadId;
                                return (
                                  <button
                                    key={th.id}
                                    type="button"
                                    onClick={() => {
                                      void selectThread(th.id);
                                      onNavigate?.();
                                    }}
                                    className={`flex w-full flex-col gap-1 rounded px-2 py-1.5 text-left transition-colors ${
                                      selected
                                        ? "border border-[#3F3F46] bg-[#18181B] text-zinc-100"
                                        : "border border-transparent text-zinc-300 hover:bg-[#18181B]/60"
                                    }`}
                                  >
                                    <div className="flex items-center justify-between gap-1.5">
                                      <div className="flex min-w-0 items-center gap-1.5">
                                        <ThreadStatusDot status={th.status} />
                                        <span className="truncate text-[11.5px] font-medium">{th.title}</span>
                                      </div>
                                    </div>
                                    <div className="flex items-center justify-between gap-1.5">
                                      <ProviderBadge provider={th.provider} />
                                      <span className="font-mono-num text-[10px] text-zinc-500">
                                        {th.additions > 0 || th.deletions > 0 ? (
                                          <>
                                            <span className="text-[#10B981]">+{th.additions}</span>{" "}
                                            <span className="text-[#F43F5E]">-{th.deletions}</span>
                                          </>
                                        ) : (
                                          <span>T{th.turnCount}</span>
                                        )}
                                      </span>
                                    </div>
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </aside>
  );
}
