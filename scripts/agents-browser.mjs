// Run from the repo root after building apps/web. Set PROVERD and PLAYWRIGHT_PATH.
import { createRequire } from "node:module";
import { preview } from "vite";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_PATH || "playwright",
);
const home = await mkdtemp(join(tmpdir(), "rover-agents-"));
const env = {
  HOME: home,
  SHELL:"/bin/sh",
  TMPDIR: tmpdir(),
  PATH: process.env.PATH,
  PRISM_ROVER_CLI_DISCOVERY: "explicit",
  PRISM_ROVER_VAULT_BACKEND: "file-fallback",
  PRISM_ROVER_CONFIG_DIR: join(home, "config"),
  PRISM_ROVER_DATA_DIR: join(home, "data"),
};
env.CODEX_HOME = home;
await writeFile(
  join(home, "models_cache.json"),
  JSON.stringify({
    models: [
      {slug:"other-model",visibility:"list",supported_reasoning_levels:[{effort:"high"},{effort:"low"}]},
      {
        slug: "test-reasoner",
        visibility: "list",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
      },
    ],
  }),
);
const daemon = spawn(
  resolve(process.env.PROVERD || "bin/proverd"),
  ["--direct-only", "--listen", "127.0.0.1:0"],
  { cwd: home, env, stdio: "ignore" },
);
const sentMessages = [];
const requestedModels = [];
const requestedEfforts = [];
const api = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { model, reasoning_effort } = JSON.parse(body);
  requestedEfforts.push(reasoning_effort);
  requestedModels.push(model);
  sentMessages.push(JSON.stringify(JSON.parse(body).messages));
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      usage: { prompt_tokens: 32000, completion_tokens: 320 },
      choices: [
        {
          message: { role: "assistant", content: "Received " + model },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
let browser, server, ws;
try {
  let runtime;
  for (let i = 0; i < 100 && !runtime; i++) {
    try {
      runtime = JSON.parse(
        await readFile(join(home, "data", "daemon.json"), "utf8"),
      );
    } catch {
      await delay(100);
    }
  }
  assert(runtime?.authToken);
  const url = new URL(runtime.localWsUrl);
  url.searchParams.set("token", runtime.authToken);
  ws = new WebSocket(url);
  await once(ws, "open");
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const req = ++id;
      const listener = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== req) return;
        ws.removeEventListener("message", listener);
        if (reply.error) fail(Error(reply.error.message));
        else ok(reply.result);
      };
      ws.addEventListener("message", listener);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: req, method, params }));
    });
  execFileSync("git", ["init", "-q", "-b", "main", "repo"], { env, cwd: home });
  const path = join(home, "repo");
  await writeFile(join(path, "README.md"), "test");
  execFileSync("git", ["add", "README.md"], { env, cwd: path });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "test",
    ],
    { env, cwd: path },
  );
  await call("repo.add", { path });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  for (const model of ["rover-test-a", "rover-test-b"]) {
    await call("provider.upsertProfile", {
      name: "Test " + model,
      model,
      protocol: "openai_compat",
      apiKey: "loopback",
      baseUrl: "http://127.0.0.1:" + api.address().port + "/v1",
    });
  }
  const { providers } = await call("agent.listProviders");
  assert(!providers.some((a) => ["gemini", "gemini_cli"].includes(a.id)));
  const agy = providers.find((a) => a.id === "agy");
  assert(!agy || (agy.readOnly && !agy.supportsMcp && !agy.available));
  if (agy?.path) assert.equal(agy.blockedReason, "allowlist");
  console.log(
    "Detected",
    providers.filter((a) => a.available).map((a) => a.id),
  );
  server = await preview({
    root: resolve("apps/web"),
    preview: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  browser = await chromium.launch({ headless: true });
  const errors = [];
  for (const width of [1366, 768, 320, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 635 : 820 },
      colorScheme: width === 768 || width === 320 ? "dark" : "light",
    });
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ localHttpUrl, authToken }) => {
      localStorage.setItem("prismrover.locale", "en");
      localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
      localStorage.setItem("prismrover.secure.token.primary", JSON.stringify({ url: localHttpUrl, token: authToken }));
    }, runtime);
    try {
      await page.goto(
        server.resolvedUrls.local[0] +
          "?token=" +
          encodeURIComponent(runtime.authToken),
      );
      await page.getByLabel("Choose agent").waitFor();
      await page.keyboard.press("Control+,");
      const dialog = page.locator("dialog[open]").last();
      const click = async (name) =>
        dialog.getByRole("button", { name, exact: true }).click();
      const snap = async (name) => {
        if (process.env.ROVER_SNAPSHOTS)
          await page.screenshot({
            path: join(
              process.env.ROVER_SNAPSHOTS,
              width + "-" + name + ".png",
            ),
          });
      };
      const nav = dialog.locator(".settings-nav");
      await nav.waitFor();
      for (const name of [
        "General",
        "Appearance",
        "API Profiles",
        "Citadel & Coord",
        "Local host",
        "SSH Hosts",
        "Agents",
      ]) {
        await nav.getByRole("button", { name, exact: true }).click();
        await dialog
          .getByRole("heading", { name, exact: true })
          .first()
          .waitFor();
        const bounds = await dialog
          .locator(".settings-scroll")
          .evaluate((el) => [el.clientWidth, el.scrollWidth]);
        assert(
          bounds[0] + 1 >= bounds[1],
          name + " at " + width + " " + bounds,
        );
        await snap(name);
      }
      if (agy?.path)
        await dialog.getByText(/No workspaces authorized/).waitFor();
      await click("Add agent");
      await dialog
        .getByPlaceholder("my-agent", { exact: true })
        .fill("sample-cli");
      await dialog
        .getByPlaceholder("My Agent", { exact: true })
        .fill("Sample CLI");
      await dialog
        .getByPlaceholder("opencode", { exact: true })
        .fill("opencode");
      await dialog.locator("textarea").fill("acp");
      await dialog
        .getByPlaceholder("provider/model-a, provider/model-b")
        .fill("provider/test, provider/second");
      await click("Save");
      await dialog.getByText("Sample CLI", { exact: true }).waitFor();
      assert.equal(
        (await call("agent.listProviders")).providers.find(
          (a) => a.id === "sample-cli",
        ).config.args[0],
        "acp",
      );
      assert.deepEqual(
        (await call("agent.listModels", { provider: "sample-cli" })).models.map(
          (m) => m.id,
        ),
        ["provider/test", "provider/second"],
      );
      await click("Edit");
      await dialog
        .getByPlaceholder("My Agent", { exact: true })
        .fill("Edited CLI");
      await click("Save");
      await dialog.getByText("Edited CLI", { exact: true }).waitFor();
      assert(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
      await click("Remove");
      await click("Remove");
      await dialog
        .getByText("Edited CLI", { exact: true })
        .waitFor({ state: "hidden" });
      assert(
        !(await call("agent.listProviders")).providers.some(
          (a) => a.id === "sample-cli",
        ),
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      if (width >= 768) {
        const project = page.locator(".side-tree").first();
        assert.equal((await project.innerText()).trim(), "repo");
        assert.equal(
          await page
            .getByRole("button", { name: "New Thread", exact: true })
            .count(),
          1,
        );
        await project.locator(".side-more").click();
        await page.locator(".project-menu").waitFor();
        await page.keyboard.press("Escape");
        await project.locator(".side-new").click();
      }
      const menu = page.locator(".runtime-menu");
      const agentModels = async (name) => {
        await page.locator(".agent-choice").click();
        await menu
          .locator(".model-row")
          .filter({ hasText: name })
          .first()
          .click();
        await menu.getByLabel("Search models").waitFor();
        assert.equal(await dialog.count(), 0);
      };
      const configureModel = async (agent,id) => {
        await menu.getByLabel("Search models").fill(id);
        await menu.getByText("No matching models").waitFor();
        assert.equal(await menu.getByText(/Use ID/).count(),0);
        await menu.getByRole("button",{name:"Configure models"}).click();
        await dialog.getByLabel("Full model ID").fill(id);
        await dialog.getByRole("button",{name:"Add model",exact:true}).click();
        await dialog.getByLabel("Remove "+id,{exact:true}).waitFor();
        await page.keyboard.press("Escape");
        await dialog.waitFor({state:"hidden"});
        await agentModels(agent);
        await menu.getByLabel("Search models").fill(id);
        await menu.locator(".catalog-items .model-row").filter({hasText:id}).first().click();
      };
      const pick = async (id, effort) => {
        await menu.getByLabel("Search models").fill(id);
        await menu
          .locator(".model-row")
          .filter({ hasText: id })
          .first()
          .click();
        await menu.locator(".runtime-effort").waitFor();
        if (id === "test-reasoner") {
          assert.equal(
            await menu.locator(".runtime-effort .model-row").count(),
            3,
          );
          await snap("effort");
          await page.keyboard.press("Escape");
          await menu
            .locator(".catalog-items .model-row")
            .filter({ hasText: id })
            .first()
            .click();
        }
        await menu
          .locator(".runtime-effort")
          .getByText(effort, { exact: true })
          .click();
        await menu.waitFor({ state: "hidden" });
        await page
          .locator(".agent-choice")
          .getByText(id, { exact: true })
          .waitFor();
      };
      if (width === 1366) {
        await page.locator(".agent-choice").click();
        const single = menu.locator(".runtime-agents");
        assert(await single.evaluate(el => {
          const css = getComputedStyle(el);
          return css.borderLeftWidth === "0px" && css.paddingLeft === "0px";
        }));
        await snap("agents-single");
        await menu
          .locator(".model-row")
          .filter({ hasText: "OpenAI Codex" })
          .first()
          .hover();
        await menu.getByLabel("Search models").waitFor({ timeout: 3500 });
        await menu
          .locator(".model-row")
          .filter({ hasText: "test-reasoner" })
          .first()
          .hover();
        await menu.locator(".runtime-effort").waitFor({ timeout: 3500 });
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
      }
      await agentModels("OpenCode");
      await menu.getByLabel("Search models").fill("sample/choice");
      await page.keyboard.press("Escape");
      await page.locator(".runtime-menu[data-page=agent]").waitFor();
      await page.keyboard.press("Escape");
      await agentModels("OpenAI Codex");
      await pick("test-reasoner", "High");
      await page.locator(".agent-choice").getByText("High").waitFor();
      if (width === 1366) {
        await agentModels("OpenAI Codex");
        const models = menu.locator(".catalog-items .model-row");
        await models.filter({hasText: "other-model"}).hover();
        await menu.locator(".runtime-effort p").filter({hasText:"other-model"}).waitFor();
        assert.equal(await models.filter({hasText:"other-model"}).locator(".lucide-check").count(), 0);
        assert.equal(await models.filter({hasText:"test-reasoner"}).locator(".lucide-check").count(), 1);
        assert.equal(await menu.locator(".runtime-effort .lucide-check").count(), 0);
        await snap("hover");
        await models.filter({hasText:"test-reasoner"}).hover();
        await menu.locator(".runtime-effort [aria-pressed=true]").filter({hasText:"High"}).waitFor();
        await menu.locator(".runtime-agents .model-row").filter({hasText:"OpenCode"}).hover();
        await menu.locator(".runtime-detail header").filter({hasText:"OpenCode"}).waitFor();
        assert.match(await menu.locator(".runtime-agents [aria-pressed=true]").innerText(), /OpenAI Codex/);
        assert.equal(await menu.locator(".catalog-items .lucide-check").count(),0);
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
      }
      await agentModels("Native API Agent");
      await snap("model");
      await pick("rover-test-a", "Medium");
      await snap("workspace");
      if (width !== 390) {
        await agentModels("Native API Agent");
        const longID = "provider/very-long-model-".repeat(5);
        await configureModel("Native API Agent",longID);
        if (await menu.locator(".runtime-effort").isVisible())
          await menu
            .locator(".runtime-effort")
            .getByText("Default", { exact: true })
            .click();
        await menu.waitFor({ state: "hidden" });
        assert(
          await page
            .locator("main")
            .evaluate((d) => d.scrollWidth <= d.clientWidth + 1),
        );
      }
      const box = page.locator(".prompt-box [role=textbox]");
      assert(
        await page
          .locator(".prompt-box")
          .evaluate((d) => d.scrollWidth <= d.clientWidth + 1),
      );
      if (width === 390) {
        await page.locator(".policy-trigger").click();
        await page
          .locator(".policy-menu .model-row")
          .filter({ hasText: "Request Review" })
          .click();
        await box.fill("这是什么项目 /grill");
        await page.getByRole("option", { name: "/grill-me" }).waitFor();
        await box.press("Enter");
        await box.locator("[data-rover-ref=workbench]").waitFor();
        assert.match(await box.innerText(), /这是什么项目 Grill-Me/);
        assert.equal((await call("thread.list")).threads.length, 0);
        await box.fill("!grill-me");
        await page.getByRole("option", { name: "!grill-me" }).waitFor();
        await box.press("Enter");
        await box.locator("[data-rover-ref=workbench]").waitFor();
        assert.equal((await call("thread.list")).threads.length, 0);
        await box.fill("First request");
        await box.press("End");
        await page.locator(".prompt-box input[type=file]").setInputFiles([
          {
            name: "a.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("excerpt-one"),
          },
          {
            name: "b.txt",
            mimeType: "text/plain",
            buffer: Buffer.from("excerpt-two"),
          },
        ]);
        await box.locator("[data-rover-ref=external]").last().waitFor();
        await box.press("End");
        await page.keyboard.insertText("end-of-prompt");
        await box.press("Shift+Tab");
        await page.locator(".planning-badge").waitFor();
        await box.press("Enter");
        await page
          .getByText("Received rover-test-a", { exact: true })
          .first()
          .waitFor();
        const initial = (await call("thread.list")).threads[0];
        assert.equal(initial.policy, "request_review");
        assert(!initial.title.includes("[[ref:") && initial.title.includes("a.txt"));
        assert.equal(initial.model, "rover-test-a");
        assert.match(
          sentMessages.at(-1),
          /First request.*excerpt-one.*excerpt-two.*end-of-prompt/,
        );
        await page.locator(".context-meter").click();
        await page
          .locator(".context-popover")
          .getByText("32,320 / 128,000 tokens")
          .waitFor();
        await snap("usage");
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 1366, height: 800 });
        const chat = page.locator(".chat-canvas");
        assert.equal(await chat.getByTitle("Plan",{exact:true}).count(),0);
        assert.equal(await page.locator(".chat-plan-link").count(),0);
        const rail=page.locator(".document-rail");
        await page.locator(".desktop-layout .prompt-box").waitFor();
        await box.press("Shift+Tab");
        await page.locator(".planning-badge").click();
        await box.fill("Keep this draft");
        if(!await rail.isVisible()) await chat.getByTitle("Files",{exact:true}).click();
        assert.equal(await rail.getByTitle("Plan",{exact:true}).count(),0);
        await rail.getByTitle("Files", { exact: true }).click();
        await page.locator(".file-list").getByText("README.md").click();
        await page.locator(".doc-body").waitFor();
        assert.equal(await box.innerText(), "Keep this draft");
        assert(
          (await chat.boundingBox()).x + (await chat.boundingBox()).width <=
            (await rail.boundingBox()).x,
        );
        await page
          .locator(".doc-body")
          .getByText("test", { exact: true })
          .first()
          .waitFor();
        await snap("split");
        await rail.getByTitle("PTY",{exact:true}).click();
        for (const code of [0,7]) {
          await page.getByText("New Shell",{exact:true}).first().click();
          await page.getByTitle("Close terminal").waitFor();
          const session=(await call("pty.list")).sessions.find(s=>s.status==="running"&&!s.internalMirror&&s.worktreeId===initial.worktreeId);
          assert(session);
          const terminal=page.locator(".xterm-helper-textarea").first();
          await terminal.waitFor({state:"attached"});
          await page.getByText("Watching · Take control",{exact:true}).waitFor({state:"hidden"});
          await terminal.focus();
          await page.keyboard.type("exit "+code);
          await page.keyboard.press("Enter");
          if(code){
            await page.getByText("Exit 7",{exact:true}).waitFor();
            await page.getByTitle("Close terminal").click();
          }
          await page.getByTitle("Close terminal").waitFor({state:"detached"});
        }
        console.log("PASS real shell exit and failed tab dismissal");
        await rail.getByTitle("Collapse panel").click();
        await page.setViewportSize({ width, height: 820 });
        assert(initial.profileId);
        assert.equal(initial.reasoningEffort, "medium");
        await box.fill("Second request");
        await agentModels("Native API Agent");
        await pick("rover-test-b", "High");
        assert.equal(await box.innerText(), "Second request");
        const changed = (await call("thread.list")).threads[0];
        assert.equal(initial.id, changed.id);
        assert.notEqual(initial.profileId, changed.profileId);
        await box.press("Enter");
        await page
          .getByText("Received rover-test-b", { exact: true })
          .first()
          .waitFor();
        assert.deepEqual(requestedModels, ["rover-test-a", "rover-test-b"]);
        assert.deepEqual(requestedEfforts, ["medium", "high"]);
        await page.getByLabel("Branch into new chat",{exact:true}).first().click();
        await page.getByTitle("Return to original chat").waitFor();
        assert.equal(await chat.getByText("Received rover-test-b",{exact:true}).count(),0);
        const fork=(await call("thread.list")).threads.find(t=>t.id!==initial.id);
        assert(fork && fork.turnCount===1 && fork.worktreeId===initial.worktreeId);
        assert.deepEqual(requestedModels, ["rover-test-a", "rover-test-b"]);
        await page.getByTitle("Return to original chat").click();
        await chat.getByText("Received rover-test-b",{exact:true}).waitFor();
        await agentModels(/^Pi/i);
        await configureModel(/^Pi/i,"local/model");
        if (await menu.locator(".runtime-effort").isVisible())
          await menu
            .locator(".runtime-effort")
            .getByText("Default", { exact: true })
            .click();
        await menu.waitFor({ state: "hidden" });
        const current = (await call("thread.list")).threads.find(t=>t.id===initial.id);
        assert.equal(current.provider, "pi");
        assert.equal(current.model, "local/model");
        assert.equal(current.reasoningEffort, undefined);
        await page.getByText("Agent-managed permissions").first().waitFor();
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.locator(".side-tree button").first().click();
        await page.getByLabel("Choose agent").waitFor();
        await page.locator(".wb-extras").getByText("New Worktree").click();
        await dialog.getByPlaceholder("feature/search").fill("feature/model-test");
        assert.equal(await dialog.locator("select,.model-field").count(),0);
        await click("Create");
        await dialog.waitFor({ state: "hidden" });
        const created=(await call("worktree.list")).worktrees.find(w=>w.branch==="feature/model-test");
        assert(created);
        assert(!(await call("thread.list")).threads.some(t=>t.worktreeId===created.id));
        const {thread:parallel}=await call("thread.create",{worktreeId:created.id,provider:"api",profileId:initial.profileId,model:"rover-test-a",policy:"auto"});
        const edit = (action, params = {}) =>
          call("desk.edit", { threadId: parallel.id, action, ...params });
        await edit("rename", { text: "Scheduled review" });
        await page
          .getByText("Scheduled review", { exact: true })
          .first()
          .waitFor({ timeout: 4000 });
        for (const mode of ["session", "reuse", "tree"]) {
          await edit("job.save", {
            job: {
              threadId: parallel.id,
              name: mode,
              mode,
              every: "once",
              next: Math.floor(Date.now() / 1000) + 2,
              text: "scheduled test " + mode,
            },
          });
          let job;
          for (let i = 0; i < 80; i++) {
            await delay(150);
            job = (await call("thread.list")).desk.jobs.find(
              (j) => j.name === mode,
            );
            if (
              job?.history?.length &&
              !["claimed", "started"].includes(job.history[0].result)
            )
              break;
          }
          assert.equal(
            job?.history?.[0]?.result,
            "completed",
            mode + JSON.stringify(job.history),
          );
          const task = (await call("thread.list")).threads.find(
            (t) => t.id === job.history[0].threadId,
          );
          assert.equal(task.id === parallel.id, mode === "reuse");
          assert.equal(
            task.worktreeId === parallel.worktreeId,
            mode !== "tree",
          );
          if (mode === "session") {
            await page.keyboard.press("Control+,");
            await nav
              .getByRole("button", { name: "Schedules", exact: true })
              .click();
            await dialog.getByText("Completed", { exact: true }).waitFor();
            assert.equal(
              await dialog
                .getByRole("button", { name: "Resume", exact: true })
                .count(),
              0,
            );
            await snap("schedule-desktop");
            await page.setViewportSize({ width, height: 820 });
            await dialog.getByText("Completed", { exact: true }).waitFor();
            assert(
              await dialog
                .locator(".schedule-row")
                .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
            );
            await snap("schedule-mobile");
            await click("Reschedule");
            await dialog.getByPlaceholder("Instructions").waitFor();
            await click("Cancel");
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
            await page.setViewportSize({ width: 1280, height: 800 });
          }
          await edit("job.delete", { id: job.id, expectedRevision: job.revision });
        }
        await edit("archive");
        assert.equal(
          (await call("thread.list")).desk.sessions[parallel.id].state,
          "archived",
        );
        await edit("restore");
        await edit("trash");
        assert.equal(
          (await call("thread.list")).desk.sessions[parallel.id].state,
          "trash",
        );
        await edit("restore");
        assert.equal(
          (await call("thread.list")).desk.sessions[parallel.id].title,
          "Scheduled review",
        );
      }
      console.log(width, "OK");
    } catch (err) {
      console.error(
        "Host threads",
        (await call("thread.list")).threads.map((t) => [
          t.provider,
          t.status,
          t.turnCount,
        ]),
        "requests",
        sentMessages.length,
      );
      if (process.env.ROVER_SNAPSHOTS)
        await page.screenshot({
          path: join(process.env.ROVER_SNAPSHOTS, "failed.png"),
        });
      console.error(
        errors,
        (await page.locator("body").innerText()).slice(-800),
      );
      throw err;
    } finally {
      await page.close();
    }
  }
  // A second repository references only the selected conversation, in place.
  const source=(await call("thread.list")).threads.find(t=>t.provider==="api" && t.turnCount>0);
  const {messages}=await call("reference.preview",{threadId:source.id,worktreeId:source.worktreeId});
  const entries=messages.slice(0,2).reverse();
  assert.deepEqual(entries.map(m=>m.kind),["user_message","assistant_message"]);
  const dest=join(home,"consumer");
  execFileSync("git",["clone","-q",path,dest],{env,cwd:home});
  const {repository}=await call("repo.add",{path:dest});
  const tree=(await call("worktree.list")).worktrees.find(w=>w.repoId===repository.id);
  const {thread}=await call("thread.create",{provider:"api",worktreeId:tree.id,profileId:source.profileId,model:source.model});
  const text=entries.map(m=>"["+m.turn+" · "+(m.kind==="user_message"?"User":"Assistant")+"]\n"+m.text).join("\n\n");
  const count=sentMessages.length;
  await call("thread.prompt",{threadId:thread.id,text:"left [[ref:abc]] right",attachments:[
    {type:"project",label:"Source",refId:"abc",sourceId:source.worktreeId,sourceThread:source.id,sourceEvents:entries.map(m=>m.id),snippet:text}
  ]});
  for(let i=0;i<60 && sentMessages.length===count;i++)await delay(100);
  assert.equal(sentMessages.length,count+1);
  assert.match(sentMessages.at(-1),/left .*User.*Assistant.*right/);
  console.log("PASS conversation reference across two Git projects");
  const linkedRoot = (await call("worktree.list")).worktrees.find(
    (w) => w.path === path,
  );
  assert(linkedRoot);
  await writeFile(join(path, "README.md"), "linked-version");
  const foldersPage = await browser.newPage({
    viewport: { width: 1366, height: 820 },
  });
  foldersPage.setDefaultTimeout(5000);
  foldersPage.on("pageerror", (e) => errors.push(e.message));
  await foldersPage.addInitScript(({ localHttpUrl, authToken }) => {
    localStorage.setItem("prismrover.locale", "en");
    localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
    localStorage.setItem("prismrover.secure.token.primary", JSON.stringify({ url: localHttpUrl, token: authToken }));
  }, runtime);
  await foldersPage.goto(
    server.resolvedUrls.local[0] +
      "?token=" +
      encodeURIComponent(runtime.authToken),
  );
  const projectRow = foldersPage
    .locator(".side-tree")
    .filter({ hasText: "consumer" });
  const sessionRow = projectRow.locator("..").locator(".session-row").first();
  const openPicker = async (session) => {
    if (session) {
      await sessionRow.hover();
      await sessionRow.getByTitle("Session actions").click();
      await foldersPage.getByText("Session folders…", { exact: true }).click();
    } else {
      await projectRow.hover();
      await projectRow.getByTitle("Project options").click();
      await foldersPage.getByText("Project folders…", { exact: true }).click();
    }
    await foldersPage.locator(".roots-form").waitFor();
  };
  const closePicker = async () => {
    await foldersPage
      .locator(".roots-form button:disabled")
      .first()
      .waitFor({ state: "detached" });
    await foldersPage.keyboard.press("Escape");
    await foldersPage.locator(".roots-form").waitFor({ state: "detached" });
  };
  const candidate = foldersPage
    .locator(".folder-list")
    .getByTitle(path, { exact: true });
  const unlink = foldersPage.getByTitle("Unlink", { exact: true });
  await sessionRow.locator(".side-thread").click();
  await openPicker(false);
  await candidate.click();
  await unlink.waitFor();
  await closePicker();
  await openPicker(true);
  await foldersPage.getByText("Inherited", { exact: true }).waitFor();
  assert.equal(await unlink.count(), 0);
  await closePicker();
  await openPicker(false);
  await unlink.click();
  await candidate.waitFor();
  await closePicker();
  await openPicker(true);
  await candidate.click();
  await unlink.waitFor();
  await closePicker();
  const linked = (await call("worktree.list")).folderLinks;
  assert(
    linked.some((l) => l.threadId === thread.id && l.targetId === linkedRoot.id),
  );
  const rail = foldersPage.locator(".document-rail");
  if (!(await rail.isVisible()))
    await foldersPage
      .locator(".chat-canvas")
      .getByTitle("Files", { exact: true })
      .click();
  await rail.getByTitle("Files", { exact: true }).click();
  await foldersPage
    .locator(".folder-heading")
    .getByText("repo", { exact: true })
    .click();
  await foldersPage.locator(".file-list").getByText("README.md",{exact:true}).nth(1).click();
  await foldersPage
    .locator(".doc-body")
    .getByText("linked-version", { exact: true })
    .first()
    .waitFor();
  const request = {
    threadId: thread.id,
    text: "read [[ref:linked]]",
    attachments: [
      {
        type: "file",
        refId: "linked",
        label: "repo/README.md",
        path: "README.md",
        sourceId: linkedRoot.id,
      },
    ],
  };
  const before = sentMessages.length;
  await call("thread.prompt", request);
  for (let i = 0; i < 60 && sentMessages.length === before; i++) await delay(100);
  assert(sentMessages.at(-1).includes(join(path, "README.md")));
  await openPicker(true);
  await unlink.click();
  await candidate.waitFor();
  await closePicker();
  await assert.rejects(
    call("thread.prompt", request),
    /linked folder unavailable/,
  );
  await foldersPage.close();
  console.log(
    "PASS project and session folder UI, linked file prompts and unlink",
  );
  assert.deepEqual(errors, []);
} finally {
  api.close();
  ws?.close();
  await browser?.close();
  await server?.close();
  if (daemon.exitCode === null) {
    const done = once(daemon, "exit");
    daemon.kill();
    await done;
  }
  await rm(home, { recursive: true });
}
