import { useEffect, useMemo } from "react";
import {
  GitCommitHorizontal,
  GitFork,
  GitMerge,
  RefreshCw,
  Trophy,
  Users,
} from "lucide-react";
import { Tag } from "@crackrammer/prism-design-react";
import type { DagNode } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function SessionDagPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);
  const activeRepoId = useWorkbenchStore(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId,
  );
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const dagTree = useV2Store((s) => s.dagTree);
  const refreshDag = useV2Store((s) => s.refreshDagTree);

  useEffect(() => {
    void refreshDag(activeRepoId);
  }, [activeRepoId, activeThreadId, refreshDag]);

  const { roots, childrenByParent, relationByChild, checkpointsByThread } = useMemo(() => {
    const nodes = dagTree?.nodes ?? [];
    const edges = dagTree?.edges ?? [];
    const threadNodes = nodes.filter((n) => n.kind === "thread");
    const cpNodes = nodes.filter((n) => n.kind === "checkpoint");

    const cpMap = new Map<string, DagNode[]>();
    for (const cp of cpNodes) {
      const list = cpMap.get(cp.threadId) ?? [];
      list.push(cp);
      cpMap.set(cp.threadId, list);
    }

    const byId = new Map(threadNodes.map((n) => [n.threadId, n]));
    const children = new Map<string, DagNode[]>();
    const relation = new Map<string, string>();
    const hasParent = new Set<string>();

    for (const e of edges) {
      if (e.relation === "checkpoint") continue;
      const child = byId.get(e.childThreadId);
      if (!child || !byId.has(e.parentThreadId)) continue;
      const list = children.get(e.parentThreadId) ?? [];
      if (!list.some((x) => x.threadId === child.threadId)) {
        list.push(child);
        children.set(e.parentThreadId, list);
      }
      relation.set(child.threadId, e.relation);
      hasParent.add(child.threadId);
    }

    const rootNodes = threadNodes.filter((n) => !hasParent.has(n.threadId));
    return {
      roots: rootNodes,
      childrenByParent: children,
      relationByChild: relation,
      checkpointsByThread: cpMap,
    };
  }, [dagTree]);

  const renderBranch = (node: DagNode, depth: number) => {
    const selected = node.threadId === activeThreadId;
    const rel = relationByChild.get(node.threadId);
    const cps = checkpointsByThread.get(node.threadId) ?? [];
    const kids = childrenByParent.get(node.threadId) ?? [];
    const RelIcon =
      rel === "racing" ? Trophy : rel === "sub_worker" ? Users : GitFork;

    return (
      <div key={node.id} style={{ paddingLeft: depth * 16 }} className="space-y-1">
        <div
          className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
            selected
              ? "border-[var(--accent-sky)]/50 bg-[var(--accent-sky)]/10"
              : "border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]"
          }`}
        >
          <Action
            type="button"
            onClick={() => void selectThread(node.threadId)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <RelIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent-sky)]" />
            <span className="truncate font-medium text-[var(--text-primary)]">
              {node.label}
            </span>
          </Action>
          <div className="flex shrink-0 items-center gap-1.5">
            {rel && <Tag color="default">{rel}</Tag>}
            {node.provider && (
              <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                {node.provider}
              </span>
            )}
            {((node.additions ?? 0) > 0 || (node.deletions ?? 0) > 0) && (
              <span className="font-mono-num text-[10.5px]">
                <span className="text-[var(--accent-emerald)]">+{node.additions ?? 0}</span>{" "}
                <span className="text-[var(--accent-rose)]">−{node.deletions ?? 0}</span>
              </span>
            )}
          </div>
        </div>

        {/* Turn Checkpoint Rail */}
        {cps.length > 0 && (
          <div className="ml-4 flex flex-wrap items-center gap-1 border-l border-[var(--border-subtle)] pl-2.5 py-0.5">
            {cps.map((cp) => (
              <Action
                key={cp.id}
                type="button"
                onClick={() => void selectThread(cp.threadId)}
                className="font-mono-num inline-flex items-center gap-1 rounded border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent-violet)] hover:text-[var(--text-primary)]"
              >
                <GitCommitHorizontal className="h-3 w-3 text-[var(--accent-violet)]" />
                <span>T{cp.turn ?? 0}</span>
                {((cp.additions ?? 0) > 0 || (cp.deletions ?? 0) > 0) && (
                  <span className="text-[var(--accent-emerald)]">+{cp.additions ?? 0}</span>
                )}
              </Action>
            ))}
          </div>
        )}

        {kids.map((child) => renderBranch(child, depth + 1))}
      </div>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <GitMerge className="h-4 w-4 text-[var(--accent-violet)]" />
          <span>{zh ? "统一会话 DAG（分支 · 子任务 · 检查点）" : "Session DAG (Forks · Workers · Checkpoints)"}</span>
        </div>
        <Action
          type="button"
          onClick={() => void refreshDag(activeRepoId)}
          title={zh ? "刷新 DAG" : "Refresh DAG"}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
        </Action>
      </div>

      {roots.length > 0 ? (
        <div className="space-y-2">{roots.map((r) => renderBranch(r, 0))}</div>
      ) : (
        <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
          {zh
            ? "当前仓库暂无会话图谱节点。"
            : "No session DAG nodes recorded for this repository yet."}
        </div>
      )}
    </div>
  );
}
