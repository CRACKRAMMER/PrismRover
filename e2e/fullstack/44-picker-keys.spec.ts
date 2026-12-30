import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

type Thread = {policy:string; model:string; profileId:string; reasoningEffort?:string};

test("44 · a preset cannot change review, including untrusted persisted fields",async ({page})=>{
 await withChat(page,async({host,create,profileId,api})=>{
   const threadId=await create("Preserve review",{policy:"request_review",model:"fixture"});
   await page.addInitScript((id)=>localStorage.setItem("prismrover.modelPresets.v1",JSON.stringify([
     {id:"p1",name:"Old high",provider:"api",profileId:id,model:"fixture",reasoningEffort:"high",policy:"turbo",mode:"execute"},
     {id:"p2",name:"Broken",provider:"api",profileId:id,model:{key:42}},
   ])),profileId);
   await page.reload();
   await page.locator(".session-row").getByText("Preserve review",{exact:true}).click();
   const state=async()=>(await host.rpcCall<{thread:Thread}>("thread.get",{threadId})).thread;
   const picker=page.locator(".runtime-picker");
   for(const [name,effort] of [["Fast Fix","low"],["Old high","high"]]){
     await page.locator("button.agent-choice").click();
     await picker.getByRole("button",{name,exact:true}).click();
     await expect(picker).toHaveCount(0);
     await expect.poll(state,{timeout:1800}).toMatchObject({model:"fixture",profileId,policy:"request_review",reasoningEffort:effort});
   }
   await page.locator("button.agent-choice").click();
   await expect(picker.getByText("Broken",{exact:true})).toHaveCount(0);
   expect(api.requests).toHaveLength(0);
 });
});

test("44 · model shortcuts respect filter, effort choice, active check and draft",async({page})=>{
 await withChat(page,async({host,threadId,api,profileId})=>{
   const {profile}=await host.rpcCall<{profile:{id:string}}>("provider.upsertProfile",{name:"Other",protocol:"openai_compat",model:"secondary",apiKey:"dummy",baseUrl:api.baseUrl});
   await page.reload();
   await page.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
   const state=async()=>(await host.rpcCall<{thread:Thread}>("thread.get",{threadId})).thread;
   const box=page.locator(".prompt-box [contenteditable=true]");
   const picker=page.locator(".runtime-picker");
   const key=(combo:string)=>page.keyboard.press("Control+"+combo);
   await box.fill("Do not send");
   await key("Shift+m");
   const search=picker.getByPlaceholder("Search models");
   await expect(search).toBeVisible({timeout:2000});
   await key("Shift+ArrowDown");
   await search.fill("secondary");
   await expect(picker.locator(".catalog-items .model-row")).toHaveCount(1);
   await key("1");
   await expect(picker.locator(".runtime-effort")).toBeVisible({timeout:2200});
   expect((await state()).profileId).toBe(profileId);
   await page.keyboard.press("ArrowDown");
   await page.keyboard.press("Enter");
   await expect(picker).toHaveCount(0);
   await expect.poll(state).toMatchObject({profileId:profile.id,model:"secondary",reasoningEffort:"low"});
   await box.focus();
   await key("Shift+.");
   await expect.poll(state).toMatchObject({reasoningEffort:"medium"});
   const modelButton = page.locator("button.agent-choice");
   await expect(modelButton).toContainText("Medium");
   await expect(modelButton).toBeEnabled();
   await key("Shift+e");
   await expect(picker.locator(".runtime-effort [aria-pressed=true]")).toHaveText("Medium",{timeout:2300});
   await key("Shift+e");
   await expect(picker).toHaveCount(0);
   await key("Shift+a");
   await expect(page.locator(".policy-menu")).toBeVisible();
   await page.keyboard.press("Escape");
   await expect(page.locator(".policy-menu")).toHaveCount(0);
   await expect(box).toHaveText("Do not send");
   expect(api.requests).toHaveLength(0);
 });
});

test("44 · navigation cannot delete a saved preset and Escape can cancel saving without closing the picker",async({page})=>{
 await withChat(page,async({api})=>{
   await page.locator("button.agent-choice").click();
   const picker=page.locator(".runtime-picker");
   const add=picker.getByRole("button",{name:"+ Save",exact:true});
   await add.click();
   const name=picker.locator(".runtime-agents input");
   await name.fill("Cancel me");
   await name.press("Escape");
   await expect(add).toBeVisible({timeout:1500});
   await add.click();
   await name.fill("My binding");
   await name.press("Enter");
   const del=picker.getByRole("button",{name:"Delete preset My binding"});
   await del.press("ArrowRight");
   await expect(del).toBeVisible({timeout:1500});
   await expect(picker).toHaveAttribute("data-page","agent");
   await del.press("Enter");
   await expect(del).toHaveCount(0);
   expect(api.requests).toHaveLength(0);
 });
});

test("44 · a host-bound profile stays checked while browsing other models and filtering closes a stale preview",async({page})=>{
 await withChat(page,async({host,api,profileId,create})=>{
   const {instances}=await host.rpcCall<{instances:{id:string;apiProfileId?:string}[]}>("provider.listInstances");
   const instanceId=instances.find(i=>i.apiProfileId===profileId)!.id;
   const threadId=await create("Scoped profile",{model:"fixture",instanceId,reasoningEffort:"medium"});
   await host.rpcCall("provider.upsertProfile",{name:"Analysis",protocol:"openai_compat",model:"alternate",apiKey:"dummy",baseUrl:api.baseUrl});
   await page.reload();
   await page.locator(".session-row").getByText("Scoped profile",{exact:true}).click();
   const trigger=page.locator("button.agent-choice");
   const picker=page.locator(".runtime-picker");
   const active=picker.locator(".catalog-items [aria-pressed=true]");
   await trigger.click();
   await picker.locator('.runtime-agents [data-provider="api"]').click();
   await expect(active).toContainText("fixture",{timeout:1800});
   const other=picker.locator(".catalog-items .model-row").filter({hasText:"alternate"});
   await other.hover();
   const effort=picker.locator(".runtime-effort");
   await expect(effort).toContainText("alternate",{timeout:1800});
   await expect(active).toContainText("fixture");
   await expect(effort.locator("[aria-pressed=true]")).toHaveCount(0);
   await expect(trigger).toContainText("Medium");
   if(process.env.PRISM_EVIDENCE)await page.screenshot({path:process.env.PRISM_EVIDENCE+"/model-browsing.png"});
   await picker.getByPlaceholder("Search models").fill("fixture");
   await expect(effort).toHaveCount(0,{timeout:1800});
   await expect(active).toContainText("fixture");
   await picker.locator(".catalog-items .model-row").hover();
   await expect(effort.locator("[aria-pressed=true]")).toHaveText("Medium");
   await picker.getByPlaceholder("Search models").fill("missing");
   await expect(effort).toHaveCount(0);
   expect((await host.rpcCall<{thread:Thread}>("thread.get",{threadId})).thread).toMatchObject({profileId,instanceId,model:"fixture",reasoningEffort:"medium"});
   expect(api.requests).toHaveLength(0);
 });
});

test("44 · reopening a long catalog reveals the actual selection without scrolling the chat",async({page})=>{
 await withChat(page,async({host,api,create})=>{
   for(let i=0;i<9;i++){
     await host.rpcCall("provider.upsertProfile",{name:"Analysis "+i,protocol:"openai_compat",model:"alternative-"+i,apiKey:"dummy",baseUrl:api.baseUrl});
   }
   const {models}=await host.rpcCall<{models:{id:string;profileId:string}[]}>("agent.listModels",{provider:"api"});
   const selected=models.at(-1)!;
   const title="Large catalog";
   await create(title,{model:selected.id,profileId:selected.profileId});
   await page.reload();
   await page.locator(".session-row").getByText(title,{exact:true}).click();
   const box=page.locator(".prompt-box [contenteditable=true]");
   const picker=page.locator(".runtime-picker");
   await box.fill("Draft remains here");
   await box.press("Control+Shift+m");
   const active=picker.locator(".catalog-items [aria-pressed=true]");
   await expect(active).toContainText(selected.id,{timeout:1800});
   await expect(active).toBeInViewport({ratio:0.97,timeout:1700});
   await expect(active).toBeFocused();
   await page.keyboard.press("Escape");
   await page.keyboard.press("Escape");
   await expect(box).toHaveText("Draft remains here");
   expect(api.requests).toHaveLength(0);
 });
});


test("44 · opening a submenu keeps the pointer over its agent, draft visible and custom model editing in Settings",async({page})=>{
  await withChat(page,async({host,api})=>{
    const prompt=page.locator(".prompt-box");
    await prompt.locator("[contenteditable=true]").fill("Preserve composer");
    const trigger=page.locator("button.agent-choice");
    await trigger.click();
    const picker=page.locator(".runtime-picker");
    const agent=picker.locator('[data-provider="api"]');
    const start=await agent.boundingBox();
    await agent.hover();
    await expect(picker.getByPlaceholder("Search models")).toBeVisible();
    await picker.locator(".catalog-items .model-row").filter({hasText:"fixture"}).hover();
    await expect(picker.locator(".runtime-effort")).toBeVisible();
    const after=await agent.boundingBox();
    expect(Math.abs(start!.x-after!.x)).toBeLessThanOrEqual(10);
    expect(Math.abs(start!.y-after!.y)).toBeLessThanOrEqual(3);
    const rect=(await picker.boundingBox())!;
    expect(rect.y+rect.height).toBeLessThan((await prompt.boundingBox())!.y);
    await expect(picker.locator('input:not([type="search"])')).toHaveCount(0);
    const search=picker.getByPlaceholder("Search models");
    await search.fill("missing-from-this-catalog");
    await expect(picker.getByText("No matching models")).toBeVisible();
    await search.press("Enter");
    const configure=picker.getByRole("button",{name:"Configure models"});
    await expect(configure).toHaveCount(1);
    await configure.click();
    await expect(page.getByTestId("settings-group-models")).toBeVisible();
    await expect(page.getByTestId("utility-model-section")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(prompt).toContainText("Preserve composer");
    expect((await host.rpcCall<{threads:unknown[]}>("thread.list")).threads).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});

test.describe("tablet model browsing",()=>{
  test.use({hasTouch:true,viewport:{width:1024,height:750}});
  test("44 · touch always opens one level and back never applies a preview",async({page})=>{
    await withChat(page,async({host,threadId,api})=>{
      const current=async()=>(await host.rpcCall<{thread:Thread}>("thread.get",{threadId})).thread;
      const before=await current();
      const picker=page.locator(".runtime-picker");
      await page.locator("button.agent-choice").tap();
      const agent=picker.locator('[data-provider="api"]');
      await agent.tap();
      await expect(agent).not.toBeVisible();
      const row=picker.locator(".catalog-items .model-row").filter({hasText:"fake-e2e-model"});
      await row.tap();
      await expect(row).not.toBeVisible();
      await picker.getByTitle("Back to models").tap();
      await expect(row).toBeVisible();
      await picker.getByPlaceholder("Search models").fill("missing-from-this-catalog");
      await expect(picker.getByRole("button",{name:"Configure models"})).toBeVisible();
      await picker.getByTitle("Back to agents").tap();
      await expect(agent).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
      expect(await current()).toEqual(before);
      expect(api.requests).toHaveLength(0);
    });
  });
});

test("44 · reselecting a session cannot reclaim keyboard focus from its model menu on the next frame", async ({ page }) => {
  await withChat(page, async ({ api }) => {
    const box = page.getByRole("textbox", {name:"Message", exact:true});
    const session = page.locator(".session-row").getByText("Interaction tests", {exact:true});
    const menu = page.locator(".runtime-picker");
    await expect(page.locator("button.agent-choice")).toContainText("fixture");
    await box.fill("Keep this draft");
    // Deliver both user actions before the next paint. A deferred composer
    // refocus used to dismiss the newly opened menu on that frame.
    const now = Date.now();
    await page.clock.install({ time: new Date(now) });
    await page.clock.pauseAt(new Date(now + 2000));
    await session.click();
    await box.press("Control+Shift+m");
    await expect(menu).toBeVisible();
    await page.clock.runFor(64);
    await expect(menu.getByRole("button", {name:"fixture api/Primary", exact:true})).toBeVisible({ timeout: 2500 });
    await expect(menu.locator(".catalog-items [aria-pressed=true]")).toBeFocused();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(box).toHaveText("Keep this draft");
    // Reselecting by itself must still put the caret at the end.
    await box.press("Home");
    await session.click();
    await page.clock.runFor(64);
    await expect(box).toBeFocused();
    await page.keyboard.insertText("!");
    await expect(box).toHaveText("Keep this draft!");
    expect(api.requests).toHaveLength(0);
    await page.clock.resume();
  });
});
