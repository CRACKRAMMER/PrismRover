import { useEffect, useRef, useState } from "react";
import type { WorkflowRequest } from "@prism-rover/protocol";
import { ArrowLeft, CheckCircle2, ListChecks } from "lucide-react";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { connectedHost } from "@/store/hostStatus.logic";
import { Action } from "@/components/ui/Controls";
import { WorkflowRunCard } from "./WorkflowRunCard";
import type { Run } from "./workflow.logic";
import {
  clearTarget,
  refreshWorkflowInbox,
  returnFromWorkflow,
} from "./workflowInbox";
import { pendingRun } from "./workflowInbox.logic";

export function WorkflowTarget({ target }: { target: WorkflowRequest }) {
  const zh = store((s) => s.locale === "zh");
  const transport = store((s) => s.transport);
  const node = store(connectedHost);
  const control = store((s) => s.access === "control");
  const title = useRef<HTMLHeadingElement>(null);
  const [reload, retry] = useState(0);
  const [checking, setChecking] = useState(false);
  const [loaded, setLoaded] = useState<Run | "unavailable" | "resolved">();
  useEffect(() => {
    title.current?.focus();
  }, []);
  useEffect(() => {
    setLoaded(undefined);
    if (!node) return;
    let active = true;
    const update = (view?: Run) => {
      if (
        !active ||
        store.getState().transport !== transport ||
        connectedHost(store.getState()) !== node
      )
        return;
      const result = view && pendingRun(target, view) ? view : "resolved";
      if (result === "resolved") refreshWorkflowInbox();
      setLoaded((prev) => (prev === "resolved" ? prev : result));
    };
    const off = transport.on("workflow.updated", (view, meta) => {
      if (
        meta.nodeId === node &&
        view?.run?.id === target.runId &&
        (view.run.runRevision ?? 0) >= target.revision
      )
        update(view);
    });
    // Live updates are ephemeral. A sleeping WebView can return on an
    // otherwise healthy connection. Preserve its note only for the same
    // request, and do not allow a decision before checking the journal.
    let generation = 0;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      const own = ++generation;
      setChecking(true);
      void transport
        .call("workflow.runs", {
          workflowId: target.workflowId,
          runId: target.runId,
          limit: 1,
        })
        .then(({ runs }) => {
          if (active && generation === own) update(runs[0]);
        })
        .catch(() => {
          if (active && generation === own)
            setLoaded((prev) => (prev === "resolved" ? prev : "unavailable"));
        })
        .finally(() => {
          if (active && generation === own) setChecking(false);
        });
    };
    document.addEventListener("visibilitychange", check);
    check();
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", check);
      off();
    };
  }, [target, transport, node, reload]);
  return (
    <div className="workflow-studio" data-testid="workflow-target">
      <header className="flow-heading">
        <h2 ref={title} tabIndex={-1} className="flow-spacer">
          {zh ? "工作流确认" : "Workflow review"}
        </h2>
        <Action variant="text" size="small" onClick={clearTarget}>
          <ListChecks size={15} />
          {zh ? "全部工作流" : "All workflows"}
        </Action>
      </header>
      {!node || loaded === "unavailable" ? (
        <div className="flow-line" role="alert">
          {zh
            ? "无法确认最新请求，请连接主机后重试。"
            : "Connect to the host and check this request again."}
          <Action
            variant="outlined"
            disabled={!node}
            onClick={() => retry((n) => n + 1)}
          >
            {zh ? "重新加载" : "Retry"}
          </Action>
        </div>
      ) : !loaded ? (
        <p role="status">{zh ? "正在核对请求…" : "Checking request…"}</p>
      ) : loaded === "resolved" ? (
        <div className="flow-empty" role="status">
          <CheckCircle2 size={22} />
          <strong>
            {zh ? "此请求已处理或失效。" : "This request is no longer pending."}
          </strong>
          <span>{target.workflowName}</span>
        </div>
      ) : (
        <WorkflowRunCard
          focused
          item={loaded}
          canAct={control}
          checking={checking}
          update={(view) => {
            if (!pendingRun(target, view)) {
              setLoaded("resolved");
              refreshWorkflowInbox();
            }
          }}
        />
      )}
      <footer className="flow-line mt-3">
        <Action size="small" variant="text" onClick={returnFromWorkflow}>
          <ArrowLeft size={14} />
          {zh ? "返回原会话" : "Return to conversation"}
        </Action>
      </footer>
    </div>
  );
}
