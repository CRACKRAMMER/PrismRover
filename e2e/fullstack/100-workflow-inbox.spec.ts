import { test, expect, type Page } from "@playwright/test";
import { writeFile, rename, lstat, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pairDevice } from "../fixtures/proverd";
import { withChat } from "../fixtures/chat";
import {
  seedLiveConnection,
  attachBrowserErrorCollector,
} from "../fixtures/webServer";
import type {
  DurableWorkflowView,
  DurableWorkflowRunView as Run,
  Worktree,
} from "../../packages/protocol/schema";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];
async function review({ host }: Scope, name = "Cost breakdown") {
  const {
    worktrees: [tree],
  } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
  const { workflow: w } = await host.rpcCall<{ workflow: DurableWorkflowView }>(
    "workflow.upsert",
    {
      name,
      repoId: tree.repoId,
      steps: [
        {
          id: "scope",
          kind: "human_signal",
          title: "First",
          prompt: "Review the private aggregate?",
        },
        {
          id: "file",
          kind: "human_signal",
          title: "Second",
          prompt: "Export the next file?",
        },
      ],
    },
  );
  const { run } = await host.rpcCall<Run>("workflow.start", {
    workflowId: w.id,
    worktreeId: tree.id,
    expectedVersion: w.version,
    requestId: "req-" + w.id,
  });
  const list = async () =>
    (await host.rpcCall<{ runs: Run[] }>("workflow.runs", { workflowId: w.id }))
      .runs[0];
  return { run, tree, list, w };
}
const pending = (p: Page) => p.getByTestId("workflow-pending-banner");
const selected = (p: Page) => p.getByTestId("workflow-target");
const allow = (p: Page) =>
  selected(p).getByRole("button", {
    name: "Approve and continue",
    exact: true,
  });

test("100 · workflow decisions reach the desktop inbox and a paired mobile window from first paint, without accepting the next request", async ({
  page,
  browser,
}) => {
  await withChat(page, async (scope) => {
    const { host } = scope;
    const peer = await pairDevice(host, "Mobile");
    const { run, list } = await review(scope);
    const exact = { workflowId: run.workflowId, runId: run.id };
    const checked = await peer.call<{ runs: Run[] }>("workflow.runs", exact);
    expect(checked.runs.map((r) => r.run.id)).toEqual([run.id]);
    await expect(
      peer.call("workflow.runs", { ...exact, workflowId: "different" }),
    ).rejects.toThrow();
    await expect(
      peer.call("workflow.runs", { ...exact, runId: null }),
    ).rejects.toThrow();
    const { requests } = await peer.call<{ requests: unknown[] }>(
      "workflow.pending",
    );
    expect(requests).toEqual([
      {
        runId: run.id,
        workflowId: run.workflowId,
        workflowName: "Cost breakdown",
        repoId: run.repoId,
        requestId: run.activeRequestId,
        revision: run.runRevision,
      },
    ]);
    const mobile = await browser.newPage({
      viewport: { width: 390, height: 825 },
      hasTouch: true,
      isMobile: true,
    });
    const errors = attachBrowserErrorCollector(mobile);
    try {
      await seedLiveConnection(mobile, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
        locale: "en",
      });
      await mobile.goto(new URL(page.url()).origin);
      await expect(pending(mobile)).toContainText("Cost breakdown");
      expect(
        await pending(mobile).evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1,
        ),
      ).toBe(true);
      const inbox = page.locator(".side-inbox");
      await expect(inbox).toContainText("Needs you");
      const toggle = inbox.locator(".side-inbox-toggle");
      if ((await toggle.getAttribute("aria-expanded")) === "false")
        await toggle.click();
      await inbox.getByText("Cost breakdown", { exact: true }).click();
      await expect(selected(page)).toContainText(
        "Review the private aggregate?",
      );
      await pending(mobile).tap();
      await expect(selected(mobile)).toContainText(
        "Review the private aggregate?",
      );
      await expect(pending(mobile)).toHaveCount(0);
      await selected(mobile).getByLabel("Review note").fill("First only");
      if (process.env.PRISM_EVIDENCE)
        await mobile.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "workflow-phone-inbox.png"),
        });
      await allow(mobile).tap();
      for (const p of [mobile, page]) {
        await expect(selected(p)).toContainText(
          "This request is no longer pending",
        );
        await expect(allow(p)).toHaveCount(0);
        await expect(selected(p)).not.toContainText("Export the next file?");
      }
      const next = await list();
      expect(next.run.status).toBe("waiting_signal");
      expect(next.run.activeRequestId).not.toBe(run.activeRequestId);
      await selected(mobile)
        .getByRole("button", { name: "Return to conversation" })
        .tap();
      await pending(mobile).tap();
      await expect(selected(mobile)).toContainText("Export the next file?");
      await expect(selected(mobile).getByLabel("Review note")).toHaveValue("");
      await selected(mobile)
        .getByRole("button", { name: "Reject", exact: true })
        .tap();
      await expect(inbox).toHaveCount(0);
      await expect
        .poll(async () => (await list()).run.status)
        .not.toBe("waiting_signal");
      await selected(mobile)
        .getByRole("button", { name: "Return to conversation" })
        .tap();
      await expect(pending(mobile)).toHaveCount(0);
      errors.assertClean();
    } finally {
      await mobile.close();
    }
  });
});

test("100 · a paired viewer can inspect the named workflow in a short window and cannot approve or stop it", async ({
  page,
  browser,
}) => {
  await withChat(page, async (scope) => {
    const { host } = scope;
    const { run } = await review(scope);
    const viewer = await pairDevice(host, "Observer", "view");
    const mobile = await browser.newPage({
      viewport: { width: 360, height: 620 },
      hasTouch: true,
    });
    try {
      await seedLiveConnection(mobile, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: viewer.token,
        locale: "en",
      });
      await mobile.goto(new URL(page.url()).origin);
      await pending(mobile).tap();
      await expect(selected(mobile)).toContainText(
        "Review the private aggregate?",
      );
      await expect(allow(mobile)).toHaveCount(0);
      await expect(selected(mobile).getByLabel("Review note")).toHaveCount(0);
      await expect(
        viewer.call("workflow.cancel", { runId: run.id }),
      ).rejects.toThrow();
      expect(
        (await viewer.call<{ requests: unknown[] }>("workflow.pending"))
          .requests,
      ).toHaveLength(1);
      await host.rpcCall("workflow.cancel", { runId: run.id });
      await expect(selected(mobile)).toContainText(
        "This request is no longer pending",
      );
    } finally {
      await mobile.close();
    }
  });
});

test("100 · downgrading a paired controller while the host checks the staged tree invalidates that decision", async ({
  page,
}) => {
  test.skip(
    process.platform === "win32",
    "This fixture uses a private POSIX Git shim",
  );
  await withChat(page, async ({ host, repoPath }) => {
    const peer = await pairDevice(host, "Controller");
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const { workflow } = await host.rpcCall<{ workflow: DurableWorkflowView }>(
      "workflow.upsert",
      {
        repoId: tree.repoId,
        name: "Commit gate",
        steps: [
          { id: "approval", kind: "human_signal", title: "Check index" },
          {
            id: "publish",
            kind: "git_commit",
            title: "Publish",
            commitMessage: "Authorized only",
          },
        ],
      },
    );
    await writeFile(join(repoPath, "staged.md"), "kept");
    execFileSync("git", ["add", "--", "staged.md"], { cwd: repoPath });
    const { branch, indexTree, headSha } = await host.rpcCall<{
      branch: string;
      indexTree: string;
      headSha: string;
    }>("git.status", { worktreeId: tree.id });
    const { run } = await host.rpcCall<Run>("workflow.start", {
      workflowId: workflow.id,
      expectedVersion: workflow.version,
      worktreeId: tree.id,
    });
    await page.goto("about:blank");
    // Pause only this disposable fixture's Git status. Never write through
    // the fixture's symlink to the platform Git.
    const binary = join(host.home, "bin", "git");
    expect((await lstat(binary)).isSymbolicLink()).toBe(true);
    await rename(binary, binary + ".real");
    await writeFile(
      binary,
      '#!/bin/sh\ncase " $* " in *" status "*)\n echo waiting > "$0.ready"\n i=0\n while [ ! -e "$0.release" ] && [ "$i" -lt 500 ]; do sleep .02; i=$((i+1)); done;;\nesac\nexec "$0.real" "$@"\n',
      { mode: 0o700, flag: "wx" },
    );
    const sent = peer
      .call("workflow.signal", {
        runId: run.id,
        requestId: run.activeRequestId,
        expectedRevision: run.runRevision,
        attempt: run.activeAttempt,
        approved: true,
        expected: { branch, indexTree, headSha },
        decisionId: "controller-approval",
      })
      .then(
        () => "accepted",
        () => "rejected",
      );
    try {
      await expect
        .poll(async () => readFile(binary + ".ready", "utf8").catch(() => ""))
        .toContain("waiting");
      await host.rpcCall("device.setAccess", { id: peer.id, access: "view" });
    } finally {
      await writeFile(binary + ".release", "");
    }
    expect(await sent).toBe("rejected");
    const {
      runs: [after],
    } = await host.rpcCall<{ runs: Run[] }>("workflow.runs", {
      workflowId: workflow.id,
    });
    expect(after.run.status).toBe("waiting_signal");
    expect(after.run.activeRequestId).toBe(run.activeRequestId);
    expect(
      execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoPath,
        encoding: "utf8",
      }).trim(),
    ).toBe(headSha);
  });
});

test("100 · on foreground, the host journal supersedes a missed push without approving the next step or losing a current note", async ({
  page,
}) => {
  let suppress = false,
    events = 0,
    queries = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      if (JSON.parse(raw.toString()).method === "workflow.pending") queries++;
      server.send(raw);
    });
    server.onMessage((raw) => {
      const event = JSON.parse(raw.toString());
      if (suppress && event.method === "workflow.updated") {
        events++;
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async (scope) => {
    const { run } = await review(scope);
    await page
      .locator(".side-inbox")
      .getByText("Cost breakdown", { exact: true })
      .click();
    const comment = selected(page).getByLabel("Review note");
    await comment.fill("Current review only");
    const foreground = async () => {
      const before = queries;
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      await expect.poll(() => queries).toBeGreaterThan(before);
    };
    await foreground();
    await expect(comment).toHaveValue("Current review only");
    suppress = true;
    const next = await scope.host.rpcCall<Run>("workflow.signal", {
      runId: run.id,
      requestId: run.activeRequestId,
      expectedRevision: run.runRevision,
      attempt: run.activeAttempt,
      approved: true,
      decisionId: "another-window",
    });
    await expect.poll(() => events).toBeGreaterThan(0);
    expect(next.run.activeRequestId).not.toBe(run.activeRequestId);
    await foreground();
    await expect(selected(page)).toContainText(
      "This request is no longer pending",
      { timeout: 3500 },
    );
    await expect(allow(page)).toHaveCount(0);
    await page
      .locator(".side-inbox")
      .getByText("Cost breakdown", { exact: true })
      .click();
    await expect(selected(page)).toContainText("Export the next file?");
    await expect(comment).toHaveValue("");
  });
});

test("100 · a lost workflow decision reply and push reconcile from the host without a second decision", async ({
  page,
}) => {
  let decisions = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    let lose: number | string | undefined;
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "workflow.signal") {
        lose = req.id;
        decisions++;
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (decisions && reply.method === "workflow.updated") return;
      if (lose !== undefined && lose === reply.id && reply.result) {
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reply.id,
            error: { code: -32603, message: "temporary failure" },
          }),
        );
        lose = undefined;
        return;
      }
      client.send(raw);
    });
  });
  await withChat(page, async (scope) => {
    const { run, list } = await review(scope);
    await page
      .locator(".side-inbox")
      .getByText("Cost breakdown", { exact: true })
      .click();
    await allow(page).click();
    await expect
      .poll(async () => (await list()).run.activeRequestId)
      .not.toBe(run.activeRequestId);
    await expect(selected(page)).toContainText(
      "This request is no longer pending",
      { timeout: 3500 },
    );
    await expect(allow(page)).toHaveCount(0);
    expect(decisions).toBe(1);
  });
});

test("100 · malformed decision fields must not consume a live request or alias another receipt", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { run, list } = await review(scope);
    const decision = {
      runId: run.id,
      requestId: run.activeRequestId,
      expectedRevision: run.runRevision,
      stepId: "scope",
      attempt: run.activeAttempt,
      decisionId: "decide-111",
      approved: false,
      response: "Keep the report private",
    };
    const signal = (change: object) =>
      scope.host.rpcCall<Run>("workflow.signal", { ...decision, ...change });
    for (const change of [
      { stepId: null },
      { stepId: [] },
      { stepId: " scope" },
      { response: false },
      { decisionId: null },
      { decisionId: "" },
      { decisionId: "decide-111 " },
      { decisionId: "a".repeat(129) },
      { commandId: "conflicting-receipt" },
      { runId: run.id + " " },
      { requestId: " " + run.activeRequestId },
    ]) {
      await expect(signal(change)).rejects.toThrow();
      expect((await list()).run).toMatchObject({
        status: "waiting_signal",
        activeRequestId: run.activeRequestId,
        runRevision: run.runRevision,
      });
    }
    const result = await signal({});
    expect(result.run.status).toBe("cancelled");
    expect((await signal({})).run.runRevision).toBe(result.run.runRevision);
    await expect(signal({ approved: true })).rejects.toThrow();
  });
});

