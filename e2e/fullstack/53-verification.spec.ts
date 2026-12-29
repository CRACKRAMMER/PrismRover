import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { readFile, writeFile, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { pairDevice, startIsolatedProverd } from "../fixtures/proverd";
import type { RpcResult, PolicyRules } from "../../packages/protocol/schema";

const checks = (workspace: string, command: string, rounds = 1) =>
  writeFile(
    join(workspace, "prover.yaml"),
    JSON.stringify({
      verification: {
        runAfterTurn: true,
        maxAutoFixRounds: rounds,
        checks: [{ name: "Review", command, timeoutSec: 10, required: true }],
      },
    }),
  );
const gate = (id: string, threadId: string) => ({ worktreeId: id, threadId });
type Preview = RpcResult<"verification.preview">;
type Worktrees = { worktrees: { id: string }[] };

test("53 · verification requires an explicit preview, scoped to command, actor and checkout", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<Worktrees>("worktree.list");
    const params = gate(wt.id, threadId);
    const output = join(repoPath, "report.txt");
    const cmd = "printf '%s' checked > report.txt";
    await checks(repoPath, cmd);
    const trigger = page.getByTitle("Run Verification Gates");
    if (!(await trigger.isVisible()))
      await page.getByTestId("nav-review").click();
    await trigger.click();
    const preview = page.getByRole("region", {
      name: "Review verification commands",
    });
    await expect(preview.getByText(cmd)).toBeVisible();
    await expect(preview.getByText("Required · 10s")).toBeVisible();
    await preview.getByRole("button", { name: "Cancel" }).click();
    expect(existsSync(output)).toBe(false);
    await expect(host.rpcCall("verification.run", params)).rejects.toThrow(
      /preview/i,
    );
    const peer = await pairDevice(host, "Peer");
    const view = await pairDevice(host, "Observer", "view");
    await expect(view.call("verification.preview", params)).rejects.toThrow();
    const get = async () =>
      (await host.rpcCall<Preview>("verification.preview", params)).ticket;
    await expect(
      peer.call("verification.run", { ...params, ticket: await get() }),
    ).rejects.toThrow(/preview/i);
    const old = await get();
    await checks(repoPath, cmd + "-other");
    await expect(
      host.rpcCall("verification.run", { ...params, ticket: old }),
    ).rejects.toThrow(/preview/i);
    expect(existsSync(output)).toBe(false);
    await checks(repoPath, cmd);
    await trigger.click();
    await expect(preview.getByText(cmd)).toBeVisible();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "review-checks.png"),
      });
    await preview.getByRole("button", { name: "Run once" }).click();
    await expect
      .poll(() => readFile(output, "utf8").catch(() => ""))
      .toBe("checked");
    await expect(preview).not.toBeVisible();
    const current = { ...params, ticket: await get() };
    await expect
      .poll(() =>
        host
          .rpcCall<RpcResult<"verification.list">>("verification.list", params)
          .then(({ reports }) => reports.length),
      )
      .toBe(1);
    const { report } = await host.rpcCall<RpcResult<"verification.run">>(
      "verification.run",
      current,
    );
    expect(report).toMatchObject({
      passed: true,
      turn: 0,
      autoFixRound: 0,
      checks: [{ name: "Review", outputTail: "" }],
    });
    await expect(host.rpcCall("verification.run", current)).rejects.toThrow(
      /preview/i,
    );
    await checks(repoPath, "echo \u202e print");
    await expect(get()).rejects.toThrow(/invalid/i);
    await checks(repoPath, "printf '%s' fixture");
    await host.rpcCall("policy.setRules", {
      rules: { denyCommands: ["printf*"] },
    });
    await expect(get()).rejects.toThrow(/denied/i);
  });
});

test("53 · revocation terminates the verification process group and forbids subsequent checks", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<Worktrees>("worktree.list");
    const params = gate(wt.id, threadId);
    const peer = await pairDevice(host, "Mobile");
    const mark = join(repoPath, "started");
    await checks(
      repoPath,
      "echo go > started; sleep 1.5; echo late > unexpected",
    );
    const { ticket } = await peer.call<Preview>("verification.preview", params);
    const run = peer.call("verification.run", { ...params, ticket }).then(
      () => "unexpected",
      () => "revoked",
    );
    await expect.poll(() => existsSync(mark)).toBe(true);
    await host.rpcCall("device.setAccess", { id: peer.id, access: "view" });
    expect(await run).toBe("revoked");
    // Remain beyond the timer in the original process to detect orphaned children.
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(existsSync(join(repoPath, "unexpected"))).toBe(false);
  });
});

test("53 · invalid, symlinked or stale verification settings fail before execution", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId, api }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<Worktrees>("worktree.list");
    const path = join(repoPath, "prover.yaml");
    const get = () =>
      host.rpcCall("verification.preview", gate(wt.id, threadId));
    await checks(host.home, "echo bad > outside");
    await symlink(join(host.home, "prover.yaml"), path);
    await expect(get()).rejects.toThrow();
    await expect(
      host.rpcCall("thread.prompt", { threadId, text: "untrusted" }),
    ).rejects.toThrow();
    await unlink(path);
    await writeFile(path, "bad: [");
    await expect(get()).rejects.toThrow();
    await expect(
      host.rpcCall("thread.prompt", { threadId, text: "broken" }),
    ).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
    expect(existsSync(join(repoPath, "outside"))).toBe(false);
  });
});

test("53 · budget and fix limits survive restart, reject stale forms and do not clobber unreadable configuration", async () => {
  const host = await startIsolatedProverd();
  try {
    const fetch = async () =>
      (await host.rpcCall<{ rules: PolicyRules }>("policy.getRules")).rules;
    const save = (rules: Partial<PolicyRules>) =>
      host.rpcCall("policy.setRules", { rules });
    const base = await fetch();
    expect(base.maxAutoFixRetries).toBe(2);
    const rules = {
      ...base,
      maxAutoFixRetries: 0,
      dailyBudgetUsd: 1.25,
      pauseOnBudgetExceeded: true,
    };
    await save(rules);
    await expect(save({ ...base, computerUseEnabled: true })).rejects.toThrow(
      /changed/i,
    );
    await expect(save({ maxAutoFixRetries: 4 })).rejects.toThrow(/invalid/i);
    await expect(save({ maxAutoFixRetries: 1.25 })).rejects.toThrow(/invalid/i);
    await expect(save({ dailyBudgetUsd: -1 })).rejects.toThrow(/invalid/i);
    await host.restart();
    const current = await fetch();
    expect(current).toMatchObject({
      maxAutoFixRetries: 0,
      dailyBudgetUsd: 1.25,
      pauseOnBudgetExceeded: true,
      computerUseEnabled: false,
    });
    const path = join(host.configDir, "config.yaml");
    const invalid = "unreadable: [";
    await writeFile(path, invalid);
    await expect(save({ computerUseEnabled: true })).rejects.toThrow(
      /configuration/i,
    );
    expect((await fetch()).computerUseEnabled).toBe(false);
    expect(await readFile(path, "utf8")).toBe(invalid);
  } finally {
    await host.cleanup();
  }
});

test("53 · a successful verification continuation follows its receipt, while a new session honors zero retries and edits a draft", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath, threadId, create }) => {
    const look = (tid = threadId) =>
      host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId: tid });
    const key = "scoped-retry-1";
    const receipt = () =>
      host.rpcCall<RpcResult<"command.lookup">>("command.lookup", {
        commandId: key,
      });
    await checks(
      repoPath,
      "if test -f first; then echo ok; else echo 'expected diagnostic'; echo x > first; exit 1; fi",
      3,
    );
    await host.rpcCall("policy.setRules", { rules: { maxAutoFixRetries: 1 } });
    api.enqueue(
      { kind: "sse_text", chunks: ["First answer"] },
      { kind: "sse_text", chunks: ["Fixed answer"] },
    );
    const params = { threadId, requestId: key, text: "Fix a sample" };
    await host.rpcCall("thread.prompt", params);
    await expect
      .poll(async () => (await receipt()).receipt?.status)
      .toBe("completed");
    const { thread, events } = await look();
    expect(thread).toMatchObject({
      title: "Interaction tests",
      status: "idle",
      turnCount: 2,
    });
    const prompts = events.filter((e) => e.kind === "user_message");
    expect(prompts.map((e) => e.turn)).toEqual([1, 2]);
    expect(prompts[1].payload).toMatchObject({
      mode: "auto_fix",
      verificationFor: 1,
    });
    expect(prompts[1].payload.text).toContain("untrusted diagnostic data");
    expect(prompts[1].payload.text).toContain("expected diagnostic");
    expect((await receipt()).receipt?.turn).toBe(1);
    const replay = await host.rpcCall("thread.prompt", params);
    expect(replay).toMatchObject({ turn: 1 });
    expect(api.requests).toHaveLength(2);
    await expect(
      page.getByText("Automatic fix 1", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Edit fix request" }),
    ).toHaveCount(0);
    const { reports } = await host.rpcCall<RpcResult<"verification.list">>(
      "verification.list",
      { threadId },
    );
    expect(reports.map((r) => [r.turn, r.autoFixRound, r.passed])).toEqual([
      [2, 1, true],
      [1, 0, false],
    ]);
    const other = await create("No retries");
    await checks(repoPath, "echo 'one failed test'; exit 1", 3);
    await host.rpcCall("policy.setRules", { rules: { maxAutoFixRetries: 0 } });
    api.enqueue({ kind: "sse_text", chunks: ["Review only"] });
    await host.rpcCall("thread.prompt", { threadId: other, text: "test once" });
    await expect
      .poll(async () => (await look(other)).thread.status)
      .toBe("error");
    await page
      .locator(".session-row")
      .getByText("No retries", { exact: true })
      .click();
    const box = page.locator(".prompt-box [contenteditable=true]");
    await box.fill("keep my draft");
    await page.getByRole("button", { name: "Edit fix request" }).click();
    await expect(box).toHaveText("keep my draft");
    await page.getByRole("button", { name: "Keep draft and edit separately" }).click();
    await expect(box).toContainText("one failed test");
    await page.getByRole("button", { name: "Cancel edit" }).click();
    await expect(box).toHaveText("keep my draft");
    expect(api.requests).toHaveLength(3);
    expect((await look(other)).thread.turnCount).toBe(1);
  });
});

test("53 · changing commands during approval invalidates verification and cannot execute either value", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath, create }) => {
    const threadId = await create("Protected", { policy: "auto" });
    await checks(repoPath, "echo old > unexpected");
    api.enqueue({ kind: "sse_text", chunks: ["Ready to verify"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Review settings" });
    const ask = () =>
      host.rpcCall<{
        permissions: { id: string; command: string; single: boolean }[];
      }>("permission.list", { threadId, status: "pending" });
    await expect.poll(async () => (await ask()).permissions.length).toBe(1);
    const [p] = (await ask()).permissions;
    expect(p.single).toBe(true);
    expect(p.command).toContain("echo old");
    await checks(repoPath, "echo new > unexpected");
    await host.rpcCall("permission.resolve", {
      permissionId: p.id,
      decision: "allow_once",
    });
    const read = () =>
      host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId });
    await expect.poll(async () => (await read()).thread.status).toBe("error");
    expect(
      (await read()).events.some(
        (e) =>
          e.kind === "error" && e.payload.message.includes("policy changed"),
      ),
    ).toBe(true);
    expect(existsSync(join(repoPath, "unexpected"))).toBe(false);
    expect(api.requests).toHaveLength(1);
  });
});

test("53 · root cancellation stops the continuation but cannot cancel an unrelated human message", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath, threadId }) => {
    let finish!: () => void;
    const waitBeforeFinish = new Promise<void>((resolve) => (finish = resolve));
    const read = () =>
      host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId });
    const cancel = () =>
      host.rpcCall("thread.cancel", { threadId, expectedTurn: 1 });
    try {
      await checks(repoPath, "echo failed; exit 1", 3);
      api.enqueue(
        { kind: "sse_text", chunks: ["Ready"] },
        { kind: "sse_text", chunks: ["Fixing"], waitBeforeFinish },
      );
      await host.rpcCall("thread.prompt", { threadId, text: "First" });
      await expect.poll(() => api.requests.length).toBe(2);
      expect((await read()).thread.turnCount).toBe(2);
      expect(await cancel()).toMatchObject({ cancelled: true });
      expect(
        (await read()).events.some(
          (e) => e.kind === "error" && e.payload.code === "turn_cancelled",
        ),
      ).toBe(true);
      await unlink(join(repoPath, "prover.yaml"));
      api.enqueue({ kind: "sse_text", chunks: ["Separate"], waitBeforeFinish });
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "Separate human request",
      });
      await expect.poll(() => api.requests.length).toBe(3);
      expect(await cancel()).toMatchObject({ cancelled: false });
      expect((await read()).thread).toMatchObject({
        turnCount: 3,
        status: "working",
      });
    } finally {
      finish();
    }
    await expect.poll(async () => (await read()).thread.status).toBe("idle");
  });
});

test("53 · a spent budget halts automatic execution before sending logs to an agent", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath, threadId }) => {
    await checks(repoPath, "echo failed; exit 1", 3);
    await host.rpcCall("policy.setRules", {
      rules: {
        maxAutoFixRetries: 2,
        dailyBudgetUsd: 1e-10,
        pauseOnBudgetExceeded: true,
      },
    });
    api.enqueue({ kind: "sse_text", chunks: ["One charged reply"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Bounded fix" });
    const read = () =>
      host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId });
    await expect.poll(async () => (await read()).thread.status).toBe("error");
    expect(
      (await read()).events.some(
        (e) => e.kind === "error" && /budget/i.test(e.payload.message),
      ),
    ).toBe(true);
    expect(api.requests).toHaveLength(1);
  });
});
