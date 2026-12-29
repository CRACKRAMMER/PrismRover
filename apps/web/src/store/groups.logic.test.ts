import {describe,it,expect} from "vitest";
import {memberKey,move,rebase,reconcile,sections,validPending,type Pending,type Origin} from "./groups.logic";

const create=(node:string,group="shared",name="Review"):Origin=>({
 nodeId:node,name:node,online:true,directory:{scopeId:node,groups:[{id:group,name,revision:1}],canEdit:true,revision:1,
    members:[{threadId:"same",groupId:group,revision:1,active:true,project:"app",title:"Title",updatedAt:"2026-01-01"}]},
});
describe("cross-host organization",()=>{
 it("identical titles never join unrelated groups and node-local IDs do not collide",()=>{
   const grouped=sections([create("left"),create("right","shared","Renamed"),create("third","independent")],"right");
   expect(grouped).toHaveLength(2);
   const shared=grouped.find(g=>g.id==="shared")!;
   expect(shared.name).toBe("Renamed");
   expect(new Set(shared.members.map(m=>memberKey(m.nodeId,m.threadId))).size).toBe(2);
   expect(shared.names).toEqual(["Review","Renamed"]);
 });
 it("checks scope and access before interpreting an offline intent",()=>{
   const d=create("left").directory;
   const op:Pending={nodeId:"left",scopeId:d.scopeId,operationId:"op",change:move(d,"same",null)};
   expect(validPending(op)).toBe(true);
   expect(validPending({...op,change:{...op.change,target:undefined}})).toBe(false);
   expect(reconcile(op,d)).toBe("send");
   expect(reconcile(op,{...d,scopeId:"new-db"})).toBe("hostChanged");
   expect(reconcile(op,{...d,canEdit:false})).toBe("revoked");
   expect(reconcile(op,{...d,members:[]})).toBe("done");
   d.members[0].groupId="other";
   d.members[0].revision++;
   expect(reconcile(op,d)).toBe("conflict");
   expect(rebase(op.change,d)).toMatchObject({previousGroupId:"other",expectedRevision:2,target:null});
 });
 it("preserves remote rename while a move is pending; reapply requires fresh revision",()=>{
   const d=create("left").directory;
   const change=move(d,"another",{id:"shared",name:"Review"});
   const op={nodeId:"left",scopeId:d.scopeId,operationId:"op",change};
   d.groups[0]={...d.groups[0],name:"Changed",revision:2};
   expect(reconcile(op,d)).toBe("conflict");
   const updated=rebase(change,d)!;
   expect(updated).toMatchObject({target:{revision:2,name:"Changed"}});
   expect(reconcile({...op,change:updated},d)).toBe("send");
 });
});

