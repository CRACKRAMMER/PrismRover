import {product} from "./workspaces";
import { useState, useEffect } from "react";
import type { RpcMethodMap } from "@prism-rover/protocol";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { Action } from "@/components/ui/Controls";
import { host, loadErrors } from "./runtime";
type Access = RpcMethodMap["extension.access"];
export function ExtensionAccess() {
  const transport = store((s) => s.transport),
    worktreeId = store((s) => s.activeWorktreeId),
    threadId = store((s) => s.activeThreadId);
  const local=store(s=>s.access==="control" && s.nodes.find(n=>n.id===s.activeNodeId)?.kind==="local");
  const active=store(s=>s.threads.find(t=>t.id===threadId));
  const zh = store((s) => s.locale === "zh");
  const [rows, set] = useState<Access["result"]>([]);
  const errors = [
    ...loadErrors,
    ...host
      .diagnostics()
      .flatMap((d) => (d.error ? [d.id + " " + d.error] : [])),
  ];
  async function update(tool?: string, action?: Access["params"]["action"]) {
    if (!local || !worktreeId || !threadId || store.getState().access !== "control")
      return;
    try {
      const result = await transport.call("extension.access", {
        worktreeId,
        threadId,
        tool,
        action,
      });
      if (
        store.getState().activeThreadId === threadId &&
        store.getState().threads.find(t=>t.id===threadId)?.roleId===active?.roleId &&
        store.getState().threads.find(t=>t.id===threadId)?.provider===active?.provider &&
        store.getState().transport === transport
      )
        set(result ?? []);
    } catch (e) {
      if (action) store.getState().showToast(String(e), "error");
    }
  }
  useEffect(() => {
    set([]);
    if (local && host.diagnostics().some((d) => !d.id.startsWith("core.")))
      void update();
  }, [local, transport, worktreeId, threadId,active?.roleId,active?.provider]);
  if (!local) return null;
  if (!rows.length && !errors.length) return null;
  return (
    <section className="mb-4 space-y-3">
      {errors.map((e) => (
        <p key={e} role="alert">
          {e}
        </p>
      ))}
      {rows.length > 0 && (
        <>
          <h3>{zh ? "当前会话的工具授权" : "Tool grants in this session"}</h3>
          <p>
            {zh
              ? "在工具首次请求时查看范围并授权。仅本会话的相同请求可复用，数据发送给模型前仍需确认。"
              : "Allow specific requests when prompted. Sharing data with the model still needs confirmation."}
          </p>
        </>
      )}
      {rows.map((r) => (
        <div className="flex gap-3 items-center border-b border-[var(--border-subtle)] pb-2" key={r.tool}>
          <div className="flex-1 min-w-0"><div className="font-medium">{zh && (product.toolLabels as Record<string,string>)[r.tool] || r.tool}</div>
          <small className="text-[var(--text-muted)]">{r.tool} · {r.permission}</small></div>
          {r.mode !== "ask" ? (
            <Action onClick={() => update(r.tool, "revoke")}>
              {zh ? "撤销授权" : "Revoke"}
            </Action>
          ) : (
            <small>{zh ? "请求审批" : "Ask"}</small>
          )}
        </div>
      ))}
    </section>
  );
}
