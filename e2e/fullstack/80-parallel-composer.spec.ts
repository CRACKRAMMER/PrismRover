import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type {
  Worktree,
  Thread,
  RacingSession,
} from "../../packages/protocol/schema";

test("80 · parallel attempts reject an unknown instance before creating copies, retain the actual instance and effort", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId, api }) => {
    const list = () => host.rpcCall<{ worktrees: Worktree[] }>("worktree.list");
    const {
      worktrees: [wt],
    } = await list();
    const opts = {
      repoId: wt.repoId,
      sourceWorktreeId: wt.id,
      prompt: "Use the selected account",
    };
    const first = {
      provider: "api",
      profileId,
      model: "fixture",
      reasoningEffort: "high",
    };
    await expect(
      host.rpcCall("racing.start", {
        ...opts,
        candidates: [first, { ...first, instanceId: "removed-instance" }],
      }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("racing.start", {
        ...opts,
        candidates: [first, { provider: "missing-driver" }],
      }),
    ).rejects.toThrow();
    expect((await list()).worktrees).toHaveLength(1);
    expect(api.requests).toHaveLength(0);
    const { instances } = await host.rpcCall<{
      instances: { id: string; apiProfileId?: string }[];
    }>("provider.listInstances");
    const instanceId = instances.find((i) => i.apiProfileId === profileId)?.id;
    expect(instanceId).toBeTruthy();
    api.enqueue(
      { kind: "sse_text", chunks: ["A"] },
      { kind: "sse_text", chunks: ["B"] },
    );
    const { session } = await host.rpcCall<{ session: RacingSession }>(
      "racing.start",
      { ...opts, candidates: [{ ...first, instanceId }, first] },
    );
    const { thread } = await host.rpcCall<{ thread: Thread }>("thread.get", {
      threadId: session.candidates[0].threadId,
    });
    expect(thread).toMatchObject({
      instanceId,
      profileId,
      reasoningEffort: "high",
    });
    await expect.poll(() => api.requests.length).toBe(2);
  });
});

test("80 · one selection never sends through the foreground agent, parallel drafts keep their targets and attachments on failure", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const { profile } = await host.rpcCall<{ profile: { id: string } }>(
      "provider.upsertProfile",
      {
        name: "Other",
        protocol: "openai_compat",
        model: "secondary",
        apiKey: "fixture-only",
        baseUrl: api.baseUrl,
      },
    );
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    const box = page.locator(".prompt-box [contenteditable=true]");
    const picker = page.locator(".runtime-picker");
    await box.fill("Parallel draft");
    await page.locator("button.agent-choice").click();
    await picker.getByRole("button", { name: /Multi-model/ }).click();
    await expect(
      page.getByRole("button", { name: "Fan-out (0)", exact: true }),
    ).toBeDisabled();
    const select = async (name: string) => {
      await picker
        .locator('.runtime-agents [data-provider="api"]')
        .first()
        .click();
      await picker.getByPlaceholder("Search models").fill(name);
      const row = picker.locator(".catalog-items .model-row").first();
      await expect(row).toContainText(name);
      await row.click();
    };
    await select("secondary");
    await page.keyboard.press("Escape");
    await box.press("Enter");
    await expect(box).toContainText("Parallel draft");
    await expect(
      page.getByRole("button", { name: "Fan-out (1)", exact: true }),
    ).toBeDisabled();
    await page.locator("button.agent-choice").click();
    await select("fixture");
    await page.keyboard.press("Escape");
    const launch = page.getByRole("button", { name: "Fan-out (2)", exact: true });
    await expect(launch).toBeEnabled();
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await expect(launch).toBeEnabled();
    await expect(box).toContainText("Parallel draft");
    // Removing the selected account in another window must not silently reroute to the default.
    await host.rpcCall("provider.deleteProfile", { id: profile.id });
    await launch.click();
    await expect(
      page
        .getByText(
          /(profile|instance).*(available|changed|exists)|receiver_drifted/i,
        )
        .first(),
    ).toBeVisible();
    await expect(launch).toBeEnabled();
    await expect(box).toContainText("Parallel draft");
    await page.locator(".prompt-box input[type=file]").setInputFiles([
      {
        name: "memo.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Confined context"),
      },
    ]);
    const attachment = box.locator("[data-rover-ref=external]");
    await expect(attachment).toHaveCount(1);
    await page.getByRole("button", { name: "Fan-out (2)", exact: true }).click();
    await expect(box).toContainText("Parallel draft");
    await expect(attachment).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Fan-out (2)", exact: true }),
    ).toBeEnabled();
    expect(api.requests).toHaveLength(0);
    expect(
      (await host.rpcCall<{ sessions: RacingSession[] }>("racing.list"))
        .sessions,
    ).toHaveLength(0);
  });
});
