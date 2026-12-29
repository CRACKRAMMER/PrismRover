import { test, expect, type Page } from "@playwright/test";
import { readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { pairDevice, withDesktopUpgrade } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import type {
  DurableWorkflowRunView as Run,
  DurableWorkflowView as Flow,
  WorkflowSchedules,
} from "../../packages/protocol/schema";
import { weekly } from "../../apps/web/src/components/automation/graph.logic";

const name = "approved-week.html";
async function enter(p: Page) {
  await p.getByTestId("nav-automations").click();
  await p
    .getByTestId("automations-subtabs")
    .getByText("Workflows", { exact: true })
    .click();
  return p.getByTestId("workflow-studio");
}
test("sales graph binds plugin reads and one model release to the correct workflow. Paired review, rejection and a no-clobber HTML receipt", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ repoPath, host, api, profileId }) => {
    const path = join(repoPath, "sales.bihx");
    const saved = join(repoPath, name);
    const log = join(repoPath, ".calls");
    await writeFile(join(repoPath, ".bi-contract-fixture"), "");
    function update(n: number,baseline=100) {
      return writeFile(
        path,
        JSON.stringify({
          path: "sales.bihx",
          compose: true,
          revision: "v1",
          documentId: "sales-board",
          dirty: false,
          widgets: [
            {
              id: "revenue",
              type: "bar",
              title: "Sales",
              label: "Month",
              value: "Amount",
              data: {
                columns: ["Month", "Amount", "Other"],
                rows: [
                  { Month: "Jan", Amount: baseline, Other: "private row" },
                  { Month: "Feb", Amount: n, Other: "private row" },
                ],
              },
            },
          ],
        }),
      );
    }
    await update(97);
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
      "worktree.list",
    );
    const steps = weekly(false, { id: profileId, model: "fixture" });
    steps[0] = {
      ...steps[0],
      kind: "plugin_tool",
      flow: {
        needs: [],
        action: {
          type: "biRead",
          path: "sales.bihx",
          documentId: "sales-board",
          revision: "v1",
          widgetId: "revenue",
          baselineLabel: "Jan",
          currentLabel: "Feb",
          dimension: "Month",
          metric: "Amount",
          channel: "Store",
          unit: "USD",
        },
      },
    };
    const when = { step: "down", outcome: "true" } as const;
    steps.push(
      {
        id: "export_ok",
        title: "Confirm HTML",
        kind: "human_signal",
        flow: { needs: ["sales", "down", "done"], when },
      },
      {
        id: "share",
        title: "Export snapshot",
        kind: "plugin_tool",
        flow: {
          needs: ["sales", "down", "export_ok"],
          when,
          action: { type: "biExport", source: "sales", filename: name },
        },
      },
    );
    const peer = await pairDevice(host, "Tablet");
    const viewer = await pairDevice(host, "Observer", "view");
    const preview = {
      steps,
      samples: { sales: { baseline: 100, current: 88 } },
    };
    await expect(peer.call("workflow.preview", preview)).rejects.toThrow();
    await host.rpcCall("workflow.preview", preview);
    await expect(readFile(log)).rejects.toThrow();
    const { workflow: w } = await host.rpcCall<{ workflow: Flow }>(
      "workflow.upsert",
      { steps, name: "Sales report", repoId: tree.repoId },
    );
    const list = async () =>
      (
        await host.rpcCall<{ runs: Run[] }>("workflow.runs", {
          workflowId: w.id,
        })
      ).runs[0];
    const start = async () => {
      const r = await host.rpcCall<Run>("workflow.start", {
        workflowId: w.id,
        expectedVersion: w.version,
        worktreeId: tree.id,
      });
      await expect
        .poll(async () => (await list()).run.status)
        .not.toBe("running");
      return r;
    };
    const decide = (r: Run, approved: boolean) => ({
      runId: r.run.id,
      approved,
      attempt: r.run.activeAttempt,
      requestId: r.run.activeRequestId,
      expectedRevision: r.run.runRevision,
      stepId: r.steps[r.run.currentStep].stepId,
      decisionId: "test_" + r.run.activeRequestId,
    });
    await start();
    expect((await list()).run.status).toBe("completed");
    expect((await list()).steps.map((s) => s.status)).toEqual([
      "completed",
      "completed",
      "skipped",
      "skipped",
      "completed",
      "skipped",
      "skipped",
    ]);
    expect(api.requests).toHaveLength(0);
    // Exercise the real host's plugin reader too, not just inline samples.
    for (const [baseline, current, expected] of [[100, 90, "false"], [0, 88, "missing"]] as const) {
      await update(current,baseline);
      await start();
      const run=await list();
      expect(run.run.status).toBe("completed");
      expect(JSON.parse(run.steps[1].outputJson).outcome).toBe(expected);
      expect(run.steps[3].status).toBe("skipped");
      expect(run.steps.at(-1)!.status).toBe("skipped");
      expect(api.requests).toHaveLength(0);
      await expect(readFile(saved)).rejects.toThrow();
    }
    await update(88);
    await start();
    const consent = await list();
    await expect(
      viewer.call("workflow.signal", decide(consent, true)),
    ).rejects.toThrow();
    expect(consent.run.signalPrompt).toContain("Store");
    expect(JSON.stringify(consent)).not.toContain("private row");
    const desktop = await enter(page);
    const tablet = await browser.newPage({
      viewport: { width: 390, height: 825 }, isMobile:true, hasTouch:true,
    });
    const errors = attachBrowserErrorCollector(tablet);
    api.setHandler(() => ({
      kind: "json",
      body: {
        choices: [
          { message: { role: "assistant", content: "Inspect returns" } },
        ],
      },
    }));
    try {
      await seedLiveConnection(tablet, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
        locale: "en",
      });
      await tablet.goto(new URL(page.url()).origin);
      const banner = tablet.getByTestId("workflow-pending-banner");
      const m = tablet.getByTestId("workflow-target");
      const target = async (action:"export"|"model")=>{
        if(await m.isVisible()){
          await expect(m).toContainText("This request is no longer pending");
          await m.getByRole("button",{name:"Return to conversation"}).tap();
        }
        await expect(banner).toContainText("Sales report");
        await banner.tap();
        await expect(m.locator('[data-review-scope="'+action+'"]')).toBeVisible();
        await expect(m).not.toContainText("private row");
        expect(await m.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      };
      await target("model");
      const data=m.locator(".flow-scope");
      await expect(data).toContainText("Primary / fixture");
      await expect(data).toContainText("Store");
      await expect(data).toContainText("88");
      await expect(data).toContainText(steps[3].prompt!);
      await expect(data).not.toContainText("baseline");
      if(process.env.PRISM_EVIDENCE)await tablet.screenshot({
        path:join(process.env.PRISM_EVIDENCE,"workflow-release.png"),
      });
      const accept = m.getByRole("button", { name: "Approve and continue" });
      await accept.tap();
      await target("export");
      await expect(data).toContainText("sales.bihx");
      await expect(data).toContainText("v1");
      await expect(desktop.locator(".flow-question")).toContainText(
        "Whole board",
      );
      await expect(m.locator(".flow-question")).toContainText(name);
      expect(api.requests).toHaveLength(1);
      expect(JSON.stringify(api.requests[0].body)).not.toContain("private row");
      expect(
        (api.requests[0].body.messages as { content: string }[])[1].content,
      ).toBe(JSON.stringify({ channel: "Store", sales: 88 }));
      await expect(
        peer.call("workflow.signal", decide(consent, true)),
      ).rejects.toThrow();
      if (process.env.PRISM_EVIDENCE)
        await tablet.screenshot({
          path: join(process.env.PRISM_EVIDENCE, "workflow-peer.png"),
        });
      await desktop
        .getByRole("button", { name: "Reject", exact: true })
        .click();
      await expect(m.locator(".flow-question")).toHaveCount(0);
      await expect(readFile(saved)).rejects.toThrow();
      await start();
      await target("model");
      await accept.tap();
      await target("export");
      await expect(m.locator(".flow-question")).toContainText(name);
      const previous = await list();
      const signal = decide(previous, true);
      await peer.call("workflow.signal", signal);
      await expect
        .poll(async () => (await list()).run.status)
        .toBe("completed");
      await peer.call("workflow.signal", signal);
      expect(await readFile(saved, "utf8")).toContain("approved sales");
      expect((await readFile(log, "utf8")).match(/"report"/g)).toHaveLength(1);
      expect(
        JSON.parse((await list()).steps.at(-1)!.outputJson).stamp.sha256,
      ).toHaveLength(64);
      errors.assertClean();
    } finally {
      await tablet.close();
    }
    await rename(saved, join(repoPath, "previous-week.html"));
    await writeFile(join(repoPath, ".die-after-export"), "");
    const settings = {
      source: { kind: "file", path: "sales.bihx" },
      missed: "skip",
      maxRunsPerHour: 3,
      maxModelCallsPerHour: 6,
      releases: ["analysis"],
    };
    const arm = {
      workflowId: w.id,
      expectedVersion: w.version,
      expectedRevision: 0,
      worktreeId: tree.id,
      settings,
    };
    const previewClock = (s: typeof settings) =>
      host.rpcCall<{ consent: string }>("workflow.schedule", {
        ...arm,
        op: "preview",
        settings: s,
      });
    await expect(
      previewClock({ ...settings, releases: ["analysis", "export"] }),
    ).rejects.toThrow();
    const { consent: ok } = await previewClock(settings);
    await host.rpcCall("workflow.schedule", { ...arm, op: "arm", consent: ok });
    const calls = api.requests.length;
    // Leave the editor entirely during unattended dispatch. On reopening
    // the receipt must come from the host, without any in-memory state.
    const ui = page.url();
    await page.goto("about:blank");
    await host.stop();
    await update(85);
    await host.restart();
    await expect
      .poll(async () => (await list()).run.status, { timeout: 24000 })
      .toBe("waiting_signal");
    const waiting = await list();
    expect(JSON.parse(waiting.steps[2].outputJson)).toMatchObject({
      actor: "schedule",
      node: "analysis",
    });
    expect(waiting.run.signalPrompt).toContain(name);
    expect(api.requests).toHaveLength(calls + 1);
    await expect(readFile(saved)).rejects.toThrow();
    await host.restart();
    await expect(
      peer.call("workflow.signal", decide(waiting, true)),
    ).resolves.toBeTruthy();
    await expect.poll(async () => (await list()).run.status).toBe("failed");
    expect(await readFile(saved, "utf8")).toContain("approved sales");
    const book = () => host.rpcCall<WorkflowSchedules>("workflow.schedules");
    await host.restart();
    const receipts = (await book()).pending;
    expect(receipts).toHaveLength(1);
    const verify = {
      op: "verify",
      runId: waiting.run.id,
      worktreeId: tree.id,
      stepId: receipts[0].stepId,
      output: name,
      observed: "seen",
    };
    await expect(peer.call("workflow.schedule", verify)).rejects.toThrow();
    await expect(
      host.rpcCall("workflow.schedule", { ...verify, observed: "absent" }),
    ).rejects.toThrow();
    const bytesBefore = await readFile(saved);
    await withDesktopUpgrade(host, async (managed, stage) => {
      const ledger = () => managed.rpcCall<WorkflowSchedules>("workflow.schedules");
      expect((await ledger()).pending).toEqual(receipts);
      expect(await readFile(saved)).toEqual(bytesBefore);
      expect((await readFile(log, "utf8")).match(/"report"/g)).toHaveLength(2);
      expect(api.requests).toHaveLength(calls + 1);
      if (stage === "old") return;

      // Open a fresh WebView with just the replacement's owner connection.
      const fresh = await browser.newPage();
      const errors = attachBrowserErrorCollector(fresh);
      try {
        await seedLiveConnection(fresh, {
          localHttpUrl: managed.runtime.localHttpUrl,
          authToken: managed.runtime.authToken,
          locale: "en",
        });
        await fresh.goto(ui);
        await fresh
          .locator(".session-row")
          .getByText("Interaction tests", { exact: true })
          .click();
        const active = await enter(fresh);
        const receipt = active.locator(".flow-receipts");
        await expect(receipt).toContainText(name);
        await receipt.getByRole("button", { name: "File present" }).click();
        await expect(receipt).toHaveCount(0);
        expect((await ledger()).pending).toHaveLength(0);
        errors.assertClean();
      } finally {
        await fresh.close();
      }
    });
    expect(await readFile(saved)).toEqual(bytesBefore);
    expect((await readFile(log, "utf8")).match(/"report"/g)).toHaveLength(2);
    expect(api.requests).toHaveLength(calls + 1);
  });
});
