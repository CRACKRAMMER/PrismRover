import { useRef, useState } from "react";
import { Play, RefreshCw } from "lucide-react";
import type { DurableWorkflowView, Worktree } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore as useStore } from "@/store/useWorkbenchStore";
import { rejectedByHost } from "@/store/sessionBatch.logic";
import { acceptedRun, workflowRunTarget, type Run } from "./workflow.logic";

// Keep the lookup handle across panel unmounts and reloads. No parameters,
// messages, or credentials. A delayed reply can only clear its own marker.
const fallback = new Map<string, string>();
function pendingId(key: string) {
  if (fallback.has(key)) return fallback.get(key);
  try {
    return sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}
function remember(key: string, id: string) {
  fallback.set(key, id);
  try {
    sessionStorage.setItem(key, id);
  } catch {
    /* Memory for this window. */
  }
}
function forget(key: string, id: string) {
  if (pendingId(key) !== id) return;
  fallback.delete(key);
  try {
    if (sessionStorage.getItem(key) === id) sessionStorage.removeItem(key);
  } catch {
    /* Storage disabled. */
  }
}

interface Props {
  workflow: DurableWorkflowView;
  tree?: Worktree;
  available: boolean;
  busy: boolean;
  apply: (fn: () => Promise<void>) => Promise<void>;
  update: (run: Run) => void;
}
export function ManualWorkflowRun(props: Props) {
  const node = useStore((s) => s.activeNodeId);
  const receiptScope = useStore((s) => s.receiptScope);
  const marker =
    "prism.workflow.start." +
    JSON.stringify([node, receiptScope, props.workflow.id]);
  return (
    <RunButton
      key={marker}
      {...props}
      marker={marker}
      receiptScope={receiptScope}
    />
  );
}

function RunButton({
  workflow: w,
  tree,
  available,
  busy,
  apply,
  update,
  marker,
  receiptScope,
}: Props & { marker: string; receiptScope?: string }) {
  const zh = useStore((s) => s.locale === "zh");
  const transport = useStore((s) => s.transport);
  const [pending, setPending] = useState(() => pendingId(marker));
  const [missing, setMissing] = useState(false);
  const submitting = useRef(false);
  const current = () =>
    useStore.getState().transport === transport &&
    useStore.getState().receiptScope === receiptScope;
  const finish = (id: string) => {
    forget(marker, id);
    setPending(pendingId(marker));
    setMissing(false);
  };
  const act = (fn: () => Promise<void>) => {
    if (submitting.current || !receiptScope || !current()) return;
    submitting.current = true;
    void apply(fn).finally(() => {
      submitting.current = false;
    });
  };
  const check = () =>
    act(async () => {
      if (!pending) return;
      setMissing(false);
      const result = await transport.call("command.lookup", {
        commandId: pending,
      });
      if (!current()) return;
      const status = acceptedRun(w.id, pending, result);
      if (status === "missing") {
        setMissing(true);
        return;
      }
      if (status !== "accepted")
        throw new Error(
          zh
            ? "无法确认回执，请核对运行记录。"
            : "Unconfirmed receipt. Check run history.",
        );
      finish(pending);
      useStore
        .getState()
        .showToast(
          zh
            ? "主机已接收，请在运行记录中查看进度。"
            : "Run accepted. Check its progress in run history.",
          "success",
        );
      await useStore.getState().refreshAll();
    });
  const target = workflowRunTarget(w, tree);
  const start = () =>
    act(async () => {
      const prior = pendingId(marker);
      if (prior) {
        setPending(prior);
        return;
      }
      if (!target || !available || !w.enabled) return;
      const requestId = "wf_" + crypto.randomUUID();
      remember(marker, requestId);
      setPending(requestId);
      let result: Run;
      try {
        result = await transport.call("workflow.start", {
          workflowId: w.id,
          expectedVersion: w.version,
          ...target,
          expectedBranch:
            target.worktreeId && tree?.kind !== "folder"
              ? tree?.branch || undefined
              : undefined,
          expectedReceiptScope: receiptScope,
          requestId,
        });
        if (
          result?.run?.workflowId !== w.id ||
          !result.run.id ||
          !Array.isArray(result.steps)
        )
          throw new Error("invalid response");
      } catch (error) {
        if (rejectedByHost(error)) {
          finish(requestId);
          throw error;
        }
        throw new Error(
          zh
            ? "结果未确认，请先核对运行记录。"
            : "Run unconfirmed. Check the original request before starting another.",
        );
      }
      finish(requestId);
      if (!current()) return;
      update(result);
      await useStore.getState().refreshAll();
    });
  if (!pending)
    return (
      <Action
        variant="outlined"
        size="small"
        disabled={busy || !receiptScope || !target || !available || !w.enabled}
        onClick={start}
      >
        <Play size={14} />
        {zh ? "运行" : "Run"}
      </Action>
    );
  return (
    <>
      {missing && (
        <>
          <small role="status">
            {zh
              ? "未找到回执，请先检查运行记录。"
              : "No receipt. Review run history first."}
          </small>
          <Action
            variant="text"
            size="small"
            disabled={busy}
            onClick={() => finish(pending)}
          >
            {zh ? "已核对，清除提示" : "Dismiss after review"}
          </Action>
        </>
      )}
      <Action
        variant="outlined"
        size="small"
        disabled={busy || !receiptScope}
        onClick={check}
      >
        <RefreshCw size={14} />
        {zh ? "核对运行" : "Check run"}
      </Action>
    </>
  );
}
