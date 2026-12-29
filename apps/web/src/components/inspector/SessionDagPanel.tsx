import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  GitCommitHorizontal,
  GitFork,
  MessageSquare,
  MessageSquareDashed,
  RefreshCw,
  Trophy,
  Users,
} from "lucide-react";
import type { DagNode, DagEdge } from "@prism-rover/protocol";
import { Action, Field } from "@/components/ui/Controls";
import {
  decisionOwner,
  isDelegatedThread,
} from "@/components/canvas/needsYou.logic";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { useWorkbenchStore as workbench } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";
import { sessionRows } from "./sessionGraph.logic";
import "./sessionGraph.css";

const pageSize = 80;
function relationLabel(via: DagEdge | undefined, zh: boolean) {
  const kind = via?.relation;
  if (kind === "sub_worker") return zh ? "子 Agent" : "Subagent";
  if (kind === "side_chat") return zh ? "侧聊" : "Side chat";
  if (kind === "racing") return zh ? "并行方案" : "Candidate";
  if (!via) return "";
  if (via.parentTurn && via.parentTurn > 0)
    return zh
      ? "分支 · 第 " + via.parentTurn + " 轮"
      : "Fork · turn " + via.parentTurn;
  return zh ? "分支" : "Fork";
}

export function SessionDagPanel() {
  const host = workbench((s) => s.activeNodeId);
  const repo = workbench(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId,
  );
  const zh = workbench((s) => s.locale === "zh");
  if (!repo)
    return (
      <p className="p-4 text-sm text-[var(--text-secondary)]">
        {zh ? "请先打开一个项目" : "Open a project to see its sessions."}
      </p>
    );
  return (
    <ProjectGraph key={JSON.stringify([host, repo])} repo={repo} zh={zh} />
  );
}

function ProjectGraph({ repo, zh }: { repo: string; zh: boolean }) {
  const selected = workbench((s) => s.activeThreadId);
  const threadCount = workbench((s) => s.threads.length);
  const changes = workbench((s) =>
    selected ? s.checkpoints[selected]?.length : 0,
  );
  const graph = useV2Store((s) => (s.dagScope === repo ? s.dagTree : null));
  const failed = useV2Store((s) => s.dagScope === repo && s.dagFailed);
  const refresh = useV2Store((s) => s.refreshDagTree);
  const [filter, setFilter] = useState("");
  const [shown, setShown] = useState(pageSize);
  const [expanded, setExpanded] = useState<string>();
  const navigation = useRef(0);
  useEffect(() => {
    void refresh(repo);
  }, [repo, selected, refresh, threadCount, changes]);
  const rows = useMemo(() => sessionRows(graph), [graph]);
  const filtered = useMemo(() => {
    const term = filter.trim().toLowerCase();
    return term
      ? rows.filter(({ node }) =>
          (node.label + " " + (node.provider ?? ""))
            .toLowerCase()
            .includes(term),
        )
      : rows;
  }, [rows, filter]);

  async function open(node: DagNode, turn?: DagNode) {
    const ticket = ++navigation.current;
    const wb = workbench.getState();
    const target = wb.threads.find(
      (th) => th.id === node.threadId && th.repoId === repo,
    );
    const unavailable = () =>
      wb.showToast(
        zh
          ? "会话已变化，请刷新后重试"
          : "Session changed. Refresh and try again.",
        "error",
      );
    if (!target) {
      unavailable();
      void refresh(repo);
      return;
    }
    const owner = decisionOwner(target.id, wb.threads);
    if (owner !== wb.activeThreadId || turn) await wb.selectThread(target.id);
    const now = workbench.getState();
    if (
      ticket !== navigation.current ||
      wb.transport !== now.transport ||
      now.activeThreadId !== owner
    )
      return;
    if (target.sideChatParentId) {
      if (target.sideChatParentId !== owner) return unavailable();
      useBtwQuickAsk.getState().selectPinned(target.id);
      now.setInspectorTab("sidechat");
    } else if (isDelegatedThread(target)) {
      now.openDelegation(target.id, node.label || target.title);
    } else if (turn) {
      const checkpoint = now.checkpoints[target.id]?.find(
        (cp) => cp.id === turn.id,
      );
      if (!checkpoint) return unavailable();
      await now.viewCheckpointDiff(checkpoint);
    }
  }

  return (
    <section
      className="session-graph"
      aria-label={zh ? "会话关系" : "Session map"}
      data-testid="session-graph"
    >
      <header>
        <strong>{zh ? "项目会话" : "Project sessions"}</strong>
        <small>{graph ? rows.length : ""}</small>
        <Action
          type="button"
          aria-label={zh ? "刷新会话" : "Refresh sessions"}
          onClick={() => void refresh(repo)}
        >
          <RefreshCw size={15} />
        </Action>
      </header>
      {(rows.length > 8 || filter) && (
        <Field
          type="search"
          value={filter}
          placeholder={zh ? "搜索会话或助手" : "Find a session or agent"}
          aria-label={zh ? "搜索会话或助手" : "Find a session or agent"}
          onChange={(ev) => {
            setFilter(ev.target.value);
            setShown(pageSize);
          }}
        />
      )}
      {failed && (
        <p role="alert">
          {zh ? "刷新失败，请重试。" : "Refresh failed. Please try again."}
        </p>
      )}
      {!failed && !filtered.length && (
        <p role="status">
          {!graph
            ? zh
              ? "正在加载…"
              : "Loading…"
            : filter
              ? zh
                ? "无匹配会话"
                : "No matches"
              : zh
                ? "此项目暂无会话"
                : "No sessions in this project yet."}
        </p>
      )}
      <div className="session-graph-list">
        {filtered.slice(0, shown).map(({ node, depth, via, turns }) => {
          const active = selected === node.threadId;
          const relation = relationLabel(via, zh);
          const Icon =
            via?.relation === "sub_worker"
              ? Users
              : via?.relation === "racing"
                ? Trophy
                : via?.relation === "side_chat"
                  ? MessageSquareDashed
                  : via
                    ? GitFork
                    : MessageSquare;
          const label = node.label || (zh ? "新会话" : "New session");
          const details = [relation, node.provider].filter(Boolean).join(" · ");
          const canReview =
            turns.length > 0 &&
            via?.relation !== "sub_worker" &&
            via?.relation !== "side_chat";
          const opened = expanded === node.threadId;
          return (
            <div
              className="graph-branch"
              key={node.threadId}
              style={{
                marginInlineStart: filter ? 0 : Math.min(5, depth) * 12,
              }}
            >
              <div className="graph-heading" data-current={active}>
                <Action
                  type="button"
                  title={label}
                  className="graph-open"
                  onClick={() => void open(node)}
                  aria-current={active ? "page" : undefined}
                >
                  <Icon size={16} />
                  <span>
                    <strong>{label}</strong>
                    {details && <small>{details}</small>}
                  </span>
                </Action>
                {canReview && (
                  <Action
                    type="button"
                    className="graph-changes"
                    aria-expanded={opened}
                    aria-label={
                      zh
                        ? label + " · " + turns.length + " 轮文件改动"
                        : label + " · " + turns.length + " turns with changes"
                    }
                    onClick={() =>
                      setExpanded(opened ? undefined : node.threadId)
                    }
                  >
                    <GitCommitHorizontal size={15} />
                    {turns.length}
                    {opened ? (
                      <ChevronDown size={13} />
                    ) : (
                      <ChevronRight size={13} />
                    )}
                  </Action>
                )}
              </div>
              {canReview && opened && (
                <div className="graph-turns">
                  {turns.map((turn) => (
                    <Action
                      type="button"
                      key={turn.id}
                      title={turn.label}
                      onClick={() => void open(node, turn)}
                    >
                      <span>
                        {zh ? "第 " + turn.turn + " 轮" : "Turn " + turn.turn}
                      </span>
                      <span className="text-[var(--accent-emerald)]">
                        +{turn.additions ?? 0}
                      </span>
                      <span className="text-[var(--accent-rose)]">
                        −{turn.deletions ?? 0}
                      </span>
                      <ChevronRight size={13} />
                    </Action>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        {shown < filtered.length && (
          <Action
            className="graph-more"
            type="button"
            onClick={() => setShown((s) => s + pageSize)}
          >
            {zh ? "显示更多" : "Show more"}
          </Action>
        )}
      </div>
    </section>
  );
}
