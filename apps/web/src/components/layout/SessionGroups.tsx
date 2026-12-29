import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, CloudOff, Ellipsis, Layers, Pencil, Ungroup } from "lucide-react";
import { Action, Field } from "../ui/Controls";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { SessionRow } from "../modals/SessionSettings";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useGroups,queueGroupChange,cancelChange,retryChange } from "@/store/groupDirectory";
import { distinctHost,sections,move,memberKey,type Origin,type Section,type Member } from "@/store/groups.logic";
import { ThreadStatusDot } from "../ui/Badges";
import "./groups.css";

type Props={query:string;showAll:boolean;toggle:()=>void;onNavigate?:()=>void;batch:boolean;selected:ReadonlySet<string>;choose:(id:string,current:boolean,multi:boolean)=>void};

function SectionActions({group,hosts}:{group:Section;hosts:Origin[]}){
 const zh=store(s=>s.locale==="zh");
 const [menu,show]=useState<{anchor:HTMLElement;page:string;targets:Origin[];ids:Member[]}|null>(null);
 const [name,edit]=useState("");
 const popup=useAnchoredMenu(menu,()=>show(null));
 const locations=hosts.filter(h=>h.directory.groups.some(g=>g.id===group.id));
 const editable=locations.filter(h=>h.directory.canEdit);
 if(!editable.length)return null;

 function apply(){
  if(!menu || (menu.page==="rename"&&!name.trim()))return;
  let skipped=0;
  for(const h of menu.targets){
    const meta=h.directory.groups.find(g=>g.id===group.id);
    if(!meta)continue;
    if(menu.page==="rename"){
      if(meta.name!==name.trim()&&!queueGroupChange(h,{kind:"rename",expectedRevision:meta.revision,groupId:meta.id,name:name.trim()}))skipped++;
    }else{
      for(const m of menu.ids)if(m.nodeId===h.nodeId&&!queueGroupChange(h,move(h.directory,m.threadId,null)))skipped++;
    }
  }
  if(skipped)store.getState().showToast(zh?skipped+" 项暂未同步，检查分组后重试":skipped+" changes could not be queued.","error");
  show(null);
 }
 const rename=zh?"重命名分组":"Rename group";
 const clear=zh?"移出所有会话":"Ungroup sessions";
 return <>
   <button type="button" aria-label={(zh?"分组操作":"Group actions")+" · "+group.name} aria-expanded={!!menu}
     onClick={e=>{edit(group.name);show(menu?null:{anchor:e.currentTarget,page:"menu",targets:editable,ids:group.members});}}><Ellipsis size={14}/></button>
   {menu && createPortal(
     <div ref={popup} className="runtime-menu session-menu group-choices">
       {menu.page==="menu"?<>
         <Action className="model-row" onClick={()=>show({...menu,page:"rename"})}><Pencil size={14}/>{rename}</Action>
         <Action className="model-row" onClick={()=>show({...menu,page:"ungroup"})}><Ungroup size={14}/>{clear}</Action>
       </>:<form onSubmit={e=>{e.preventDefault();apply()}}>
        {menu.page==="rename"?<Field autoFocus aria-label={rename} maxLength={80} value={name} onChange={e=>edit(e.target.value)}/>:
          <small>{zh?"仅移出可管理的活动会话，聊天和文件都保留。":"Chats and files are kept. Only editable, active sessions will move out."}</small>}
        <small>{menu.targets.map(h=>distinctHost(h.nodeId,hosts)+(h.online?"":zh?"（离线）":" (offline)")).join(" · ")}</small>
        <Action type="submit" className="model-row" disabled={menu.page==="rename"&&!name.trim()}><Check size={14}/>{zh?"确认":"Confirm"}</Action>
       </form>}
     </div>,menu.anchor.closest(".rover-root")??document.body)}
 </>;
}

function PendingGroups(){
 const {pending,sending,volatile,hosts}=useGroups();
 const zh=store(s=>s.locale==="zh");
 if(!pending.length)return null;
 return <div className="pending-groups" role="status">
  {volatile&&<p>{zh?"本机无法持久保存，请保持窗口打开。":"Keep this window open. Storage unavailable."}</p>}
  {pending.map(p=>{
    const h=hosts.find(item=>item.nodeId===p.nodeId);
    const c=p.change;
    const member=c.kind==="move"&&h?.directory.members.find(m=>m.threadId===c.threadId);
    const busy=sending.includes(p.operationId);
    const conflict=p.reason==="conflict";
    const current=c.kind==="rename"?c.groupId:member&&member.groupId;
    const label=h?.directory.groups.find(g=>g.id===current)?.name;
    const goal=c.kind==="rename"?c.name:c.target?.name;
    return <div key={p.operationId}>
      <strong>{h?distinctHost(h.nodeId,hosts):(zh?"未连接主机":"Disconnected host")} · {busy?(zh?"同步中":"Syncing"):conflict?(zh?"另一设备已更改分组":"Changed elsewhere"):p.reason?(zh?"未能同步":"Sync failed"):(zh?"待同步":"Pending")}</strong>
      {h?.directory.scopeId===p.scopeId && <div>{member&&member.title} {label??(zh?"未分组":"No group")} → {goal??(zh?"未分组":"No group")}</div>}
      {!busy&&<>
        {h?.online&&h.directory.canEdit&&p.scopeId===h.directory.scopeId&&p.reason&&<button type="button" onClick={()=>retryChange(p)}>{conflict?(zh?"按新版重试":"Reapply"):(zh?"重试":"Retry")}</button>}
        <button type="button" onClick={()=>cancelChange(p)}>{conflict?(zh?"保持当前":"Keep current"):(zh?"取消":"Cancel")}</button>
      </>}
    </div>;
  })}
 </div>
}

export function SessionGroups({query,toggle,showAll,onNavigate,batch,choose,selected}:Props){
 const hosts=useGroups(s=>s.hosts);
 const pending=useGroups(s=>s.pending.length);
 const node=store(s=>s.activeNodeId);
 const threads=store(s=>s.threads);
 const active=store(s=>s.activeThreadId);
 const zh=store(s=>s.locale==="zh");
 const groups=useMemo(()=>sections(hosts,node),[hosts,node]);
 const [folded,fold]=useState<Set<string>>(()=>new Set());
 const byId=useMemo(()=>new Map(threads.map(t=>[t.id,t])),[threads]);
 if(!pending&&!groups.length)return null;
 const open=async(m:Member)=>{
   if(m.nodeId===node && byId.has(m.threadId)){
     choose(m.threadId,m.threadId===active,false);return;
   }
   if(batch)return;
   const host=hosts.find(h=>h.nodeId===m.nodeId);
   const captured=store.getState();
   if(!host?.online||!captured.nodes.some(n=>n.id===host.nodeId&&n.status==="online"))return;
   const switched=captured.selectNode(m.nodeId);
   const route=store.getState().transport;
   await switched;
   const now=store.getState();
   if(route!==now.transport||now.activeNodeId!==m.nodeId)return;
   if(!now.threads.some(t=>t.id===m.threadId)||!useGroups.getState().hosts.some(h=>h.nodeId===m.nodeId&&h.directory.scopeId===host.directory.scopeId)){
     now.showToast(zh?"会话不可用，请检查归档或主机状态":"Session unavailable. Check archive or host status.","error");return;
   }
   await now.selectThread(m.threadId);
   if(store.getState().transport===route)onNavigate?.();
 };
 const tokens=query.trim().toLowerCase().split(/\s+/);
 return <div className="session-groups" data-testid="session-groups">
   <div className="group-caption"><span>{zh?"分组":"Groups"}</span>
     <button type="button" aria-pressed={showAll} onClick={toggle}>
       {showAll?(zh?"项目仅显示未分组":"Only ungrouped in projects"):(zh?"项目显示全部":"Show all in projects")}
     </button>
   </div>
   <PendingGroups/>
   {groups.map(group=>{
     const expanded=!folded.has(group.id)||!!query;
     const list=group.members.filter(m=>{
       if(node===m.nodeId&&!byId.has(m.threadId))return false;
       const title=node===m.nodeId?byId.get(m.threadId)?.title:m.title;
       const haystack=[title,group.name,m.host,m.project].join(" ").toLowerCase();
       return tokens.every(token=>haystack.includes(token));
     });
     if(!list.length)return null;
     return <section key={group.id}>
       <div className="group-heading">
        <button className="group-details" type="button" aria-expanded={expanded} onClick={()=>{
          const next=new Set(folded);
          if(!next.delete(group.id))next.add(group.id);
          fold(next);
        }}><Layers size={14}/><span title={group.name}>{group.name}</span><small>{list.length}</small>{expanded?<ChevronDown size={12}/>:<ChevronRight size={12}/>}</button>
        <SectionActions group={group} hosts={hosts}/>
       </div>
       {group.names.length>1&&<small>{zh?"各主机名称不同，可重命名统一":"Names differ across hosts. Rename to align."}</small>}
       {expanded&&list.map(m=>{
         const t=node===m.nodeId?byId.get(m.threadId):undefined;
         const key=memberKey(m.nodeId,m.threadId);
         const row=<button key={key} className="group-entry" data-member={m.threadId} data-node={m.nodeId}
            type="button" aria-current={!!t&&active===t.id} disabled={!m.online||(!t&&batch)}
            onClick={()=>void open(m)}>
            {!m.online?<CloudOff size={14}/>:t&&batch?(selected.has(t.id)?<Check size={14}/>:<span className="group-check"/>):t?<ThreadStatusDot status={t.status} size="xs"/>:<span className="group-pin"/>}
            <span><strong>{t?.title??m.title}</strong><small title={m.project+" · "+m.host}>{m.host} · {m.project}</small></span>
          </button>;
         return t?<SessionRow key={key} thread={t}>{row}</SessionRow>:row;
       })}
     </section>
   })}
 </div>
}

