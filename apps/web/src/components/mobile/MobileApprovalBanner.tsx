import { openWorkflow, useWorkflowRequests } from "../automation/workflowInbox";
import { OfflineQueue } from "./OfflineQueue";
import { useState } from "react";
import { distinctHost } from "@/store/groups.logic";
import { useAttention } from "@/store/attention";
import {
  navigateTarget,
  openLocal,
  returnFromDecision,
} from "../canvas/decisionNavigation";
import { useDecisionState, useNeedsYou } from "../canvas/useNeedsYou";
import { Action } from "@/components/ui/Controls";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { scopeOf, useDocuments } from "@/store/documents";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function MobileApprovalBanner() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const entries = useNeedsYou();
  const nodeId = useWorkbenchStore((s) => s.activeNodeId);
  const others = useAttention((s) => s.items).filter(
    (e) => e.nodeId !== nodeId,
  );
  const remote = others.find((i) => !i.seen) ?? others[0];
  const home = useWorkbenchStore((s) => s.activeThreadId);
  const nodes = useWorkbenchStore((s) => s.nodes);
  const names = nodes.map((n) => ({ nodeId: n.id, name: n.name }));
  const back = useDecisionState((s) => s.back);
  const canReturn = back && home === back.to && nodeId === back.host;
  const host = nodeId && distinctHost(nodeId, names);
  const threads = useWorkbenchStore((s) => s.threads);
  const repos = useWorkbenchStore((s) => s.repos);
  const trees = useWorkbenchStore((s) => s.worktrees);
  const [selected, select] = useState("");
  const thread = useWorkbenchStore(
    (s) => s.mobileTab === "chat" && s.activeThreadId,
  );
  const scope = useWorkbenchStore(scopeOf);
  const inDocument = useDocuments((s) =>
    s.tabs.some((tab) => tab.scope === scope && tab.id === s.active),
  );

  const offlineQueue = useV2Store((s) => s.offlineQueue).filter(
    (q) => q.nodeId === nodeId,
  );

  const pending = entries
    .filter(
      (e) => e.item.kind !== "alert" && (inDocument || e.owner !== thread),
    )
    .reverse();
  const current = pending.find((e) => e.key === selected) ?? pending[0];
  const first =
    current?.item.kind === "permission"
      ? current.item.permission
      : current?.item.kind === "question"
        ? current.item.question
        : undefined;
  const openRequest = () => {
    if (!current) return;
    void openLocal(current.owner, current.key);
  };
  const origin = threads.find((t) => t.id === first?.threadId);
  const project = trees.find((t) => t.id === origin?.worktreeId);
  const workflows = useWorkflowRequests();
  const reviewing = useWorkbenchStore(
    (s) =>
      s.mobileTab === "chat" &&
      s.workspaceView === "automations" &&
      s.automationsTab === "workflows",
  );
  const workflow = !reviewing && workflows.requests[0];
  if (!first && offlineQueue.length === 0 && !remote && !canReturn && !workflow)
    return null;
  const approval = current?.item.kind === "permission";

  return (
    <div className="flex shrink-0 flex-col md:hidden">
      {(canReturn || remote) && (
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 text-xs">
          {canReturn && (
            <Action
              className="min-h-10"
              onClick={() => void returnFromDecision()}
            >
              {zh ? "返回原会话" : "Return to conversation"}
            </Action>
          )}
          {remote && (
            <Action
              className="min-w-0 flex-1 min-h-10"
              onClick={() => void navigateTarget(remote)}
            >
              <span className="truncate">
                {distinctHost(remote.nodeId, names)} ·{" "}
                {zh ? "待处理" : "Pending"} {others.length}
              </span>
              <ArrowRight size={14} />
            </Action>
          )}
        </div>
      )}
      {workflow && (
        <Action
          data-testid="workflow-pending-banner"
          type="button"
          onClick={() => openWorkflow(workflow)}
          className="flex min-h-11 min-w-0 items-center gap-2 border-b border-[var(--border-subtle)] px-3 text-left text-xs"
        >
          <span className="shrink-0 font-semibold">
            {zh ? "工作流待确认" : "Workflow review"} · {workflows.total}
          </span>
          <span className="min-w-0 flex-1 truncate">
            {workflow.workflowName}
          </span>
          <ArrowRight className="shrink-0" size={14} />
        </Action>
      )}
      <OfflineQueue items={offlineQueue} />
      {first && (
        <div className="flex min-h-11 items-center gap-2 border-b border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2">
          <Action
            type="button"
            onClick={openRequest}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold">
                {current.item.kind === "permission"
                  ? t("dock.approval")
                  : t("dock.question")}{" "}
                · {pending.length}
                <span className="block truncate font-normal">
                  {[
                    host,
                    repos.find((r) => r.id === project?.repoId)?.name,
                    project?.branch,
                    origin?.title,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <span className="block truncate text-xs text-[var(--text-secondary)]">
                {approval && "actionKind" in first
                  ? first.command ||
                    first.title ||
                    (zh ? "需要审批" : "Approval required")
                  : first.title ||
                    ("questions" in first ? first.questions[0]?.prompt : "")}
              </span>
            </span>
            <span className="inline-flex shrink-0 items-center gap-1 text-xs">
              {approval ? (zh ? "查看详情" : "Review") : t("mobile.jump")}
              <ArrowRight aria-hidden className="h-4 w-4" />
            </span>
          </Action>
          {pending.length > 1 && (
            <Action
              type="button"
              className="min-h-11 min-w-11 shrink-0"
              onClick={() =>
                select(
                  pending[(pending.indexOf(current) + 1) % pending.length].key,
                )
              }
            >
              {zh ? "下一项" : "Next"}
            </Action>
          )}
        </div>
      )}
    </div>
  );
}
