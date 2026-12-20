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
  const zh = store((s) => s.locale === "zh");
  const [rows, set] = useState<Access["result"]>([]);
  const errors = [
    ...loadErrors,
    ...host
      .diagnostics()
      .flatMap((d) => (d.error ? [d.id + " " + d.error] : [])),
  ];
  async function update(tool?: string, action?: Access["params"]["action"]) {
    if (!worktreeId || !threadId || store.getState().access !== "control")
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
        store.getState().transport === transport
      )
        set(result ?? []);
    } catch (e) {
      if (action) store.getState().showToast(String(e), "error");
    }
  }
  useEffect(() => {
    set([]);
    if (host.diagnostics().some((d) => !d.id.startsWith("core.")))
      void update();
  }, [transport, worktreeId, threadId]);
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
              ? "长期授权会在重启后保留，仅适用于此会话和当前版本的只读工具。"
              : "Remembered access is limited to this chat and this build of the read tool."}
          </p>
        </>
      )}
      {rows.map((r) => (
        <div className="flex gap-2 items-center" key={r.tool}>
          <code>{r.tool}</code>
          <small>{r.permission}</small>
          {r.mode !== "ask" ? (
            <Action onClick={() => update(r.tool, "revoke")}>
              {zh ? "撤销授权" : "Revoke"}
            </Action>
          ) : r.risk === "read" ? (
            <Action onClick={() => update(r.tool, "remember")}>
              {zh ? "长期允许" : "Remember"}
            </Action>
          ) : (
            <small>{zh ? "请求审批" : "Ask"}</small>
          )}
        </div>
      ))}
    </section>
  );
}
