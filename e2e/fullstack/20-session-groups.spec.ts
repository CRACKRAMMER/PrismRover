import { expect,test } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd } from "../fixtures/proverd";
import type { GroupDirectory,GroupChange,GroupReceipt } from "../../packages/protocol/schema";

type Host=Awaited<ReturnType<typeof startIsolatedProverd>>;
const list=(host:Host)=>host.rpcCall<GroupDirectory>("group.list");
const change=(host:Host,op:GroupChange)=>host.rpcCall<GroupReceipt>("group.change",op);
test("20 · group actions, rename, hidden membership, move out and restore after reload",async({page})=>{
 await withChat(page,async({host,threadId,api})=>{
   const row=page.locator(".session-row").filter({hasText:"Interaction tests"}).first();
   const button=(name:string)=>page.getByRole("button",{name,exact:true}).click();
   await row.click({button:"right"});
   await button("Move to group");
   await button("New group");
   await page.getByLabel("Group name",{exact:true}).fill("Prepare release");
   await button("Create and move");
   const shelf=page.getByTestId("session-groups");
   await expect(shelf.locator(".group-entry")).toHaveCount(1);
   await expect(page.locator(".side-thread-dnd")).toHaveCount(0);
   const state=await list(host);
   expect(state.members[0].threadId).toBe(threadId);
   await button("Show all in projects");
   await expect(page.locator(".side-thread-dnd")).toHaveCount(1);
   await button("Only ungrouped in projects");
   await button("Group actions · Prepare release");
   await button("Rename group");
   await page.getByLabel("Rename group",{exact:true}).fill("Review");
   await button("Confirm");
   await expect(shelf).toContainText("Review");
   await page.reload();
   await expect(shelf.locator(".group-entry")).toContainText("Interaction tests");
   if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"groups.png")});
   await shelf.locator(".group-entry").click({button:"right"});
   await button("Move to group");
   await button("Remove from group");
   await expect(page.locator(".side-thread-dnd")).toHaveCount(1);
   await expect(shelf).toHaveCount(0);
   expect((await list(host)).members[0].groupId).toBeNull();
   expect(api.requests).toHaveLength(0);
 });
});

test("20 · two live hosts keep membership, context, CAS and navigation independent",async({page})=>{
 await withChat(page,async({host,threadId,api})=>{
   const remote=await startIsolatedProverd();
   try{
     const repo=await createTempGitRepo(remote.home,"remote-project");
     await remote.rpcCall("repo.add",{path:repo.path});
     const {worktrees:[wt]}=await remote.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
     const {thread}=await remote.rpcCall<{thread:{id:string}}>("thread.create",{title:"Second context",provider:"codex",worktreeId:wt.id});
     const target={id:"manual_group",name:"One objective",revision:0};
     const assign=(id:string,scopeId:string):GroupChange=>({scopeId,operationId:"same_op",
       change:{kind:"move",threadId:id,previousGroupId:null,expectedRevision:0,target}});
     const first=assign(threadId,(await list(host)).scopeId);
     const second=assign(thread.id,(await list(remote)).scopeId);
     expect((await change(host,first)).status).toBe("applied");
     expect((await change(remote,first)).status).toBe("hostChanged");
     expect((await change(remote,second)).status).toBe("applied");
     expect((await change(remote,second)).status).toBe("alreadyApplied");
     await page.addInitScript(({url,token})=>{
       if(window.top!==window)return;
       localStorage.setItem("prismrover.live.nodes",JSON.stringify([{key:"second",name:"Secondary",url}]));
       localStorage.setItem("prismrover.secure.token.second", JSON.stringify({ url, token }));
     },{url:remote.runtime.localHttpUrl,token:remote.token});
     await page.reload();
     const shelf=page.getByTestId("session-groups");
     await expect(shelf.locator("section")).toHaveCount(1);
     await expect(shelf.locator(".group-entry")).toHaveCount(2);
     const left=shelf.locator(".group-entry").filter({hasText:"Interaction tests"});
     const right=shelf.locator(".group-entry").filter({hasText:"Second context"});
     // A host can win the handshake race and be preselected before the
     // first click. Explicitly focusing that row must also pin its host.
     const chosen=async()=>page.evaluate(()=>JSON.parse(localStorage.getItem("prism.rover.v1.selection.host.recent")??"null")?.node);
     const initial=shelf.locator('.group-entry[aria-current="true"]');
     await expect(initial).toHaveCount(1);
     const initialNode=await initial.getAttribute("data-node");
     await initial.click();
     expect(await chosen()).toBe(initialNode);
     await right.click();
     expect(await chosen()).toBe(await right.getAttribute("data-node"));
     await expect(right).toHaveAttribute("aria-current","true");
     await expect(right).toContainText("remote-project");
     const who = (button: typeof right) => button.locator("small").innerText().then(s=>s.split(" · ").slice(0,-1).join(" · "));
     expect(await who(right)).not.toBe(await who(left));
     await page.reload();
     await expect(right).toHaveAttribute("aria-current","true");
     await expect(left).toHaveAttribute("aria-current","false");
     await left.click();
     await expect(left).toHaveAttribute("aria-current","true");
     if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"groups-dual.png")});
     const changeName={operationId:"rename",scopeId:first.scopeId,
       change:{kind:"rename",groupId:target.id,name:"Changed",expectedRevision:1}} satisfies GroupChange;
     expect((await change(host,changeName)).status).toBe("applied");
     expect((await change(host,{...changeName,operationId:"stale",change:{...changeName.change,name:"Stale"}})).status).toBe("conflict");
     await expect(shelf).toContainText("Names differ");
     expect(JSON.stringify(await list(host))).not.toContain("Second context");
     expect(JSON.stringify(await list(remote))).not.toContain("Interaction tests");
     expect(api.requests).toHaveLength(0);
   }finally{await remote.cleanup();}
 });
});


test("20 · task aliases honor project, owner, status, version and fields independently of groups",async({page})=>{
 await withChat(page,async({host,threadId})=>{
   const dir=await createTempGitRepo(host.home,"also-a-project");
   await host.rpcCall("repo.add",{path:dir.path});
   const {worktrees}=await host.rpcCall<{worktrees:{path:string;repoId:string;id:string}[]}>("worktree.list");
   const other=worktrees.find(w=>w.path===dir.path)!;
   const local=worktrees.find(w=>w.repoId!==other.repoId)!;
   const create={id:"t-1",roleId:"bot",title:"Build",status:"planned",priority:4,sourceRef:"linear:123",threadId,summary:"Summary"};
   type Task=typeof create & {revision:number;repoId:string};
   const {task}=await host.rpcCall<{task:Task}>("orchestrator.upsertTask",{task:create});
   expect(task).toMatchObject({...create,repoId:local.repoId,revision:1,worktreeId:local.id,ownerId:"bot",externalRef:create.sourceRef});
   await host.rpcCall("task.upsert",{id:"t-2",ownerId:"bot",title:"Elsewhere",repoId:other.repoId,status:"in_progress",number:2});
   await host.rpcCall("task.upsert",{id:"t-3",ownerId:"other",title:"Unrelated",status:"closed"});
   for(const method of ["task.list","orchestrator.listTasks"]){
     const query=async(params={})=>(await host.rpcCall<{tasks:Task[]}>(method,params)).tasks;
     expect(await query()).toHaveLength(3);
     expect(await query({roleId:"bot"})).toHaveLength(2);
     expect(await query({repoId:local.repoId,status:"planned",roleId:"bot"})).toEqual([task]);
     expect(await query({repoId:other.repoId,status:"closed"})).toEqual([]);
     expect(await query({repoId:other.repoId})).toMatchObject([{id:"t-2",number:2}]);
     await expect(query({repoId:42})).rejects.toThrow();
   }
   for(const patch of [{repoId:other.repoId},{roleId:"different"},{title:""},{unsupported:true},{status:"bad"}])
     await expect(host.rpcCall("task.upsert",{...task,...patch})).rejects.toThrow();
   expect(await host.rpcCall("task.upsert",{...task,status:"closed"})).toMatchObject({task:{revision:2,status:"closed"}});
   await expect(host.rpcCall("orchestrator.upsertTask",{task:{...task,status:"in_progress"}})).rejects.toThrow();
   expect((await list(host)).groups).toEqual([]);
 });
});

test("20 · explicit task sources group independently, manual move and removal survive new source events",async({page})=>{
  await withChat(page, async ({host,create,threadId,api})=>{
    const b=await create("Independent review");
    const c=await create("PR #42");
    const link=(id:string,threadId:string,sourceRef:string)=>host.rpcCall("task.upsert",{
      id,threadId,title:"Track review",status:"planned",sourceRef,
    });
    await link("pr-a",threadId,"github:pr:42");
    await link("pr-b",b,"github:pr:42");
    await link("raw",c,"PR #42 https://example.invalid/not-an-id");
    const first=await list(host);
    expect(first.groups.map(g=>g.name)).toEqual(["GitHub PR #42"]);
    expect(first.members.map(m=>m.threadId).sort()).toEqual([threadId,b].sort());
    await expect(page.getByTestId("session-groups").locator(".group-entry")).toHaveCount(2);
    const group=first.groups[0];
    const manual={id:"reviewed",name:"Already reviewed",revision:0};
    const move=(threadId:string,target:typeof manual|null)=>change(host,{
      scopeId:first.scopeId, operationId:"move-"+threadId,change:{
        kind:"move",threadId,previousGroupId:group.id,
        expectedRevision:first.members.find(m=>m.threadId===threadId)!.revision,target,
      },
    });
    expect((await move(threadId,manual)).status).toBe("applied");
    expect((await move(b,null)).status).toBe("applied");
    await link("again",threadId,"github:pr:43");
    await link("again-b",b,"github:pr:42");
    await link("ticket",c,"linear:APP-18");
    const last=await list(host);
    expect(last.members.find(m=>m.threadId===threadId)?.groupId).toBe(manual.id);
    expect(last.members.find(m=>m.threadId===b)?.groupId).toBeNull();
    expect(last.groups.map(g=>g.name).sort()).toEqual(["Already reviewed","Linear APP-18"]);
    expect(api.requests).toHaveLength(0);
  });
});

