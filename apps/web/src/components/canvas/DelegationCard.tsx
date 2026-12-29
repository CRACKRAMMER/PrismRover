import { useShallow } from "zustand/react/shallow";
import { useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronRight, CircuitBoard, Square, UsersRound } from "lucide-react";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import {
  type DelegationCardModel, formatDelegationDuration, formatDelegationTokens, formatProviderBadge,
  delegationActivity, delegationSummary, isDelegationActive, resolveDelegationStatusTone,
} from "./delegationCard.logic";
import "./delegation.css";

export function delegationStatus(status: string, zh: boolean) {
  if (status === "cancelled" || status === "canceled") return zh ? "已停止" : "Stopped";
  if (status === "timed_out") return zh ? "等待超时" : "Wait timed out";
  if (status === "unavailable") return zh ? "暂不可用" : "Unavailable";
  if (status === "detached" || status === "disconnected") return zh ? "已断开" : "Disconnected";
  if (status === "queued") return zh ? "已排队" : "Queued";
  switch (resolveDelegationStatusTone(status)) {
    case "blocked": return zh ? "待处理" : "Needs you";
    case "working": return zh ? "运行中" : "Running";
    case "error": return zh ? "失败" : "Failed";
    case "done": return zh ? "已完成" : "Complete";
    default: return zh ? "状态未知" : "Unknown";
  }
}

export function useDelegationActivity(models: DelegationCardModel[]) {
  const states = useStore(useShallow(s => models.map(m => delegationActivity(
    m,
    s.threads.find(t => t.id === m.threadId),
    s.questions.some(q => q.threadId === m.threadId && q.status === "pending") ||
      s.permissions.some(p => p.threadId === m.threadId && p.status === "pending"),
    !!s.desk?.sessions[m.threadId]?.queue.length,
  ))));
  return models.map((m, i) => states[i] === m.status ? m : {...m, status:states[i]});
}

function AgentRow({ model, zh }: { model: DelegationCardModel; zh: boolean }) {
  const open = useStore(s => s.openDelegation);
  const viewOnly = useStore(s => s.access === "view");
  const [stopping, stop] = useState(false);
  const provider = formatProviderBadge(model.provider);
  const role = model.role || provider;
  const status = model.status;
  const label = model.source ? (zh ? "原生" : "Native") : model.mode === "consult" ? (zh ? "咨询" : "Consult") : (zh ? "委派" : "Delegate");
  const cancel = async () => {
    if (viewOnly || stopping) return;
    stop(true);
    const { transport, showToast } = useStore.getState();
    try {
      await transport.call("agent.cancel", { threadId: model.threadId });
    } catch {
      if (transport === useStore.getState().transport)
        showToast(zh ? "停止失败，请检查连接后重试" : "Could not stop. Check your connection.", "error");
    } finally { stop(false); }
  };
  return (
    <div className="delegate-row" data-testid="delegation-card" data-delegation-thread={model.threadId}
      data-state={resolveDelegationStatusTone(status)}>
      <button type="button" className="delegate-link" data-testid="delegation-open-child-btn"
        title={[role, provider, model.model, model.branch, formatDelegationTokens(model.inputTokens, model.outputTokens)]
          .filter(Boolean).join(" · ")} onClick={() => open(model.threadId, role)}>
        <CircuitBoard size={15} aria-hidden />
        <span className="delegate-name">{role}</span>
        <span className="delegate-meta">{role !== provider && provider + " · "}{label}</span>
        <span className="delegate-status">{delegationStatus(status, zh)}</span>
        {!!model.durationMs && <span className="delegate-time">{formatDelegationDuration(model.durationMs)}</span>}
        <ArrowUpRight size={13} aria-hidden />
      </button>
      {!model.source && !viewOnly && isDelegationActive(status) &&
        <button type="button" className="delegate-stop" disabled={stopping} onClick={() => void cancel()}
          aria-label={(zh ? "停止 " : "Stop ") + role} data-testid="delegation-cancel-btn"><Square size={12} /></button>}
    </div>
  );
}

export function DelegationCard({ models: input, eventId, expanded, onToggleExpand, className }: {
  models: DelegationCardModel[];
  eventId: string;
  expanded: boolean;
  onToggleExpand: () => void;
  className?: string;
}) {
  const zh = useStore(s => s.locale === "zh");
  const models = useDelegationActivity(input);
  const { running, failed, done, waiting, queued, disconnected, timedOut, unavailable, unknown } = delegationSummary(models);
  const summary = [
    queued && (zh ? queued + " 个已排队" : queued + " queued"),
    disconnected && (zh ? disconnected + " 个已断开" : disconnected + " disconnected"),
    done && (zh ? done + " 个完成" : done + " complete"),
    running && (zh ? running + " 个运行中" : running + " running"),
    waiting && (zh ? waiting + " 个待处理" : waiting + " waiting"),
    timedOut && (zh ? timedOut + " 个等待超时" : timedOut + " timed out"),
    unavailable && (zh ? unavailable + " 个暂不可用" : unavailable + " unavailable"),
    unknown && (zh ? unknown + " 个状态未知" : unknown + " unknown"),
    failed && (zh ? failed + " 个未完成" : failed + " unsuccessful"),
  ].filter(Boolean).join(" · ");
  return (
    <section data-event-id={eventId} className={"delegation-batch " + (className ?? "")}>
      {models.length > 1 && <button type="button" aria-expanded={expanded} className="delegate-summary"
        data-testid="delegation-summary" onClick={onToggleExpand}>
        <UsersRound size={15} />{models.length}{zh ? " 个子 Agent" : " subagents"}
        <span>{summary}</span>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>}
      {(models.length === 1 || expanded) && <div className={models.length > 1 ? "delegate-members" : undefined}>
        {models.map(model => <AgentRow key={model.threadId} model={model} zh={zh} />)}
      </div>}
    </section>
  );
}
