import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft,Check, ChevronRight, FolderPlus, Layers, Minus, Plus } from "lucide-react";
import { Action, Field } from "../ui/Controls";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import { useWorkbenchStore as store } from "@/store/useWorkbenchStore";
import { useGroups,groupId,queueGroupChange } from "@/store/groupDirectory";
import { sections,move,type Section } from "@/store/groups.logic";

export function GroupAction({show}:{show:()=>void}){
 const zh=store(s=>s.locale==="zh");
 const node=store(s=>s.activeNodeId);
 const canGroup=useGroups(s=>s.hosts.some(h=>h.nodeId===node && h.directory.canEdit));
 if(!canGroup)return null;
 return <Action className="model-row" onClick={show}>
   <Layers size={15}/>{zh?"移至分组":"Move to group"}<ChevronRight size={14} className="ml-auto"/>
 </Action>
}

export function GroupChoices({ids,onBack,done}:{ids:string[];onBack:()=>void;done:()=>void}){
 const zh=store(s=>s.locale==="zh");
 const node=store(s=>s.activeNodeId);
 const hosts=useGroups(s=>s.hosts);
 const choices=useMemo(()=>sections(hosts,node),[hosts,node]);
 const host=hosts.find(h=>h.nodeId===node);
 const [name,edit]=useState("");
 const [creating,create]=useState(false);
 const [error,setError]=useState("");
 if(!host || !host.directory.canEdit) return <Action className="model-row" onClick={onBack}><ArrowLeft size={14}/>{zh?"主机暂不可用":"Host unavailable"}</Action>;
 const index=new Map(host.directory.members.map(m=>[m.threadId,m.groupId]));
 const apply=(target:Pick<Section,"id"|"name">|null)=>{
   const changed=ids.filter(id=>(index.get(id)??null)!==(target?.id??null));
   const visible=new Set(store.getState().threads.map(t=>t.id));
   if(store.getState().activeNodeId!==node || !changed.every(id=>visible.has(id))){
     setError(zh?"会话列表已变化，请重新选择":"Session list changed. Select again.");return;
   }
   let skipped=0;
   for(const id of changed)if(!queueGroupChange(host,move(host.directory,id,target)))skipped++;
   if(skipped)store.getState().showToast(zh?skipped+" 项已有待同步变更或队列已满":skipped+" not queued. Check pending changes.","error");
   done();
 };
 return <div className="group-choices">
  <Action className="model-row" onClick={creating?()=>create(false):onBack}><ArrowLeft size={14}/>{creating?(zh?"新建分组":"New group"):(zh?"移至分组":"Move to group")}</Action>
  {creating?
     <form onSubmit={event=>{
      event.preventDefault();
      if(name.trim())apply({id:groupId(),name:name.trim()});
     }}>
      <Field autoFocus maxLength={80} aria-label={zh?"分组名称":"Group name"} placeholder={zh?"例如，版本发布":"e.g. Release"} value={name} onChange={e=>edit(e.target.value)}/>
      <Action type="submit" className="model-row" disabled={!name.trim()}><FolderPlus size={15}/>{zh?"创建并移入":"Create and move"}</Action>
     </form>:
     <>
      <Action className="model-row" onClick={()=>create(true)}><Plus size={15}/>{zh?"新建分组":"New group"}</Action>
      {choices.map(c=>{
        const selected=ids.every(id=>index.get(id)===c.id);
        const local=host.directory.groups.find(g=>g.id===c.id);
        return <Action key={c.id} className="model-row" onClick={()=>apply(c)} aria-pressed={selected}>
         <Layers size={14}/><span className="min-w-0 flex-1 truncate">{local?.name??c.name}</span>
         {selected?<Check size={14}/>:<small className="truncate">{local?c.members.length:c.members[0]?.host}</small>}
        </Action>;
      })}
      {ids.some(id=>index.get(id))&&<Action className="model-row" onClick={()=>apply(null)}><Minus size={14}/>{zh?"移出分组":"Remove from group"}</Action>}
     </>}
  <small>{zh?"只整理会话，不共享聊天内容。":"Groups organize chats. Context stays private."}</small>
  {error&&<small role="alert">{error}</small>}
 </div>
}

export function GroupBatchAction({ids,disabled,done}:{ids:string[];disabled:boolean;done:()=>void}){
 const zh=store(s=>s.locale==="zh");
 const node=store(s=>s.activeNodeId);
 const canGroup=useGroups(s=>s.hosts.some(h=>h.nodeId===node&&h.directory.canEdit));
 const [menu,show]=useState<{anchor:HTMLElement;page:string;ids:string[]}|null>(null);
 const popup=useAnchoredMenu(menu,()=>show(null));
 if(!canGroup)return null;
 return <>
   <Action className="group-batch" disabled={disabled||!ids.length} aria-expanded={!!menu} onClick={e=>show(menu?null:{anchor:e.currentTarget,page:"groups",ids:ids.slice()})}>
    <Layers size={13}/>{zh?"移至分组":"Move to group"}
   </Action>
   {menu && createPortal(<div className="runtime-menu session-menu" ref={popup}>
    <GroupChoices ids={menu.ids} onBack={()=>show(null)} done={()=>{show(null);done()}}/>
   </div>,menu.anchor.closest(".rover-root")??document.body)}
 </>;
}
