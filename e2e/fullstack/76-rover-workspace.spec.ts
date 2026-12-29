import { attachBrowserErrorCollector, seedLiveConnection } from "../fixtures/webServer";
import { expect, test, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { Thread } from "../../packages/protocol/schema";

test("76 · reading the context hub and trying a suggestion never spends tokens or creates a session; chat and workspace drafts stay separate", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, profileId, threadId, repoPath }) => {
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("Preserve this project draft");
    const enter = async () => {
      await page.getByTestId("nav-rover").click();
      await expect(
        page.getByRole("tablist", { name: "Rover views" }),
      ).toBeVisible();
    };
    const sessions = async () =>
      (await host.rpcCall<{ threads: Thread[] }>("thread.list")).threads;
    await enter();
    await page.getByRole("tab", { name: /Context Hub/ }).click();
    await expect(
      page.getByText("Global Memories", { exact: true }).first(),
    ).toBeVisible();
    await page.getByRole("tab", { name: "Chat", exact: true }).click();
    await expect(box).toBeVisible();
    expect((await sessions()).map((t) => t.id)).toEqual([threadId]);
    await page.getByRole("button", { name: /Summarize active work/ }).click();
    await expect(box).toContainText("Summarize active work");
    const form = page.locator(".prompt-box");
    if(process.env.PRISM_EVIDENCE)await page.screenshot({path:process.env.PRISM_EVIDENCE+"/rover-start.png"});
    await expect.poll(()=>form.evaluate(el=>el.clientWidth),{timeout:1500}).toBeLessThanOrEqual(760);
    await page.setViewportSize({width:320,height:612});
    await expect(form).toBeInViewport();
    await expect.poll(()=>page.getByRole("tablist",{name:"Rover views"}).evaluate(el=>{
      const head=el.closest("header")!;
      return head.scrollWidth-head.clientWidth;
    })).toBeLessThanOrEqual(1);
    await expect(page.getByRole("tab",{name:/Context Hub/})).toBeInViewport({ratio:1});
    if(process.env.PRISM_EVIDENCE)await page.screenshot({path:process.env.PRISM_EVIDENCE+"/rover-small.png"});
    await page.setViewportSize({width:1366,height:860});
    await box.fill("Rover draft");
    await page.getByTestId("nav-chats").click();
    await expect(page.locator(".thread-head")).toContainText(
      "Interaction tests",
    );
    await expect(box).toContainText("Preserve this project draft");
    expect(await sessions()).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
    await enter();
    await expect(box).toContainText("Rover draft");
    api.enqueue({ kind: "sse_text", chunks: ["Here is the overview."] });
    await box.press("Enter");
    await expect(page.locator(".thread-events")).toContainText(
      "Here is the overview.",
    );
    const rover = (await sessions()).find((t) => t.id === "rover_main");
    expect(rover).toMatchObject({ profileId, model: "fixture", turnCount: 1 });
    expect(JSON.stringify(api.requests)).not.toContain(
      "Preserve this project draft",
    );
    expect(api.requests).toHaveLength(1);
    // Listing a project on the host should not append its absolute path
    // to unrelated first-party or external API chats.
    expect(JSON.stringify(api.requests[0].body)).not.toContain(JSON.stringify(repoPath).slice(1, -1));
    await box.fill("Rover followup");
    await page.getByTestId("nav-usage").click();
    await expect(page.getByTestId("usage-workspace")).toBeVisible();
    await page.getByTestId("nav-chats").click();
    await expect(page.locator(".thread-head")).toContainText(
      "Interaction tests",
    );
    await expect(box).toContainText("Preserve this project draft");
    await enter();
    await expect(box).toContainText("Rover followup");
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(box).toContainText("Preserve this project draft");
    expect(await sessions()).toHaveLength(2);
  });
});

test("76 · simultaneous first sends cannot repoint Rover to another window's assistant", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId, api }) => {
    const init = (initial: object) =>
      host.rpcCall<{ thread: Thread }>("rover.thread", { initial });
    await expect(
      init({ provider: "api", profileId: "no-such-profile" }),
    ).rejects.toThrow();
    await expect(
      init({ provider: "api", profileId, policy: "turbo" }),
    ).rejects.toThrow();
    const first = {
      provider: "api",
      profileId,
      model: "fixture",
      reasoningEffort: "medium",
    };
    expect((await init(first)).thread).toMatchObject({
      ...first,
      policy: "auto",
    });
    expect(
      (await init({ provider: "codex", model: "another" })).thread,
    ).toMatchObject(first);
    expect(api.requests).toHaveLength(0);
  });
});

test("76 · a delayed Rover receipt cannot send into or navigate away from another workspace",async({page})=>{
  let release:(()=>void)|undefined;
  let promptCount=0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/,client=>{
    let id:unknown;
    const server=client.connectToServer();
    client.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(msg.method==="rover.thread") id=msg.id;
      if(msg.method==="thread.prompt")promptCount++;
      server.send(raw);
    });
    server.onMessage(raw=>{
      const msg=JSON.parse(raw.toString());
      if(id!==undefined&&msg.id===id&&msg.result){release=()=>client.send(raw);id=undefined;}
      else client.send(raw);
    });
  });
  await withChat(page,async({host,api})=>{
    const box=page.locator(".prompt-box [role=textbox]").first();
    await box.fill("Project only");
    await page.getByTestId("nav-rover").click();
    await expect(page.getByRole("tablist",{name:"Rover views"})).toBeVisible();
    await box.fill("Review tasks in Rover");
    await box.press("Enter");
    await expect.poll(()=>!!release).toBe(true);
    await page.getByTestId("nav-chats").click();
    await expect(box).toContainText("Project only");
    release!();
    await page.getByTestId("nav-usage").click();
    await expect(page.getByTestId("usage-workspace")).toBeVisible();
    await page.getByTestId("nav-chats").click();
    await expect(box).toContainText("Project only");
    await page.getByTestId("nav-rover").click();
    await expect(page.getByRole("tablist",{name:"Rover views"})).toBeVisible();
    await expect(box).toContainText("Review tasks in Rover");
    expect((await host.rpcCall<{thread:Thread}>("thread.get",{threadId:"rover_main"})).thread.turnCount).toBe(0);
    expect(api.requests).toHaveLength(0);
    expect(promptCount).toBe(0);
  });
});

for (const mode of ["menu","inline"]) {
  test("76 · a first Rover /btw "+mode+" stays local until sent and starts only an isolated side turn",async ({page})=>{
    await withChat(page,async({host,api})=>{
      const sessions=async()=>(await host.rpcCall<{threads:Thread[]}>("thread.list")).threads;
      await page.getByTestId("nav-rover").click();
      const box=page.locator(".prompt-box [role=textbox]").first();
      const quick=page.getByRole("region",{name:"/btw quick ask"});
      const prompt="First isolated question";
      const own="Keep this in my local draft";
      api.enqueue({kind:"sse_text",chunks:["Only in side chat."]});
      if(mode==="menu"){
        await box.fill(own+" /btw");
        await page.locator(".composer-options [role=option]",{hasText:"btw"}).first().click();
        await expect(quick).toBeVisible();
        await expect(box).toContainText(own);
        expect(await sessions()).toHaveLength(1);
        expect(api.requests).toHaveLength(0);
        await quick.locator("input").fill(prompt);
        await quick.locator("input").press("Enter");
      }else{
        await box.fill("/btw "+prompt);
        await box.press("Enter");
      }
      await expect(quick).toContainText("Only in side chat.");
      const all=await sessions();
      expect(all.find(t=>t.id==="rover_main")?.turnCount).toBe(0);
      expect(all.filter(t=>t.sideChatParentId==="rover_main")).toMatchObject([{turnCount:1}]);
      expect(api.requests).toHaveLength(1);
      expect(JSON.stringify(api.requests)).toContain(prompt);
      expect(JSON.stringify(api.requests)).not.toContain(own);
      await expect(box).not.toContainText(prompt);
      if(mode==="menu")await expect(box).toContainText(own);
      await page.keyboard.press("Escape");
      await expect(quick).toHaveCount(0);
      await expect(page.getByText("Only in side chat.", {exact:true})).toHaveCount(0);
      expect(JSON.stringify(await host.rpcCall("thread.events",{threadId:"rover_main"}))).not.toContain("Only in side chat.");
    });
  });
}

test("76 · two unsent Rover drafts retain their chosen models independently", async ({ page }) => {
  await withChat(page, async ({ host, api }) => {
    const other = await page.context().newPage();
    const errors = attachBrowserErrorCollector(other);
    const box = (p: Page) => p.locator(".prompt-box [contenteditable=true]");
    async function enter(p: Page) {
      await p.getByTestId("nav-rover").click();
      await expect(box(p)).toBeVisible();
    }
    async function select(p: Page, model: string) {
      const trigger = p.locator("button.agent-choice");
      const picker = p.locator(".runtime-picker");
      await trigger.click();
      await picker.locator('.runtime-agents [data-provider="api"]').click();
      await picker.locator(".catalog-items .model-row").filter({ hasText: model }).click();
      await picker.locator(".runtime-effort").getByText("Medium", { exact: true }).click();
      await expect(trigger).toContainText(model);
    }
    try {
      await host.rpcCall("provider.upsertProfile", {
        name: "Other", protocol: "openai_compat", model: "secondary",
        apiKey: "dummy", baseUrl: api.baseUrl,
      });
      await page.reload();
      await enter(page);
      await box(page).fill("Intended for Primary only");
      await select(page, "fixture");
      await seedLiveConnection(other, {
        localHttpUrl: host.runtime.localHttpUrl, authToken: host.token, locale: "en",
      });
      await other.goto(page.url());
      await enter(other);
      await box(other).fill("Intended for Other only");
      await select(other, "secondary");
      await page.reload();
      await enter(page);
      await expect(box(page)).toContainText("Intended for Primary only");
      await expect(page.locator("button.agent-choice")).toContainText("fixture", { timeout: 1500 });
      await other.reload();
      await enter(other);
      await expect(box(other)).toContainText("Intended for Other only");
      await expect(other.locator("button.agent-choice")).toContainText("secondary");
      expect(api.requests).toHaveLength(0);
      api.enqueue({kind:"sse_text",chunks:["Other window opened Rover"]});
      await box(other).press("Enter");
      await expect(other.locator(".thread-events")).toContainText("Other window opened Rover");
      await page.reload();
      await enter(page);
      await expect(box(page)).toContainText("Intended for Primary only");
      await expect(page.getByRole("button", {name:"Use current assistant"})).toBeVisible();
      await box(page).press("Enter");
      await expect(box(page)).toContainText("Intended for Primary only");
      expect(api.requests).toHaveLength(1);
      expect(JSON.stringify(api.requests)).not.toContain("Intended for Primary only");
      errors.assertClean();
    } finally { await other.close(); }
  });
});

test("76 · a saved prompt cannot follow an assistant change on another device without review", async ({ page }) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const box = page.locator(".prompt-box [contenteditable=true]");
    await box.fill("This draft was for Primary");
    const { profile } = await host.rpcCall<{ profile: { id: string } }>("provider.upsertProfile", {
      name: "Other", protocol: "openai_compat", model: "secondary",
      apiKey: "dummy", baseUrl: api.baseUrl,
    });
    await host.rpcCall("thread.handoff", {
      threadId, toProvider: "api", toModel: "secondary", toProfileId: profile.id,
    });
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests", { exact:true }).click();
    await expect(box).toContainText("This draft was for Primary");
    const accept = page.getByRole("button", { name: "Use current assistant" });
    await expect(accept).toBeVisible({ timeout: 1400 });
    await expect(page.getByText("Primary/fixture → Other/secondary", {exact:true})).toBeVisible();
    if(process.env.PRISM_EVIDENCE)await page.screenshot({path:process.env.PRISM_EVIDENCE+"/draft-destination.png"});
    await box.press("End");
    await page.keyboard.insertText(" + still editing");
    await box.press("Enter");
    await expect(accept).toBeVisible();
    await expect(box).toContainText("still editing");
    expect(api.requests).toHaveLength(0);
    await accept.click();
    await expect(accept).toHaveCount(0);
    expect(api.requests).toHaveLength(0);
    api.enqueue({kind:"sse_text", chunks:["Reviewed and submitted"]});
    await box.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("Reviewed and submitted");
    expect(api.requests).toHaveLength(1);
  });
});
