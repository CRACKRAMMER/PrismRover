import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];
async function open(page: Page, { host, create }: Scope, mode: string) {
  const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
  await host.rpcCall("agent.setCliOverride", { providerId: "codex", path });
  const threadId = await create("Reports", {
    provider: "codex",
    profileId: "",
    policy: "auto",
  });
  await page
    .locator(".session-row")
    .getByText("Reports", { exact: true })
    .click();
  await host.rpcCall("thread.prompt", {
    threadId,
    text: "STEERING_TEST " + mode,
  });
  return threadId;
}
test("40 · native children forward simultaneous requests to their origin without leaking output or creating conversations", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const threadId = await open(page, scope, "children");
    const dock = page.locator(".decision-card");
    await expect(dock).toContainText(/(1|2) \/ 2/, { timeout: 4500 });
    const batch = page.getByTestId("delegation-summary");
    await expect(batch).toContainText("2 subagents");
    await batch.click();
    const members = page.getByTestId("delegation-card");
    await expect(members).toHaveCount(2);
    await expect(page.getByTestId("delegation-cancel-btn")).toHaveCount(0);
    await page
      .getByTestId("delegation-open-child-btn")
      .filter({ hasText: "research" })
      .click();
    const doc = page.getByTestId("delegation-document");
    await expect(doc).toContainText("Read three public summaries");
    await expect(
      doc.locator("textarea,input,button[type=submit],[contenteditable=true]"),
    ).toHaveCount(0);
    await expect(page.locator(".thread-events")).toContainText(
      "I am comparing the reports.",
    );
    await expect(page.locator(".thread-events")).not.toContainText(
      "Read three public summaries",
    );
    if ((await dock.getAttribute("data-request")) !== "question")
      await dock.locator(".decision-controls button:enabled").first().click();
    await expect(dock).toContainText("research");
    await dock.getByRole("button", { name: "Margin" }).click();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/native-child.png",
      });
    await dock.getByRole("button", { name: "Submit" }).click();
    await expect(dock).toContainText("editor");
    await expect(dock).toContainText("printf review-only");
    await dock.getByRole("button", { name: "Deny", exact: true }).click();
    await dock.locator(".decision-negative").click();
    await expect(page.locator(".thread-events")).toContainText(
      "Comparison ready.",
    );
    await expect(dock).toHaveCount(0);
    await expect(batch).toContainText("2 complete");
    const records = await scope.host.rpcCall<{
      events: { kind: string; payload: { text?: string } }[];
    }>("thread.events", { threadId });
    expect(
      records.events
        .filter((e) => e.kind === "assistant_message")
        .map((e) => e.payload.text),
    ).toEqual(["I am comparing the reports. Comparison ready."]);
    expect(JSON.stringify(records)).not.toMatch(
      /native-[ab]|STALE_CHILD_MESSAGE|RAW_PRIVATE_NOTES|obsolete\.md|unrelated/,
    );
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Reports", { exact: true })
      .click();
    await expect(
      page.locator(".session-row").filter({ hasText: /research|editor/ }),
    ).toHaveCount(0);
    await expect(batch).toContainText("2 complete");
    if ((await batch.getAttribute("aria-expanded")) !== "true")
      await batch.click();
    await page
      .getByTestId("delegation-open-child-btn")
      .filter({ hasText: "editor" })
      .click();
    await expect(doc).toContainText("No command was run");
    await expect(page.locator(".thread-events")).not.toContainText(
      "No command was run",
    );
  });
});

test("40 · older native delegation snapshots keep output separate even without text deltas", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const threadId = await open(page, scope, "legacy-children");
    const events = page.locator(".thread-events");
    await expect(events).toContainText("The comparison is ready.");
    await page.getByTestId("delegation-open-child-btn").click();
    await expect(page.getByTestId("delegation-document")).toContainText(
      "Shared results only",
    );
    expect(
      JSON.stringify(await scope.host.rpcCall("thread.events", { threadId })),
    ).not.toMatch(/legacy-child"|PRIVATE_BOOTSTRAP/);
  });
});

test("40 · stopping a native parent clears its queued approvals, questions and active child indicators", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const threadId = await open(page, scope, "children-cancel");
    await expect(page.locator(".decision-card")).toContainText(/(1|2) \/ 2/);
    await scope.host.rpcCall("agent.cancel", { threadId });
    await expect(page.locator(".decision-card")).toHaveCount(0);
    await expect(page.getByTestId("delegation-summary")).toContainText(
      "2 disconnected",
    );
    await scope.host.rpcCall("thread.prompt", {
      threadId,
      text: "STEERING_TEST follow",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "Fallback completed",
    );
  });
});
test("40 · Claude task resumes reuse the child entry and keep sidechains out of the transcript", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakeClaudeStream.mjs");
    await host.rpcCall("agent.setCliOverride", {
      providerId: "claude_code",
      path,
    });
    const threadId = await create("Claude reports", {
      provider: "claude_code",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Claude reports", { exact: true })
      .click();
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "CLAUDE_CHILD_TEST",
    });
    const events = page.locator(".thread-events");
    await expect(events).toContainText("Margins reviewed.");
    await expect(events).not.toContainText("Agent result is scoped");
    await expect(page.getByTestId("delegation-card")).toHaveCount(1);
    await page
      .getByTestId("delegation-open-child-btn")
      .filter({ hasText: "Compare margins" })
      .click();
    await expect(page.getByTestId("delegation-document")).toContainText(
      "Updated report",
    );
    expect(
      JSON.stringify(await host.rpcCall("thread.events", { threadId })),
    ).not.toMatch(
      /PRIVATE_RUN_HANDLE|HIDDEN_AGENT_PROMPT|NEVER_DISPLAY|Not a subagent|STALE_RESULT|UNRELATED_MESSAGE|native-child-session/,
    );
  });
});
