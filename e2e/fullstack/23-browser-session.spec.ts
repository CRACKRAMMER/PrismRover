import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import {startBrowserEngine} from "../fixtures/browserEngine";

const button=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
const sharing=(page:Page)=>button(page,"Page sharing");
const footer=(page:Page)=>page.locator(".browser-footer");
const editor=(page:Page)=>page.locator(".compose-wrap [contenteditable=true]").first();

async function open(page:Page) {
  await button(page,"Browser").first().click();
  const address=page.getByRole("textbox",{name:"Browser address"});
  await expect(address).toBeEnabled();
  await address.fill("http://localhost:3909/report");
  await address.press("Enter");
  await expect(footer(page)).toContainText("Private");
}
test("23 · quoting keeps a frozen excerpt in the draft and live sharing is scoped to the selected conversation",async({page})=>{
 await withChat(page,async({host,api,threadId,create})=>{
   const engine=await startBrowserEngine(host);
   try{
     const other=await create("Other recipient");
     const read=(id:string)=>host.rpcCall<{output:string}>("automation.agentTool",{threadId:id,tool:"browser_read",args:{op:"inspect"}});
     await open(page);
     await expect(read(threadId)).rejects.toThrow(/share/);
     await expect(host.rpcCall("thread.prompt",{threadId,text:"Untrusted reference",attachments:[{type:"browser",label:"page",sourceId:"unknown",snippet:"unselected"}]})).rejects.toThrow();
     api.enqueue({kind:"sse_text",chunks:["NO_PAGE"]});
     await host.rpcCall("thread.prompt",{threadId,text:"Simple greeting"});
     await expect(page.locator(".thread-events")).toContainText("NO_PAGE");
     expect(JSON.stringify(api.requests[0].body)).not.toContain("SELECTED_PAGE_MARKER");
     await sharing(page).click();
     await button(page,"Quote excerpt").click();
     await expect(page.locator(".browser-share pre")).toContainText("SELECTED_PAGE_MARKER");
     await button(page,"Add to draft").click();
     await expect(editor(page).locator("[data-rover-ref=browser]")).toContainText("Local sample");
     expect(api.requests).toHaveLength(1);
     engine.page.text="UNSELECTED_PAGE_MARKER";
     api.enqueue({kind:"sse_text",chunks:["GOT_PAGE"]});
     await editor(page).press("Enter");
     await expect(page.locator(".thread-events")).toContainText("GOT_PAGE");
     expect(JSON.stringify(api.requests[1].body)).toContain("SELECTED_PAGE_MARKER");
     expect(JSON.stringify(api.requests[1].body)).not.toContain("UNSELECTED_PAGE_MARKER");
     await sharing(page).click();
     await button(page,"Allow reading").click();
     await expect(footer(page)).toContainText("Shared · Read only");
     expect((await read(threadId)).output).toContain("UNSELECTED_PAGE_MARKER");
     await expect(read(other)).rejects.toThrow(/share/);
     await sharing(page).click();
     if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"browser-share.png")});
     await button(page,"Draft errors").click();
     await expect(editor(page)).toContainText("CONSOLE_MARKER");
     expect(api.requests).toHaveLength(2);
     await sharing(page).click();
     await button(page,"Private").click();
     await expect(footer(page)).toContainText("Private");
     await expect(read(threadId)).rejects.toThrow(/share/);
   }finally{engine.close();}
 });
});

test("23 · closing, reconnecting and focusing browser tabs preserves one live page until explicit stop",async({page})=>{
 await withChat(page,async({host})=>{
  const engine=await startBrowserEngine(host);
  try{
    await open(page);
    const nav=()=>engine.calls.filter(op=>["start","navigate","stop"].includes(op));
    const close=button(page,"Close localhost:3909");
    await expect(close).toHaveCount(1);
    await button(page,"Browser").first().click();
    await expect(close).toHaveCount(1);
    await close.click();
    await expect.poll(()=>engine.calls).toContain("stream_stop");
    expect(nav()).toEqual(["start"]);
    await button(page,"Browser").first().click();
    await expect(footer(page)).toContainText("Private");
    await expect(page.getByRole("textbox",{name:"Browser address"})).toHaveValue("http://localhost:3909/report");
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
    await button(page,"Browser").first().click();
    await expect(footer(page)).toContainText("Private");
    await expect(page.getByRole("textbox",{name:"Browser address"})).toHaveValue("http://localhost:3909/report");
    await button(page,"Stop browser").click();
    await page.locator(".browser-share").getByRole("button",{name:"Cancel"}).click();
    expect(nav()).toEqual(["start"]);
    await button(page,"Stop browser").click();
    await button(page,"Confirm stop").click();
    await expect.poll(nav).toEqual(["start","stop"]);
    await expect(sharing(page)).toHaveCount(0);
    await expect(page.getByRole("textbox",{name:"Browser address"})).toHaveValue("");
  }finally{engine.close();}
 });
});


test("23 · quotes are taken on demand, background tabs and unverified pages stay private", async ({page}) => {
  await withChat(page,async ({host,threadId}) => {
    const engine=await startBrowserEngine(host);
    try {
      await open(page);
      engine.page.text="LIVE_TEXT";
      await sharing(page).click();
      await button(page,"Quote excerpt").click();
      await expect(page.locator(".browser-share pre")).toContainText("LIVE_TEXT");
      await button(page,"Add to draft").click();
      await sharing(page).click();
      await button(page,"Allow reading").click();
      await expect(footer(page)).toContainText("Shared · Read only");
      const read=(op:string)=>host.rpcCall<{output:string}>("automation.agentTool",{threadId,tool:"browser_read",args:{op}});
      expect((await read("list_tabs")).output).toContain("Local sample");
      expect((await read("list_tabs")).output).not.toContain("NOT_SHARED");
      expect((await read("inspect")).output).not.toContain("NOT_SHARED");
      engine.page.guarded=false;
      await expect(read("visual_snapshot")).rejects.toThrow(/sensitive/);
      await expect(read("inspect")).rejects.toThrow(/share/);
      await expect(footer(page)).toContainText("Private");
      await sharing(page).click();
      await button(page,"Allow reading").click();
      await expect(footer(page)).toContainText("Shared · Read only");
      engine.page.guarded=true;
      engine.page.privacyVerified=false;
      const calls=engine.calls.length;
      await expect(read("inspect")).rejects.toThrow(/unverified/);
      expect(engine.calls.slice(calls)).not.toContain("inspect");
      await expect(read("console_logs")).rejects.toThrow(/share/);
    } finally { engine.close(); }
  });
});

test("23 · shortcuts stay in the focused preview, respect privacy pause and leave the draft alone", async ({page})=>{
 await withChat(page,async({host,api})=>{
   const engine=await startBrowserEngine(host);
   try {
     await editor(page).fill("Unsent draft");
     await open(page);
     const ime=page.getByRole("textbox",{name:"Built-in browser keyboard input"});
     const address=page.getByRole("textbox",{name:"Browser address"});
     await expect(ime).toBeEnabled();
     await ime.press("Control+f");
     const find=page.getByRole("textbox",{name:"Find on page"});
     await expect(find).toBeFocused();
     await expect(page.locator(".thread-find")).toHaveCount(0);
     await find.fill("Missing");
     expect(engine.calls).not.toContain("page_find");
     await find.press("Enter");
     await expect(page.locator(".browser-find")).toContainText("No matches");
     await find.fill("SELECTED");
     await find.press("Shift+Enter");
     await expect.poll(()=>engine.calls.filter(op=>op==="page_find").length).toBe(2);
     await expect(page.locator(".browser-find")).not.toContainText("No matches");
     if(process.env.PRISM_EVIDENCE)await page.screenshot({path:join(process.env.PRISM_EVIDENCE,"preview-find.png")});
     await find.press("Escape");
     await expect(ime).toBeFocused();
     await ime.press("Control+=");
     const reset=button(page,"Reset preview zoom");
     await expect(reset).toHaveText("110%");
     await expect.poll(()=>engine.calls).toContain("set_viewport");
     await ime.press("Control+0");
     await expect(reset).toHaveCount(0);
     await ime.press("Control+l");
     await expect(address).toBeFocused();
     await address.press("Control+r");
     await expect.poll(()=>engine.calls).toContain("reload");
     expect(engine.calls).not.toContain("press_key");
     await expect(ime).toBeEnabled();
     await page.getByTitle("Hide page from Agent",{exact:true}).click();
     await expect(button(page,"Resume")).toBeVisible();
     await expect(address).toBeDisabled();
     await expect(page.getByTitle("Reload",{exact:true})).toBeDisabled();
     await expect(ime).toBeDisabled();
     await expect(editor(page)).toContainText("Unsent draft");
     expect(api.requests).toEqual([]);
   } finally { engine.close(); }
 });
});
