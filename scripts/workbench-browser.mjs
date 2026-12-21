// Run from the project root. No user data or host processes are needed.
import { createServer } from "vite";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_PATH || "playwright",
);
const root = resolve("apps/web");
const server = await createServer({
  root,
  cacheDir: resolve(root, "node_modules/.vite-workbench"),
  server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [
    {
      name: "workbench-fixture",
      configureServer(vite) {
        vite.middlewares.use("/preview-test", (_req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end('<h1>Local service</h1><input aria-label="Test state">');
        });
      },
      enforce: "pre",
      load(id) {
        if (id !== resolve(root, "src/main.tsx")) return;
        return `
        import {createRoot} from "react-dom/client";
        import {useState} from "react";
        import {QuitDialog} from "./components/modals/QuitDialog";
        function QuitTest(){
          const [open,setOpen]=useState(false);
          return <><button onClick={()=>setOpen(true)}>Quit fixture</button>
          {open && <QuitDialog request={{nodeId:"local",instance:"one",busy:true,remote:true}} cancel={()=>setOpen(false)} finish={async force=>{window.calls.push(["exit",force]);setOpen(false)}}/>}</>
        }
        import {useDocuments} from "./store/documents";
        window.documents=useDocuments;
        import {InspectorPane} from "./components/inspector/InspectorPane";
        function TestPanel(){
          const visible=store(s=>s.showTestPanel);
          if(!visible)return null;
          return <aside style={{position:"fixed",inset:0,zIndex:99,background:"white"}}><InspectorPane/></aside>
        }
        import {AutomationPanel} from "./components/Automation";
        import {MainCanvas} from "./components/canvas/MainCanvas";
        import {MobileBottomTabs} from "./components/mobile/MobileBottomTabs";
        import {MobileApprovalBanner} from "./components/mobile/MobileApprovalBanner";
        import {NewWorktreeModal} from "./components/modals/NewWorktreeModal";
        import {useWorkbenchStore as store} from "./store/useWorkbenchStore";
        import {AppearanceRoot} from "./theme/AppearanceRoot";
        import "./styles/index.css";

        const thread = {
          id:"thread", worktreeId:"wt", provider:"api", model:"test-model",
          title:"New message", status:"idle", turnCount:1, policy:"auto"
        };
        const files = ["client/index.ts", "server/index.ts", ...Array.from({length:24}, (_,i) => "file-"+i+".ts")];
        const permission = {
          id:"approval",threadId:"thread",status:"pending",actionKind:"shell",
          title:"Approve command",command:"echo workbench",source:"native"
        };
        const question = {
          id:"request",threadId:"thread",title:"Choose",source:"grill_me",status:"pending",
          questions:[{id:"q1",prompt:"Which format?",options:[{id:"a",label:"JSON（推荐）",recommended:true}],multiSelect:false}]
        };
        window.calls = [];
        window.update = store.setState;
        window.workbench = store;
        window.approval = permission;
        window.question = question;
        store.setState({
          locale:"en", activeNodeId:"host", activeThreadId:"thread", activeWorktreeId:"wt",
          threads:[thread], worktrees:[{id:"wt",repoId:"second",branch:"develop"}],
          nodes:[{id:"host",name:"local"}],
          repos:[{id:"first",name:"First",defaultBranch:"main"},
            {id:"second",name:"Second",defaultBranch:"develop",config:{worktree:{setupCommands:["echo test"]}}}],
          agents:[{id:"api",label:"API",available:true,supportsModel:true,supportsPolicy:true}],
          threadEvents: {thread:[{id:"e1",kind:"user_message",payload:{text:"path/".repeat(90)}}]},
          refreshAgentCommands:async()=>{},
          searchWorktreeFiles:async query=>files.filter(path=>path.includes(query)).map(path=>({path})),
          sendPrompt:async(...args)=>{window.calls.push(["prompt", ...args]);return true},
          resolvePermission:async(...args)=>{window.calls.push(["permission", ...args])},
          answerQuestion:async(...args)=>{window.calls.push(["answer", ...args])},
          setThemePreference:()=>{},
          transport:{on:()=>()=>{},call:async(method,params)=>{
            window.calls.push([method,params]);
            if(method==="automation.run"){
              if(params.op==="capabilities")return {browser:true,computer:false};
              if(params.op==="status")return {authorized:true,remainingSec:745,revision:1};
              return {title:"Sample",image:window.fixtureImage,items:[{label:"Find",id:"find",fill:true,rect:[.2,.2,.5,.2]}]};
            }
            if(method==="fs.searchFiles")return {files:Array.from({length:80},(_,i)=>({path:"tests/feature_"+i+"/smoke_"+i+".py"}))};
            if(method==="reference.preview")return {messages:params.threadId === "empty"?[]:
              Array.from({length:params.before ? 2:30},(_,i)=>{
                const n=(params.before||33)-1-i;
                return {id:"msg"+n,eventId:n,kind:n%2?"user_message":"assistant_message",turn:Math.ceil(n/2),
                  text:(n%2?"Question ":"Answer ")+n}
              })};
            if(method==="checkpoint.diff")return {files:[{path:"src/a.ts",additions:1,deletions:0}],worktreeId:"wt"};
            if(method==="worktree.create")return {worktree:{id:"new-tree"}};
            throw new Error("Agent offline");
          }},
          refreshAll:async()=>{},
          selectWorktree:async(id,overview)=>{window.calls.push(["select",id,overview])},
          showToast:(message,kind)=>window.calls.push([kind,message]),
        });
        createRoot(document.getElementById("root")).render(<AppearanceRoot>
          <div className="flex h-dvh flex-col overflow-hidden">
            <button className="mobile-header" id="outside">Outside</button>
            <QuitTest/><MobileApprovalBanner/>
            <MainCanvas/><AutomationPanel/><TestPanel/>
            <MobileBottomTabs/>
            <NewWorktreeModal/>
          </div>
        </AppearanceRoot>);
      `;
      },
    },
  ],
});

let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 320, height: 520 } });
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(server.resolvedUrls.local[0]);
  const update = (changes) =>
    page.evaluate((changes) => window.update(changes), changes);
  const box = page.getByLabel("Message", { exact: true });
  const list = page.getByRole("listbox");
  const calls = () => page.evaluate(() => window.calls);
  await box.waitFor();
  const shot = async (name) => {
    if (process.env.ROVER_SNAPSHOTS)
      await page.screenshot({
        path: resolve(process.env.ROVER_SNAPSHOTS, name + ".png"),
      });
  };
  await update({
    agentCommands: [
      {
        name: "/plan",
        category: "skill",
        provider: "api",
        description: "Test plan",
      },
    ],
  });
  await page.evaluate(()=>{
    const c=document.createElement("canvas");c.width=320;c.height=150;
    const ctx=c.getContext("2d");ctx.fillStyle="#fff";ctx.fillRect(0,0,320,150);
    ctx.fillStyle="#222";ctx.fillText("Find",78,48);window.fixtureImage=c.toDataURL("image/jpeg").split(",")[1];
  });
  await update({canManageAgents:true});
  await page.getByLabel("Automation",{exact:true}).click();
  const panel=page.locator(".auto-panel");
  await panel.getByText("Computer Use",{exact:true}).click();
  await panel.getByText(/Window control requires/).waitFor();
  await panel.getByText("Browser Use",{exact:true}).click();
  await panel.getByRole("checkbox").check();
  await panel.getByText("Start isolated preview").click();
  await panel.getByLabel("Select Find").click();
  assert(!(await calls()).some(([m,a])=>m==="automation.run"&&a.op==="click"));
  await shot("control-small");
  await page.setViewportSize({width:1366,height:810});
  await panel.getByText("Expand",{exact:true}).click();
  await shot("control-full");
  await panel.getByText("Revoke",{exact:true}).click();
  await panel.getByText("Revoke",{exact:true}).waitFor({state:"hidden"});
  await panel.getByText("Stop",{exact:true}).click();
  await panel.getByLabel("Close",{exact:true}).click();
  await update({canManageAgents:false});
  await page.evaluate(()=>{window.calls=[]});
  // A landscape phone after the status bar and IME consume most of its height.
  await page.setViewportSize({ width: 800, height: 100 });
  await box.fill("Rotation draft");
  const send = page.locator(".compose-send .wb-send");
  const visibleInViewport = async (locator) => locator.evaluate((el) => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return width > 0 && height > 0 && x >= 0 && y >= 0 &&
      x + width <= innerWidth && y + height <= innerHeight &&
      el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  });
  assert(await visibleInViewport(send), "IME obscures send button");
  await box.press("End");
  await box.pressSequentially(" /");
  await list.waitFor();
  assert(await visibleInViewport(list.getByRole("option").first()), "IME obscures command");
  await shot("landscape-keyboard");
  await box.press("Escape");
  await box.fill("");
  await page.setViewportSize({width: 800, height: 340});
  const originalEvents = await page.evaluate(() => window.workbench.getState().threadEvents);
  await page.evaluate(() => window.update((s) => ({ threadEvents:{thread:[]}, threads:[{...s.threads[0],turnCount:0}]})));
  await page.locator(".empty-chat").waitFor();
  assert(await visibleInViewport(page.locator(".empty-chat .tool-links button").last()), "landscape starter overflows");
  await page.evaluate((threadEvents) => window.update((s) => ({ threadEvents, threads:[{...s.threads[0],turnCount:1}]})), originalEvents);
  for (const width of [320, 1366]) {
    await page.setViewportSize({ width, height: width === 320 ? 550 : 800 });
    await box.fill("这是什么项目");
    const initialBox = await page.locator(".prompt-box").boundingBox();
    await box.press("End");
    await page.keyboard.type(" /pl");
    const option = list.getByRole("option", { name: "/plan" });
    await option.waitFor({ timeout: 2000 });
    const rect = await list.boundingBox();
    const anchor = await page.locator(".prompt-box").boundingBox();
    assert(rect.y + rect.height <= anchor.y - 5 && rect.y >= 0);
    assert(Math.abs(initialBox.height - anchor.height) < 2);
    assert.equal(await page.locator(".prompt-box [role=listbox]").count(), 0);
    await shot("inline-" + width);
    await box.press("Enter");
    assert.equal((await box.innerText()).trim(), "这是什么项目 plan");
    assert.equal(await box.locator("[data-rover-ref=skill]").count(), 1);
    assert.equal((await calls()).length, 0);
    await box.fill("");
    await box.pressSequentially("+ ");
    assert.equal(await box.locator("li").count(), 1);
    await box.press("Backspace");
    assert.equal(await box.locator("li").count(), 0);
    assert.equal((await box.innerText()).trim(), "");
  }
  await update({
    worktrees: [
      { id: "wt", repoId: "second", branch: "develop" },
      { id: "source", repoId: "first", branch: "main", status: "ready" },
    ],
  });
  await page.evaluate(() => window.update({threads:[...window.workbench.getState().threads,
    {id:"source-chat",worktreeId:"source", title:"Architecture", updatedAt:"2026-12-20"},
    {id:"empty",worktreeId:"source", title:"Empty", updatedAt:"2026-12-19"}]}));
  for (const width of [1366, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 580 : 810 });
    await box.fill("标题与格式");
    await box.press("Control+a");
    const toolbar = page.getByRole("toolbar", { name: "Formatting" });
    await toolbar.getByLabel("Bold").click();
    await toolbar.getByLabel("Italic").click();
    await box.locator("strong em, em strong").waitFor();
    await shot("format-" + width);
    await toolbar.getByText("Text", { exact: true }).click();
    await toolbar.getByText("Heading 2").click();
    await box.locator("h2").waitFor();
    await toolbar.getByLabel("Link", { exact: true }).click();
    const url = toolbar.getByLabel("URL");
    await url.fill("javascript:alert(1)");
    await url.press("Enter");
    await toolbar.getByRole("alert").waitFor();
    await url.fill("https://example.com/guide");
    await url.press("Enter");
    await box.locator("a[href='https://example.com/guide']").waitFor();
    await box.press("ArrowRight");
    await box.press("Enter");
    await page.waitForFunction(() => window.calls.at(-1)?.[0] === "prompt");
    const markdown = (await calls()).at(-1)[1];
    assert.match(markdown, /^## .*标题与格式/);
    assert(
      markdown.includes("https://example.com/guide") &&
        markdown.includes("***"),
    );
    await update({
      threadEvents: {
        thread: [
          {
            id: "formatted",
            kind: "user_message",
            turn: 1,
            payload: { text: markdown },
          },
        ],
      },
    });
    await page.locator(".sent-prompt h2 a").waitFor();
    await page.locator(".sent-prompt").getByLabel("Edit prompt").click();
    await box.locator("h2 a").waitFor();
    await box.locator("h2 strong").waitFor();
    await box.locator("h2 em").waitFor();
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await box.pressSequentially("# ");
    await box.locator("h1").waitFor();
    assert.equal(await list.count(), 0);
    await box.press("Backspace");
    await box.fill("#");
    assert.equal(await list.count(),0);
    await box.fill("$");
    await list.waitFor();
    assert.equal(await page.getByRole("dialog").count(),0);
    assert(await box.evaluate(el=>el===document.activeElement));
    await box.press("Escape");
    await list.waitFor({state:"hidden"});
    assert.equal((await box.innerText()).trim(), "$");
    await box.fill("价格$");
    await page.keyboard.insertText("50");
    await list.waitFor({state:"hidden"});
    assert.equal((await box.innerText()).trim(), "价格$50");
    await box.fill("$");
    await box.press("Space");
    await list.waitFor({state:"hidden"});
    await box.fill("$50");
    assert.equal(await list.count(),0);
    await box.fill("参考$Fi");
    const architecture=list.getByRole("option", {name:/First · Architecture/});
    await architecture.waitFor();
    await shot("project-menu-"+width);
    if(width===1366) await box.press("Enter");
    else await architecture.click();
    const chat = page.locator(".ref-chat");
    await chat.waitFor();
    assert.equal(await chat.locator("input:checked").count(),2);
    const reference = page.locator(".project-reference");
    assert.equal(await page.getByRole("dialog").count(),0);
    const popupBox=await reference.boundingBox(), promptBox=await page.locator(".prompt-box").boundingBox();
    assert(popupBox.y+popupBox.height <= promptBox.y || popupBox.y >= promptBox.y+promptBox.height);
    await reference.getByLabel("Back to chats").click();
    await list.getByRole("option", {name:/First · Empty/}).click();
    await page.getByText("No messages to reference yet.").waitFor();
    await reference.getByLabel("Back to chats").click();
    await architecture.click();
    await page.getByText("Last 3 turns").click();
    assert.equal(await chat.locator("input:checked").count(),6);
    assert.equal(await page.locator(".project-reference input[type=search]").count(),0);
    await shot("references-" + width);
    await page.getByText("Last turn").click();
    await chat.getByText("Load earlier messages").click();
    await chat.getByText("Question 1",{exact:false}).last().waitFor();
    await chat.locator("label").filter({hasText:/Question 1$/}).click();
    await page.getByText("Attach chat").click();
    await box.locator("[data-rover-ref=project]").waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "textbox");
    assert(!(await box.innerText()).includes("$Fi"));
    await page.keyboard.insertText("继续");
    await box.press("Enter");
    await page.waitForFunction(() => window.calls.at(-1)?.[0]==="prompt");
    const request=(await calls()).at(-1);
    assert.match(request[1],/^参考\[\[ref:[a-z0-9]+\]\]\s*继续$/);
    const [ref]=request[3];
    assert.deepEqual(ref.sourceEvents,["msg1","msg31","msg32"]);
    assert.equal(ref.sourceThread,"source-chat");
    assert.equal(ref.sourcePath,undefined);
    assert.equal(ref.snippet,"[1 · User]\nQuestion 1\n\n[16 · User]\nQuestion 31\n\n[16 · Assistant]\nAnswer 32");
    assert(!(await calls()).some(([method,params])=>method==="fs.searchFiles" && params.worktreeId==="source"));
    await box.fill("");
  }
  await update({
    worktrees: [{ id: "wt", repoId: "second", branch: "develop" }],
  });
  await page.evaluate(() => {
    window.calls.length = 0;
  });
  await page.setViewportSize({ width: 1366, height: 800 });
  // ProseMirror treats a jump to position 0 within 200ms of a modal
  // returning focus as a browser selection reset. Exercise Home after that guard.
  await box.fill("前文 后文");
  await page.waitForTimeout(220);
  await box.press("Home");
  await box.press("ArrowRight");
  await box.press("ArrowRight");
  await page.keyboard.type("/grill-me");
  await list.getByRole("option", { name: "/grill-me" }).click();
  assert.match(await box.innerText(), /前文Grill-Me\s+后文/);
  await box.press("Enter");
  const sent = (await calls())[0];
  assert.equal(sent[4], true);
  assert.match(sent[1], /前文!grill-me\s+后文/);
  await box.fill("https://example.invalid/path");
  assert.equal(await list.count(), 0);
  await box.fill("");
  await update({
    threadEvents: {
      thread: [
        {
          id: "u1",
          kind: "user_message",
          turn: 1,
          payload: { text: "这是什么项目 /grill-me" },
        },
        {
          id: "a1",
          kind: "assistant_message",
          turn: 1,
          payload: {
            text: "^[[200~[Handoff Context]\nRecent turns: FEEDBACK_ECHO",
          },
        },
        {
          id: "a2",
          kind: "assistant_message",
          turn: 2,
          payload: {
            text: "^[[200~[Mode: Plan only — test]\nFEEDBACK_ECHO^[[201~\nActual reply.",
          },
        },
        {
          id: "c1",
          kind: "checkpoint",
          turn: 2,
          payload: {
            checkpoint: {
              id: "cp",
              turn: 2,
              threadId: "thread",
              worktreeId: "wt",
              filesChanged: 1,
              additions: 1,
              deletions: 0,
              summary: "test",
            },
          },
        },
      ],
    },
  });
  await page.getByText("Actual reply.", { exact: true }).waitFor();
  assert(
    !(await page.locator(".thread-events").innerText()).includes(
      "FEEDBACK_ECHO",
    ),
  );
  const savedEvents=await page.evaluate(()=>window.workbench.getState().threadEvents);
  await update({showTestPanel:true,inspectorOpen:true,inspectorTab:"files",threadEvents:{thread:[
    {kind:"user_message",id:"ask",turn:1,payload:{mode:"plan",text:"!grill-me",grillMe:true}},
    {kind:"assistant_message",id:"re",turn:1,payload:{text:"Leaked history"}},
    {kind:"user_message",id:"ask2",turn:2,payload:{mode:"plan",text:"plan"}},
    {kind:"assistant_message",id:"re2",turn:2,payload:{text:"Question, not a plan"}}
  ]}});
  const stage = page.locator(".document-stage");
  await stage.locator(".panel-tools").waitFor();
  assert.equal(await stage.locator(".panel-tools button").count(),3);
  assert.equal(await page.locator(".chat-plan-link").count(),0);
  assert.equal(await stage.getByTitle("Plan",{exact:true}).count(),0);
  assert(!/Leaked history|Question, not a plan/.test(await stage.innerText()));
  await update({threadEvents:{thread:[
    {kind:"plan",id:"first",turn:3,payload:{title:"Draft",steps:[{id:"1",title:"Old",status:"pending"}]}},
    {kind:"plan",id:"next",turn:3,payload:{title:"Build",steps:[{id:"1",title:"Run tests",status:"done"}]}},
    {kind:"reasoning",id:"draft-step",turn:4,payload:{phase:"plan",content:"Preliminary plan"}},
    {kind:"assistant_message",id:"second",turn:4,payload:{text:"# Release notes",isPlan:true}}
  ]},portForwards:[{id:"port",label:"My service",proxyUrl:new URL("/preview-test",server.resolvedUrls.local[0]).href,localPort:3001,remotePort:3000}]});
  await page.locator(".chat-plan-link").filter({hasText:"Plan 3 · Run tests"}).dispatchEvent("click");
  await stage.getByText("Run tests",{exact:true}).waitFor();
  await page.locator(".chat-plan-link").filter({hasText:"Plan 4 · Release notes"}).dispatchEvent("click");
  await stage.getByRole("heading",{name:"Release notes"}).waitFor();
  await stage.getByTitle("Ports",{exact:true}).click();
  assert.equal(await stage.locator("iframe").count(),0);
  await stage.getByText("My service",{exact:true}).click();
  const service = stage.frameLocator('iframe[title="My service"]');
  await service.getByRole("heading", {name:"Local service"}).waitFor();
  await service.getByLabel("Test state").fill("Preview kept alive");
  await stage.getByTitle("Ports",{exact:true}).click();
  await stage.getByText("My service",{exact:true}).filter({visible:true}).last().click();
  assert.equal(await service.getByLabel("Test state").inputValue(),"Preview kept alive");
  assert.equal(await stage.locator(".document-tabs > div").count(),3);
  await service.getByRole("heading",{name:"Local service"}).waitFor({state:"visible"});
  const previewBox = await stage.locator("iframe").boundingBox();
  assert(previewBox && previewBox.width > 280 && previewBox.height > 180, JSON.stringify(previewBox));
  await service.getByLabel("Test state").click();
  await shot("plan-port-tabs");
  await stage.getByLabel("Close My service").first().click();
  assert.equal(await stage.locator("iframe").count(),0);
  assert.equal(await page.evaluate(()=>window.workbench.getState().portForwards.length),1);
  await stage.getByLabel("Close Plan 4").first().click();
  await stage.getByLabel("Close Plan 3").first().click();
  await update({showTestPanel:false, inspectorOpen:false,threadEvents:savedEvents,portForwards:[]});
  const card = page.locator(".turn-review");
  await card.getByText("1 file changed").waitFor();
  await shot("review");
  await card.getByText("1 file changed").click();
  await card.getByText("src/a.ts").waitFor();
  await card.getByText("Review", { exact: true }).click();
  await page.waitForFunction(
    () => window.calls.filter((c) => c[0] === "checkpoint.diff").length === 2,
  );
  await update({
    checkpointDiffView: null,
    inspectorOpen: false,
    mobileTab: "chat",
    threadEvents: { thread: [] },
  });
  await page.evaluate(() => {
    window.calls.length = 0;
  });

  for (const width of [320, 390, 768, 1366]) {
    await page.setViewportSize({ width, height: 550 });
    assert(
      await page
        .locator("main, .thread-events, .prompt-box")
        .evaluateAll((items) =>
          items.every((el) => el.scrollWidth <= el.clientWidth + 1),
        ),
    );
  }
  await page.setViewportSize({ width: 320, height: 550 });
  await box.fill("My message");
  await page.getByTitle("Add context and commands").click();
  await page.getByTitle(/Workbench Commands/).click();
  await box.press("ArrowUp");
  await list.locator('[aria-selected="true"]').waitFor();
  await page.waitForFunction(
    () => document.querySelector("[role=listbox]").scrollTop > 0,
  );
  await list.getByText("!theme", { exact: true }).click();
  assert.equal(await box.innerText(), "My message");
  await box.fill("@client");
  await list.getByRole("option", { name: "client/", exact: true }).waitFor();
  await box.press("Enter");
  await box
    .locator("[data-rover-ref]")
    .getByText("client/", { exact: true })
    .waitFor();
  await box.fill("Review");
  for (const folder of ["client", "server", "client"]) {
    await box.press("End");
    await page.keyboard.insertText(" @" + folder + "/i");
    await list.getByRole("option", { name: folder + "/index.ts" }).waitFor();
    await box.press("Enter");
    await box.locator("[data-rover-ref]").last().waitFor();
  }
  assert.equal(await box.locator("[data-rover-ref]").count(), 3);
  await box.press("Enter");
  assert.deepEqual(
    (await calls())[0][3].map((item) => item.label),
    ["client/index.ts", "server/index.ts", "client/index.ts"],
  );
  await box.fill("Review again");
  await page.getByRole("button", { name: "Auto", exact: true }).click();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await page
    .locator(".policy-menu")
    .getByText("Request Review", { exact: true })
    .waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".policy-menu").waitFor({ state: "hidden" });

  const sheet = page.locator(".request-sheet");
  await page.evaluate(() => window.update({ permissions: [window.approval] }));
  await sheet.waitFor();
  await page.locator("#outside").press("a");
  await sheet.press("Control+y");
  await update({ access: "view" });
  await page.locator("fieldset[disabled]").waitFor();
  await sheet.press("y");
  assert.equal((await calls()).length, 1);
  await update({ access: "control" });
  await page.locator("fieldset[disabled]").waitFor({ state: "hidden" });
  await sheet.press("y");
  assert.deepEqual((await calls()).at(-1).slice(0, 3), [
    "permission",
    "approval",
    "allow_once",
  ]);

  await page.evaluate(() =>
    window.update({ permissions: [], questions: [window.question] }),
  );
  await sheet.getByText("Which format?").waitFor();
  await sheet.getByText("JSON", {exact:true}).waitFor();
  await sheet.getByText("Recommended", {exact:true}).waitFor();
  assert.equal(await sheet.getByText("JSON（推荐）", {exact:true}).count(),0);
  await page.locator("#outside").press("Escape");
  await page.locator("#outside").press("1");
  await sheet.press("Shift+1");
  assert.equal((await calls()).length, 2);
  await sheet.getByText(/Other/).click();
  const custom = sheet.getByLabel("Which format?");
  await custom.fill("自定义");
  await custom.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal((await calls()).length, 2);
  await sheet.press("1");
  assert.deepEqual((await calls()).at(-1), [
    "answer",
    "request",
    { q1: ["JSON（推荐）"] },
    false,
  ]);
  await update({ questions: [] });
  await box.waitFor();
  assert.equal(await box.innerText(), "Review again");
  await update({ newWorktreeOpen: true });
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  const repoChoice = dialog.getByRole("button",{name:"Repository"});
  await repoChoice.getByText("Second").waitFor();
  assert.equal(await dialog.getByLabel("Base Branch").inputValue(),"develop");
  assert.equal(await dialog.locator("select").count(),0);
  assert.equal(await dialog.locator(".model-field").count(),0);
  await dialog.locator("summary").click();
  assert(!(await dialog.getByRole("checkbox").isChecked()));
  if (process.env.OUT) await dialog.screenshot({path:process.env.OUT+"/worktree.png"});
  await repoChoice.click();
  await page.getByRole("option",{name:"First"}).click();
  assert.equal(await dialog.getByLabel("Base Branch").inputValue(),"main");
  await dialog.getByPlaceholder("feature/search").fill("feature/review");
  const beforeCreate=(await calls()).length;
  await dialog.getByRole("button", { name: "Create", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  const tail = (await calls()).slice(beforeCreate);
  assert.equal(tail[0][0], "worktree.create");
  assert.equal(tail[0][1].runSetupCommands, false);
  assert.equal(tail[0][1].repoId,"first");
  assert(!tail.some(([method])=>method==="thread.create"));
  assert.deepEqual(tail[1], ["select", "new-tree", true]);
  assert.equal(tail[2][0],"success");
  await page.setViewportSize({ width: 1040, height: 700 });
  await page.getByText("Quit fixture").click();
  await dialog.getByText("Stop work…").waitFor();
  await dialog.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished)),
  );
  if (process.env.OUT)
    await page.screenshot({ path: process.env.OUT + "/quit.png" });
  await dialog.getByText("Stop work…").click();
  assert.notEqual((await calls()).at(-1)[0], "exit");
  await dialog.getByText("Back", { exact: true }).click();
  await dialog.getByText("Keep running and quit").click();
  assert.deepEqual((await calls()).at(-1), ["exit", false]);
  await page.getByText("Quit fixture").click();
  await dialog.getByText("Stop work…").click();
  await dialog.getByText("Stop all and quit").click();
  assert.deepEqual((await calls()).at(-1), ["exit", true]);
  await update({ locale: "zh" });
  await page.evaluate(() =>
    window.documents.getState().open({
      kind: "file",
      id: "local",
      path: "README.md",
      dirty: true,
      saving: true,
      scope: "local",
    }),
  );
  await page.getByText("Quit fixture").click();
  const background = dialog.getByText("保留后台并退出");
  await background.waitFor();
  assert(await background.isDisabled());
  await page.evaluate(() =>
    window.documents.getState().patch("local", { saving: false }),
  );
  await dialog.getByText(/1 个文件尚未写入磁盘/).waitFor();
  assert(await background.isEnabled());
  await dialog.evaluate((el) =>
    Promise.all(el.getAnimations().map((a) => a.finished)),
  );
  if (process.env.OUT)
    await dialog.screenshot({ path: process.env.OUT + "/quit-zh.png" });
  await dialog.getByText("终止任务…").click();
  await dialog.getByText("全部终止并退出").waitFor();
  if (process.env.OUT)
    await dialog.screenshot({ path: process.env.OUT + "/stop-zh.png" });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual((await calls()).at(-1), ["exit", true]);
  // A stale session list must not unarchive a thread or start an RPC loop.
  const result = await page.evaluate(async () => {
    const store = window.workbench;
    const calls = [];
    const messages = [];
    const transport = {
      getState: () => ({ phase: "open" }),
      listNodes: () => [],
      call: async (method) => {
        calls.push(method);
        if (calls.length > 20) throw new Error("request loop");
        if (method === "thread.list") return { threads: [], desk: { version: 1, sessions: {} } };
        if (method === "git.diff") return { files: [{ path: "other.ts" }] };
        return {};
      },
    };
    store.setState({
      transport, desk: { version: 3, sessions: {} }, scanningAgents: true,
      activeWorktreeId: "wt", selectedDiffFile: "current.ts",
      worktrees: [{id:"wt"}, {id:"background"}],
      showToast: (message) => messages.push(message),
    });
    await store.getInitialState().refreshAll();
    const retries = calls.filter(m => m === "thread.list").length;
    await store.getState().refreshWorktreeGit("background");
    return [retries, calls.filter(m => m === "repo.list").length, messages.length,
      store.getState().desk.version, store.getState().selectedDiffFile];
  });
  assert.deepEqual(result, [2, 1, 1, 3, "current.ts"]);
  // First-prompt refresh must expose the new session even when a status
  // notification triggers another refresh before the first response arrives.
  const ordering = await page.evaluate(async () => {
    const store = window.workbench;
    const refresh = store.getInitialState().refreshAll;
    const requests = [];
    const transport = {
      getState: () => ({phase:"open"}),
      listNodes: () => [],
      call: async (method) => {
        if (method === "thread.list") return new Promise(resolve => {
          requests.push(version => resolve({threads:[], desk:{version, sessions:{}}}));
        });
        return {repositories:[],worktrees:[],permissions:[],sessions:[],forwards:[]};
      },
    };
    store.setState({transport, scanningAgents:true, activeNodeId:"fixture",
      refreshApiProfiles:async()=>{}, refreshSshTargets:async()=>{}, refreshCoordDevices:async()=>{}});
    const readVersion = () => store.getState().desk.version;
    const a = refresh(), b = refresh();
    requests[0](4);
    await a;
    const first = readVersion();
    requests[1](5);
    await b;
    const c = refresh(), d = refresh();
    requests[3](7);
    await d;
    requests[2](6);
    await c;
    return [first, readVersion(), requests.length];
  });
  assert.deepEqual(ordering, [4, 7, 4]);
  assert.deepEqual(errors, []);
  console.log(
    "PASS workspace layout, keyboard navigation, paths, drafts, approvals, questions and active project defaults",
  );
} finally {
  await browser?.close();
  await server.close();
}
