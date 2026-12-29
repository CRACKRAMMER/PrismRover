import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type {
  Worktree,
  DurableWorkflowView,
  DurableWorkflowRunView,
} from "../../packages/protocol/schema";

test("124 · runs use a minimal index, open an exact waiting step, never start work from a menu or replace chat", async ({
  page,
}) => {
  const journals: string[] = [];
  page.on("websocket", (socket) =>
    socket.on("framesent", ({ payload }) => {
      const request = JSON.parse(payload.toString());
      if (request.method === "workflow.runs") journals.push(request.params?.runId);
    }),
  );
  await withChat(page, async ({ host, api }) => {
    const composer = page.locator(".prompt-box [role=textbox]");
    await composer.fill("keep this draft");
    const {
      worktrees: [tree],
    } = await host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const { workflow } = await host.rpcCall<{ workflow: DurableWorkflowView }>("workflow.upsert", {
      name: "Review release",
      repoId: tree.repoId,
      steps: [
        {
          kind: "human_signal",
          id: "approval",
          title: "Human review",
          prompt: "Approve the selected release?",
        },
      ],
    });
    const start = await host.rpcCall<DurableWorkflowRunView>("workflow.start", {
      workflowId: workflow.id,
      worktreeId: tree.id,
      expectedVersion: workflow.version,
      requestId: "start_review_only",
    });
    const check = () =>
      host.rpcCall<{ runs: DurableWorkflowRunView[] }>("workflow.runs", { runId: start.run.id });
    await expect.poll(async () => (await check()).runs[0].run.status).toBe("waiting_signal");
    const index = await host.rpcCall<{ runs: { id: string; status: string }[] }>(
      "workflow.activity",
    );
    expect(index.runs[0]).toMatchObject({ id: start.run.id, status: "waiting_signal" });
    expect(JSON.stringify(index)).not.toMatch(
      /Approve the selected release|signalPrompt|contextJson|steps/,
    );
    await page.getByTestId("nav-automations").click();
    const tab = page.getByTestId("automations-subtab-runs");
    await expect(tab).toHaveAttribute("aria-selected", "true");
    const row = page.getByTestId("run-history").getByRole("button", { name: /Review release/ });
    await expect(row).toContainText("Needs review");
    expect(journals).toHaveLength(0);
    await row.click();
    const detail = page.getByTestId("run-details");
    await expect(detail).toContainText("Approve the selected release?");
    expect(journals[0]).toBe(start.run.id);
    await detail.getByRole("button", { name: "Reject", exact: true }).click();
    await expect.poll(async () => (await check()).runs[0].run.status).not.toBe("waiting_signal");
    await detail.getByRole("button", { name: "Back to runs" }).click();
    await expect(row).not.toContainText("Needs review");
    await tab.focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("automations-subtab-workflows")).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await tab.click();
    await page.getByTestId("orchestration-new").click();
    const choice = page.getByTestId("create-workflows");
    await expect(choice).toBeFocused();
    await choice.press("Enter");
    await expect(page.getByLabel("Workflow name")).toHaveValue("");
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(composer).toHaveText("keep this draft");
    const all = await host.rpcCall<{ runs: unknown[] }>("workflow.runs", {});
    expect(all.runs).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
  });
});

test("124 · intent picker at phone width opens role, trigger and team drafts without side effects", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await withChat(page, async ({ host, api }) => {
    await page.locator(".mobile-header > button").first().click();
    await page.getByTestId("nav-automations").click();
    for (const [id, selector] of [
      ["bots", "[data-testid=bot-definition]"],
      ["triggers", "[data-testid=trigger-editor]"],
      ["schedule", "[data-testid=schedule-editor]"],
      ["swarm", "[data-testid=swarm-create-form]"],
    ]) {
      await page.getByTestId("orchestration-new").click();
      await page.getByTestId("create-" + id).click();
      await expect(page.locator(selector).first()).toBeVisible();
      expect(
        await page.locator(".orchestration").evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      if (id !== "swarm") {
        const header = page.locator(selector).locator(".design-header");
        const back = header.getByRole("button", { name: "Back to list" });
        expect(await back.evaluate((button) => button.clientHeight)).toBeLessThanOrEqual(48);
        expect(
          await header.evaluate((el) => {
            const hint = el.querySelector("p")!.getBoundingClientRect();
            return [...el.querySelectorAll("button,h1")].every(
              (control) => control.getBoundingClientRect().bottom <= hint.top,
            );
          }),
        ).toBe(true);
        await back.click();
      }
    }
    expect((await host.rpcCall<{ swarms: unknown[] }>("swarm.list")).swarms).toHaveLength(0);
    expect(
      (await host.rpcCall<{ triggers: unknown[] }>("automation.listTriggers")).triggers,
    ).toHaveLength(0);
    expect((await host.rpcCall<{ bots: unknown[] }>("bot.list")).bots).toHaveLength(0);
    expect(api.requests).toHaveLength(0);
  });
});
