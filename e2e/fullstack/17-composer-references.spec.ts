import { expect, test } from "@playwright/test";
import { pairDevice } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";
import { createTempGitRepo } from "../fixtures/gitRepo";

type Chat = Parameters<Parameters<typeof withChat>[1]>[0];
const say = (s: string) => ({kind:"sse_text" as const, chunks:[s]});

async function source({host, api, create}: Chat) {
  const repo = await createTempGitRepo(host.home, "analysis-source");
  await host.rpcCall("repo.add", {path: repo.path});
  const {worktrees} = await host.rpcCall<{worktrees:{id:string;path:string}[]}>("worktree.list");
  const worktreeId = worktrees.find(w => w.path === repo.path)!.id;
  const threadId = await create("Forecast notes", {worktreeId});
  api.enqueue(say("MANUALLY_SELECTED"));
  await host.rpcCall("thread.prompt", {threadId, text:"NOT_FOR_RECIPIENT"});
  const preview = async () => (await host.rpcCall<{messages:{id:string;text:string;turn:number}[]}>(
    "reference.preview", {worktreeId, threadId})).messages;
  await expect.poll(async () => (await preview()).length).toBe(2);
  return {worktreeId, threadId, messages:await preview()};
}

test("17 · a reference is scoped to the reviewed text, recipient and one accepted turn", async ({page}) => {
  await withChat(page, async scope => {
    const {host, api, threadId, create} = scope;
    const src = await source(scope);
    const [answer, question] = src.messages;
    expect(answer.text).toBe("MANUALLY_SELECTED");
    await expect(host.rpcCall("reference.preview", {threadId:src.threadId})).rejects.toThrow();
    const grant = {threadId, sourceThread:src.threadId, sourceId:src.worktreeId,
      sourceEvents:[answer.id], preview:"[1 · Assistant]\nMANUALLY_SELECTED", confirmed:true};
    const att = {type:"project", refId:"selection", label:"Selected", sourceThread:src.threadId,
      sourceId:src.worktreeId, sourceEvents:[answer.id], snippet:"CLIENT_FORGED"};
    const prompt = {text:"BEFORE [[ref:selection]] AFTER", threadId};
    await expect(host.rpcCall("thread.prompt", {...prompt,attachments:[att]})).rejects.toThrow(/permission_changed/);
    for (const invalid of [{preview:"changed"}, {confirmed:false}, {sourceEvents:[question.id]}, {sourceId:"missing"}]) {
      await expect(host.rpcCall("reference.authorize", {...grant, ...invalid})).rejects.toThrow();
    }
    const {revision} = await host.rpcCall<{revision:string}>("reference.authorize",grant);
    const approved = {...att, sourceRevision:revision};
    await expect(host.rpcCall("thread.prompt", {...prompt, attachments:[{...approved, sourceEvents:[question.id]}]})).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt", {...prompt, threadId:await create("Unselected"), attachments:[approved]})).rejects.toThrow();
    api.enqueue(say("RECEIVED_ONCE"));
    const message = {...prompt, requestId:"snapshot-01", attachments:[approved]};
    await host.rpcCall("thread.prompt",message);
    await host.rpcCall("thread.prompt",message);
    await expect(page.locator(".thread-events")).toContainText("RECEIVED_ONCE");
    await expect(host.rpcCall("thread.prompt",{...message,requestId:"duplicate-02"})).rejects.toThrow(/permission_changed|reference_stale/);
    expect(api.requests).toHaveLength(2);
    const payload = JSON.stringify((api.requests[1].body.messages as unknown[]).at(-1));
    expect(payload).toMatch(/BEFORE.*MANUALLY_SELECTED.*AFTER/);
    expect(payload).not.toMatch(/NOT_FOR_RECIPIENT|CLIENT_FORGED|\[\[ref:/);
    expect(payload).not.toContain(revision);
  });
});

test("17 · @ searches sessions inline and sends only the checked snapshot in document order", async ({page}) => {
  await withChat(page, async scope => {
    const {api, create} = scope;
    await source(scope);
    await create("Same repo sibling");
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests", {exact:true}).click();
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Find @Same");
    await expect(page.getByRole("option", {name:/Same repo sibling/})).toBeVisible();
    await editor.fill("Summarize @Forecast");
    await page.getByRole("option", {name:/Forecast notes/}).click();
    const panel = page.locator(".project-reference");
    await expect(panel).toContainText("MANUALLY_SELECTED");
    await panel.getByRole("checkbox", {name:/NOT_FOR_RECIPIENT/}).uncheck();
    await panel.getByRole("button", {name:"Attach chat"}).click();
    await expect(panel).toHaveCount(0);
    await expect(editor).toContainText("Forecast notes");
    await editor.press("End");
    await page.keyboard.insertText(" in English");
    api.enqueue(say("VERIFIED_SNAPSHOT"));
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("VERIFIED_SNAPSHOT");
    const prompt = JSON.stringify((api.requests.at(-1)!.body.messages as unknown[]).at(-1));
    expect(prompt).toMatch(/Summarize.*MANUALLY_SELECTED.*in English/);
    expect(prompt).not.toContain("NOT_FOR_RECIPIENT");
  });
});

test("17 · use and expand a managed skill, keep literal shell variables, never auto-send", async ({page}) => {
  await withChat(page, async ({host,api}) => {
    await host.rpcCall("skill.install",{
      sourceKind:"inline", id:"weekly-check", name:"Weekly", description:"Review weekly results", scope:"global",
      content:"List the total.\nShow the <b>literal</b> units.",
    });
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests", {exact:true}).click();
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    const literal = "Check $PATH for $100";
    await editor.fill(literal);
    await expect(page.locator(".composer-options")).toHaveCount(0);
    await editor.press("End");
    await page.keyboard.insertText(" and $weekly");
    await expect(page.getByRole("option", {name:"$weekly-check"})).toBeVisible();
    await editor.press("Enter");
    await expect(editor.locator('[data-rover-ref="skill"]')).toContainText("weekly-check");
    await page.keyboard.insertText("with :weekly");
    await page.getByRole("option", {name:":weekly-check"}).click();
    await expect(editor).toContainText("List the total.");
    await expect(editor).toContainText("<b>literal</b>");
    await expect(editor.locator("b")).toHaveCount(0);
    expect(api.requests).toHaveLength(0);
    // P2-06. Plain money and environment variables survive a shelf exchange,
    // serialization and prompt editing without becoming executable tags.
    const checkTags=async()=>{
      await expect(editor.locator("[data-rover-ref]")).toHaveCount(1);
      await expect(editor.locator('[data-rover-ref="skill"]')).toContainText("weekly-check");
      await expect(editor).toContainText(literal);
      await expect(editor).toHaveText(/\$PATH.*\$100.*weekly-check.*List the total/s);
    };
    await checkTags();
    await editor.press("Control+Shift+s");
    await page.getByRole("button",{name:"Open prompt stash"}).click();
    await page.getByRole("button",{name:/Check \$PATH/}).click();
    await checkTags();
    api.enqueue(say("SKILL_SENT"));
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("SKILL_SENT");
    await expect(page.locator('.thread-events [data-rover-ref="skill"]')).toHaveCount(1);
    await expect(page.locator(".thread-events")).toContainText(literal);
    const sent=page.locator(".sent-prompt").first();
    await sent.hover();
    await sent.getByLabel("Edit prompt").click();
    await checkTags();
    await page.reload();
    await checkTags();
    expect(api.requests).toHaveLength(1);
  });
});

const reader = "read_conversation_selection";

test("17 · preview on demand and read only one range in this turn, with no capability or transcript replay", async ({page}) => {
  await withChat(page, async (scope) => {
    const {host, api, threadId} = scope;
    const src = await source(scope);
    await page.reload();
    await page.locator(".session-row").getByText("Interaction tests", {exact:true}).click();
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Compare @Forecast");
    await page.getByRole("option", {name:/Forecast notes/}).click();
    const panel = page.locator(".project-reference");
    await expect(panel.getByRole("button",{name:"On demand"})).toHaveAttribute("aria-pressed","true");
    await panel.getByRole("button",{name:"Snapshot"}).click();
    await expect(panel).toContainText("Send selected text");
    await panel.getByRole("checkbox", {name:/NOT_FOR_RECIPIENT/}).uncheck();
    await panel.getByRole("button",{name:"On demand"}).click();
    if (process.env.PRISM_EVIDENCE) await panel.screenshot({path:process.env.PRISM_EVIDENCE+"/reference-reader.png"});
    await panel.getByRole("button", {name:"Attach chat"}).click();
    await expect(editor).toContainText("On demand");
    await editor.press("End");
    await page.keyboard.insertText(" when needed");
    let first = true;
    api.setHandler(({body})=>{
      if (!first) return say("RANGE_RECEIVED");
      first = false;
      const text=String((body.messages as {content:string}[]).at(-1)?.content);
      const handle=/"handle":"([^"]+)"/.exec(text)?.[1] ?? "missing";
      return {kind:"sse_tool_call",name:reader,args:{handle,first:1,count:1}};
    });
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("RANGE_RECEIVED");
    const request = api.requests[1].body;
    const before = JSON.stringify(request.messages);
    expect(before).toMatch(/Compare.*"?.*read_conversation_selection.*when needed/);
    expect(before).not.toMatch(/MANUALLY_SELECTED|NOT_FOR_RECIPIENT|Forecast notes|ref_v1_/);
    expect(before).not.toContain(src.threadId);
    expect(JSON.stringify(request.tools)).toContain(reader);
    const response = JSON.stringify((api.requests[2].body.messages as unknown[]).at(-1));
    expect(response).toContain("MANUALLY_SELECTED");
    expect(response).not.toMatch(/NOT_FOR_RECIPIENT|ref_v1_/);
    const events = JSON.stringify(await host.rpcCall("thread.events", {threadId}));
    expect(events).toContain(reader);
    expect(events).not.toMatch(/MANUALLY_SELECTED|NOT_FOR_RECIPIENT|ref_v1_/);
    api.setHandler(()=>say("NEXT_PRIVATE_TURN"));
    await host.rpcCall("thread.prompt", {threadId,text:"Continue"});
    await expect(page.locator(".thread-events")).toContainText("NEXT_PRIVATE_TURN");
    expect(JSON.stringify(api.requests.at(-1)!.body)).not.toMatch(/MANUALLY_SELECTED|NOT_FOR_RECIPIENT|read_conversation_selection|ref_v1_/);
  });
});

test("17 · bind reference mode and actor, revalidate the source between reads and close stale ranges", async ({page}) => {
  await withChat(page, async (scope) => {
    const {host, api, threadId} = scope;
    const peer = await pairDevice(host,"Reader");
    const src = await source(scope);
    const range = {sourceId:src.worktreeId, sourceThread:src.threadId, sourceEvents:[src.messages[0].id], onDemand:true};
    const {revision} = await host.rpcCall<{revision:string}>("reference.authorize", {
      ...range, threadId, preview:"[1 · Assistant]\nMANUALLY_SELECTED", confirmed:true,
    });
    const att = {...range,type:"project",refId:"one",sourceRevision:revision,label:"Selection"};
    const prompt = {threadId,text:"Only if useful [[ref:one]]",attachments:[att]};
    await expect(peer.call("thread.prompt",prompt)).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt",{...prompt,attachments:[{...att,onDemand:false}]})).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt",{...prompt,attachments:[{...att,snippet:"substitute"}]})).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt",{...prompt,attachments:[att,{...att,refId:"two"}]})).rejects.toThrow();
    let release!:()=>void;
    const latch = new Promise<void>(resolve=>{release=resolve});
    api.enqueue(
      {kind:"sse_tool_call",id:"out-of-range",name:reader,args:{handle:"one",first:2,count:1}},
      {kind:"sse_tool_call",id:"stale",name:reader,args:{handle:"one",first:1,count:1},waitBeforeEmit:latch},
      say("HANDLED_STALE"),
    );
    try {
      await host.rpcCall("thread.prompt",prompt);
      await expect.poll(()=>api.requests.length).toBe(3);
      await host.rpcCall("desk.edit",{action:"trash",threadId:src.threadId,confirm:true});
    } finally {release();}
    await expect(page.locator(".thread-events")).toContainText("HANDLED_STALE");
    for (const req of api.requests.slice(2)) {
      const message=JSON.stringify((req.body.messages as unknown[]).at(-1));
      expect(message).toContain("Selection unavailable");
      expect(message).not.toMatch(/MANUALLY_SELECTED|NOT_FOR_RECIPIENT/);
    }
  });
});

test("17 · removing a file and undoing restores its snapshot, redo removes it and undo sends it only once", async ({page})=>{
  await withChat(page, async ({api})=>{
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("看看这个文件 ");
    await editor.press("End");
    await page.locator(".compose-wrap input[type=file]").setInputFiles({
      name:"draft.txt",mimeType:"text/plain",buffer:Buffer.from("PAYLOAD_551"),
    });
    const tag = editor.locator("[data-rover-ref=external]");
    await expect(tag).toBeVisible();
    await expect(page.locator(".prompt-box .danger")).toHaveCount(0);
    await tag.getByLabel("Remove draft.txt").click();
    await expect(tag).toHaveCount(0);
    await editor.press("Control+z");
    await expect(tag).toBeVisible();
    await editor.press("Control+Shift+z");
    await expect(tag).toHaveCount(0);
    await editor.press("Control+z");
    await expect(tag).toBeVisible();
    api.enqueue(say("GOT_FILE"));
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("GOT_FILE");
    const data=JSON.stringify(api.requests[0].body.messages);
    expect(data).not.toContain("[[ref:");
    expect(data.match(/PAYLOAD_551/g)).toHaveLength(1);
  });
});


test("17 · a delayed catalogue cannot offer the previous conversation's commands in the next one", async ({page})=>{
  let target = "";
  const waiting:(()=>void)[]=[];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client=>{
    const server=client.connectToServer(), calls=new Map<unknown,string>();
    client.onMessage(raw=>{
      const req=JSON.parse(raw.toString());
      if(req.method==="agent.listCommands" && req.params?.threadId)calls.set(req.id,req.params.threadId);
      server.send(raw);
    });
    server.onMessage(raw=>{
      const reply=JSON.parse(raw.toString()), id=calls.get(reply.id);
      if(!id || !reply.result?.commands){client.send(raw);return;}
      calls.delete(reply.id);
      reply.result.commands.push({category:"skill",provider:"api",name:id===target?"/current-repo":"/private-repo",description:"Fixture"});
      const send=()=>client.send(JSON.stringify(reply));
      if(id===target)waiting.push(send);else send();
    });
  });
  await withChat(page, async ({create,api})=>{
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    const first = page.getByRole("option",{name:"$private-repo"});
    await editor.fill("$");
    await expect(first).toBeVisible();
    await editor.press("Escape");
    target=await create("Other scope");
    await page.locator(".session-row").getByText("Other scope",{exact:true}).click();
    await expect.poll(()=>waiting.length).toBeGreaterThan(0);
    await editor.fill("$");
    await expect(first).toHaveCount(0,{timeout:900});
    for(const send of waiting.splice(0))send();
    await expect(page.getByRole("option",{name:"$current-repo"})).toBeVisible();
    await expect(first).toHaveCount(0);
    expect(api.requests).toEqual([]);
  });
});


test("17 · long inline filenames keep one hit box and a reachable remove control when the chat narrows",async({page})=>{
  await withChat(page,async({api})=>{
    const editor=page.locator(".compose-wrap [contenteditable=true]").first();
    const name="2026-"+ "每月销售额校对-".repeat(7)+"summary.txt";
    await editor.fill("请对比之前的月报和这份文件 ");
    await editor.press("End");
    await page.locator(".compose-wrap input[type=file]").setInputFiles({
      name,mimeType:"text/plain",buffer:Buffer.from("sample local data"),
    });
    const tag=editor.locator("[data-rover-ref=external]");
    await expect(tag).toHaveAttribute("title",name);
    for (const width of [1056, 390, 320]){
      await page.setViewportSize({width,height:750});
      await expect(tag).toBeVisible();
      await expect.poll(()=>tag.evaluate(node=>{
        const parent=node.closest("[contenteditable=true]")!.getBoundingClientRect();
        const rect=node.getBoundingClientRect();
        const remove=node.querySelector("[data-rover-ref-remove]")!.getBoundingClientRect();
        return node.getClientRects().length===1&&rect.left>=parent.left-1&&rect.right<=parent.right+1
          &&remove.width>0&&remove.right<=rect.right+1;
      })).toBe(true);
    }
    await tag.getByLabel("Remove "+name).click();
    await expect(tag).toHaveCount(0);
    await expect(editor).toContainText("请对比之前");
    expect(api.requests).toHaveLength(0);
  });
});


test("17 · a stray extension snapshot cannot be accepted, queued or delivered as ordinary text", async({page})=>{
  await withChat(page, async({threadId,host,api})=>{
    const {thread}=await host.rpcCall<{thread:{worktreeId:string}}>("thread.get",{threadId});
    const prompt={threadId,text:"No explicit references",context:{
      workspaceId:thread.worktreeId,threadId,values:{"unknown.unselected":{id:"not-selected"}},
    }};
    for(const payload of [{...prompt,context:{...prompt.context,values:{}}},prompt]){
      await expect(host.rpcCall("thread.prompt",payload)).rejects.toThrow(/reference|context/i);
      await expect(host.rpcCall("desk.edit",{action:"queue",threadId,prompt:payload})).rejects.toThrow(/reference|context/i);
    }
    expect(api.requests).toHaveLength(0);
    expect((await host.rpcCall<{thread:{turnCount:number}}>("thread.get",{threadId})).thread.turnCount).toBe(0);
    expect(JSON.stringify(await host.rpcCall("thread.list"))).not.toContain("not-selected");
  });
});

