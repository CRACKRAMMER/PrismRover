// Run with an isolated session service. Optional AT-SPI fixture under a private bus.
import { fixtureEnv, shutdownFixture } from "./automation-fixture.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, readlink, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [host, engine, newer] = process.argv.slice(2).map((p) => resolve(p));
const home = await mkdtemp(join(tmpdir(), "rover-automation-"));
const env = fixtureEnv(home);
const calls = [];
const preview = createServer(async (req, res) => {
  if (req.method === "POST") {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    calls.push(request);
    const index = calls.length;
    const target =
      index === 2
        ? JSON.parse(request.messages.at(-1).content).items.find((i) => i.fill)
            .id
        : null;
    const message =
      index <= 2
        ? {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "test-" + index,
                type: "function",
                function: {
                  name: "browser_use",
                  arguments: JSON.stringify(
                    index === 1
                      ? { op: "inspect" }
                      : { op: "fill", target, text: "approved" },
                  ),
                },
              },
            ],
          }
        : { role: "assistant", content: "done" };
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [
          { message, finish_reason: index <= 2 ? "tool_calls" : "stop" },
        ],
      }),
    );
    return;
  }
  res.setHeader("Content-Type", "text/html");
  if(req.url === "/other-tab"){
    res.end('<p>Private tab</p><script>console.error("previous-tab-secret")</script>');
    return;
  }
  if(req.url === "/late-form"){
    res.end('<button onclick="for(let n=0;n<280;n++)document.body.append(document.createElement(\'input\'));const box=document.createElement(\'input\');box.type=\'password\';document.body.append(box)">Expand</button><p>Public section</p>');
    return;
  }
  res.end(
    req.url === "/sensitive"
      ? "<input type=password>"
      : '<input placeholder="Search"><button onclick="document.querySelector(\'p\').textContent=document.querySelector(\'input\').value">Apply</button><p>Before</p><script>console.error("demo failure")</script>',
  );
});
const children = [],
  sockets = [];
async function until(f) {
  for (let i = 0; i < 100; i++) {
    if (await f()) return;
    await delay(100);
  }
  throw Error("timeout");
}

// Inspect only children of this test worker. Never kill by executable
// name. Retain a reference to the private directory until cleanup ends.
async function activeBrowser(worker) {
  const root = "/proc/" + worker.pid + "/task";
  const tasks = await readdir(root);
  for (const tid of tasks) {
    const ids = await readFile(join(root,tid,"children"),"utf8").catch(()=>"");
    for (const pid of ids.trim().split(/\s+/).filter(Boolean)) {
      const dir = "/proc/" + pid;
      const args = await readFile(dir + "/cmdline","utf8").catch(()=>"");
      if (!args.split("\0").some(a=>a.startsWith("--user-data-dir=" + home + "/"))) continue;
      assert.equal(await readlink(dir + "/cwd"),home);
      // Follow the worker's own children only. A dead leader is not
      // sufficient evidence that Chromium, its renderers and its GPU stopped.
      const owned = new Map();
      async function track(id) {
        if (owned.has(id)) return;
        const path = "/proc/" + id;
        if ((await readlink(path+"/cwd").catch(()=>null)) !== home) return;
        const entry = await stat(path).catch(()=>null);
        if (!entry) return;
        owned.set(id,entry.ino);
        for (const t of await readdir(path+"/task").catch(()=>[])) {
          const ids = await readFile(join(path,"task",t,"children"),"utf8").catch(()=>"");
          for (const c of ids.trim().split(/\s+/).filter(Boolean)) await track(c);
        }
      }
      await track(pid);
      assert(owned.has(pid));
      const belongs = async (id) => {
        const path = "/proc/" + id;
        try {
          return (await stat(path)).ino === owned.get(id) && await readlink(path+"/cwd")===home;
        } catch {return false;}
      };
      return {
        count: owned.size,
        async released() {
          for (const id of owned.keys()) if (await belongs(id)) return false;
          return true;
        },
        async clean() {
          for (const id of owned.keys()) {
            if (await belongs(id)) {
              try { process.kill(Number(id),"SIGKILL"); }
              catch (e) { if(e.code!=="ESRCH") throw e; }
            }
          }
          await until(this.released);
        },
      };
    }
  }
  throw Error("no owned browser found for this engine generation");
}

async function runtime(child) {
  for (let i = 0; i < 180; i++) {
    assert.equal(child.exitCode, null, "engine exited unexpectedly");
    try {
      const read = JSON.parse(
        await readFile(join(env.PRISM_ROVER_DATA_DIR, "daemon.json"), "utf8"),
      );
      if (read.pid === child.pid) return read;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    await delay(100);
  }
  throw new Error("engine did not take over");
}
async function connect(rt) {
  const url = new URL(rt.localWsUrl);
  url.searchParams.set("token", rt.authToken);
  const ws = new WebSocket(url);
  sockets.push(ws);
  await once(ws, "open", { signal: AbortSignal.timeout(5000) });
  let seq = 0;
  return (method, params = {}) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      const timeout = setTimeout(() => fail(Error("timeout " + method)), 30000);
      const onReply = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== id) return;
        clearTimeout(timeout);
        ws.removeEventListener("message", onReply);
        if (reply.error) fail(Error(reply.error.message));
        else ok(reply.result);
      };
      ws.addEventListener("message", onReply);
      ws.send(JSON.stringify({ id, method, params, jsonrpc: "2.0" }));
    });
}
try {
  // Obsolete helper variables must never select a second startup path
  // before the managed host instance and its runtime record are validated.
  const marker = join(home, "legacy-display");
  const unexpected = spawnSync(engine, [], { env: {
    ...env, ROVER_VIRTUAL_LAUNCH:"1", ROVER_VDISPLAY_OUT:marker,
    ROVER_VAPP_CMD:"true",
  }, cwd:home, timeout:5000 });
  assert.ifError(unexpected.error);
  assert.notEqual(unexpected.status, 0);
  await assert.rejects(stat(marker), {code:"ENOENT"});
  preview.listen(0, "127.0.0.1");
  await once(preview, "listening");
  const child = spawn(host, ["--direct-only", "--listen", "127.0.0.1:0"], {
    env,
    cwd: home,
    stdio: "ignore",
  });
  children.push(child);
  const rt = await runtime(child),
    call = await connect(rt);
  const boot = (binary) => {
    const worker = spawn(binary, [rt.instanceId, join(home, "daemon.json")], {
      env: {
        ...env,
        ...(process.env.ROVER_ATSPI_FIXTURE ? {
          DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS,
          DISPLAY:process.env.DISPLAY, XAUTHORITY:process.env.XAUTHORITY,
          XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR,
        } : {}),
      },
      cwd: home,
      stdio: "inherit",
    });
    children.push(worker);
    return worker;
  };
  let activeWorker = boot(engine);
  const status = async () => (await call("engine.status")).core;
  await until(async () => (await status()).build);
  const before = await status();
  const { session } = await call("pty.create", { shell: "/bin/sh", cwd: home });
  const sessionId = session.id;
  const first = await call("pty.attach", { sessionId });
  const { controlEpoch } = await call("pty.takeControl", { sessionId });
  const run = (op, params = {}) => call("automation.run", { op, ...params });
  await assert.rejects(
    run("start", { kind: "browser", url: "file:///invalid" }),
  );
  if (!process.env.ROVER_ATSPI_FIXTURE) {
    const url = "http://127.0.0.1:" + preview.address().port;
    const repo = join(home, "project");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env, cwd: home });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "test",
      ],
      { env, cwd: repo },
    );
    await call("repo.add", { path: repo });
    const { worktrees } = await call("worktree.list");
    const { profile } = await call("provider.upsertProfile", {
      name: "mock",
      protocol: "openai_compat",
      model: "local-test",
      apiKey: "local-test",
      baseUrl: url + "/v1",
    });
    const { thread } = await call("thread.create", {
      provider: "api",
      profileId: profile.id,
      worktreeId: worktrees[0].id,
    });
    const initial = await run("start", {
      kind: "browser",
      url,
      threadId: thread.id,
    });
    assert(initial.image.length > 100);
    assert(initial.logs.some((l) => l.includes("demo failure")));
    assert.equal((await run("page_find",{text:"Before"})).passed,true);
    assert.equal((await run("page_find",{text:"No matches here"})).passed,false);
    await assert.rejects(run("page_find",{text:"X".repeat(257)}));
    assert.equal((await run("status")).authorized,false);
    assert((await call("engine.status")).busy);
    const other = await connect(rt);
    await assert.rejects(other("automation.run", { op: "inspect" }));
    let next;
    if (newer) {
      next = boot(newer);
      await until(async () => (await status()).waiting);
    }
    await assert.rejects(call("automation.agentTool", {
      tool:"browser_read",threadId:thread.id,args:{op:"inspect"}
    }),/share/);
    await run("set_agent_control",{threadId:thread.id,enabled:true,readOnly:true});
    await call("thread.prompt", {
      threadId: thread.id,
      text: "test",
      mode: "execute",
    });
    const permissions=async()=> (await call("permission.list",{threadId:thread.id})).permissions;
    await until(async () => (await permissions()).some(p=>p.actionKind==="browser_use"));
    assert(calls[0].tools.some((t) => t.function.name === "browser_use"));
    const action = (await permissions()).find(p=>p.actionKind==="browser_use");
    assert.equal(action.single,true);
    assert.equal(JSON.parse(action.description).text, "approved");
    assert.equal(calls.length, 2);
    await call("permission.resolve",{permissionId:action.id,decision:"allow_once"});
    await assert.rejects(call("permission.resolve",{permissionId:action.id,decision:"allow_once"}));
    await until(async () => calls.length === 3);
    const response = JSON.parse(calls[2].messages.at(-1).content);
    assert(!response.image && !response.logs && response.items.length);
    assert.equal(response.items.find(i => i.fill).rect.length,4);
    assert((await run("status")).authorized);
    await run("revoke");
    assert.equal((await run("status")).authorized,false);
    console.log(
      "PASS API tool inspect, explicit approval, single use, image stays local",
    );
    await run("pause");
    await assert.rejects(run("inspect"));
    await run("resume");
    const current=await run("inspect");
    await run("fill", {
      target: current.items.find((i) => i.fill).id,
      text: "hello",
    });
    await run("click", {
      target: (await run("inspect")).items.find((i) => i.label === "Apply").id,
    });
    assert((await run("assert", { text: "hello" })).passed);
    const box=(await run("inspect")).items.find(i=>i.fill);
    await run("click",{target:box.id});
    const paste="验证".repeat(1200)+"末尾标记";
    await run("insert_text",{text:paste,fast:true});
    await run("click",{target:(await run("inspect")).items.find(i=>i.label==="Apply").id});
    assert((await run("assert",{text:"末尾标记"})).passed);
    await assert.rejects(run("insert_text",{text:"汉".repeat(23000),fast:true}));
    console.log("PASS long UTF-8 paste preserves the end, oversize paste rejected");
    await run("stop");
    if (newer) {
      await until(async () => (await status()).build > before.build);
      next.kill();
      await until(async () => (await status()).build === before.build);
    }
    const list = await call("pty.list");
    assert.equal(
      list.sessions.find((s) => s.id === sessionId).pid,
      session.pid,
    );
    await call("pty.input", { sessionId, controlEpoch, data: "echo survived\r" });
    await delay(300);
    const replay = await call("pty.attach", { sessionId, sinceSeq: first.seq });
    assert(replay.controlling && replay.seq > first.seq);
    assert(
      Buffer.from(replay.snapshotBase64, "base64")
        .toString()
        .includes("survived"),
    );
    assert(
      (await run("start", { kind: "browser", url: url + "/sensitive" }))
        .sensitive,
    );
    await run("stop");
    await run("start",{kind:"browser",url:url+"/other-tab",threadId:thread.id});
    const focused=await run("new_tab",{url});
    assert.equal(focused.tabs.length,2);
    await run("set_agent_control",{threadId:thread.id,enabled:true,readOnly:true});
    const readPage=async op=>JSON.parse((await call("automation.agentTool",{tool:"browser_read",threadId:thread.id,args:{op}})).output);
    assert.equal((await readPage("list_tabs")).tabs.length,1);
    assert.equal((await readPage("inspect")).tabs,undefined);
    const diagnostics=await readPage("console_logs");
    assert.equal(diagnostics.consoleLogs.some(l=>l.includes("previous-tab-secret")),false);
    await run("stop");
    console.log("PASS diagnostics and tab titles are limited to the current share");
    await run("start",{kind:"browser",url:url+"/?access_token=sample",threadId:thread.id});
    await assert.rejects(run("capture_reference",{threadId:thread.id}));
    await assert.rejects(run("set_agent_control",{threadId:thread.id,enabled:true,readOnly:true}));
    await run("stop");
    const initialForm=await run("start",{kind:"browser",url:url+"/late-form",threadId:thread.id});
    assert.equal(initialForm.sensitive,false);
    await run("set_agent_control",{threadId:thread.id,enabled:true,readOnly:true});
    await run("click",{target:initialForm.items.find(i=>i.label==="Expand").id,fast:true});
    const modelView=(op)=>call("automation.agentTool",{tool:"browser_read",threadId:thread.id,args:{op}});
    await assert.rejects(modelView("visual_snapshot"),/sensitive|share|private/i);
    await assert.rejects(modelView("console_logs"),/share|private/i);
    assert.equal((await run("status")).authorized,false);
    await run("stop");
    console.log("PASS current page privacy beyond the element limit, automatic revocation");
    if (process.platform === "linux") {
      for (const signal of ["SIGTERM","SIGKILL"]) {
        await run("start", {kind:"browser",url,threadId:thread.id});
        const probe = await activeBrowser(activeWorker);
        try {
          const exited = once(activeWorker,"exit",{signal:AbortSignal.timeout(8000)});
          activeWorker.kill(signal);
          await exited;
          await until(probe.released).catch(()=>assert.fail("orphaned browser after " + signal));
          await until(async()=>!(await status()).active && !(await status()).build);
          console.log("PASS browser released on engine " + signal, probe.count, "processes");
        } finally {
          await probe.clean();
        }
        activeWorker = boot(engine);
        await until(async()=>(await status()).build === before.build);
        await assert.rejects(run("inspect"));
      }
    }
    // Exercise the same finalizer used after a failed assertion, with a live target.
    if (process.platform === "linux") {
      await run("start", {kind:"browser",url,threadId:thread.id});
      const probe = await activeBrowser(activeWorker);
      try {
        await shutdownFixture([null,activeWorker],[]);
        await until(probe.released);
      } finally {
        await probe.clean();
      }
      console.log("PASS interrupted test releases browser helpers");
    }
    // Generate output while detached, then exercise both retained and lost history.
    const MiB = 1024 * 1024;
    let cursor = replay.seq;
    for (const size of [3, 9]) {
      const lease = await call("pty.takeControl", { sessionId });
      await call("pty.input", {
        sessionId, controlEpoch: lease.controlEpoch,
        data:
          "sleep .2; head -c " +
          size * MiB +
          " /dev/zero | tr '\\0' a; echo end > done-" +
          size +
          "\r",
      });
      await call("pty.detach", { sessionId });
      await until(async () => {
        try {
          return !!(await readFile(join(home, "done-" + size)));
        } catch {
          return false;
        }
      });
      await delay(200);
      const snapshot = await call("pty.attach", {
        sessionId,
        sinceSeq: cursor,
      });
      const bytes = Buffer.from(snapshot.snapshotBase64, "base64");
      assert(bytes.length >= Math.min(size, 8) * MiB);
      assert.equal(
        snapshot.seq - cursor - bytes.length,
        snapshot.droppedBytes || 0,
      );
      if (size === 3) assert(!snapshot.droppedBytes);
      if (size === 9) assert(snapshot.droppedBytes >= MiB);
      cursor = snapshot.seq;
    }
    console.log("PASS replay 3 MiB and exact gap after 9 MiB");
    console.log(
      "PASS browser, screenshot, logs, assertion, sensitive input, exclusive control, PTY",
      newer ? "hot swap + rollback" : "",
    );
  }
  if (process.env.ROVER_ATSPI_FIXTURE) {
    let target;
    await until(async () => {
      const list = await run("windows");
      target = list.items.find((i) => i.label === "Rover fixture");
      return !!target;
    });
    assert(target, "AT-SPI test window missing");
    const w = await run("start", { kind: "computer", target: target.id });
    await run("pause");
    assert.equal((await run("status")).paused,true);
    await run("resume");
    assert.equal((await run("status")).paused,false);
    const button = w.items.find((i) => i.label === "Confirm fixture");
    assert(button, JSON.stringify(w));
    const after = await run("click", { target: button.id });
    assert(after.items.some(i => i.label === "Confirmed"));
    await assert.rejects(run("click", { target: button.id }));
    await run("stop");
    await assert.rejects(run("inspect"));
    console.log("PASS AT-SPI single-window pause, resume, click, stale control rejection and stop");
  }
} finally {
  await shutdownFixture(children, sockets, preview);
  await rm(home, { recursive: true, force: true });
}
