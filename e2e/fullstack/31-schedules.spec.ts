import { test, expect } from "@playwright/test";
import { rename, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type {
  DurableWorkflowView,
  DurableWorkflowRunView as Run,
  WorkflowSchedules,
} from "../../packages/protocol/schema";
import { weekly } from "../../apps/web/src/components/automation/graph.logic";
import { pairDevice } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";

test.use({ timezoneId: "UTC" });

type Host = Parameters<Parameters<typeof withChat>[1]>[0];
async function setup({ host, profileId }: Host) {
  const {
    worktrees: [tree],
  } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
    "worktree.list",
  );
  const steps = weekly(false, { id: profileId, model: "fixture" });
  Object.assign(steps[0].flow!.action!, { current: 88 });
  const spec = { name: "Anomaly report", steps, repoId: tree.repoId };
  const { workflow: w } = await host.rpcCall<{ workflow: DurableWorkflowView }>(
    "workflow.upsert",
    spec,
  );
  const scope = {
    workflowId: w.id,
    expectedVersion: w.version,
    worktreeId: tree.id,
  };
  const list = async () =>
    (await host.rpcCall<{ runs: Run[] }>("workflow.runs", { workflowId: w.id }))
      .runs;
  const book = () => host.rpcCall<WorkflowSchedules>("workflow.schedules");
  const command = {
    ...scope,
    op: "preview",
    expectedRevision: 0,
    settings: {
      source: { kind: "file", path: "incoming.csv" },
      missed: "skip",
      maxRunsPerHour: 4,
      maxModelCallsPerHour: 2,
      releases: ["analysis"],
    },
  };
  return { scope, spec, command, list, book };
}
test("31 · visualize zone rules, clear grants on edit and revoke on republish", async ({
  page,
}) => {
  await withChat(page, async (c) => {
    const { host, api } = c;
    const { scope, spec, book } = await setup(c);
    await page.getByTestId("nav-automations").click();
    await page
      .getByTestId("automations-subtabs")
      .getByText("Workflows", { exact: true })
      .click();
    const panel = page.getByTestId("workflow-studio");
    await panel.getByRole("button", { name: "Schedule", exact: true }).click();
    const zone = panel.getByLabel("Time zone");
    const grant = panel.getByRole("checkbox", { name: /recurring release/i });
    await expect(grant).not.toBeChecked();
    await grant.check();
    await zone.fill("Asia/Shanghai");
    await expect(grant).not.toBeChecked();
    await panel.getByRole("button", { name: "Wed", exact: true }).click();
    await grant.check();
    const preview = panel.getByRole("button", { name: "Preview trigger" });
    await preview.click();
    await expect(panel.locator(".clock-preview span")).toHaveCount(3);
    await expect(panel.locator(".clock-preview")).toContainText("09:00");
    expect((await book()).schedules).toHaveLength(0);
    if (process.env.PRISM_EVIDENCE)
      await panel
        .locator(".flow-template")
        .screenshot({ path: join(process.env.PRISM_EVIDENCE, "schedule.png") });
    const enable = panel.getByRole("button", { name: "Confirm and enable" });
    await panel.getByLabel("Calls / profile / hour").fill("2");
    await expect(grant).not.toBeChecked();
    await expect(enable).toHaveCount(0);
    await preview.click();
    await enable.click();
    await panel.getByRole("button", { name: "Pause", exact: true }).click();
    const paused = panel.getByRole("button", { name: "Paused", exact: true });
    await expect(paused).toBeVisible();
    expect((await book()).schedules[0]).toMatchObject({
      state: "paused",
      settings: {
        releases: [],
        source: { expression: "0 9 * * 1,3", zone: "Asia/Shanghai" },
      },
    });
    await paused.click();
    await preview.click();
    await enable.click();
    await expect(
      panel.getByRole("button", { name: "Pause", exact: true }),
    ).toBeVisible();
    await host.rpcCall("workflow.upsert", {
      ...spec,
      id: scope.workflowId,
      expectedVersion: scope.expectedVersion,
      name: "Updated",
    });
    expect((await book()).schedules[0].state).toBe("needsReview");
    expect(api.requests).toHaveLength(0);
  });
});
test("31 · persisted trigger never lends consent to a manual run or a changed recipient", async ({
  page,
}) => {
  await withChat(page, async (c) => {
    const { host, api, repoPath, profileId } = c;
    const { command, scope, list, book } = await setup(c);
    const file = join(repoPath, "incoming.csv");
    await writeFile(file, "private metric");
    const peer = await pairDevice(host, "Peer");
    await expect(peer.call("workflow.schedules")).rejects.toThrow();
    await expect(peer.call("workflow.schedule", command)).rejects.toThrow();
    const edit = (patch: object = {}) =>
      host.rpcCall<{ consent: string }>("workflow.schedule", {
        ...command,
        ...patch,
      });
    await expect(
      edit({ settings: { ...command.settings, releases: ["done"] } }),
    ).rejects.toThrow();
    await expect(
      edit({
        settings: {
          ...command.settings,
          source: { kind: "file", path: "../outside.csv" },
        },
      }),
    ).rejects.toThrow();
    const { consent } = await edit();
    await expect(
      edit({
        op: "arm",
        consent,
        settings: { ...command.settings, maxRunsPerHour: 5 },
      }),
    ).rejects.toThrow();
    const armed = { op: "arm", consent };
    await edit(armed);
    await expect(edit(armed)).rejects.toThrow();
    const manual = await host.rpcCall<Run>("workflow.start", scope);
    expect(manual.run.status).toBe("waiting_signal");
    await host.rpcCall("workflow.cancel", { runId: manual.run.id });
    expect(api.requests).toHaveLength(0);
    api.setHandler(() => ({
      kind: "json",
      body: {
        choices: [{ message: { role: "assistant", content: "Check refunds" } }],
      },
    }));
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.stop();
    await writeFile(file, "updated private metric");
    await host.restart();
    await expect
      .poll(async () => {const r=(await list())[0]?.run; return r?.id!==manual.run.id && r?.status!=="running"},{timeout:25000})
      .toBe(true);
    const [completed] = await list();
    expect(completed.run.status, completed.run.lastError).toBe("completed");
    expect(JSON.parse(completed.steps[2].outputJson)).toMatchObject({
      actor: "schedule",
      approved: true,
      node: "analysis",
    });
    expect(api.requests).toHaveLength(1);
    expect(JSON.stringify(api.requests[0].body)).not.toContain(
      "private metric",
    );
    expect((await book()).schedules[0].lastRun).toBe(completed.run.id);
    await host.rpcCall("provider.upsertProfile", {
      id: profileId,
      name: "New recipient",
      protocol: "openai_compat",
      baseUrl: api.baseUrl,
      model: "updated",
      apiKey: "dummy",
    });
    await host.restart();
    await expect
      .poll(async () => (await book()).schedules[0]?.state, { timeout: 25000 })
      .toBe("needsReview");
    expect(api.requests).toHaveLength(1);
    expect(await list()).toHaveLength(2);
  });
});
test("31 · a 429 honours the server deadline across a restart without fallback", async ({
  page,
}) => {
  await withChat(page, async (c) => {
    const { host, api } = c;
    const { scope, command, list } = await setup(c);
    const preview = {
      ...command,
      settings: {
        ...command.settings,
        source: {
          kind: "once",
          zone: "UTC",
          at: new Date(Date.now() + 600000).toISOString().slice(0, 19),
        },
      },
    };
    await expect(host.rpcCall("workflow.schedule", preview)).rejects.toThrow();
    api.setHandler(() => ({
      kind: "json",
      status: 429,
      headers: { "retry-after": "714" },
      body: { error: "private" },
    }));
    const run = async () => {
      const { run: r, steps } = await host.rpcCall<Run>(
        "workflow.start",
        scope,
      );
      expect(r.status).toBe("waiting_signal");
      await host.rpcCall("workflow.signal", {
        runId: r.id,
        requestId: r.activeRequestId,
        stepId: steps[r.currentStep].stepId,
        attempt: r.activeAttempt,
        expectedRevision: r.runRevision,
        decisionId: "approved_" + r.id,
        approved: true,
      });
      await expect
        .poll(async () => (await list())[0]?.run.status)
        .toBe("failed");
    };
    await run();
    expect(api.requests).toHaveLength(1);
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.restart();
    const limits = await host.rpcCall<{
      cooldowns: { remainingSecs: number }[];
    }>("rateLimit.status");
    expect(limits.cooldowns[0].remainingSecs).toBeGreaterThan(650);
    await run();
    expect(api.requests).toHaveLength(1);
  });
});


test("31 · paired workflow status hides release and watch settings, pause updates both windows",async({page,browser})=>{
 await withChat(page,async c=>{
   const {host,repoPath,api}=c;
   const {book,command}=await setup(c);
   await writeFile(join(repoPath,"incoming.csv"),"local metric");
   const peer=await pairDevice(host,"Companion"),read=await pairDevice(host,"Read only","view");
   const {consent}=await host.rpcCall<{consent:string}>("workflow.schedule",command);
   await host.rpcCall("workflow.schedule",{...command,op:"arm",consent});
   const status=()=>read.call<{schedules:{revision:number;workflowId:string;state:string}[]}>("workflow.scheduleStatus",{});
   const [row]=(await status()).schedules;
   expect(row.state).toBe("active");
   expect(JSON.stringify(row)).not.toMatch(/settings|incoming.csv|releases|analysis|pending|scope|cursor/);
   const pause={workflowId:row.workflowId,expectedRevision:row.revision};
   await expect(read.call("workflow.pauseSchedule",pause)).rejects.toThrow();
   await expect(peer.call("workflow.pauseSchedule",{...pause,expectedRevision:row.revision-1})).rejects.toThrow(/changed/);
   const remote=await browser.newPage();
   const {seedLiveConnection,attachBrowserErrorCollector}=await import("../fixtures/webServer");
   const errors=attachBrowserErrorCollector(remote);
   try{
    await seedLiveConnection(remote,{localHttpUrl:host.runtime.localHttpUrl,authToken:peer.token});
    await remote.goto(new URL(page.url()).origin);
    for (const p of [page,remote]){
     await p.getByTestId("nav-automations").click();
     await p.getByTestId("automations-subtab-workflows").click();
    }
    const clock=remote.locator(".flow-clock");
    await expect(page.locator(".flow-clock")).toContainText("Watching");
    await expect(clock).toContainText("Active");
    await clock.getByRole("button",{name:"Pause",exact:true}).click();
    await expect(clock).toContainText("Paused");
    await expect(page.locator(".flow-clock")).toContainText("Paused");
    await expect(clock.getByRole("button")).toHaveCount(0);
    expect((await book()).schedules[0].state).toBe("paused");
    await expect(peer.call("workflow.pauseSchedule",pause)).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
    errors.assertClean();
   }finally{ await remote.close(); }
 });
});


test("31 · workflow preview consent is invalid after an identical checkout replaces the selected folder", async ({
  page,
}) => {
  await withChat(page, async (c) => {
    const { command, book } = await setup(c);
    const { host, repoPath, api } = c;
    await writeFile(join(repoPath, "incoming.csv"), "same input");
    const { consent } = await host.rpcCall<{ consent: string }>("workflow.schedule", command);
    const original = repoPath + "-first";
    await rename(repoPath, original);
    execFileSync("git", ["clone", "--no-local", "-q", original, repoPath], {
      cwd: original, env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    await writeFile(join(repoPath, "incoming.csv"), "same input");
    await expect(host.rpcCall("workflow.schedule", { ...command, op: "arm", consent })).rejects.toThrow();
    expect((await book()).schedules).toHaveLength(0);
    expect(api.requests).toHaveLength(0);
  });
});

