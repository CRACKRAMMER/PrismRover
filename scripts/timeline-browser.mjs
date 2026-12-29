// Run from the repository root with PLAYWRIGHT_PATH pointing at an installed Playwright package.
import { createServer } from "vite";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
const root = resolve("apps/web");
const server = await createServer({
  root,
  server: { host: "127.0.0.1", port: 0, hmr: false },
  plugins: [{
    name: "timeline-test",
    enforce: "pre",
    load(id) {
      if (id !== resolve(root, "src/main.tsx")) return;
      return `
        import {createRoot} from "react-dom/client";
        import {EventTimeline} from "./components/canvas/EventTimeline";
        import {useWorkbenchStore as store} from "./store/useWorkbenchStore";
        import "./styles/index.css";
        const thread = {id: "local-test"};
        const message = i => ({id: "e"+i, kind: "user_message", payload: {text: "message-"+i}});
        const call = {id:"tool", kind:"tool_call", payload:{callId:"call", source:"native", toolName:"Example", summary:"Sample tool"}};
        const result = {id:"result", kind:"tool_result", payload:{callId:"call", source:"native", toolName:"Example", ok:true, output:"Sample output"}};
        const events = Array.from({length:100}, (_, i)=>message(i));
        function render(withCall=true) {
          const rows = [...events];
          if(withCall) rows.splice(50,0,call,result);
          store.setState({threadEvents:{[thread.id]:rows}});
        }
        window.change = action => {
          if(action === "append") events.push(message(events.length));
          if(action === "stream") return store.setState({streamingDeltas:{[thread.id]:{live:"stream ".repeat(300)}}});
          render(action !== "remove");
        };
        render();
        createRoot(document.getElementById("root")).render(<div style={{height:400, display:"flex",flexDirection:"column"}}><EventTimeline thread={thread}/></div>);
      `;
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch();
  const page = await browser.newPage({viewport:{width:600,height:720}});
  const errors = [];
  page.on("pageerror", error => { console.error(error); errors.push(error.message); });
  await page.goto(server.resolvedUrls.local[0]);
  const list = page.locator("#root > div .overflow-y-auto");
  const gap = () => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
  const action = async name => page.evaluate(async name => {
    window.change(name);
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  }, name);
  await page.getByText("message-99").waitFor();
  assert.equal(await gap(), 0);
  // A delayed file list expands inside the fixed-height scroll area.
  await list.evaluate(el => el.firstElementChild.style.paddingBottom = "110px");
  await page.waitForFunction(() => {
    const el = document.querySelector(".thread-events");
    return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  }, null, { timeout: 2500 });
  await list.evaluate(el => el.firstElementChild.style.paddingBottom = "");
  await action("append");
  assert.equal(await gap(), 0);
  const stream = text => page.evaluate(text=>import("/src/store/useWorkbenchStore.ts").then(({useWorkbenchStore:store})=>
    store.setState({streamingDeltas:{"local-test":{live:text}}})),text);
  const live = page.locator(".streaming-reply");
  const start = "## 流式标题\n\n**加粗** 和 *斜体*\n\n";
  await stream(start + "```ts\nconst value = 1;");
  await live.locator("h2").waitFor();
  assert.equal(await live.locator("strong").innerText(), "加粗");
  assert.equal(await live.locator("em").innerText(), "斜体");
  assert.match(await live.locator("pre code").innerText(), /const value/);
  await stream(start + "|列名|\n|---|\n|内容|\n\n```prover-question\nprivate-body");
  await live.locator("table td").waitFor();
  assert(!(await live.innerText()).includes("private-body"));
  if(process.env.ROVER_SNAPSHOTS) await page.screenshot({path:resolve(process.env.ROVER_SNAPSHOTS,"stream.png")});
  await action("stream");
  assert.equal(await gap(), 0);
  await page.getByText("Sample tool").click();
  await page.getByText("Sample output").waitFor();
  await page.waitForFunction(() => document.querySelector(".overflow-y-auto").scrollTop > 0);
  await action("remove");
  assert.equal(await page.getByText("Sample output").count(), 0);
  await action("restore");
  assert.equal(await page.getByText("Sample output").count(), 1);
  const before = await list.evaluate(el => el.scrollTop);
  assert.ok(await gap() > 500);
  await action("append");
  assert.equal(await list.evaluate(el => el.scrollTop), before);
  assert.deepEqual(errors, []);
  console.log("PASS: initial bottom, append, stream, tool remount, reading position");
} finally {
  await browser?.close();
  await server.close();
}
