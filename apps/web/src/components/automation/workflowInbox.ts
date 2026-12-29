import { useEffect } from "react";
import { create } from "zustand";
import type { WorkflowRequest } from "@prism-rover/protocol";
import { connectedHost } from "@/store/hostStatus.logic";
import {
  useWorkbenchStore as store,
  type WorkbenchState,
} from "@/store/useWorkbenchStore";
import { scopeOf, useDocuments } from "@/store/documents";
import {
  workflowInbox,
  noWorkflows,
  sameRequest,
  type Inbox,
} from "./workflowInbox.logic";

interface Origin {
  workspace: WorkbenchState["workspaceView"];
  automation: WorkbenchState["automationsTab"];
  tab: WorkbenchState["mobileTab"];
  thread: string | null;
  document: string | null;
  rover: boolean;
}
interface Summary {
  transport?: WorkbenchState["transport"];
  node?: string;
  data: Inbox;
  selected?: WorkflowRequest;
  origin?: Origin;
  refresh?: () => void;
}
const useSummary = create<Summary>(() => ({ data: noWorkflows }));
const matches = (s: Summary, w: WorkbenchState) =>
  !!s.node && s.node === w.activeNodeId && s.transport === w.transport;

export function useWorkflowRequests() {
  const node = store(connectedHost);
  const transport = store((s) => s.transport);
  return useSummary((s) =>
    node && s.node === node && s.transport === transport ? s.data : noWorkflows,
  );
}
export function useWorkflowTarget() {
  const node = store((s) => s.activeNodeId);
  const transport = store((s) => s.transport);
  return useSummary((s) =>
    s.node === node && s.transport === transport ? s.selected : undefined,
  );
}

// Coalesce pushes while an authoritative host list is in flight. No run
// journal is downloaded just to show an unread count.
export function useWorkflowSync() {
  const node = store(connectedHost);
  const transport = store((s) => s.transport);
  const here = store(
    (s) =>
      s.workspaceView === "automations" && s.automationsTab === "workflows",
  );
  useEffect(() => {
    if (!here) clearTarget();
  }, [here]);
  useEffect(() => {
    if (!node) return;
    let stopped = false,
      reading = false,
      dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () =>
      !stopped &&
      store.getState().transport === transport &&
      connectedHost(store.getState()) === node;
    async function read() {
      timer = undefined;
      if (!current()) return;
      reading = true;
      dirty = false;
      try {
        const data = workflowInbox(
          await transport.call("workflow.pending", undefined),
        );
        if (current() && !dirty) useSummary.setState({ data });
      } catch {
        /* Old hosts still support the full workflow list. */
      } finally {
        reading = false;
        if (current() && dirty) refresh();
      }
    }
    function refresh() {
      dirty = true;
      if (!reading && !timer && current()) timer = setTimeout(read, 50);
    }
    if (!matches(useSummary.getState(), store.getState())) {
      useSummary.setState({
        node,
        transport,
        data: noWorkflows,
        selected: undefined,
        origin: undefined,
      });
    }
    useSummary.setState({ refresh });
    const off = transport.on("workflow.updated", (view, meta) => {
      if (!current() || meta.nodeId !== node) return;
      const { data, selected } = useSummary.getState();
      if (
        reading ||
        view?.run?.status === "waiting_signal" ||
        selected?.runId === view?.run?.id ||
        data.requests.some((r) => r.runId === view?.run?.id)
      )
        refresh();
    });
    const wake = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", wake);
    void read();
    return () => {
      stopped = true;
      off();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      useSummary.setState({ data: noWorkflows, refresh: undefined });
    };
  }, [node, transport]);
}

export function openWorkflow(target?: WorkflowRequest) {
  const w = store.getState(),
    s = useSummary.getState();
  const selected = target ?? s.data.requests[0];
  if (
    !selected ||
    !connectedHost(w) ||
    !matches(s, w) ||
    !s.data.requests.some((row) => sameRequest(row, selected))
  )
    return;
  const origin = s.origin ?? {
    workspace: w.workspaceView,
    automation:w.automationsTab,
    tab: w.mobileTab,
    thread: w.activeThreadId,
    document: useDocuments.getState().active,
    rover: w.roverOpen,
  };
  useDocuments.getState().focus();
  w.setAutomationsTab("workflows");
  w.setMobileTab("chat");
  w.setWorkspaceView("automations");
  useSummary.setState({ selected, origin });
}
export function refreshWorkflowInbox() {
  useSummary.getState().refresh?.();
}
export function clearTarget() {
  useSummary.setState({ selected: undefined, origin: undefined });
}
export function returnFromWorkflow() {
  const w = store.getState(),
    s = useSummary.getState();
  const back = s.origin;
  if (!matches(s, w) || !back) return;
  clearTarget();
  if(back.workspace==="automations")w.setAutomationsTab(back.automation);
  w.setWorkspaceView(back.rover?"rover":back.workspace);
  if (w.activeThreadId !== back.thread) return;
  w.setMobileTab(back.tab);
  if (
    back.document &&
    useDocuments
      .getState()
      .tabs.some((t) => t.scope === scopeOf(w) && t.id === back.document)
  )
    useDocuments.getState().focus(back.document);
}
