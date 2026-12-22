import { useEffect, useMemo, useRef, useState } from "react";
import { Blocks, Loader2, RefreshCw, Sparkles, X } from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

const MAX_CONTEXT_BYTES = 16 * 1024;

interface McpAppFrameProps {
  threadId: string;
  itemId: string;
  server: string;
  tool: string;
  resourceUri?: string;
  inlineHtml?: string;
  turnSeq?: number;
}

function buildSandboxedDocument(rawHtml: string, csp: string, bridgeToken: string): string {
  const safeCsp = csp.replace(/"/g, "&quot;");
  const sanitizedHtml = rawHtml.replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
  const helperScript = `<script>
(function(){
  const TOKEN = ${JSON.stringify(bridgeToken)};
  let seq = 1;
  const waiters = new Map();
  window.addEventListener("message", function(ev){
    const d = ev.data;
    if (!d || d.token !== TOKEN || d.dir !== "host") return;
    const w = waiters.get(d.id);
    if (!w) return;
    waiters.delete(d.id);
    if (d.error) w.reject(new Error(d.error));
    else w.resolve(d.result);
  });
  function invoke(action, payload){
    return new Promise(function(resolve, reject){
      const id = seq++;
      waiters.set(id, { resolve, reject });
      parent.postMessage({ token: TOKEN, dir: "app", id: id, action: action, payload: payload }, "*");
    });
  }
  window.prismMcpApp = {
    callTool: function(name, args){ return invoke("tools/call", { name: name, arguments: args || {} }); },
    readResource: function(uri){ return invoke("resources/read", { uri: uri }); },
    updateModelContext: function(text){ return invoke("ui/update-model-context", { text: String(text || "") }); }
  };
})();
</script>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${safeCsp}"><style>body{margin:0;padding:10px;font-family:system-ui,-apple-system,sans-serif;font-size:12px;color:#e4e4e7;background:#111114;}</style>${helperScript}</head><body>${sanitizedHtml}</body></html>`;
}

export function McpAppFrame({
  threadId,
  itemId,
  server,
  tool,
  resourceUri,
  inlineHtml,
  turnSeq = 0,
}: McpAppFrameProps) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const showToast = useWorkbenchStore((s) => s.showToast);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeToken = useMemo(
    () => `mcp_${itemId}_${Math.random().toString(36).slice(2, 10)}`,
    [itemId],
  );
  const [loading, setLoading] = useState(!inlineHtml && Boolean(resourceUri));
  const [html, setHtml] = useState(inlineHtml ?? "");
  const [csp, setCsp] = useState(
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  const [error, setError] = useState("");
  const [contextNote, setContextNote] = useState("");
  const [pendingCall, setPendingCall] = useState<{
    id: number;
    name: string;
    arguments: Record<string, unknown>;
  } | null>(null);

  const loadResource = async () => {
    if (!resourceUri) return;
    setLoading(true);
    setError("");
    try {
      const res = await useWorkbenchStore
        .getState()
        .transport.call("mcpApp.readResource", {
          threadId,
          itemId,
          uri: resourceUri,
        });
      setHtml(res.text || "");
      if (res.csp) setCsp(res.csp);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!inlineHtml && resourceUri) {
      void loadResource();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, itemId, resourceUri, inlineHtml]);

  useEffect(() => {
    const onMessage = async (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow) return;
      const d = ev.data as {
        token?: string;
        dir?: string;
        id?: number;
        action?: string;
        payload?: Record<string, unknown>;
      };
      if (!d || d.token !== bridgeToken || d.dir !== "app" || typeof d.id !== "number") return;
      const reply = (result?: unknown, errMsg?: string) => {
        iframeRef.current?.contentWindow?.postMessage(
          { token: bridgeToken, dir: "host", id: d.id, result, error: errMsg },
          "*",
        );
      };
      const transport = useWorkbenchStore.getState().transport;
      try {
        if (d.action === "ui/update-model-context") {
          const text = String(d.payload?.text ?? "");
          if (new TextEncoder().encode(text).length > MAX_CONTEXT_BYTES) {
            reply(undefined, "Context exceeds 16 KiB limit");
            return;
          }
          await transport.call("mcpApp.updateModelContext", {
            threadId,
            itemId,
            server,
            tool,
            text,
            turnSeq,
          });
          setContextNote(text);
          reply({ ok: true });
        } else if (d.action === "tools/call") {
          const toolName = String(d.payload?.name ?? "");
          const toolArgs = (d.payload?.arguments as Record<string, unknown>) ?? {};
          try {
            // Try read-only path first; non-readOnly tools fail closed and prompt host confirmation.
            const res = await transport.call("mcpApp.callTool", {
              threadId,
              itemId,
              name: toolName,
              arguments: toolArgs,
              userApproved: false,
            });
            reply(res.result);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("requires explicit host-side user approval")) {
              setPendingCall({ id: d.id, name: toolName, arguments: toolArgs });
              return;
            }
            throw err;
          }
        } else if (d.action === "resources/read") {
          const res = await transport.call("mcpApp.readResource", {
            threadId,
            itemId,
            uri: String(d.payload?.uri ?? ""),
          });
          reply(res);
        } else {
          reply(undefined, `Unsupported MCP App bridge action: ${String(d.action)}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(msg, "error");
        reply(undefined, msg);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [bridgeToken, itemId, server, showToast, threadId, tool, turnSeq]);

  const clearContext = async () => {
    try {
      await useWorkbenchStore.getState().transport.call("mcpApp.updateModelContext", {
        threadId,
        itemId,
        server,
        tool,
        text: "",
        turnSeq,
      });
      setContextNote("");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const srcDoc = useMemo(
    () => (html ? buildSandboxedDocument(html, csp, bridgeToken) : ""),
    [html, csp, bridgeToken],
  );

  return (
    <div className="mt-2 overflow-hidden rounded-lg border border-[var(--accent-sky)]/30 bg-[var(--bg-surface)]">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11px]">
        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
          <Blocks size={13} className="text-[var(--accent-sky)]" />
          <span>MCP App · {server || tool}</span>
          <span className="font-mono-num rounded border border-[var(--border-subtle)] px-1.5 py-px text-[10px] text-[var(--text-muted)]">
            sandboxed
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {contextNote && (
            <span className="inline-flex items-center gap-1 rounded border border-[var(--accent-emerald)]/40 bg-[var(--accent-emerald)]/10 px-1.5 py-0.5 text-[10px] text-[var(--accent-emerald)]">
              <Sparkles size={10} />
              <span>{zh ? "已同步模型上下文" : "Model context active"}</span>
              <Action
                type="button"
                aria-label={zh ? "清除反向模型上下文" : "Clear model context"}
                onClick={() => void clearContext()}
                className="ml-0.5 hover:text-[var(--text-primary)]"
              >
                <X size={10} />
              </Action>
            </span>
          )}
          {resourceUri && (
            <Action
              type="button"
              onClick={() => void loadResource()}
              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              title={zh ? "刷新 MCP App" : "Reload MCP App"}
            >
              <RefreshCw size={11.5} />
            </Action>
          )}
        </div>
      </div>

      {pendingCall && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--accent-amber)]/40 bg-[var(--accent-amber)]/10 px-2.5 py-2 text-[11px]">
          <span className="font-mono-num text-[var(--accent-amber)]">
            {zh
              ? `MCP App 请求调用非只读工具: ${pendingCall.name}`
              : `MCP App requested non-readOnly tool: ${pendingCall.name}`}
          </span>
          <div className="flex items-center gap-1.5">
            <Action
              type="button"
              onClick={async () => {
                const req = pendingCall;
                setPendingCall(null);
                try {
                  const res = await useWorkbenchStore
                    .getState()
                    .transport.call("mcpApp.callTool", {
                      threadId,
                      itemId,
                      name: req.name,
                      arguments: req.arguments,
                      userApproved: true,
                    });
                  iframeRef.current?.contentWindow?.postMessage(
                    { token: bridgeToken, dir: "host", id: req.id, result: res.result },
                    "*",
                  );
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  showToast(msg, "error");
                  iframeRef.current?.contentWindow?.postMessage(
                    { token: bridgeToken, dir: "host", id: req.id, error: msg },
                    "*",
                  );
                }
              }}
              className="rounded bg-[var(--accent-emerald)] px-2 py-0.5 text-[10.5px] font-medium text-white"
            >
              {zh ? "批准调用" : "Approve"}
            </Action>
            <Action
              type="button"
              onClick={() => {
                const req = pendingCall;
                setPendingCall(null);
                iframeRef.current?.contentWindow?.postMessage(
                  { token: bridgeToken, dir: "host", id: req.id, error: "Denied by user" },
                  "*",
                );
              }}
              className="rounded border border-[var(--accent-rose)]/40 px-2 py-0.5 text-[10.5px] text-[var(--accent-rose)]"
            >
              {zh ? "拒绝" : "Deny"}
            </Action>
          </div>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 p-4 text-[11.5px] text-[var(--text-muted)]">
          <Loader2 size={13} className="animate-spin" />
          <span>{zh ? "正在加载沙箱化 MCP App…" : "Loading sandboxed MCP App…"}</span>
        </div>
      ) : error ? (
        <div className="p-3 text-[11.5px] text-[var(--accent-rose)]">{error}</div>
      ) : srcDoc ? (
        <iframe
          ref={iframeRef}
          title={`MCP App ${server}:${tool}`}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          className="h-64 w-full border-0 bg-[#111114]"
        />
      ) : null}
    </div>
  );
}
