import {vi,describe,it,afterEach,expect} from "vitest";
import type {GroupDirectory,GroupChange} from "@prism-rover/protocol";
import type {RoverTransport,TargetNode} from "@/transport/types";
import {move} from "./groups.logic";
import {useGroups,listenForGroups,queueGroupChange,retryChange} from "./groupDirectory";

let detach:undefined|(()=>void);
afterEach(()=>{
 detach?.();
 vi.unstubAllGlobals();
 useGroups.setState({pending:[],sending:[],hosts:[],volatile:false});
});
const settle=()=>new Promise(r=>setTimeout(r,0));
async function setup(){
 const storage=new Map();
 vi.stubGlobal("localStorage",{setItem:(k:string,v:string)=>storage.set(k,v),removeItem:(k:string)=>storage.delete(k)});
 const events=new Map<string,(d:unknown,m:{nodeId:string})=>void>();
 let listener:(n:TargetNode[])=>void=()=>{};
 const sent:{node:string;command:GroupChange}[]=[];
 const node={id:"active",name:"Same",status:"online",kind:"local"} as TargetNode;
 const other={...node,id:"remote"};
 const data:GroupDirectory={scopeId:"db-b",revision:1,canEdit:true,
    groups:[{id:"g",name:"Title",revision:1}],
    members:[{threadId:"chat",groupId:"g",active:true,revision:1,title:"Secret",project:"Private",updatedAt:"2026-02-21"}]};
 const pool={
    listNodes:()=>[node,other],
    onNodes(fn:typeof listener){listener=fn;return ()=>{};},
    on(event:string,fn:(d:unknown,m:{nodeId:string})=>void){events.set(event,fn);return ()=>{};},
    async call(method:string,p:GroupChange,options:{nodeId:string}){
      if(method==="group.list")return options.nodeId==="remote"?structuredClone(data):{...data,scopeId:"db-a",members:[],groups:[]};
      sent.push({node:options.nodeId,command:p});
      return {status:"applied",revision:4};
    },
 } as unknown as RoverTransport;
 detach=listenForGroups(pool);
 await settle();
 function status(s:TargetNode["status"]){listener([node,{...other,status:s}]);}
 status("offline");
 const host=useGroups.getState().hosts.find(h=>h.nodeId==="remote")!;
 expect(host.online).toBe(false);
 expect(queueGroupChange(host,move(host.directory,"chat",null))).toBe(true);
 expect([...storage.values()].join(" ")).not.toMatch(/Secret|Private/);
 return {data,status,storage,events,sent};
}

describe("group changes wait for the intended host and access",()=>{
 it("retains a conflict until confirmed and rebases to that machine only",async()=>{
   const {data,status,storage,sent}=await setup();
   data.members[0].revision=3;
   data.members[0].groupId="other";
   data.revision=3;
   status("online");
   await settle();
   expect(sent).toHaveLength(0);
   const op=useGroups.getState().pending[0];
   expect(op.reason).toBe("conflict");
   expect(retryChange(op)).toBe(true);
   await settle();
   expect(sent).toHaveLength(1);
   expect(sent[0]).toMatchObject({node:"remote",command:{scopeId:"db-b",change:{threadId:"chat",previousGroupId:"other",expectedRevision:3}}});
   expect(storage.size).toBe(0);
   expect(useGroups.getState().pending).toHaveLength(0);
 });
 it("does not apply local intents across a database replacement or role downgrade",async()=>{
   const {data,status,sent,events}=await setup();
   data.scopeId="replaced";
   status("online");await settle();
   expect(useGroups.getState().pending[0].reason).toBe("hostChanged");
   expect(retryChange(useGroups.getState().pending[0])).toBe(false);
   data.scopeId="db-b";data.canEdit=false;
   events.get("device.accessChanged")!({access:"view"},{nodeId:"remote"});
   await settle();
   expect(useGroups.getState().pending[0].reason).toBe("revoked");
   expect(sent).toHaveLength(0);
   status("error");
   expect(useGroups.getState().hosts.map(h=>h.nodeId)).toEqual(["active"]);
 });
});

