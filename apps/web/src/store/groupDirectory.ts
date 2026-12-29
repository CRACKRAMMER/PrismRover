import type { GroupChange, GroupDirectory } from "@prism-rover/protocol";
import { create } from "zustand";
import type { RoverTransport, TargetNode } from "@/transport/types";
import {reconcile,rebase,sameSubject,validPending,type Origin,type Pending} from "./groups.logic";

// Only unsent organization commands are persisted. No cache of the other
// machines' chat titles, paths or messages survives sign out or a restart.
const prefix="prismrover.groups.op.v1.";
function readPending():Pending[]{
 const ops:Pending[]=[];
 try{
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if (!key?.startsWith(prefix))continue;
    try{
      const op=JSON.parse(localStorage.getItem(key)??"null");
      if(validPending(op) && key===prefix+op.operationId) ops.push(op);
    }catch{/* Ignore corrupt local records, never submit them. */}
  }
 }catch{/* Storage is optional. */}
 return ops;
}
export const groupId=()=>crypto.randomUUID?.()??Array.from(crypto.getRandomValues(new Uint8Array(16)),x=>x.toString(16).padStart(2,"0")).join("");
type State={
 hosts:Origin[];
 pending:Pending[];
 volatile:boolean;
 sending:string[];
};
export const useGroups=create<State>(()=>({hosts:[],pending:readPending(),volatile:false,sending:[]}));
const current=useGroups.getState;
function write(op:Pending,drop=false){
 try {
  if (drop)localStorage.removeItem(prefix+op.operationId);
  else localStorage.setItem(prefix+op.operationId,JSON.stringify(op));
 } catch { useGroups.setState({volatile:true}); }
}
function remove(op:Pending){
 write(op,true);
 useGroups.setState(s=>({pending:s.pending.filter(item=>item.operationId!==op.operationId)}));
}
function block(op:Pending,reason:Pending["reason"]) {
 if(!current().pending.includes(op))return;
 const item={...op,reason};
 write(item);
 useGroups.setState(s=>({pending:s.pending.map(p=>p===op?item:p)}));
}
let trigger:((node:string)=>void)|undefined;
export function cancelChange(op:Pending){
 if(!current().sending.includes(op.operationId))remove(op);
}
export function queueGroupChange(host:Origin,change:GroupChange["change"]){
 if(!host.directory.canEdit)return false;
 const {pending,hosts}=current();
 const fresh=hosts.find(h=>h.nodeId===host.nodeId);
 if(!fresh?.directory.canEdit||fresh.directory.scopeId!==host.directory.scopeId||pending.length>=256
    ||pending.some(op=>op.nodeId===host.nodeId && sameSubject(op.change,change)))return false;
 const item:Pending={nodeId:host.nodeId,operationId:groupId(),scopeId:host.directory.scopeId,change};
 write(item);
 useGroups.setState({pending:[...pending,item]});
 trigger?.(item.nodeId);
 return true;
}
export function retryChange(op:Pending){
 const host=current().hosts.find(h=>h.nodeId===op.nodeId);
 if(!host?.online || host.directory.scopeId!==op.scopeId || !host.directory.canEdit ||
   !current().pending.includes(op) || current().sending.includes(op.operationId))return false;
 // Only an explicit conflict resolution changes the original preconditions.
 const rebased=op.reason==="conflict"?rebase(op.change,host.directory):op.change;
 if(!rebased)return false;
 const item={...op,change:rebased,operationId:rebased===op.change?op.operationId:groupId(),reason:undefined};
 write(item);
 if(item.operationId!==op.operationId)write(op,true);
 useGroups.setState(s=>({pending:s.pending.map(p=>p===op?item:p)}));
 trigger?.(item.nodeId);
 return true;
}

// A node has one refresh / flush lane. A push during a read marks it dirty
// instead of letting an old reply overwrite a fresh result.
export function listenForGroups(pool:RoverTransport) {
 const versions=new Map<string,number>();
 const running=new Set<string>(),dirty=new Set<string>();
 let stopped=false;
 let nodes=new Map<string,TargetNode>();
 const update=(node:string,host?:Origin)=>{
  useGroups.setState(s=>({hosts:[...s.hosts.filter(h=>h.nodeId!==node),...(host?[host]:[])].sort((a,b)=>a.nodeId.localeCompare(b.nodeId))}));
 };
 const run=async(node:string)=>{
  if(stopped || nodes.get(node)?.status!=="online")return;
  if(running.has(node)){dirty.add(node);return;}
  running.add(node);
  const epoch=versions.get(node);
  const live=()=>!stopped&&nodes.get(node)?.status==="online"&&versions.get(node)===epoch;
  try{
    const directory=await pool.call("group.list",undefined,{nodeId:node,timeoutMs:8000});
    if(!live())return;
    if(!validDirectory(directory)){update(node);return;}
    const old=current().hosts.find(h=>h.nodeId===node);
    if(old?.directory.scopeId===directory.scopeId && directory.revision<old.directory.revision)return;
    update(node,{nodeId:node,name:nodes.get(node)!.name,online:true,directory});
    for (const op of current().pending.filter(p=>p.nodeId===node)) {
       if(!live()||!current().pending.includes(op))continue;
       const state=reconcile(op,directory);
       if(state==="done"){remove(op);continue;}
       if(state!=="send"){if(op.reason!==state)block(op,state);continue;}
       if(op.reason)continue;
       const {scopeId,operationId,change}=op;
       useGroups.setState(s=>({sending:[...s.sending,operationId]}));
       try{
         const receipt=await pool.call("group.change",{scopeId,operationId,change},{nodeId:node,timeoutMs:10000});
         if(!live())return;
         if(receipt.status==="applied"||receipt.status==="alreadyApplied")remove(op);
         else block(op,receipt.status||"failed");
         dirty.add(node);
       } catch {
         // On a lost connection, compare the precondition at reconnect.
         if(live())block(op,"failed");
       } finally{
         useGroups.setState(s=>({sending:s.sending.filter(id=>id!==operationId)}));
       }
    }
  } catch{
    if(live()){
      update(node);
      for(const op of current().pending)if(op.nodeId===node&&!op.reason)block(op,"failed");
    }
  } finally{
    running.delete(node);
    if(dirty.delete(node))void run(node);
  }
 };
 const listen=(targets:TargetNode[])=>{
   const next=new Map(targets.filter(t=>t.kind!=="ssh").map(t=>[t.id,t]));
   const previous=nodes;
   nodes=next;
   for(const id of new Set([...previous.keys(),...next.keys()])){
     const before=previous.get(id),after=nodes.get(id);
     if(before?.status===after?.status && before?.name===after?.name)continue;
     versions.set(id,(versions.get(id)??0)+1);
     if(after?.status==="online")void run(id);
     else {
       const last=current().hosts.find(h=>h.nodeId===id);
       if(last)update(id,!after||after.status==="error"?undefined:{...last,online:false});
     }
   }
 };
 const kick=(node:string)=>{void run(node);};
 trigger=kick;
 const off=[
    pool.onNodes(listen),
    pool.on("group.changed",(_,m)=>kick(m.nodeId)),
    pool.on("desk.changed",(_,m)=>{if(current().hosts.some(h=>h.nodeId===m.nodeId&&h.directory.members.length))kick(m.nodeId);}),
    pool.on("device.accessChanged",(_,m)=>{
      versions.set(m.nodeId,(versions.get(m.nodeId)??0)+1);
      update(m.nodeId);
      kick(m.nodeId);
    }),
 ];
 listen(pool.listNodes());
 return ()=>{
   stopped=true;
   off.forEach(stop=>stop());
   if(trigger===kick) {
     trigger=undefined;
     useGroups.setState({hosts:[],sending:[]});
   }
 };
}
function validDirectory(d:GroupDirectory){
 return d&&typeof d.scopeId==="string"&&Number.isSafeInteger(d.revision)&&typeof d.canEdit==="boolean"&&
    Array.isArray(d.members)&&d.members.every(m=>typeof m?.threadId==="string"&&typeof m.title==="string"&&typeof m.project==="string"&&typeof m.updatedAt==="string"&&Number.isSafeInteger(m.revision))
    &&Array.isArray(d.groups)&&d.groups.every(g=>typeof g?.name==="string"&&typeof g.id==="string"&&Number.isSafeInteger(g.revision));
}

