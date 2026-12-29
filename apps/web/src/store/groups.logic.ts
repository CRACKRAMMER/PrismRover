import type { GroupChange,GroupDirectory,GroupMember,ThreadGroup } from "@prism-rover/protocol";

export type Origin = {nodeId:string; name:string; online:boolean; directory:GroupDirectory};
export type Member = GroupMember & {nodeId:string;host:string;online:boolean};
export type Section = {id:string;name:string;names:string[];members:Member[]};
export type Pending = GroupChange & {nodeId:string; reason?:"conflict"|"unavailable"|"failed"|"hostChanged"|"revoked"};

// The unique key for a row includes the concrete host. Never use the title
// (or a worktree path) as identity, even for directories on the same machine.
export const memberKey=(node:string,thread:string)=>JSON.stringify([node,thread]);
export function distinctHost(id:string, hosts:readonly {nodeId:string; name:string}[]){
 const chosen=hosts.find(h=>h.nodeId===id);
 if(!chosen)return "";
 const same=hosts.filter(h=>h.name===chosen.name);
 if(same.length<2)return chosen.name;
 let length=5;
 while(length<id.length&&same.some(h=>h.nodeId!==id&&h.nodeId.slice(-length)===id.slice(-length)))length++;
 return chosen.name+" · "+id.slice(-length);
}
export function sections(hosts:readonly Origin[],active:string|null):Section[] {
 const groups=new Map<string,Section>();
 for(const {nodeId,online,directory:d} of hosts){
    const name=distinctHost(nodeId,hosts);
    const names=new Map(d.groups.map(g=>[g.id,g.name]));
    for(const m of d.members){
        if(!m.active || !m.groupId)continue;
        const label=names.get(m.groupId);
        if(!label)continue;
        const section=groups.get(m.groupId)??{id:m.groupId,name:label,names:[],members:[]};
        if(!section.names.includes(label))section.names.push(label);
        if(nodeId===active)section.name=label;
        section.members.push({...m,nodeId,host:name,online});
        groups.set(m.groupId,section);
    }
 }
 const result=Array.from(groups.values());
 for (const group of result)
    group.members.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt) || memberKey(a.nodeId,a.threadId).localeCompare(memberKey(b.nodeId,b.threadId)));
 return result.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
}
export function move(d:GroupDirectory,threadId:string,target:Pick<ThreadGroup,"id"|"name">|null):GroupChange["change"] {
 const m=d.members.find(x=>x.threadId===threadId);
 return {kind:"move",threadId,previousGroupId:m?.groupId??null,expectedRevision:m?.revision??0,
    target:target ? d.groups.find(g=>g.id===target.id)??{id:target.id,name:target.name,revision:0} : null};
}
export function rebase(change:GroupChange["change"],d:GroupDirectory):GroupChange["change"]|undefined{
 if(change.kind==="move")return move(d,change.threadId,change.target);
 const current=d.groups.find(g=>g.id===change.groupId);
 if(current)return {...change,expectedRevision:current.revision};
}
export function sameSubject(a:GroupChange["change"],b:GroupChange["change"]){
 return a.kind==="rename" ? b.kind==="rename"&&a.groupId===b.groupId : b.kind==="move"&&a.threadId===b.threadId;
}
export function reconcile(op:Pending,d:GroupDirectory) {
 if(op.scopeId!==d.scopeId)return "hostChanged";
 if(!d.canEdit)return "revoked";
 const c=op.change;
 if(c.kind==="rename"){
   const group=d.groups.find(g=>g.id===c.groupId);
   if(!group)return "unavailable";
   if(group.name===c.name)return "done";
   return group.revision===c.expectedRevision?"send":"conflict";
 }
 const member=d.members.find(m=>m.threadId===c.threadId);
 const from=member?.groupId??null;
 if((c.target?.id??null)===from)return "done";
 if(from!==c.previousGroupId || (member?.revision??0)!==c.expectedRevision)return "conflict";
 if(c.target){
    const group=d.groups.find(g=>g.id===c.target?.id);
    if(c.target.revision && group?.revision!==c.target.revision)return "conflict";
    if(group && group.name!==c.target.name)return "conflict";
 }
 return "send";
}
export function validPending(op:unknown):op is Pending {
 const p=op as Pending | undefined;
 if(!p || typeof p.nodeId!=="string" || typeof p.scopeId!=="string" ||
    typeof p.operationId!=="string" || !/^[\w.-]{1,128}$/.test(p.operationId) ||
    !p.change || !Number.isSafeInteger(p.change.expectedRevision)) return false;
 const c=p.change;
 return c.kind==="rename" ? typeof c.name==="string" && typeof c.groupId==="string" :
    c.kind==="move" && typeof c.threadId==="string" && (typeof c.previousGroupId==="string"||c.previousGroupId===null)
     && (c.target===null || !!c.target && typeof c.target.id==="string" && typeof c.target.name==="string" && Number.isSafeInteger(c.target.revision));
}

