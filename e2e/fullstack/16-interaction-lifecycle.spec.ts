import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startFakeLlmServer } from "../fixtures/fakeLlmServer";
import { withChat as setup } from "../fixtures/chat";

const question = {
  id:"channel", prompt:"Choose channels", multiSelect:true,
  options:[{id:"1", label:"Online", description:"Web store", recommended:true}, {id:"2", label:"Retail"}],
  allowCustom:true,
};
const block = "Choose a scope.\n\n" + "\u0060\u0060\u0060prover-question\n" + JSON.stringify(question) + "\n\u0060\u0060\u0060";

test("16 · answer before queued supplements, skip and stop all leave a usable conversation", async ({page}) => {
  await setup(page, async ({ host, api, threadId }) => {
    const region = page.getByRole("region", {name:/Grill-Me/});
    const message = page.locator(".compose-wrap [contenteditable=true]").first();
    const ask = async (text: string) => {
      api.enqueue({kind:"sse_text", chunks:[block]});
      await host.rpcCall("thread.prompt", {threadId, text, mode:"plan", grillMe:true});
      await expect(region).toBeVisible();
      await expect(page.getByTestId("plan-document-view")).toHaveCount(0);
    };
    await ask("First interview");
    const {questions:[first]} = await host.rpcCall<{questions:{id:string}[]}>("question.list");
    await expect(host.rpcCall("question.answer", {questionId: first.id, answers:{wrong:["A"]}})).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt", {threadId, text:"should not overtake"})).rejects.toThrow(/active turn/);
    await region.getByRole("button", {name:/Online/}).click();
    await region.getByRole("textbox").fill("Partners");
    await region.getByRole("button", {name:"Collapse request"}).click();
    await message.fill("Send separately");
    await message.press("Enter");
    await expect(page.locator(".queue-row")).toContainText("Send separately");
    expect(api.requests).toHaveLength(1);
    await region.getByRole("button", {name:"Expand request"}).click();
    await expect(region.getByRole("textbox")).toHaveValue("Partners");
    await expect(region.getByRole("button", {name:/Online/})).toHaveAttribute("aria-pressed","true");
    api.enqueue({kind:"sse_text",chunks:["FIRST_REPLY_OK"]}, {kind:"sse_text",chunks:["SECOND_REPLY_OK"]});
    await region.getByRole("button", {name:"Submit"}).click();
    await expect(page.locator(".thread-events")).toContainText("SECOND_REPLY_OK");
    await expect(page.locator(".queue-row")).toHaveCount(0);
    expect(api.requests).toHaveLength(3);
    const lastMessage = (i: number) => JSON.stringify((api.requests[i].body.messages as unknown[]).at(-1));
    expect(lastMessage(1)).toContain("Online, Partners");
    expect(lastMessage(2)).toContain("Send separately");
    await expect(host.rpcCall("question.answer", {questionId:first.id, answers:{channel:["Retail"]}})).rejects.toThrow();
    for (const action of ["Skip", "Stop"]) {
      await ask("Interview " + action);
      await region.getByRole("button", {name: action, exact:true}).click();
      await expect(region).toHaveCount(0);
      await expect.poll(async () => (await host.rpcCall<{thread:{status:string}}>("thread.get",{threadId})).thread.status).toBe("idle");
      api.enqueue({kind:"sse_text",chunks:[action + "_RECOVERED"]});
      await message.fill("Continue after " + action);
      await message.press("Enter");
      await expect(page.locator(".thread-events")).toContainText(action + "_RECOVERED");
    }
    expect(api.requests).toHaveLength(7);
  });
});

test("16 · concurrent native decisions keep selections separate and never create extra turns", async ({page}) => {
  await setup(page, async ({host, threadId, api}) => {
    const first = host.rpcCall("question.ask", {threadId,title:"Scope",questions:[question]});
    const region = page.getByRole("region", {name:"Agent Question"});
    await expect(region.getByText("Scope", {exact:true})).toBeVisible();
    await region.getByRole("textbox").fill("Unsent response");
    const second = host.rpcCall("question.ask", {threadId,title:"Status",questions:[
      {...question, prompt:"Publish now?", id:"release", multiSelect:false, allowCustom:false},
    ]});
    await expect(region.getByText("1 / 2")).toBeVisible();
    await expect(region.getByRole("textbox")).toBeFocused();
    await region.getByRole("button", {name:"Next request"}).click();
    await expect(region.getByText("Publish now?")).toBeVisible();
    await expect(region.getByRole("textbox")).toHaveCount(0);
    await region.getByRole("button", {name:"Retail"}).click();
    await region.getByRole("button", {name:"Previous request"}).click();
    await expect(region.getByRole("textbox")).toHaveValue("Unsent response");
    await region.getByRole("button", {name:"Submit"}).click();
    expect(await first).toEqual({answers:{channel:["Unsent response"]}});
    await expect(region.getByRole("button",{name:"Retail"})).toHaveAttribute("aria-pressed","true");
    await region.getByRole("button", {name:"Submit"}).click();
    expect(await second).toEqual({answers:{release:["Retail"]}});
    await expect(region).toHaveCount(0);
    expect(api.requests).toHaveLength(0);
  });
});

test("16 · an interview cannot write, a missing agent or profile cannot silently switch endpoints", async ({page}) => {
  await setup(page, async ({host, threadId, api, create, repoPath, profileId}) => {
    const other = await startFakeLlmServer();
    const result = async (id: string) => (await host.rpcCall<{events:{kind:string}[]}>("thread.events", {threadId:id})).events;
    try {
      const file = join(repoPath,"README.md");
      const original = await readFile(file);
      api.enqueue({kind:"sse_tool_call",name:"edit_file",args:{path:"README.md",content:"never write"}});
      await host.rpcCall("thread.prompt", {threadId, text:"Interview", mode:"plan", grillMe:true});
      await expect.poll(async () => (await result(threadId)).find(e => e.kind === "error")).toBeDefined();
      expect(await readFile(file)).toEqual(original);
      await host.rpcCall("provider.upsertProfile", {
        name:"Second", protocol:"openai_compat", model:"other", apiKey:"dummy", baseUrl:other.baseUrl,
      });
      const missing = await create("Deleted endpoint");
      const unknown = await create("Removed external CLI", {provider:"removed-adapter"});
      await host.rpcCall("provider.deleteProfile", {id:profileId});
      for (const id of [missing, unknown]) {
        const before = await result(id);
        await expect(host.rpcCall("thread.prompt", {threadId:id, text:"Never send to fallback"})).rejects.toThrow(/profile/i);
        expect(await result(id)).toEqual(before);
      }
      expect(other.requests).toHaveLength(0);
      expect(api.requests).toHaveLength(1);
    } finally {
      await other.close();
    }
  });
});

test("16 · late workers stay in their original batch, and child decisions go to the originating composer", async ({page}) => {
  await setup(page, async ({host, api, threadId, profileId}) => {
    const box = page.locator(".prompt-box [role=textbox]");
    const conversation = async () => (await host.rpcCall<{
      events: Array<{ id: string; turn: number; kind: string; payload: {
        text?: string; delegation?: {threadId: string; status: string; assistantText?: string}
      }}>
    }>("thread.events", {threadId})).events;
    const send = async (text: string) => {
      api.enqueue({kind:"sse_text", chunks:["ack " + text]});
      await box.fill(text);
      await box.press("Enter");
      await expect(page.locator(".thread-events")).toContainText("ack " + text);
    };
    await send("original batch");
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    const spawn = async (role: string) => (await host.rpcCall<{delegation:{threadId:string}}>("agent.invoke", {
      parentThreadId: threadId, mode:"delegate", provider:"api", profileId, role, prompt:"Check " + role,
    })).delegation.threadId;
    try {
      api.enqueue({kind:"sse_text", chunks:["slow verdict"], waitBeforeFinish:gate});
      const slow = await spawn("Quality");
      await expect.poll(() => api.requests.length).toBe(2);
      api.enqueue({kind:"sse_text", chunks:["quick verdict"]});
      const fast = await spawn("Accuracy");
      const batch = page.getByTestId("delegation-summary");
      await expect(batch).toContainText("2 subagents");
      await batch.click();
      await expect(page.getByTestId("delegation-card")).toHaveCount(2);
      await expect(page.locator(".session-row").filter({hasText:/Quality|Accuracy/})).toHaveCount(0);
      await expect.poll(async () => (await conversation()).find(e => e.payload.delegation?.assistantText === "quick verdict")?.turn).toBe(1);
      await send("independent follow-up");
      await box.fill("Preserve the parent draft");
      const ask = host.rpcCall("question.ask", {threadId:fast, title:"Requested by Accuracy", questions:[question]});
      const region = page.getByRole("region", {name:"Agent Question"});
      await expect(region).toContainText("Accuracy · api");
      await expect(region).toContainText("Choose channels");
      await page.getByTestId("delegation-open-child-btn").filter({hasText:"Accuracy"}).click();
      await expect(page.getByTestId("delegation-document")).toContainText("quick verdict");
      await expect(region).toBeVisible();
      await region.getByRole("button",{name:"Online"}).click();
      await region.getByRole("button",{name:"Submit"}).click();
      expect(await ask).toEqual({answers:{channel:["Online"]}});
      await expect(box).toContainText("Preserve the parent draft");
      release();
      await expect.poll(async () => (await conversation()).find(e => e.payload.delegation?.assistantText === "slow verdict")?.turn).toBe(1);
      const snapshots = (await conversation()).filter(e => e.payload.delegation?.threadId === slow);
      expect(snapshots.length).toBeGreaterThanOrEqual(2);
      expect(snapshots.every(e => e.turn === 1)).toBe(true);
      await expect(batch).toHaveCount(1);
      const parentReply = (await conversation()).find(e => e.payload.text === "ack original batch");
      const {thread: fork} = await host.rpcCall<{thread:{id:string;policy:string}}>("thread.fork", {threadId,messageId:parentReply!.id});
      expect(fork.policy).toBe("request_review");
      await expect(host.rpcCall("agent.sendMessage", {threadId:fork.id, text:"not delegated"})).rejects.toThrow(/delegated child/);
    } finally { release(); }
  });
});

test("16 · the composer shows the lowest real quota, isolates profiles and never sends to a backup without confirmation", async ({page}) => {
  await setup(page, async ({host, api, profileId, threadId}) => {
    const backup = await startFakeLlmServer();
    try {
      const meter = page.getByTestId("quota-meter");
      await expect(meter).toHaveCount(0);
      await host.rpcCall("rateLimit.setConfig", {apiAutoFailover:true});
      const {profile} = await host.rpcCall<{profile:{id:string}}>("provider.upsertProfile", {
        name: "Confirmed backup", protocol: "openai_compat", baseUrl:backup.baseUrl, model:"fixture", apiKey:"dummy2",
      });
      api.enqueue({kind:"json",body:{choices:[{message:{role:"assistant",content:"Measured."},finish_reason:"stop"}]},headers:{
        "x-ratelimit-remaining-requests":"22","x-ratelimit-limit-requests":"100","x-ratelimit-reset-requests":"1m20s",
        "x-ratelimit-remaining-tokens":"810","x-ratelimit-limit-tokens":"900","x-ratelimit-reset-tokens":"2m",
      }});
      const box = page.locator(".prompt-box [role=textbox]");
      await box.fill("Read remaining limits");
      await box.press("Enter");
      await expect(page.locator(".thread-events")).toContainText("Measured.");
      const limits = await host.rpcCall<{quotas:Array<{model:string, targetKey:string, windows:{remainingPercent:number}[]}>}>("rateLimit.status");
      const actual = (await host.rpcCall<{thread:{model:string;profileId:string}}>("thread.get",{threadId})).thread;
      expect(limits.quotas).toMatchObject([{targetKey:"profile:" + actual.profileId, model:actual.model || "",
        windows:[{remainingPercent:22},{remainingPercent:90}]}]);
      await expect(meter).toHaveText("22%");
      await meter.click();
      await page.getByRole("group",{name:"Quota details"}).getByRole("button").filter({hasText:"Tokens"}).click();
      await expect(meter).toHaveText("90%");
      await page.setViewportSize({width:390, height:782});
      await expect(meter).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.setViewportSize({width:1366, height:858});
      api.enqueue({kind:"rate_limit_429",retryAfterSec:45});
      await box.fill("Second prompt stays on the original profile");
      await box.press("Enter");
      await expect(meter).toContainText("Cooling down");
      const receiver = async () => (await host.rpcCall<{thread:{profileId:string}}>("thread.get",{threadId})).thread.profileId;
      expect(await receiver()).toBe(profileId);
      expect(backup.requests).toHaveLength(0);
      await page.reload();
      await page.locator(".session-row").getByText("Interaction tests", {exact:true}).click();
      await expect(meter).toContainText("Cooling down");
      await page.locator(".thread-events").getByRole("button", {name:/handoff|hand off/i}).first().click();
      await expect(page.getByTestId("suggested-profile")).toContainText("Confirmed backup");
      await page.getByRole("dialog").getByRole("button", {name:/handoff|hand off/i}).last().click();
      await expect.poll(receiver).toBe(profile.id);
      await expect(meter).toHaveCount(0);
      expect(backup.requests.filter(r => r.method === "POST")).toHaveLength(0);
    } finally { await backup.close(); }
  });
});

test("16 · a breakpoint change preserves the active editor, selection and unsubmitted draft",async({page})=>{
  await setup(page,async({api})=>{
    const input=page.locator(".prompt-box [role=textbox]");
    await input.fill("keep this draft");
    await input.press("End");
    await input.press("Shift+ArrowLeft");
    const handle=await input.elementHandle();
    expect(await page.evaluate(()=>window.getSelection()?.toString())).toBe("t");
    for(const width of [390,1366,390,1366]){
      await page.setViewportSize({width,height:800});
      await expect(page.locator(".mobile-header")).toHaveCount(width===390?1:0);
      await expect(input).toBeVisible();
      expect(await input.evaluate((node,other)=>node===other,handle)).toBe(true);
      await expect(input).toBeFocused();
      expect(await page.evaluate(()=>window.getSelection()?.toString())).toBe("t");
    }
    await page.keyboard.insertText("T");
    await expect(input).toHaveText("keep this drafT");
    api.enqueue({kind:"sse_text",chunks:["Resized once."]});
    await page.keyboard.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("Resized once.");
    expect(api.requests.filter(r=>r.method==="POST")).toHaveLength(1);
  });
});

test("16 · mobile raw slash and selected slash both keep read-only interview semantics", async ({ page }) => {
  await setup(page, async ({api}) => {
    await page.setViewportSize({ width: 390, height: 812 });
    const box = page.locator(".compose-wrap [contenteditable=true]").first();
    const question = page.getByRole("region", {name:/Grill-Me/});
    for (const pick of [false, true]) {
      api.enqueue({kind:"sse_text", chunks:[block]});
      await box.fill("/grill-me");
      const option = page.getByRole("option", {name: "/grill-me", exact:true});
      await expect(option).toBeVisible();
      if (pick) {
        await option.click();
        await expect(box.locator("[data-rover-ref=workbench]")).toBeVisible();
      }
      await page.locator(".compose-wrap").getByRole("button", {name:"Send", exact:true}).click();
      await expect(question).toBeVisible();
      const body = api.requests.at(-1)!.body;
      expect(JSON.stringify((body.messages as unknown[]).at(-1))).toContain("prover-question");
      expect(JSON.stringify(body.tools)).not.toContain("edit_file");
      await question.getByRole("button",{name:"Skip"}).click();
      await expect(question).toHaveCount(0);
    }
    expect(api.requests).toHaveLength(2);
  });
});

test("16 · phone review opens the turn diff and returns to the original conversation", async ({ page }) => {
  await setup(page, async ({api}) => {
    await page.setViewportSize({width:411, height:812});
    const box = page.locator(".compose-wrap [contenteditable=true]").first();
    const previous = Array.from({length:60}, (_, i)=>"Long discussion " + i).join("\n\n");
    api.enqueue({kind:"sse_text",chunks:[previous]});
    await box.fill("Discuss first");
    await box.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("Long discussion 59");
    api.enqueue(
      {kind:"sse_tool_call", id:"mobile_doc", name:"edit_file", args:{path:"README.md",content:"Mobile specific review.\n"}},
      {kind:"sse_text",chunks:["Mobile update finished."]},
    );
    await page.setViewportSize({width:411, height:454});
    await box.fill("Update readme");
    await box.press("Enter");
    await page.setViewportSize({width:411, height:812});
    await expect(page.locator(".thread-events")).toContainText("Mobile update finished.");
    const call = page.locator(".chat-call").filter({hasText:"README.md"});
    await expect(call).toContainText("Edit file");
    await expect(call.getByText("README.md",{exact:true})).toHaveCount(1);
    await expect(page.locator(".prediction-text")).toBeVisible();
    const review = page.locator(".turn-review .turn-open");
    await expect(review).toBeInViewport({ratio:1});
    await review.click();
    await expect(page.getByText(/^@@ -[0-9].*@@/).first()).toBeVisible();
    await expect(page.getByText("Mobile specific review.",{exact:false}).first()).toBeVisible();
    if (process.env.PRISM_EVIDENCE) await page.screenshot({path: join(process.env.PRISM_EVIDENCE, "mobile-diff.png")});
    await page.getByLabel("Mobile workspace tabs").getByRole("button", {name:"Chat & Approvals"}).click();
    await expect(page.locator(".thread-events")).toContainText("Mobile update finished.");
    await expect(box).toBeEditable();
  });
});

test("16 · a completed interview turn still protects a pending answer from desktop exit and upgrade",async({page})=>{
  await setup(page,async({host,threadId,api})=>{
    api.enqueue({kind:"sse_text",chunks:[block]});
    await host.rpcCall("thread.prompt",{threadId,text:"Keep me",mode:"plan",grillMe:true});
    const sheet=page.getByRole("region",{name:/Grill-Me/});
    await expect(sheet).toBeVisible();
    const status=()=>host.rpcCall<{busy:boolean;activeTurns:number;pendingDecisions:number;instance:string}>("engine.status");
    await expect.poll(async()=>(await status()).activeTurns).toBe(0);
    const engine=await status();
    expect(engine.busy).toBe(true);
    expect(engine.pendingDecisions).toBe(1);
    for(const upgrade of [false,true])await expect(host.rpcCall("engine.quit",{instance:engine.instance,force:false,upgrade})).rejects.toThrow(/work is still active/);
    api.enqueue({kind:"sse_text",chunks:["Continuing after upgrade check"]});
    await sheet.getByRole("button",{name:/Retail/}).click();
    await sheet.getByRole("button",{name:"Submit",exact:true}).click();
    await expect(page.getByText("Continuing after upgrade check",{exact:true})).toBeVisible();
    await expect.poll(async()=>(await status()).busy).toBe(false);
    expect((await status()).pendingDecisions).toBe(0);
  });
});
