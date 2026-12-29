import {expect, test, type Page} from "@playwright/test";
import {join} from "node:path";
import {withChat} from "../fixtures/chat";
import {startIsolatedProverd, pairDevice} from "../fixtures/proverd";
import {createTempGitRepo} from "../fixtures/gitRepo";

const reply=(text:string)=>({kind:"sse_text" as const,chunks:[text]});
type Source={threadId:string;worktreeId:string};
type Content={scope:string;revision:string;messages:{id:string;kind:string}[];content:string};
type Chat=Parameters<Parameters<typeof withChat>[1]>[0];
type Context=Chat&{remote:Chat["host"];source:Source;selection:Content};

async function twoHosts(page:Page,run:(ctx:Context)=>Promise<void>) {
  await withChat(page,async scope=>{
    const remote=await startIsolatedProverd();
    try {
      const repo=await createTempGitRepo(remote.home,"regional-reports");
      await remote.rpcCall("repo.add",{path:repo.path});
      const {worktrees:[wt]}=await remote.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
      const {profile}=await remote.rpcCall<{profile:{id:string}}>("provider.upsertProfile",{
        name:"Remote",protocol:"openai_compat",model:"fixture",apiKey:"test",baseUrl:scope.api.baseUrl,
      });
      const {thread}=await remote.rpcCall<{thread:{id:string}}>("thread.create",{
        title:"Regional notes",worktreeId:wt.id,provider:"api",profileId:profile.id,policy:"request_review",
      });
      const source={threadId:thread.id,worktreeId:wt.id};
      scope.api.enqueue(reply("Regional sales reached 108 units"));
      await remote.rpcCall("thread.prompt",{threadId:thread.id,text:"PRIVATE_USER_QUESTION"});
      const list=()=>remote.rpcCall<Content>("reference.preview",source);
      await expect.poll(async()=> (await list()).messages.length).toBe(2);
      const selection=await list();
      await page.addInitScript(({url,token,origin})=>{
        if(window.top!==window || location.origin!==origin)return;
        localStorage.setItem("prismrover.live.nodes",JSON.stringify([{key:"second",name:"Secondary",url}]));
        localStorage.setItem("prismrover.secure.token.second", JSON.stringify({ url, token }));
      },{url:remote.runtime.localHttpUrl,token:remote.token,origin:new URL(page.url()).origin});
      await page.reload();
      await page.locator(".session-row").getByText("Interaction tests",{exact:true}).click();
      await run({...scope,remote,source,selection});
    } finally {await remote.cleanup()}
  });
}

async function choose(page:Page) {
  const editor=page.locator(".compose-wrap [contenteditable=true]").first();
  await editor.fill("Compare @");
  const hosts=page.locator(".composer-options").getByRole("option").filter({hasText:"Choose a conversation"});
  await expect(hosts).toHaveCount(1);
  await hosts.first().click();
  const panel=page.locator(".project-reference");
  await panel.getByRole("textbox",{name:"Filter chats"}).fill("Regional");
  await panel.getByRole("button",{name:/Regional notes/}).click();
  await expect(panel).toContainText("Regional sales reached 108 units");
  await panel.getByRole("checkbox",{name:/PRIVATE_USER_QUESTION/}).uncheck();
  await expect(panel).toContainText("Both hosts must be online");
  await expect(panel).toContainText("Primary / fixture");
  await expect(panel.getByText("On demand")).toHaveCount(0);
  if(process.env.PRISM_EVIDENCE) await panel.screenshot({path:join(process.env.PRISM_EVIDENCE,"cross-host-"+page.viewportSize()?.width+".png")});
  await panel.getByRole("button",{name:"Attach chat"}).click();
  await expect(panel).toHaveCount(0);
  await expect(editor).toContainText("Regional notes");
  await editor.press("End");
  await page.keyboard.insertText(" to last year");
  return editor;
}

test("72 · explicitly relay only the selected messages at send, never future turns or route credentials",async({page})=>{
  await twoHosts(page,async({host,remote,source,api,threadId})=>{
    const editor=await choose(page);
    expect(await page.evaluate(()=>JSON.stringify(localStorage).includes("108 units"))).toBe(false);
    expect(JSON.stringify(await host.rpcCall("thread.events",{threadId}))).not.toContain("108 units");
    api.enqueue(reply("AFTER_REVIEW"));
    await remote.rpcCall("thread.prompt",{threadId:source.threadId,text:"FUTURE_REQUEST"});
    await expect.poll(async()=>(await remote.rpcCall<Content>("reference.preview",source)).messages.length).toBe(4);
    api.enqueue(reply("RELAY_TARGET_CONFIRMED"));
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText("RELAY_TARGET_CONFIRMED");
    const prompt=JSON.stringify(api.requests.at(-1)!.body.messages);
    expect(prompt).toMatch(/Compare.*Regional sales reached 108 units.*to last year/);
    expect(prompt).not.toMatch(/PRIVATE_USER_QUESTION|AFTER_REVIEW|FUTURE_REQUEST|ref_v1_/);
    const events=JSON.stringify(await host.rpcCall("thread.events",{threadId}));
    expect(events).toContain("108 units");
    for(const privateValue of [remote.token,host.token,source.threadId,source.worktreeId])
      expect(!prompt.includes(privateValue)&&!events.includes(privateValue)).toBe(true);
  });
});

test("72 · refuse transfer after a source permission change, preserve the original recipient draft",async({page})=>{
  await twoHosts(page,async({remote,api})=>{
    await page.setViewportSize({width:390,height:820});
    const editor=await choose(page);
    await pairDevice(remote,"Changed grant","view");
    await editor.press("Enter");
    await expect(page.getByText(/reselect|review again/i).first()).toBeVisible();
    await expect(editor).toContainText("Regional notes");
    await expect(editor).toContainText("to last year");
    expect(api.requests).toHaveLength(1);
  });
});

test("72 · no accidental scope expansion, queue, spoofed body, second use or cross-recipient dispatch",async({page})=>{
  await twoHosts(page,async({remote,api,host,source,selection,threadId,create})=>{
    const selected={...source,scope:selection.scope,sourceEvents:[selection.messages[0].id]};
    await expect(remote.rpcCall("reference.preview",{...selected,scope:"stale"})).rejects.toThrow();
    const {content,revision}=await remote.rpcCall<Content>("reference.preview",selected);
    expect(content).not.toContain("PRIVATE_USER_QUESTION");
    const confirm={threadId,deviceExcerpt:revision,confirmed:true};
    for(const invalid of [{confirmed:false},{deviceExcerpt:""},{preview:"anything"},{onDemand:true}])
      await expect(host.rpcCall("reference.authorize",{...confirm,...invalid})).rejects.toThrow();
    const approval=await host.rpcCall<{revision:string}>("reference.authorize",confirm);
    const att={type:"device_excerpt",refId:"device",label:"Device",sourceRevision:approval.revision,snippet:content};
    const prompt={threadId,text:"[[ref:device]]",attachments:[att]};
    await expect(host.rpcCall("desk.edit",{action:"queue",commandId:"queue",threadId,prompt})).rejects.toThrow(/direct send/i);
    await expect(host.rpcCall("thread.prompt",{...prompt,threadId:await create("Other")})).rejects.toThrow();
    await expect(host.rpcCall("thread.prompt",{...prompt,attachments:[{...att,snippet:"rewritten"}]})).rejects.toThrow();
    api.enqueue(reply("EXCERPT_ACCEPTED"));
    await host.rpcCall("thread.prompt",prompt);
    await expect(page.locator(".thread-events")).toContainText("EXCERPT_ACCEPTED");
    await expect(host.rpcCall("thread.prompt",prompt)).rejects.toThrow();
    expect(api.requests).toHaveLength(2);
  });
});
