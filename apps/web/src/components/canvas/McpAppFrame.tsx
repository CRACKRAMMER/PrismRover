import { useEffect, useRef, useState } from "react";
import { Blocks, Loader2, Paperclip, X } from "lucide-react";
import type { ThreadEventPayloadMap } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { initialTransport, useWorkbenchStore } from "@/store/useWorkbenchStore";
import { buildSandboxedDocument, generateBridgeToken } from "./mcpAppFrame.logic";

type Props = ThreadEventPayloadMap["mcp_app"] & { threadId: string };
type Panel = { token: string; srcDoc: string };
const size = (s: string) => new TextEncoder().encode(s).length;
const MAX_CONTEXT = 16 * 1024;

export function McpAppFrame({threadId, itemId, server, tool, resourceUri}: Props) {
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const transport = useWorkbenchStore(s => s.transport);
  const nodeId = useWorkbenchStore(s => s.activeNodeId);
  const local = useWorkbenchStore(s => s.access === "control" && s.activeThreadId === threadId &&
    (s.activeNodeId === initialTransport.localId ||
      s.nodes.some(n => n.id === s.activeNodeId && (n.linkKind === "local" || n.kind === "local"))));
  const frame = useRef<HTMLIFrameElement>(null);
  const generation = useRef(0);
  const [panel, setPanel] = useState<Panel>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [selection, setSelection] = useState("");
  const active = () => {
    const s = useWorkbenchStore.getState();
    return local && s.activeThreadId === threadId && s.transport === transport &&
      s.activeNodeId === nodeId && s.access === "control";
  };

  function close() {
    generation.current++;
    setPanel(undefined);
    setSelection("");
    setBusy(false);
    setError("");
    setPending(false);
  }

  useEffect(() => {
    close();
    return () => { generation.current++; };
  }, [itemId, threadId, local, transport, nodeId]);

  async function open() {
    if (busy || !active()) return;
    const seq = ++generation.current;
    setBusy(true);
    setError("");
    try {
      const token = generateBridgeToken(itemId);
      const result = await transport.call("mcpApp.readResource", {threadId,itemId,uri:resourceUri});
      if (seq === generation.current && active() && result.uri === resourceUri) {
        setPanel({token,srcDoc:buildSandboxedDocument(result.text,result.csp,token)});
      }
    } catch {
      if (seq === generation.current) setError(zh ? "面板已失效，请重新运行工具。" : "Panel unavailable. Run the tool again.");
    } finally {
      if (seq === generation.current) setBusy(false);
    }
  }

  useEffect(() => {
    if (!panel || !local) return;
    let live = true;
    let lastId = 0;
    let calling = false;
    const handle = async (ev: MessageEvent) => {
      const target = frame.current?.contentWindow;
      const d = ev.data;
      if (!target || ev.source !== target || ev.origin !== "null" || !active() ||
        d?.token !== panel.token || d.dir !== "app" || !Number.isSafeInteger(d.id) || d.id <= lastId) return;
      lastId = d.id;
      const reply = (result?: unknown, error?: string) => {
        if (live && active() && target === frame.current?.contentWindow)
          target.postMessage({token:panel.token,dir:"host",id:d.id,result,error},"*");
      };
      const payload = d.payload;
      if (d.action === "ui/update-model-context") {
        const text = payload?.text;
        if (typeof text !== "string" || size(text) > MAX_CONTEXT) return reply(undefined,"Invalid selection");
        // Merely proposing a selection never changes a draft or any future prompt.
        setSelection(text);
        return reply({proposed:true});
      }
      if (calling) return reply(undefined,"Another request is pending");
      calling = true;
      try {
        if (d.action === "tools/call") {
          const name = payload?.name;
          const args = payload?.arguments;
          if (typeof name !== "string" || !args || Array.isArray(args) || typeof args !== "object" ||
              size(JSON.stringify(args)) > 64 * 1024) return reply(undefined,"Invalid tool request");
          setPending(true);
          const res = await transport.call("mcpApp.callTool", {threadId,itemId,name,arguments:args}, {timeoutMs:340000});
          reply(res.result);
        } else if (d.action === "resources/read" && payload?.uri === resourceUri) {
          reply(await transport.call("mcpApp.readResource",{threadId,itemId,uri:resourceUri}));
        } else {
          reply(undefined,"Unsupported panel request");
        }
      } catch {
        reply(undefined,"Request declined or expired");
      } finally {
        calling = false;
        if (live) setPending(false);
      }
    };
    window.addEventListener("message",handle);
    return () => { live=false; window.removeEventListener("message",handle); };
  }, [panel,local,nodeId,transport,threadId,itemId,resourceUri]);

  async function attach() {
    if (!active() || !selection.trim() || busy) return;
    const seq = generation.current;
    setBusy(true);
    setError("");
    try {
      await transport.call("mcpApp.updateModelContext", {threadId,itemId,server,tool,text:selection});
      if (!active() || generation.current !== seq) return;
      const evt = new CustomEvent("rover-compose", {cancelable:true,detail:{
        threadId, attachment:{type:"mcp",sourceId:itemId,label:server+" · "+tool,snippet:selection},
      }});
      if (window.dispatchEvent(evt)) throw new Error();
      setSelection(current => current === selection ? "" : current);
    } catch {
      if (seq === generation.current) setError(zh ? "无法附加，请确认会话和服务仍可用。" : "Could not attach. Check the session and server.");
    } finally {
      if (seq === generation.current) setBusy(false);
    }
  }

  return <section className="my-1 min-w-0 overflow-hidden rounded-xl border border-[var(--border-subtle)] text-[13px]">
    <div className="flex items-center gap-2 px-3 py-2 text-[var(--text-secondary)]">
      <Blocks className="h-4 w-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={server+" · "+tool}>{server} · {tool}</span>
      {!local ? <span>{zh ? "在主机打开" : "Open on host"}</span> : panel ?
        <Action variant="text" size="small" onClick={close} aria-label={zh ? "关闭面板" : "Close MCP panel"}><X size={14}/></Action> :
        <Action variant="text" size="small" onClick={open} disabled={busy}>{busy && <Loader2 className="animate-spin" size={14}/>}{zh ? "打开 MCP 面板" : "Open MCP panel"}</Action>}
    </div>
    {panel && local && <iframe ref={frame} title={"MCP App · "+server+" · "+tool}
      className="block h-60 w-full border-0 border-t border-[var(--border-subtle)]"
      sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={panel.srcDoc}/>}
    {pending && <p role="status" className="px-3 py-2">{zh ? "等待一次性审批…" : "Waiting for one-time approval…"}</p>}
    {error && <p role="alert" className="px-3 py-2">{error}</p>}
    {selection.trim() && local && <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-2">
      <pre dir="auto" className="max-h-32 min-w-32 flex-1 overflow-auto text-xs break-all whitespace-pre-wrap">{selection}</pre>
      <Action size="small" variant="text" disabled={busy} onClick={attach}>
        <Paperclip size={14}/>{zh ? "附加所选内容" : "Attach selection"}
      </Action>
      <Action size="small" variant="text" disabled={busy} aria-label={zh?"忽略":"Dismiss selection"} onClick={()=>setSelection("")}><X size={14}/></Action>
    </div>}
  </section>;
}
