import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import type { Desk } from "../../packages/protocol/schema";

const row = (p: Page, id: string) =>
  p.locator('.side-thread-dnd[data-thread-id="' + id + '"]');
const input = (p: Page) => p.locator(".prompt-box [role=textbox]").first();
const action = async (p: Page, id: string, name: string) => {
  await row(p, id)
    .getByRole("button", { name: "Session actions" })
    .click({ force: true });
  await p
    .locator(".session-menu")
    .getByRole("button", { name, exact: true })
    .click();
};

test("35 · cross-device archive, restore, trash and deletion leave the other session and unsent drafts untouched", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, api, create, threadId }) => {
    const neighbor = await create("Other conversation");
    const tablet = await pairDevice(host, "Tablet");
    const peer = await browser.newPage({
      viewport: { width: 1180, height: 750 },
    });
    const errors = attachBrowserErrorCollector(peer);
    try {
      await seedLiveConnection(peer, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: tablet.token,
        locale: "en",
      });
      await peer.goto(new URL(page.url()).origin);
      await row(peer, threadId).locator(".side-thread").click();
      await input(page).fill("Draft retained here only");
      await expect(input(page)).toContainText("Draft retained here only");
      await expect(
        tablet.call("desk.edit", { action: "retention", days: 7 }),
      ).rejects.toThrow();
      await expect(
        tablet.call("desk.edit", { threadId, action: "purge", confirm: true }),
      ).rejects.toThrow();
      await action(peer, threadId, "Archive");
      await expect(row(page, threadId)).toHaveCount(0);
      await expect(row(page, neighbor)).toBeVisible();
      await expect(row(page, neighbor).locator(".side-thread")).toHaveAttribute(
        "aria-current",
        "false",
      );
      await expect(input(page)).not.toContainText("Draft retained here only");
      await action(page, neighbor, "Archive & trash");
      const archive = page.locator("#settings-archive");
      const restore = archive.getByRole("button", { name: "Restore" });
      await expect(archive).toContainText("Interaction tests");
      await restore.click();
      await expect(row(peer, threadId)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(archive).toBeHidden();
      await row(page, threadId).locator(".side-thread").click();
      await expect(input(page)).toContainText("Draft retained here only");
      await action(peer, threadId, "Move to trash");
      await peer
        .getByRole("dialog", { name: "Move to trash" })
        .getByRole("button", { name: "Move to trash" })
        .click();
      await expect(row(page, threadId)).toHaveCount(0);
      await action(page, neighbor, "Archive & trash");
      await archive.getByRole("button", { name: "Trash", exact: true }).click();
      await expect(archive).toContainText("Interaction tests");
      await archive.getByTitle("Delete forever").click();
      await expect(
        archive.getByRole("button", { name: "Delete forever" }),
      ).toBeVisible();
      if (process.env.PRISM_EVIDENCE)
        await archive.screenshot({
          path: process.env.PRISM_EVIDENCE + "/trash.png",
        });
      await archive.getByRole("button", { name: "Delete forever" }).click();
      await expect(archive.getByText("No sessions here")).toBeVisible();
      await expect
        .poll(async () =>
          Object.keys(
            (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions,
          ),
        )
        .not.toContain(threadId);
      await expect(
        tablet.call("desk.edit", { action: "restore", threadId }),
      ).rejects.toThrow();
      await expect(row(peer, neighbor)).toBeVisible();
      expect(api.requests).toHaveLength(0);
      errors.assertClean();
    } finally {
      await peer.close();
    }
  });
});

test("35 · deferred archive finishes on the terminal state and a native decision cannot be hidden", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const first = host.rpcCall("question.ask", {
      threadId,
      title: "Scope",
      questions: [
        {
          id: "read",
          prompt: "Which document?",
          options: [
            { id: "a", label: "README" },
            { id: "b", label: "Notes" },
          ],
        },
      ],
    });
    const region = page.getByRole("region", { name: "Agent Question" });
    await expect(region.getByText("Scope", { exact: true })).toBeVisible();
    for (const op of ["archive", "trash"])
      await expect(
        host.rpcCall("desk.edit", { action: op, threadId, confirm: true }),
      ).rejects.toThrow();
    await region.getByRole("button", { name: "README" }).click();
    await region.getByRole("button", { name: "Submit" }).click();
    await first;
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.enqueue({
      kind: "sse_text",
      chunks: ["A slow answer"],
      waitBeforeFinish,
    });
    try {
      await input(page).fill("Finish before archiving");
      await input(page).press("Enter");
      await expect.poll(() => api.requests.length).toBe(1);
      await expect(
        host.rpcCall("desk.edit", { action: "trash", threadId, confirm: true }),
      ).rejects.toThrow();
      await action(page, threadId, "Archive when done");
      await expect
        .poll(
          async () =>
            (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
              threadId
            ]?.state,
        )
        .toBe("archiving");
      await expect(row(page, threadId)).toBeVisible();
    } finally {
      release();
    }
    await expect(row(page, threadId)).toHaveCount(0);
    await host.rpcCall("desk.edit", { threadId, action: "restore" });
    await row(page, threadId).locator(".side-thread").click();
    await expect(
      page.getByText("A slow answer", { exact: true }),
    ).toBeVisible();
    expect(api.requests).toHaveLength(1);
  });
});

test("35 · archiving later leaves the current approval actionable, but never starts an extra turn", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, repoPath }) => {
    const threadId = await create("Finish this review", {
      policy: "request_review",
    });
    await row(page, threadId).locator(".side-thread").click();
    let release!: () => void;
    const waitBeforeEmit = new Promise<void>((r) => (release = r));
    api.enqueue(
      {
        kind: "sse_tool_call",
        name: "edit_file",
        args: { path: "late.txt", content: "approved" },
        waitBeforeEmit,
      },
      { kind: "sse_text", chunks: ["Reviewed and saved"] },
    );
    try {
      await input(page).fill("Only write after review");
      await input(page).press("Enter");
      await expect.poll(() => api.requests.length).toBe(1);
      await action(page, threadId, "Archive when done");
      await expect
        .poll(
          async () =>
            (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
              threadId
            ]?.state,
        )
        .toBe("archiving");
    } finally {
      release();
    }
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toContainText("late.txt");
    await expect(
      host.rpcCall("thread.prompt", { threadId, text: "unrelated" }),
    ).rejects.toThrow();
    await expect(
      approval.getByRole("button", { name: /same action/i }),
    ).toHaveCount(0);
    await approval.getByRole("button", { name: /^allow once$/i }).click();
    await expect(approval).toHaveCount(0, { timeout: 4500 });
    await expect(row(page, threadId)).toHaveCount(0);
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    expect(await readFile(join(repoPath, "late.txt"), "utf8")).toBe("approved");
    await host.rpcCall("desk.edit", { threadId, action: "restore" });
    await row(page, threadId).locator(".side-thread").click();
    await expect(page.locator(".thread-events")).toContainText(
      "Reviewed and saved",
    );
    expect(api.requests).toHaveLength(2);
  });
});

for (const reply of [false, true]) {
  test(
    "35 · late interview " +
      (reply ? "reply continues here" : "skip finishes the archive"),
    async ({ page }) => {
      await withChat(page, async ({ host, api, threadId }) => {
        let release!: () => void;
        const waitBeforeFinish = new Promise<void>((r) => (release = r));
        const question = {
          id: "channel",
          prompt: "Which channel?",
          options: [
            { id: "1", label: "Online" },
            { id: "2", label: "Retail" },
          ],
          allowCustom: true,
        };
        api.enqueue({
          kind: "sse_text",
          chunks: [
            "Choose a scope.\n\n\u0060\u0060\u0060prover-question\n" +
              JSON.stringify(question) +
              "\n\u0060\u0060\u0060",
          ],
          waitBeforeFinish,
        });
        try {
          await host.rpcCall("thread.prompt", {
            threadId,
            text: "Plan a report",
            mode: "plan",
            grillMe: true,
          });
          await expect.poll(() => api.requests.length).toBe(1);
          await action(page, threadId, "Archive when done");
          await expect
            .poll(
              async () =>
                (await host.rpcCall<{ desk: Desk }>("thread.list")).desk
                  .sessions[threadId]?.state,
            )
            .toBe("archiving");
        } finally {
          release();
        }
        const questionCard = page.getByRole("region", { name: /Grill-Me/ });
        await expect(questionCard).toContainText(
          "Replying keeps this chat open",
        );
        if (reply) {
          api.enqueue({
            kind: "sse_text",
            chunks: ["The report will cover retail."],
          });
          await questionCard.getByRole("button", { name: /Retail/ }).click();
          await questionCard.getByRole("button", { name: "Submit" }).click();
          await expect(page.locator(".thread-events")).toContainText(
            "The report will cover retail.",
          );
          await expect(row(page, threadId)).toBeVisible();
        } else {
          await questionCard
            .getByRole("button", { name: "Skip", exact: true })
            .click();
          await expect(row(page, threadId)).toHaveCount(0);
        }
        await expect(questionCard).toHaveCount(0);
        expect(api.requests).toHaveLength(reply ? 2 : 1);
      });
    },
  );
}
