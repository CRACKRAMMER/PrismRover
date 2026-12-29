// Exercise the previous release and its replacement in one isolated data directory.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [previous, next] = process.argv.slice(2).map((p) => resolve(p));
assert(
  previous && next,
  "node scripts/upgrade-engine.mjs <old-proverd> <new-proverd>",
);
const home = await mkdtemp(join(tmpdir(), "rover-upgrade-"));
const env = {
  HOME: home,
  USERPROFILE: home,
  PATH: process.env.PATH,
  PRISM_ROVER_CLI_DISCOVERY: "explicit",
  PRISM_ROVER_VAULT_BACKEND: "file-fallback",
  PRISM_ROVER_CONFIG_DIR: join(home, "config"),
  PRISM_ROVER_DATA_DIR: join(home, "data"),
  PRISM_ROVER_DESKTOP_LAUNCH: "1",
};
const requests = [];
const decisions = process.env.PRISM_UPGRADE_DECISIONS === "1";
const counts = { quota: 0, interview: 0, review: 0 };
let completeFirst;
const hold = new Promise((resolve) => {
  completeFirst = resolve;
});
const api = createServer(async (req, res) => {
  // Model discovery is an independent GET and must not release the held
  // completion or be counted as a second prompt.
  if (req.method === "GET" && req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "test-only" }] }));
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  let data = "";
  for await (const part of req) data += part;
  try {
    const body = JSON.parse(data);
    if (decisions && body.model === "review") {
      counts.review++;
      const first = counts.review === 1;
      const message = first ? {
        role: "assistant", tool_calls: [{
          type: "function", id: "upgrade_review",
          function: {
            name: "run_shell",
            arguments: JSON.stringify({command: "echo denied > should-not-exist"}),
          },
        }],
      } : { role: "assistant", content: "Permission was denied" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({choices:[{message, finish_reason:first?"tool_calls":"stop"}]}));
      return;
    }
    if (decisions && body.model === "quota") {
      counts.quota++;
      res.writeHead(429, { "content-type": "application/json", "retry-after": "600" });
      res.end(JSON.stringify({ error: { message: "HTTP 429, quota exceeded" } }));
      return;
    }
    if (decisions && body.model === "interview") {
      counts.interview++;
      const question = { id: "scope", prompt: "Continue this migration?", options: [{ id: "yes",label:"Continue" },{id:"no",label:"Stop"}] };
      const fence = String.fromCharCode(96).repeat(3);
      const content = fence+"prover-question\n"+JSON.stringify(question)+"\n"+fence;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role:"assistant",content },finish_reason:"stop" }] }));
      return;
    }
    requests.push(body);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (requests.length === 1) await hold;
  res.setHeader("Content-Type", "application/json");
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            role: "assistant",
            content: "answer-number-" + requests.length,
          },
          finish_reason: "stop",
        },
      ],
    }),
  );
});
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("timeout waiting for condition");
}
const children = [];
const sockets = [];
function launch(binary, from) {
  const args = ["--direct-only", "--listen", "127.0.0.1:0"];
  if (from) args.push("--desktop-upgrade-from", from);
  const child = spawn(binary, args, {
    cwd: home,
    env,
    stdio: ["ignore", "ignore", "inherit"],
  });
  children.push(child);
  return child;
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
      const timeout = setTimeout(() => fail(Error("timeout " + method)), 5000);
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
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const repo = join(home, "repo");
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
      "seed",
    ],
    { env, cwd: repo },
  );
  const old = launch(previous);
  const initial = await runtime(old);
  const call = await connect(initial);
  assert((await call("engine.status")).managed);
  const { profile } = await call("provider.upsertProfile", {
    name: "upgrade test",
    protocol: "openai_compat",
    baseUrl: "http://127.0.0.1:" + api.address().port + "/v1",
    model: "test-only",
    apiKey: "test-only",
  });
  await call("repo.add", { path: repo });
  const { worktrees } = await call("worktree.list");
  const { thread } = await call("thread.create", {
    worktreeId: worktrees[0].id,
    provider: "api",
    profileId: profile.id,
  });
  const schedule = {
    name: "After upgrade",
    mode: "session",
    every: "once",
    threadId: thread.id,
    text: "check",
    next: Math.floor(Date.now() / 1000) + 3600,
  };
  const hasDesk = !!(await call("thread.list")).desk;
  if (hasDesk) await call("desk.edit", { action: "job.save", job: schedule });
  const oldSchedule=hasDesk ? (await call("thread.list")).desk.jobs[0] : undefined;
  const { session } = await call("pty.create", { shell: "/bin/sh", cwd: home });
  const sessionId = session.id;
  await call("pty.attach", { sessionId });
  const { controlEpoch } = await call("pty.takeControl", { sessionId });
  await call("pty.input", { sessionId, controlEpoch, data: "MARK=survived\r" });
  let waiting, cooled, reviewing;
  const pendingReview = async () => (await call("permission.list",{status:"pending"})).permissions.find(p=>p.threadId===reviewing);
  if (decisions) {
    const start = async(model) => {
      const {profile:extra}=await call("provider.upsertProfile",{
        name:model,protocol:"openai_compat",baseUrl:"http://127.0.0.1:"+api.address().port+"/v1", model,apiKey:"test-only",
      });
      const {thread:t}=await call("thread.create",{ worktreeId:worktrees[0].id,provider:"api",model,profileId:extra.id,title:model,policy:"request_review" });
      await call("thread.prompt",{threadId:t.id,text:model,...(model==="interview"?{grillMe:true,mode:"plan"}:{})});
      // Legacy hosts can report idle after emitting an unanswered question.
      // Use the decision itself as the barrier, independent of the label.
      if (model === "interview") {
        await until(async()=>(await call("question.list")).questions.some(q=>q.threadId===t.id));
      } else if (model === "review") {
        reviewing=t.id;
        await until(pendingReview);
      } else {
        await until(async()=>(await call("thread.get",{threadId:t.id})).thread.status==="blocked");
      }
      return t.id;
    };
    cooled=await start("quota");
    waiting=await start("interview");
    await start("review");
    assert((await call("question.list")).questions.some(q=>q.threadId===waiting));
  }
  const replacement = launch(next, initial.instanceId);
  await delay(5400);
  const rival = launch(next, initial.instanceId);
  const [rivalCode] = await once(rival,"exit",{signal:AbortSignal.timeout(5000)});
  assert.equal(rivalCode,0,"a second upgrader must leave the waiting process alone");
  assert.equal((await call("engine.status")).instance, initial.instanceId);
  assert.equal(
    (await call("pty.list")).sessions.find((s) => s.id === sessionId).pid,
    session.pid,
  );
  await call("pty.input", { sessionId, controlEpoch, data: 'echo "$MARK" > proof\r' });
  await delay(300);
  assert.equal(
    (await readFile(join(home, "proof"), "utf8")).trim(),
    "survived",
  );
  await call("pty.input", { sessionId, controlEpoch, data: "exit\r" });
  await call("thread.prompt", { threadId: thread.id, text: "first request" });
  await until(() => requests.length === 1);
  await delay(5200);
  assert.equal((await call("engine.status")).instance, initial.instanceId);
  assert((await call("engine.status")).busy);
  completeFirst();
  if(decisions) {
    await until(async()=>(await call("thread.get",{threadId:thread.id})).thread.status==="idle");
    await delay(5700);
    assert.equal((await call("engine.status")).instance,initial.instanceId);
    assert((await call("question.list")).questions.some(q=>q.threadId===waiting));
    const decision = (await call("question.list")).questions.find(q=>q.threadId===waiting);
    await call("question.answer",{questionId:decision.id,cancelled:true,answers:{}});
    await until(async()=>(await call("question.list")).questions.length===0);
    // Let an entire upgrade polling interval elapse with only the tool
    // approval outstanding. The pending record must still be actionable.
    const approval = await pendingReview();
    assert.ok(approval?.id);
    await delay(6300);
    assert.equal((await call("engine.status")).instance, initial.instanceId);
    assert.equal((await pendingReview())?.id, approval.id);
    await call("permission.resolve", {permissionId:approval.id, decision:"deny"});
    await until(async()=>!(await pendingReview()));
    await until(async()=>(await call("thread.get",{threadId:reviewing})).thread.status==="idle");
  }
  const updated = await runtime(replacement);
  assert.equal(updated.nodeId, initial.nodeId);
  assert.notEqual(updated.instanceId, initial.instanceId);
  assert(updated.desktopBuild && updated.authToken !== initial.authToken);
  const fresh = await connect(updated);
  assert(
    (await fresh("agent.listModels", { provider: "api" })).models.some(
      (m) => m.profileId === profile.id,
    ),
  );
  if(decisions){
    const {thread:preserved,events}=await fresh("thread.get",{threadId:cooled});
    assert.equal(preserved.turnCount,1);
    assert(events.some(e=>e.kind==="error" && e.payload.quotaExhausted));
    assert.equal((await fresh("question.list")).questions.length,0);
    assert.equal((await fresh("permission.list",{status:"pending"})).permissions.length,0);
    await assert.rejects(readFile(join(repo,"should-not-exist")), {code:"ENOENT"});
    assert.deepEqual(counts,{quota:1,interview:1,review:2});
    console.log("PASS: interview and tool approval protected, denial respected, idle quota block preserved without replay");
  }
  assert.equal(requests.length, 1);
  await fresh("thread.prompt", { threadId: thread.id, text: "second request" });
  await until(() => requests.length === 2);
  assert(
    JSON.stringify(requests[1].messages).includes("answer-number-1"),
    "context missing",
  );
  await until(async () => !(await fresh("engine.status")).busy);
  if (!hasDesk) await fresh("desk.edit", { action: "job.save", job: schedule });
  let [job] = (await fresh("thread.list")).desk.jobs;
  assert.equal(job.next, schedule.next);
  assert.equal(job.text, schedule.text);
  assert.equal(job.threadId, schedule.threadId);
  if(oldSchedule && !oldSchedule.revision){
    // Legacy engines did not record the account or authority for an unattended run.
    assert.equal(job.targetStatus,"requiresBinding");
    assert.equal(job.enabled,false);
    await fresh("desk.edit",{action:"job.save",id:job.id,expectedRevision:job.revision,job:schedule});
    [job]=(await fresh("thread.list")).desk.jobs;
  }
  assert.ok(job.revision>0);
  assert.equal(job.profileId,profile.id);
  assert.equal(job.enabled, true);
  assert.equal((await fresh("engine.status")).scheduled, true);
  await assert.rejects(
    fresh("engine.quit", { instance: updated.instanceId, force: false }),
    /work is still active/,
  );
  await fresh("desk.edit", { action: "job.delete", id: job.id, expectedRevision: job.revision });
  assert.equal((await fresh("engine.status")).scheduled, false);
  const same = launch(next, updated.instanceId);
  const [code] = await once(same, "exit", {
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(code, 0);
  assert.equal((await fresh("engine.status")).instance, updated.instanceId);
  console.log(
    "PASS: live PTY, in-progress API turn, resumed context, idle takeover, fresh credentials, persisted profile, schedule protection, same-build no-op",
  );
} finally {
  completeFirst();
  api.closeAllConnections();
  api.close();
  for (const ws of sockets) ws.close();
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode) continue;
    const done = once(child, "exit");
    child.kill();
    await done;
  }
  await rm(home, { force: true, recursive: true });
}
