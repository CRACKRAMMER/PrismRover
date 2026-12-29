import { useId, useMemo, useState } from "react";
import {
  ChevronDown,
  Workflow,
  CircleHelp,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import { useWorkbenchStore as workbench } from "@/store/useWorkbenchStore";
import { distinctHost } from "@/store/groups.logic";
import { navigateTarget, openLocal } from "../canvas/decisionNavigation";
import {
  useDecisionState,
  useInbox,
  type useNeedsYou,
} from "../canvas/useNeedsYou";
import { openWorkflow, useWorkflowRequests } from "../automation/workflowInbox";
import { Action } from "../ui/Controls";
import "./sidebarRequests.css";

export function SidebarRequests({
  entries,
  onNavigate,
}: {
  entries: ReturnType<typeof useNeedsYou>;
  onNavigate?: () => void;
}) {
  const zh = workbench((s) => s.locale === "zh");
  const threads = workbench((s) => s.threads);
  const current = workbench(
    (s) => s.workspaceView === "chat" && s.activeThreadId,
  );
  const host = workbench((s) => s.activeNodeId);
  const active = useDecisionState(
    (s) => current && s.focus[JSON.stringify([host, current])]?.key,
  );
  const [open, expand] = useState(true);
  const id = useId();
  const sessions = useMemo(
    () => new Map(threads.map((t) => [t.id, t.title])),
    [threads],
  );
  const { count: conversations, remote, unseen } = useInbox(entries);
  const workflow = useWorkflowRequests();
  const count = conversations + workflow.total;
  const repos = workbench((s) => s.repos);
  const nodes = workbench((s) => s.nodes);
  if (!count) return null;
  const names = nodes.map((n) => ({ nodeId: n.id, name: n.name }));
  const unread = zh ? unseen.size + " 未读" : unseen.size + " unread";
  const label = zh ? "需要你处理" : "Needs you";
  return (
    <section className="side-inbox" aria-label={label}>
      <Action
        type="button"
        aria-controls={id}
        aria-expanded={open}
        onClick={() => expand(!open)}
        className="side-inbox-toggle prism-focus"
      >
        <span>{label}</span>
        <strong>{count}</strong>
        {unseen.size > 0 && (
          <small aria-label={unread} className="side-inbox-unread">
            {unread}
          </small>
        )}
        <ChevronDown size={14} />
      </Action>
      <div id={id} hidden={!open} className="side-inbox-items">
        {entries.map(({ key, owner, item }) => {
          const Icon =
            item.kind === "permission"
              ? ShieldCheck
              : item.kind === "question"
                ? CircleHelp
                : TriangleAlert;
          const summary =
            item.kind === "question"
              ? item.detail || item.title
              : item.kind === "permission"
                ? item.permission.title ||
                  item.permission.toolName ||
                  (zh ? "请求审批" : "Approval required")
                : item.title;
          const source = sessions.get(item.threadId) ?? sessions.get(owner);
          return (
            <Action
              type="button"
              key={key}
              className="side-inbox-row prism-focus"
              data-unread={unseen.has(key) || undefined}
              aria-current={key === active ? "true" : undefined}
              title={source ? source + " · " + summary : summary}
              onClick={() => {
                void openLocal(owner, key);
                onNavigate?.();
              }}
            >
              <Icon size={14} aria-hidden />
              <span>
                <span>{summary}</span>
                {source && <small>{source}</small>}
              </span>
            </Action>
          );
        })}
        {workflow.requests.map((row) => (
          <Action
            key={row.requestId}
            className="side-inbox-row prism-focus"
            onClick={() => {
              openWorkflow(row);
              onNavigate?.();
            }}
          >
            <Workflow size={14} aria-hidden />
            <span>
              <span>{row.workflowName}</span>
              <small>
                {[
                  zh ? "工作流" : "Workflow",
                  repos.find((r) => r.id === row.repoId)?.name,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </span>
          </Action>
        ))}
        {remote.map((row) => {
          const Icon =
            row.kind === "alert"
              ? TriangleAlert
              : row.kind === "question"
                ? CircleHelp
                : ShieldCheck;
          return (
            <Action
              type="button"
              key={row.key}
              data-unread={unseen.has(row.key) || undefined}
              className="side-inbox-row prism-focus"
              onClick={() => {
                void navigateTarget(row);
                onNavigate?.();
              }}
            >
              <Icon size={14} aria-hidden />
              <span>
                {distinctHost(row.nodeId, names)}
                <small>
                  {row.kind === "question"
                    ? zh
                      ? "等待回答"
                      : "Question pending"
                    : row.kind === "alert"
                      ? zh
                        ? "待核对提醒"
                        : "Review alert"
                      : zh
                        ? "等待审批"
                        : "Approval pending"}
                </small>
              </span>
            </Action>
          );
        })}
      </div>
    </section>
  );
}
