// Run at repo root with PLAYWRIGHT_PATH pointing to Playwright. No host is contacted.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, preview } from "vite";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || "playwright");
const root = resolve("apps/web");
const outDir = await mkdtemp(join(tmpdir(), "rover-stress-"));
let browser, server;
try {
  await build({
    root,
    logLevel: "error",
    build: { outDir },
    plugins: [{
      name: "timeline-stress",
      enforce: "pre",
      load(id) {
        if (id !== resolve(root, "src/main.tsx")) return;
        return `
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { EventTimeline } from "./components/canvas/EventTimeline";
          import { useWorkbenchStore as store } from "./store/useWorkbenchStore";
          import { AppearanceRoot } from "./theme/AppearanceRoot";
          import "./styles/index.css";
          const root = createRoot(document.getElementById("root"));
          const thread = {id:"test",provider:"codex"};
          const message = i => ({id:"e"+i, kind:i%2?"assistant_message":"user_message",
            payload:{text:"message-"+i+" " + "多行消息 example ".repeat(i%9+1)}});
          let rows = [];
          window.start = count => {
            rows = Array.from({length:count}, (_,i)=>message(i));
            rows.splice(count/2, 0,
              {id:"tool",kind:"tool_call",payload:{callId:"call",source:"native",toolName:"Read",summary:"Sample tool"}},
              {id:"result",kind:"tool_result",payload:{callId:"call",ok:true,output:"Tool output"}});
            store.setState({threadEvents:{test:rows}});
            flushSync(()=>root.render(<AppearanceRoot><div style={{height:520,display:"flex",flexDirection:"column"}}>
              <EventTimeline thread={thread}/>
            </div></AppearanceRoot>));
          };
          window.append = () => {
            rows = [...rows, message(rows.length)];
            flushSync(()=>store.setState({threadEvents:{test:rows}}));
          };
          window.stream = i => flushSync(()=>store.setState({
            streamingDeltas:{test:{answer:"增量内容 ".repeat(i*20), "call-1":"internal-tool-chunk"}}
          }));
        `;
      },
    }],
  });
  server = await preview({ root, configFile: false, build: { outDir }, preview: { host:"127.0.0.1", port:0 } });
  browser = await chromium.launch();
  for (const width of [1366, 390]) {
    const page = await browser.newPage({ viewport:{ width, height:820 } });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.goto(server.resolvedUrls.local[0]);
    const result = await page.evaluate(async () => {
      const wait = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const count = 10000;
      const start = performance.now();
      window.start(count);
      const view = document.querySelector("#root .overflow-y-auto");
      const gap = () => view.scrollHeight - view.clientHeight - view.scrollTop;
      const initialGap = gap();
      const initialMs = Math.round(performance.now() - start);
      const initialHeight = view.scrollHeight;
      const messages = view.firstElementChild.children.length;
      await wait();
      const samples = [];
      let maxGap = initialGap;
      for (let i = 1; i <= 20; i++) {
        const t = performance.now();
        window.stream(i);
        maxGap = Math.max(maxGap, gap());
        samples.push(performance.now() - t);
        await wait();
      }
      window.append();
      maxGap = Math.max(maxGap, gap());
      await wait();
      const button = view.querySelector("button[aria-expanded]");
      button.scrollIntoView({block:"center"});
      await wait();
      button.click();
      await wait();
      const before = button.getBoundingClientRect().top;
      window.append();
      window.stream(21);
      await wait();
      const drift = button.getBoundingClientRect().top - before;
      const expanded = button.getAttribute("aria-expanded") === "true" && view.querySelector("pre")?.textContent === "Tool output";
      const tail = view.querySelector(".streaming-reply .chat-reply")?.textContent;
      const streamed = view.scrollHeight > initialHeight && tail?.trimEnd() === "增量内容 ".repeat(420).trimEnd()
        && !view.textContent.includes("internal-tool-chunk");
      samples.sort((a,b) => a-b);
      const percentile = p => +samples[Math.ceil(samples.length*p)-1].toFixed(1);
      return { messages, initialMs, updates:samples.length, medianMs:percentile(.5), p95Ms:percentile(.95), maxGap, drift, expanded, streamed };
    });
    console.log(JSON.stringify({browser:browser.version(),width,...result}));
    assert.deepEqual(errors, []);
    assert.equal(result.messages, 10001);
    assert.ok(result.maxGap <= 2 && Math.abs(result.drift) <= 1 && result.expanded && result.streamed);
    await page.close();
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
