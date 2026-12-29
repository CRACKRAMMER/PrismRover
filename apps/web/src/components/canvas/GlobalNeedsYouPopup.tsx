import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, ChevronRight, CornerUpLeft, HelpCircle, ShieldCheck, TriangleAlert } from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { useAnchoredMenu } from "@/components/ui/useAnchoredMenu";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { distinctHost } from "@/store/groups.logic";
import { useAttention } from "@/store/attention";
import { navigateTarget,openLocal,returnFromDecision } from "./decisionNavigation";
import { useDecisionState, useNeedsYou } from "./useNeedsYou";

// The app-level observer never changes focus or covers a draft. Only a user
// action can open a menu or move to the conversation that owns a request.
export function GlobalNeedsYouPopup({ isMobile }: { isMobile: boolean }) {
  const entries = useNeedsYou();
  const previous = useRef(new Map<string,string[]>());
  const node=useWorkbenchStore(s=>s.activeNodeId);
  const active = useWorkbenchStore(s => s.activeThreadId);
  const ready = useWorkbenchStore(s=>s.threads.length>0);
  const view = useWorkbenchStore(s => s.workspaceView);
  useEffect(() => {
    if(!node||!ready)return;
    const live = new Set(entries.map(i => i.key));
    const gone = (previous.current.get(node)??[]).filter(key => !live.has(key));
    if (gone.length) useDecisionState.getState().forget(gone);
    previous.current.set(node,[...live]);
  }, [entries,node,ready]);
  if (isMobile || (active && view === "chat")) return null;
  return <div className="decision-fallback"><NeedsYouIndicator /></div>;
}

export function NeedsYouIndicator({ threadId }: { threadId?: string }) {
  const entries = useNeedsYou();
  const threads = useWorkbenchStore(s => s.threads);
  const host = useWorkbenchStore(s => s.activeNodeId);
  const zh = useWorkbenchStore(s => s.locale === "zh");
  const remote=useAttention(s=>s.items).filter(e=>e.nodeId!==host);
  const nodes=useWorkbenchStore(s=>s.nodes);
  const names=nodes.map(n=>({nodeId:n.id,name:n.name}));
  const back = useDecisionState(s => s.back);
  const [menu, setMenu] = useState<{anchor: HTMLElement; page: string} | null>(null);
  const ref = useAnchoredMenu(menu, () => setMenu(null));
  const other = entries.filter(e => e.owner !== threadId);
  const previous=back&&host===back.host&&threadId===back.to?back:undefined;
  const from=previous?.fromHost===host ? threads.find(t=>t.id===previous.from)?.title : undefined;
  const count=other.length+remote.length;
  useEffect(() => { setMenu(null); }, [host, threadId]);
  const label = zh ? "其他会话待处理" : "Other conversations need you";

  return <>
    {previous && <Action className="decision-return" title={zh?"返回"+(from||"之前的位置"):"Return to "+(from||"previous conversation")}
      onClick={()=>void returnFromDecision()}>
      <CornerUpLeft size={14}/><span>{zh ? "返回" : "Return"}</span>
    </Action>}
    {count > 0 && <>
      <Action aria-label={label + " · " + count} title={label} aria-expanded={!!menu}
        aria-haspopup="dialog" className="decision-notice"
        onClick={e => setMenu(menu ? null : {anchor: e.currentTarget, page: "requests"})}>
        <Bell size={14} />{count}
      </Action>
      {menu && createPortal(
        <div className="decision-menu" role="dialog" aria-label={label} ref={ref}>
          <h3>{zh ? "待处理" : "Needs you"}</h3>
          {other.map(({item, owner, key}) => {
            const origin = threads.find(t => t.id === item.threadId);
            const ReceiverIcon = item.kind === "permission" ? ShieldCheck : item.kind === "question" ? HelpCircle : TriangleAlert;
            const canOpen = threads.some(t => t.id === owner);
            return <Action type="button" key={key} disabled={!canOpen}
              onClick={() => {
                setMenu(null);
                void openLocal(owner,key);
              }}>
              <ReceiverIcon size={16}/>
              <span><strong>{origin?.title || (zh ? "等待会话同步" : "Waiting for session")}</strong>
                <small>{item.kind === "question" ? item.detail : item.title}</small></span>
              <ChevronRight size={14}/>
            </Action>;
          })}
          {remote.map(item=><Action key={item.key} type="button" onClick={()=>{
            setMenu(null);void navigateTarget(item);
          }}>
            {item.kind==="alert"?<TriangleAlert size={16}/>:item.kind==="question"?<HelpCircle size={16}/>:<ShieldCheck size={16}/>}
            <span><strong>{distinctHost(item.nodeId,names) || (zh?"其他主机":"Other host")}</strong>
             <small>{item.kind==="alert"?(zh?"待核对提醒":"Review alert"):item.kind==="question"?(zh?"等待回答":"Question pending"):(zh?"等待审批":"Approval pending")}</small></span>
            <ChevronRight size={14}/>
          </Action>)}
        </div>, document.body)}
    </>}
  </>;
}
