import { test, expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import { weekly } from "../../apps/web/src/components/automation/graph.logic";
import type {
  DurableWorkflowRunView as Run,
  DurableWorkflowView as Workflow,
  Worktree,
} from "../../packages/protocol/schema";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];
async function setup({ host, profileId }: Scope, review = false) {
  const {
    worktrees: [tree],
  } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
  const steps = review
    ? [
        { id: "gate", title: "Confirm", kind: "human_signal" },
        {
          id: "act",
          title: "Analyze",
          kind: "agent_prompt",
          provider: "api",
          model: "fixture",
          profileId,
          prompt: "Summarize",
        },
      ]
    : weekly(false);
  const { workflow: w } = await host.rpcCall<{ workflow: Workflow }>(
    "workflow.upsert",
    { name: "Cost review", steps, repoId: tree.repoId },
  );
  const request = {
    workflowId: w.id,
    expectedVersion: w.version,
    worktreeId: tree.id,
    requestId: "once_for_this_device",
  };
  const list = async () =>
    (await host.rpcCall<{ runs: Run[] }>("workflow.runs", { workflowId: w.id }))
      .runs;
  return { request, steps, list, tree };
}

test("99 · a manual run can be recovered after completion, restart and a definition change, with one journal per actor", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { host } = scope;
    const { request, steps, tree, list } = await setup(scope);
    const start = (patch = {}) =>
      host.rpcCall<Run>("workflow.start", { ...request, ...patch });
    const one = await start();
    expect(one.run.status).toBe("completed");
    const again = await start();
    expect(again.run.id).toBe(one.run.id);
    expect(await list()).toHaveLength(1);
    const cmd = { commandId: request.requestId };
    expect(await host.rpcCall("command.lookup", cmd)).toMatchObject({
      found: true,
      receipt: {
        operation: "workflow.start",
        status: "accepted",
        result: { runId: one.run.id },
      },
    });
    await expect(start({ worktreeId: "another" })).rejects.toThrow();
    await expect(start({ expectedVersion: 999 })).rejects.toThrow();
    await expect(start({ requestId: "" })).rejects.toThrow();
    await expect(start({ requestId: false })).rejects.toThrow();
    await expect(
      start({ expectedReceiptScope: "different-device" }),
    ).rejects.toThrow();
    const peer = await pairDevice(host, "Controller");
    expect(await peer.call("command.lookup", cmd)).toMatchObject({
      found: false,
    });
    const remote = await peer.call<Run>("workflow.start", request);
    expect(remote.run.id).not.toBe(one.run.id);
    expect((await peer.call<Run>("workflow.start", request)).run.id).toBe(
      remote.run.id,
    );
    const results = await Promise.all([
      start({ requestId: "twin" }),
      start({ requestId: "twin" }),
    ]);
    expect(results[0].run.id).toBe(results[1].run.id);
    expect(await list()).toHaveLength(3);
    await host.rpcCall("workflow.upsert", {
      id: request.workflowId,
      expectedVersion: request.expectedVersion,
      repoId: tree.repoId,
      name: "Updated",
      steps,
    });
    await page.goto("about:blank");
    await host.restart();
    expect((await start()).run.id).toBe(one.run.id);
    expect(await list()).toHaveLength(3);
  });
});

test("99 · a manual run cannot cross a branch switch between decision and first effect", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { host, api, repoPath } = scope;
    const { request, list } = await setup(scope, true);
    const start = () => host.rpcCall<Run>("workflow.start", request);
    const { run } = await start();
    expect(run.status).toBe("waiting_signal");
    execFileSync("git", ["switch", "-qc", "other"], { cwd: repoPath });
    api.enqueue({ kind: "sse_text", chunks: ["wrong branch"] });
    await host.rpcCall("workflow.signal", {
      runId: run.id,
      approved: true,
      requestId: run.activeRequestId,
      expectedRevision: run.runRevision,
      attempt: run.activeAttempt,
      decisionId: "approved_once",
    });
    await expect
      .poll(async () => (await list())[0].run.status)
      .not.toBe("running");
    expect(api.requests).toHaveLength(0);
    expect((await list())[0].run.status).toBe("failed");
    expect((await start()).run.id).toBe(run.id);
    await expect(
      host.rpcCall("workflow.start", {
        ...request,
        requestId: "new_intent",
        expectedBranch: "main",
      }),
    ).rejects.toThrow();
    expect(await list()).toHaveLength(1);
  });
});

test("99 · check a missing acknowledgement after reloading the workspace without starting it again", async ({
  page,
}) => {
  const commands: string[] = [];
  const checks: string[] = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    let lose: number | string | undefined;
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "workflow.start") {
        commands.push(req.params.requestId);
        if (commands.length === 1) lose = req.id;
      }
      if (
        req.method === "command.lookup" &&
        commands.includes(req.params.commandId)
      )
        checks.push(req.params.commandId);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const response = JSON.parse(raw.toString());
      if (lose !== undefined && response.id === lose && response.result) {
        lose = undefined;
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: response.id,
            error: { code: -32603, message: "reply lost" },
          }),
        );
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async (scope) => {
    const { list } = await setup(scope);
    const panel = page.getByTestId("workflow-studio");
    const open = async () => {
      await page.getByTestId("nav-automations").click();
      await page
        .getByTestId("automations-subtabs")
        .getByText("Workflows", { exact: true })
        .click();
      await expect(
        panel.getByText("Cost review", { exact: true }).first(),
      ).toBeVisible();
    };
    await open();
    const run = panel.getByRole("button", { name: "Run", exact: true });
    const check = panel.getByRole("button", { name: "Check run", exact: true });
    await run.click();
    await expect(check).toBeVisible();
    expect(commands[0]).toMatch(/^wf_/);
    expect(await list()).toHaveLength(1);
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await open();
    await expect(run).toHaveCount(0);
    await check.click();
    await expect(check).toHaveCount(0);
    await expect(run).toBeEnabled();
    expect(checks).toContain(commands[0]);
    expect(commands).toHaveLength(1);
    expect(await list()).toHaveLength(1);
    await run.click();
    await expect.poll(async () => (await list()).length).toBe(2);
    expect(commands[1]).not.toBe(commands[0]);
  });
});

test("99 · failed step insertion rolls back the manual start, including its receipt", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { host } = scope;
    const { request, list } = await setup(scope);
    const start = () => host.rpcCall<Run>("workflow.start", request);
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec(
        "CREATE TRIGGER reject_step BEFORE INSERT ON durable_workflow_steps BEGIN SELECT RAISE(ABORT,'test failure');END;",
      );
      await expect(start()).rejects.toThrow();
      expect(await list()).toHaveLength(0);
      expect(
        await host.rpcCall("command.lookup", { commandId: request.requestId }),
      ).toEqual({ found: false });
      db.exec("DROP TRIGGER reject_step");
    } finally {
      db.close();
    }
    const run = await start();
    expect(run.run.status).toBe("completed");
    expect(await list()).toHaveLength(1);
  });
});

test("99 · a model reservation delayed by the rate limit checks the approved branch again before sending", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { host, profileId, api, repoPath } = scope;
    const { tree } = await setup(scope);
    const steps = weekly(false, { id: profileId, model: "fixture" });
    Object.assign(steps[0].flow!.action!, { current: 88 });
    const { workflow: w } = await host.rpcCall<{ workflow: Workflow }>(
      "workflow.upsert",
      { name: "Delayed", repoId: tree.repoId, steps },
    );
    const { run } = await host.rpcCall<Run>("workflow.start", {
      workflowId: w.id,
      expectedVersion: w.version,
      worktreeId: tree.id,
      requestId: "rate_wait",
    });
    expect(run.status).toBe("waiting_signal");
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    api.enqueue({
      kind: "json",
      body: {
        choices: [{ message: { role: "assistant", content: "wrong branch" } }],
      },
    });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const reserved = db.prepare(
        "SELECT lease FROM workflow_calls WHERE run_id=? AND step_id='analysis'",
      );
      db.prepare(
        "INSERT INTO workflow_calls(run_id,step_id,account,started,lease) VALUES ('earlier','analysis',?,?,0)",
      ).run(profileId, Date.now());
      const pending = host.rpcCall<Run>("workflow.signal", {
        runId: run.id,
        approved: true,
        requestId: run.activeRequestId,
        expectedRevision: run.runRevision,
        attempt: run.activeAttempt,
        decisionId: "confirmed_data",
      });
      await expect
        .poll(() => Number(reserved.get(run.id)?.lease), {
          intervals: [5, 10, 20],
        })
        .toBeGreaterThan(0);
      execFileSync("git", ["switch", "-qc", "unapproved"], { cwd: repoPath });
      await pending;
      await expect.poll(() => Number(reserved.get(run.id)?.lease)).toBe(0);
      expect(api.requests).toHaveLength(0);
      const rows = await host.rpcCall<{ runs: Run[] }>("workflow.runs", {
        workflowId: w.id,
      });
      expect(rows.runs[0].run.status).toBe("failed");
    } finally {
      db.close();
    }
  });
});

test("99 · an isolated checkout belongs only to the original manual start, including later checks", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { host } = scope;
    const { tree } = await setup(scope);
    const { workflow: w } = await host.rpcCall<{ workflow: Workflow }>(
      "workflow.upsert",
      {
        name: "Fresh tree",
        baseBranch: tree.branch,
        repoId: tree.repoId,
        steps: [
          { id: "wt", kind: "worktree_create", title: "Separate worktree" },
          {
            id: "verify",
            kind: "shell_verify",
            title: "Read status",
            command: "git status --short",
          },
        ],
      },
    );
    const request = {
      workflowId: w.id,
      expectedVersion: w.version,
      requestId: "once_isolated",
    };
    await expect(
      host.rpcCall("workflow.start", { ...request, worktreeId: tree.id }),
    ).rejects.toThrow();
    const first = await host.rpcCall<Run>("workflow.start", request);
    expect(first.run.status).toBe("completed");
    expect(first.run.worktreeId).not.toBe(tree.id);
    expect(first.steps.map((s) => s.status)).toEqual([
      "completed",
      "completed",
    ]);
    const second = await host.rpcCall<Run>("workflow.start", request);
    expect(second.run.worktreeId).toBe(first.run.worktreeId);
    const { worktrees } = await host.rpcCall<{ worktrees: Worktree[] }>(
      "worktree.list",
    );
    expect(worktrees).toHaveLength(2);
    const created = worktrees.find((t) => t.id === first.run.worktreeId)!;
    expect(created.branch).toBe("wt/" + first.run.id);
    expect(first.steps[0].outputJson).not.toContain(created.path);
  });
});
