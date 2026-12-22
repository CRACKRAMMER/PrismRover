// Run with an isolated session service. Optional AT-SPI fixture under a private bus.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [host, engine, newer] = process.argv.slice(2).map((p) => resolve(p));
const home = await mkdtemp(join(tmpdir(), "rover-automation-"));
const env = {
  HOME: home,
  PATH: process.env.PATH,
  PRISM_ROVER_CONFIG_DIR: join(home, "cfg"),
  PRISM_ROVER_DATA_DIR: home,
  PRISM_ROVER_DESKTOP_LAUNCH: "1",
};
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
      stdio: "inherit",
    });
    children.push(worker);
    return worker;
  };
  boot(engine);
  const status = async () => (await call("engine.status")).core;
  await until(async () => (await status()).build);
  const before = await status();
  const { session } = await call("pty.create", { shell: "/bin/sh", cwd: home });
  const sessionId = session.id;
  const first = await call("pty.attach", { sessionId });
  const run = (op, params = {}) => call("automation.run", { op, ...params });
  await assert.rejects(
    run("start", { kind: "browser", url: "https://example.org" }),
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
    assert((await call("engine.status")).busy);
    const other = await connect(rt);
    await assert.rejects(other("automation.run", { op: "inspect" }));
    let next;
    if (newer) {
      next = boot(newer);
      await until(async () => (await status()).waiting);
    }
    await call("thread.prompt", {
      threadId: thread.id,
      text: "test",
      mode: "execute",
    });
    await until(async () => !!(await run("status")).pending);
    assert(calls[0].tools.some((t) => t.function.name === "computer_use"));
    const action = (await run("status")).pending;
    assert.equal(action.action.text, "approved");
    assert.equal(calls.length, 2);
    await run("approve", { id: action.id });
    await assert.rejects(run("approve", { id: action.id }));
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
    await run("fill", {
      target: initial.items.find((i) => i.fill).id,
      text: "hello",
    });
    await run("click", {
      target: initial.items.find((i) => i.label === "Apply").id,
    });
    assert((await run("assert", { text: "hello" })).passed);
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
    await call("pty.input", { sessionId, data: "echo survived\r" });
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
    // Generate output while detached, then exercise both retained and lost history.
    const MiB = 1024 * 1024;
    let cursor = replay.seq;
    for (const size of [3, 9]) {
      await call("pty.input", {
        sessionId,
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
  for (const s of sockets) s.close();
  for (const p of children) if (p.exitCode === null) p.kill();
  preview.close();
  await delay(500);
  await rm(home, { recursive: true, force: true });
}
