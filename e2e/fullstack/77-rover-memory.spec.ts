import { openExtra } from "../fixtures/navigation";
import { expect, test, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalMemoryEntry } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

type Saved = {memory: GlobalMemoryEntry};
async function hub(page: Page) {
  await openExtra(page,"rover");
  await page.getByRole("tab",{name:/Context Hub/}).click();
  await expect(page.getByText("Global Memories",{exact:true})).toBeVisible();
}

test("77 · assistant memory examples are inert, only explicitly pinned memories enter other requests",async ({page})=>{
  await withChat(page,async({host,api,threadId})=>{
    const list=async()=>(await host.rpcCall<{globalMemories:GlobalMemoryEntry[]}>("rover.contextHub")).globalMemories;
    await openExtra(page,"rover");
    const box=page.locator(".prompt-box [role=textbox]").first();
    const fence="\x60\x60\x60";
    const example={title:"Documentation example",category:"fact",content:"NoAutoMemory77",pinned:true};
    api.enqueue({kind:"sse_text",chunks:["Here is the example:\n"+fence+"prover-memory\n"+JSON.stringify(example)+"\n"+fence]});
    await box.fill("Show an example without storing it");
    await box.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("Here is the example");
    await expect.poll(async()=>(await host.rpcCall<{thread:{status:string}}>("thread.get",{threadId:"rover_main"})).thread.status).toBe("idle");
    expect(await list()).toEqual([]);
    await page.getByRole("tab",{name:/Context Hub/}).click();
    await page.getByRole("button",{name:"New Memory"}).click();
    await page.getByPlaceholder("Memory title").fill("Style");
    await page.getByPlaceholder(/^Write conventions/).fill("PersonalNote77");
    await expect(page.getByRole("checkbox",{name:/Pin/})).not.toBeChecked();
    await page.getByRole("button",{name:"Save",exact:true}).click();
    await expect.poll(list).toMatchObject([{content:"PersonalNote77",pinned:false}]);
    const ask=async(text:string)=>{
      api.enqueue({kind:"sse_text",chunks:[text+" complete"]});
      await host.rpcCall("thread.prompt",{threadId,text});
      await expect.poll(async()=>(await host.rpcCall<{thread:{status:string}}>("thread.get",{threadId})).thread.status).toBe("idle");
      const actual=JSON.stringify(api.requests.at(-1));
      expect(actual).toContain(text);
      expect(actual).not.toContain("NoAutoMemory77");
      return actual;
    };
    expect(await ask("Other turn A")).not.toContain("PersonalNote77");
    await page.getByTitle("Pin",{exact:true}).click();
    await expect.poll(list).toMatchObject([{content:"PersonalNote77",pinned:true}]);
    expect(await ask("Other turn B")).toContain("PersonalNote77");
  });
});

test("77 · stale memory actions keep the latest mirror, retain the editor and allow an unpinned copy",async ({page})=>{
  await withChat(page,async({host})=>{
    const input={title:"Sandbox style",category:"fact",content:"Original",pinned:true};
    const write=(data:object)=>host.rpcCall<Saved>("rover.memory.upsert",data);
    const {memory:first}=await write(input);
    const file=join(host.dataDir,"rover-memory",first.id+".md");
    await hub(page);
    await page.getByText(input.title,{exact:true}).click();
    const edit=page.getByPlaceholder(/^Write conventions/);
    await edit.fill("Window B");
    const {memory:changed}=await write({...input,id:first.id,expectedUpdatedAt:first.updatedAt,content:"Window A"});
    expect(changed.updatedAt).not.toBe(first.updatedAt);
    await page.getByRole("button",{name:"Save",exact:true}).click();
    await expect(edit).toHaveValue("Window B");
    await expect.poll(()=>readFile(file,"utf8")).toContain("Window A");
    await page.getByRole("button",{name:"Save as a new memory"}).click();
    const list=async()=>(await host.rpcCall<{globalMemories:GlobalMemoryEntry[]}>("rover.contextHub")).globalMemories;
    await expect.poll(list).toMatchObject([{content:"Window A",pinned:true},{content:"Window B",pinned:false}]);
    await expect(host.rpcCall("rover.memory.delete",{id:first.id})).rejects.toThrow();
    await expect(host.rpcCall("rover.memory.delete",{id:first.id,expectedUpdatedAt:first.updatedAt})).rejects.toThrow();
    await expect(write({...input,id:first.id})).rejects.toThrow();
    await expect(write({...input,id:"./"+first.id})).rejects.toThrow();
    expect(await readFile(file,"utf8")).toContain("Window A");
    await host.rpcCall("rover.memory.delete",{id:first.id,expectedUpdatedAt:changed.updatedAt});
    await expect(readFile(file,"utf8")).rejects.toThrow();
    await expect(write({...input,id:first.id,expectedUpdatedAt:changed.updatedAt})).rejects.toThrow();
    expect(await list()).toHaveLength(1);
  });
});


test("77 · context file opening is bound to the selected workspace and does not wait for Git",async ({page})=>{
  let gate=false;
  let held=0;
  const release:Array<()=>void>=[];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/,client=>{
    const pending=new Set<number>();
    const server=client.connectToServer();
    client.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(gate && msg.method==="git.status")pending.add(msg.id);
      server.send(raw);
    });
    server.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(gate && pending.delete(msg.id)){
        held++;
        release.push(()=>client.send(raw));
      }else client.send(raw);
    });
  });
  await withChat(page,async({repoPath})=>{
    await writeFile(join(repoPath,"AGENTS.md"),"Context from the target project");
    await hub(page);
    const open=page.getByRole("button",{name:"Open in Editor"});
    await expect(open).toBeVisible();
    gate=true;
    try {
      await open.click();
      await expect.poll(()=>held).toBeGreaterThan(0);
      await expect(page.locator(".document-stage")).toContainText("AGENTS.md",{timeout:3500});
    }finally{
      gate=false;
      for(const send of release)send();
    }
    await expect(page.getByLabel("Markdown 源码")).toHaveValue("Context from the target project");
  });
});
