import {
  initialTransport,
  useWorkbenchStore as store,
} from "@/store/useWorkbenchStore";
import { readTargets, useAttention, targetsFor } from "@/store/attention";
import {
  targetKey,
  lookupNotice,
  receiptMessage,
  type NoticeTarget,
} from "@/store/attention.logic";
import { scopeOf, useDocuments } from "@/store/documents";
import { useDecisionState } from "./useNeedsYou";
import { useV2Store } from "@/store/useV2Store";
import {
  collectUnifiedNeedsYou,
  requestIdentity,
  decisionOwner,
  isDelegatedThread,
} from "./needsYou.logic";

let jump = 0;
function unavailable(handle?: string) {
  const s = store.getState();
  const closed =
    handle &&
    lookupNotice(useAttention.getState().receipts, handle, Date.now());
  if (closed) {
    s.showToast(receiptMessage(closed, s.locale === "zh"), "info");
    return false;
  }
  s.showToast(
    s.locale === "zh"
      ? "此请求已过期或主机不可用，请刷新待办。"
      : "Request expired or host unavailable. Refresh pending requests.",
    "info",
  );
  return false;
}
export function openNotice(handle: string) {
  const row = lookupNotice(useAttention.getState().items, handle, Date.now());
  if (!row) return unavailable(handle);
  void navigateTarget(row, handle);
}

function beforeJump(nodeId: string, owner: string) {
  const s = store.getState();
  if (
    !s.activeNodeId ||
    !s.activeThreadId ||
    (nodeId === s.activeNodeId &&
      owner === s.activeThreadId &&
      s.workspaceView === "chat" &&
      s.mobileTab === "chat" &&
      !useDocuments.getState().active)
  )
    return;
  return {
    host: nodeId,
    fromHost: s.activeNodeId,
    from: s.activeThreadId,
    to: owner,
    tab: s.mobileTab,
    workspace: s.workspaceView,
    active: useDocuments.getState().active,
  };
}
export async function openLocal(owner: string, key: string) {
  const from = store.getState(),
    host = from.activeNodeId;
  if (!host || !from.threads.some((t) => t.id === owner)) return unavailable();
  const item = collectUnifiedNeedsYou({
    permissions: from.permissions,
    questions: from.questions,
    threads: from.threads,
    needsYou: useV2Store.getState().needsYou,
  }).find((i) => requestIdentity(host, i) === key);
  if (!item || decisionOwner(item.threadId, from.threads) !== owner)
    return unavailable();
  ++jump;
  const back = beforeJump(host, owner);
  if (back) useDecisionState.setState({ back });
  useDecisionState.getState().select(JSON.stringify([host, owner]), key);
  useAttention.getState().seen(key);
  from.setModal("settingsOpen", false);
  if (owner === "rover_main")
    window.dispatchEvent(new Event("rover-show-decision"));
  await from.selectThread(owner);
  return true;
}

export async function navigateTarget(target: NoticeTarget, handle?: string) {
  const ticket = ++jump;
  const { nodeId, threadId } = target;
  const start = store.getState();
  if (!start.nodes.some((n) => n.id === nodeId && n.status === "online"))
    return unavailable(handle);
  const key = targetKey(target);
  try {
    const fresh = await readTargets(
      initialTransport,
      nodeId,
      target.kind === "alert",
    );
    if (!fresh.some((t) => targetKey(t) === key)) return unavailable(handle);
    if (
      ticket !== jump ||
      start.activeNodeId !== store.getState().activeNodeId ||
      start.activeThreadId !== store.getState().activeThreadId
    )
      return false;
    const back = beforeJump(nodeId, threadId);
    if (start.activeNodeId !== nodeId) await start.selectNode(nodeId);
    else if (
      target.kind !== "alert" &&
      !targetsFor(nodeId, start.permissions, start.questions).some(
        (t) => targetKey(t) === key,
      )
    )
      await start.refreshAll();
    if (ticket !== jump || store.getState().activeNodeId !== nodeId)
      return false;
    if (target.kind === "alert") await useV2Store.getState().refreshNeedsYou();
    const s = store.getState();
    if (ticket !== jump || s.activeNodeId !== nodeId) return false;
    if (
      !targetsFor(
        nodeId,
        s.permissions,
        s.questions,
        useV2Store.getState().needsYou,
      ).some((t) => targetKey(t) === key)
    )
      return unavailable(handle);
    const owner = decisionOwner(threadId, s.threads);
    if (!s.threads.some((t) => t.id === owner && !isDelegatedThread(t)))
      return unavailable(handle);
    if (back) useDecisionState.setState({ back: { ...back, to: owner } });
    useDecisionState.getState().select(JSON.stringify([nodeId, owner]), key);
    useAttention.getState().seen(key);
    s.setModal("settingsOpen", false);
    await s.selectThread(owner);
    return true;
  } catch {
    return unavailable(handle);
  }
}

export async function returnFromDecision() {
  const s = store.getState();
  const back = useDecisionState.getState().back;
  if (!back || s.activeNodeId !== back.host || s.activeThreadId !== back.to)
    return;
  const ticket = ++jump;
  const host = back.fromHost;
  if (!s.nodes.some((n) => n.id === host && n.status === "online")) {
    unavailable();
    return;
  }
  try {
    if (host !== s.activeNodeId) await s.selectNode(host);
    else await s.refreshDesk();
    const next = store.getState();
    if (
      ticket !== jump ||
      next.activeNodeId !== host ||
      (host === s.activeNodeId && next.activeThreadId !== back.to)
    )
      return;
    if (next.hiddenThreads.some((t) => t.id === back.from)) {
      store.setState({
        settingsOpen: true,
        settingsTab: "sessions",
        archiveReturn: back.from,
      });
      return;
    }
    await resumeOrigin(back.from);
  } catch {
    unavailable();
  }
}

export async function resumeOrigin(id: string) {
  const s = store.getState();
  const back = useDecisionState.getState().back;
  if (
    !back ||
    back.from !== id ||
    back.fromHost !== s.activeNodeId ||
    !s.threads.some((t) => t.id === id && !isDelegatedThread(t))
  )
    return unavailable();
  const ticket = ++jump;
  const restoring = s.archiveReturn === id && s.settingsOpen;
  await s.selectThread(id);
  const next = store.getState();
  if (
    ticket !== jump ||
    next.transport !== s.transport ||
    next.activeThreadId !== id
  )
    return;
  if (restoring) next.setModal("settingsOpen", false);
  useDecisionState.setState({ back: null });
  next.setMobileTab(back.tab);
  next.setWorkspaceView(back.workspace);
  if (
    back.active &&
    useDocuments
      .getState()
      .tabs.some((t) => t.scope === scopeOf(next) && t.id === back.active)
  )
    useDocuments.getState().focus(back.active);
}
