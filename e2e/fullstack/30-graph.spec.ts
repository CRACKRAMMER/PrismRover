import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import { weekly } from "../../apps/web/src/components/automation/graph.logic";
import type {
  DurableWorkflowRunView as Run,
  DurableWorkflowView as Workflow,
  WorkflowStepSpec as Step,
} from "../../packages/protocol/schema";

test("30 · one graph, four data branches, one scoped analysis, no fallback, no side effects in previews", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, profileId }) => {
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
      "worktree.list",
    );
    const define = async (steps: Step[]) =>
      (
        await host.rpcCall<{ workflow: Workflow }>("workflow.upsert", {
          steps,
          name: "Report",
          repoId: tree.repoId,
        })
      ).workflow;
    const run = (wf: Workflow) =>
      host.rpcCall<Run>("workflow.start", {
        expectedVersion: wf.version,
        workflowId: wf.id,
        worktreeId: tree.id,
      });
    const signal = (r: Run, approved = true) =>
      host.rpcCall<Run>("workflow.signal", {
        runId: r.run.id,
        approved,
        attempt: r.run.activeAttempt,
        requestId: r.run.activeRequestId,
        expectedRevision: r.run.runRevision,
        stepId: r.steps[r.run.currentStep].stepId,
        decisionId: "fixed_" + r.run.id,
        response: "private review note",
      });
    const steps = weekly(false, { id: profileId, model: "fixture" });
    const bad = structuredClone(steps);
    bad[0].flow!.needs = ["done"];
    await expect(define(bad)).rejects.toThrow();
    await expect(
      define([
        {
          id: "bad",
          kind: "shell_verify",
          command: "unreviewed command",
          title: "Risky",
          flow: { needs: [] },
        },
      ]),
    ).rejects.toThrow();
    for (const [baseline, current, branch] of [
      [100, 97, "false"],
      [100, 90, "false"],
      [0, 88, "missing"],
      [100, 88, "true"],
    ] as const) {
      Object.assign(steps[0].flow!.action!, { baseline, current });
      const { plan } = await host.rpcCall<{
        plan: { status: string; result: Record<string, string> }[];
      }>("workflow.preview", { steps });
      expect(plan[1].result.outcome).toBe(branch);
      expect(plan[3].status).toBe(branch === "true" ? "model" : "skipped");
      expect(api.requests).toHaveLength(0);
      const wf = await define(steps);
      const r = await run(wf);
      expect(r.run.status).toBe(
        branch === "true" ? "waiting_signal" : "completed",
      );
      if (branch !== "true") {
        expect(r.steps.map((v) => v.status)).toEqual([
          "completed",
          "completed",
          "skipped",
          "skipped",
          "completed",
        ]);
        continue;
      }
      await expect(run(wf)).rejects.toThrow();
      expect((await signal(r, false)).run.status).toBe("cancelled");
      expect(api.requests).toHaveLength(0);
      const r2 = await run(wf);
      api.enqueue({
        kind: "json",
        body: {
          choices: [
            { message: { role: "assistant", content: "Check returns" } },
          ],
        },
      });
      const done = await signal(r2);
      expect(done.run.status).toBe("completed");
      expect((await signal(r2)).run.status).toBe("completed");
      expect(api.requests).toHaveLength(1);
      const call = api.requests[0].body;
      expect(call.tools).toBeUndefined();
      expect(call.messages).toEqual([
        { role: "system", content: steps[3].prompt },
        {
          role: "user",
          content: JSON.stringify({ channel: "All channels", sales: 88 }),
        },
      ]);
      const r3 = await run(wf);
      await host.rpcCall("provider.upsertProfile", {
        id: profileId,
        model: "other",
        protocol: "openai_compat",
        apiKey: "dummy",
        baseUrl: api.baseUrl,
        name: "Changed",
      });
      expect((await signal(r3)).run.status).toBe("failed");
      expect(api.requests).toHaveLength(1);
    }
  });
});

test("30 · reject ambiguous steps and internal names in both preview and publication", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: { repoId: string }[] }>(
      "worktree.list",
    );
    const gate = { kind: "human_signal", id: "a", title: "Review" };
    const invalid = weekly(false);
    Object.assign(invalid[1].flow!.action!, { op: "isMissing", value: 2 });
    const cases = [
      [invalid, "irrelevant numeric threshold"],
      [[{ ...gate, id: "__activeMs" }], "internal time budget"],
      [[{ ...gate, id: "__trigger" }], "internal schedule"],
      [
        [{ ...gate, when: { step: "missing", outcome: "true" } }],
        "misplaced branch",
      ],
      [
        [gate, { ...gate, id: "b", signalName: "a" }],
        "duplicate response destination",
      ],
    ] as const;
    for (const [steps, description] of cases) {
      for (const method of ["workflow.preview", "workflow.upsert"]) {
        const rejected = await host
          .rpcCall(method, { name: "Invalid", repoId: tree.repoId, steps })
          .then(
            () => false,
            () => true,
          );
        expect.soft(rejected, method + " · " + description).toBe(true);
      }
    }
    expect(
      (
        await host.rpcCall<{ workflows: Workflow[] }>("workflow.list")
      ).workflows.filter((w) => w.name === "Invalid"),
    ).toEqual([]);
    expect(api.requests).toHaveLength(0);
  });
});

test("30 · keyboard-friendly list and canvas edit one draft with non-writing preview and mobile handoff", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    await page.getByTestId("nav-automations").click();
    await page
      .getByTestId("automations-subtabs")
      .getByText("Workflows", { exact: true })
      .click();
    const panel = page.getByTestId("workflow-studio");
    const press = (name: string) =>
      panel.getByRole("button", { name, exact: true }).click();
    await page.getByTestId("orchestration-new").click();
    await page.getByTestId("create-workflows").click();
    await press("Try weekly report");
    const preview = panel.locator(".graph-results");
    const nodes = panel.locator(".graph-map button");
    await expect(nodes).toHaveCount(5);
    await press("Preview path");
    await expect(preview).toContainText("↓ 3%");
    await expect(preview.locator("[data-state=skipped]")).toHaveCount(2);
    await press("List");
    const amount = panel.getByLabel("Current amount", { exact: true });
    await amount.fill("88.5");
    await expect(
      panel.getByRole("button", { name: "Preview path" }),
    ).toBeDisabled();
    await expect(
      panel.getByRole("button", { name: "Save workflow" }),
    ).toBeDisabled();
    await expect(panel.locator(".flow-actions [role=status]")).toContainText(
      "whole",
    );
    await amount.fill("88");
    await expect(preview).toHaveCount(0);
    await press("Canvas");
    await expect(amount).toHaveValue("88");
    await press("Preview path");
    await expect(preview).toContainText("All channels / 88");
    await expect(preview).toContainText("Recipient · api / Primary");
    await preview.getByText("Review instructions").click();
    await expect(preview.getByText(/Suggest two checks/)).toBeVisible();
    await preview.getByText("Review instructions").click();
    await expect(preview).toContainText("fixture");
    await nodes.nth(1).click();
    await expect(panel.getByLabel("Value", { exact: true })).toHaveValue("10");
    await expect(api.requests).toHaveLength(0);
    await panel.locator(".graph-toggle").scrollIntoViewIfNeeded();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "workflow-graph.png"),
      });
    await page.setViewportSize({ width: 390, height: 820 });
    await expect
      .poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThan(3);
    await press("List");
    const source=panel.getByRole("button",{name:/^Summarize sales Local summary/});
    await expect(source).toHaveAttribute("aria-expanded","false");
    expect((await source.boundingBox())?.width).toBeGreaterThan(110);
    await source.click();
    await amount.fill("90");
    await press("Preview path");
    await expect(preview).toContainText("↓ 10%");
    await expect(preview.locator("[data-state=skipped]")).toHaveCount(2);
    await press("Canvas");
    await panel.locator(".graph-toggle").scrollIntoViewIfNeeded();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "workflow-graph-mobile.png"),
      });
    await press("Save workflow");
    await press("Run");
    const done = panel.locator(".flow-run[data-status=completed]");
    await expect(done).toHaveCount(1);
    if (!(await done.locator(".flow-run-body").isVisible()))
      await done.locator(".flow-summary").click();
    await expect(done).toContainText("100 → 90");
    await expect(done.locator("[data-status=skipped]")).toHaveCount(2);
    await expect(api.requests).toHaveLength(0);
    await expect
      .poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBeLessThan(3);
  });
});
