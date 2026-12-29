import { test, expect } from "@playwright/test";
import type { Thread } from "../../packages/protocol/schema";
import { relayRoute } from "../../apps/web/src/components/canvas/delegationRoute.logic";
import { withChat } from "../fixtures/chat";

test("42 · @ sends a named instruction through the origin, preserves the question and only runs on the selected worker", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, threadId, profileId }) => {
    const box = page.locator(".prompt-box [role=textbox]");
    api.enqueue({ kind: "sse_text", chunks: ["Starting a review"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Check the report" });
    await expect(page.locator(".thread-events")).toContainText(
      "Starting a review",
    );
    api.enqueue({ kind: "sse_text", chunks: ["First notes"] });
    const { delegation } = await host.rpcCall<{
      delegation: { threadId: string };
    }>("agent.invoke", {
      parentThreadId: threadId,
      provider: "api",
      profileId,
      mode: "delegate",
      role: "Quality",
      prompt: "Check details",
    });
    const child = delegation.threadId;
    await expect(page.getByTestId("delegation-card")).toContainText("Complete");
    const other = await create("Another session");
    const answer = host
      .rpcCall("question.ask", {
        threadId: child,
        title: "Metric",
        questions: [
          {
            id: "sales",
            prompt: "Use margin?",
            multiSelect: false,
            allowCustom: true,
            options: [{ id: "ok", label: "Yes", description: "" }],
          },
        ],
      })
      .catch(() => ({ failure: true }));
    const dock = page.getByRole("region", { name: "Agent Question" });
    await expect(dock).toContainText("Use margin?");
    async function address(text: string) {
      await box.fill("@Qua");
      const option = page.getByRole("option", { name: /^Quality/ });
      await expect(option).toHaveCount(1, { timeout: 3000 });
      await option.click();
      await expect(box.locator('[data-rover-ref="delegate"]')).toHaveText(
        /Quality/,
      );
      await page.keyboard.insertText(text);
    }
    await address("Keep this question open");
    await box.press("Enter");
    const queue = page.getByRole("region", { name: "Forwarded messages" });
    await expect(queue).toContainText("Keep this question open");
    await expect(dock).toBeVisible();
    await queue.getByRole("button", { name: "Withdraw" }).click();
    await expect(queue).toHaveCount(0);
    await address("Compare the two years");
    await box.press("Enter");
    await expect(queue).toContainText("Compare the two years");
    expect(api.requests).toHaveLength(2);
    expect(
      await host
        .rpcCall("desk.edit", {
          action: "queue",
          threadId: child,
          text: "direct input",
        })
        .then(
          () => true,
          () => false,
        ),
    ).toBe(false);
    await expect(
      host.rpcCall("desk.edit", {
        action: "queue",
        threadId: child,
        relay: { origin: other },
        text: "wrong origin",
      }),
    ).rejects.toThrow();
    const { thread } = await host.rpcCall<{ thread: Thread }>("thread.get", {
      threadId: child,
    });
    const route = relayRoute(threadId, thread);
    const invalid = [
      { origin: other },
      { child: other },
      { turn: route.turn + 1 },
      { policy: "invalid" },
      { profileId: "anotherProfile" },
      { worktreeId: "other" },
    ];
    for (const [index, fields] of invalid.entries()) {
      await expect(
        host.rpcCall("desk.edit", {
          commandId: "cmd_wrong_" + index,
          action: "queue",
          threadId: child,
          relay: { ...route, ...fields },
          prompt: { threadId: child, text: "wrong recipient", mode: "execute" },
        }),
      ).rejects.toThrow(/subagent changed/);
    }
    await expect(page.getByTestId("delegation-card")).toContainText(
      "Needs you",
      { timeout: 1900 },
    );
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: process.env.PRISM_EVIDENCE + "/forward-queued.png",
      });
    api.enqueue({ kind: "sse_text", chunks: ["Compared both years"] });
    await dock.getByRole("button", { name: "Yes" }).click();
    await dock.getByRole("button", { name: "Submit" }).click();
    expect(await answer).toEqual({ answers: { sales: ["Yes"] } });
    await expect.poll(() => api.requests.length).toBe(3);
    await expect(queue).toHaveCount(0);
    await expect(page.getByTestId("delegation-card")).toContainText("Complete");
    await page.getByTestId("delegation-open-child-btn").click();
    const doc = page.getByTestId("delegation-document");
    await expect(doc).toContainText("Compared both years");
    await expect(doc).toContainText("Compare the two years");
    await expect(doc).not.toContainText("Keep this question open");
    const rows = async (threadId: string) =>
      (
        await host.rpcCall<{
          events: { kind: string; payload: { text?: string } }[];
        }>("thread.events", { threadId })
      ).events
        .filter((e) => e.kind === "user_message")
        .map((e) => e.payload.text);
    expect(await rows(threadId)).toEqual(["Check the report"]);
    expect(await rows(child)).toEqual([
      "Check details",
      "Compare the two years",
    ]);
    expect(await rows(other)).toEqual([]);
  });
});

test("42 · forwarding while A awaits approval delivers only B's ordered files, A waits, invalid attachment scopes never reroute", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, profileId, api }) => {
    const editor = page.locator(".prompt-box [role=textbox]");
    api.setHandler(() => ({
      kind: "sse_text",
      chunks: ["Done for recipient"],
    }));
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Coordinate the team",
    });
    await expect(page.locator(".thread-events")).toContainText(
      "Done for recipient",
    );
    const invite = async (role: string) => {
      const { delegation } = await host.rpcCall<{
        delegation: { threadId: string };
      }>("agent.invoke", {
        parentThreadId: threadId,
        provider: "api",
        profileId,
        role,
        mode: "delegate",
        policy: "request_review",
        prompt: "Work on " + role,
      });
      return delegation.threadId;
    };
    api.enqueue({
      kind: "sse_tool_call",
      name: "edit_file",
      args: { path: "README.md", content: "must not be written" },
    });
    const a = await invite("Review");
    const decision = page.locator(".decision-body");
    await expect(decision).toContainText("README.md");
    const b = await invite("Verify");
    const get = async (threadId: string) =>
      (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
        .thread;
    await expect
      .poll(async () => (await get(b)).status)
      .not.toMatch(/working|blocked/);
    const bodies = () =>
      api.requests.map((r) => JSON.stringify(r.body.messages));
    const send = async (role: string, tag: string) => {
      await editor.fill("@" + role);
      await page.getByRole("option", { name: new RegExp("^" + role) }).click();
      await page.keyboard.insertText(tag + " BEFORE ");
      await page.locator(".prompt-box input[type=file]").setInputFiles(
        ["one", "two"].map((key) => ({
          name: key + ".txt",
          mimeType: "text/plain",
          buffer: Buffer.from(tag + "-" + key + "-private"),
        })),
      );
      await expect(editor.locator('[data-rover-ref="external"]')).toHaveCount(
        2,
      );
      await editor.press("End");
      await page.keyboard.insertText(" AFTER " + tag);
      const submit = page.getByRole("button", {
        name: "Forward to " + role,
        exact: true,
      });
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(editor.locator('[data-rover-ref="delegate"]')).toHaveCount(
        0,
      );
    };
    await send("Review", "ALPHA");
    const queued = page.getByRole("region", { name: "Forwarded messages" });
    await expect(queued).toContainText("ALPHA");
    await expect(queued).toContainText("one.txt");
    await expect(queued).not.toContainText("[[ref:");
    await send("Verify", "BETA");
    const delivered = (tag: string) =>
      bodies().filter((text) => text.includes(tag + "-one-private"));
    await expect.poll(() => delivered("BETA").length).toBe(1);
    expect(delivered("ALPHA")).toHaveLength(0);
    await expect(decision).toContainText("README.md");
    await decision.getByRole("button", { name: "Deny", exact: true }).click();
    await decision
      .getByRole("button", { name: "Confirm Deny", exact: true })
      .click();
    await expect.poll(() => delivered("ALPHA").length).toBe(1);
    await expect(queued).toHaveCount(0);
    for (const [recipient, tag, wrong] of [
      [a, "ALPHA", "BETA"],
      [b, "BETA", "ALPHA"],
    ]) {
      const message = delivered(tag)[0];
      expect(message).toMatch(
        new RegExp(
          tag +
            " BEFORE.*" +
            tag +
            "-one-private.*" +
            tag +
            "-two-private.*AFTER " +
            tag,
        ),
      );
      expect(message).not.toContain(wrong);
      const log = JSON.stringify(
        await host.rpcCall("thread.events", { threadId: recipient }),
      );
      expect(log).toContain(tag + "-two-private");
      expect(log).not.toContain(wrong);
    }
    const th = await get(a);
    for (const content of [
      { type: "extension", label: "foreign", refId: "abc" },
      { type: "external", label: "empty", refId: "abc" },
      { type: "external", label: "not linked", refId: "other", snippet: "bad" },
    ]) {
      await expect(
        host.rpcCall("desk.edit", {
          action: "queue",
          commandId: "case-" + content.type + content.refId,
          id: "case-" + content.type + content.refId,
          threadId: a,
          relay: relayRoute(threadId, th),
          prompt: {
            mode: "execute",
            threadId: a,
            text: "do not forward [[ref:abc]]",
            attachments: [content],
          },
        }),
      ).rejects.toThrow();
    }
    expect((await get(a)).turnCount).toBe(2);
    expect((await get(b)).turnCount).toBe(2);
    expect((await get(threadId)).turnCount).toBe(1);
    expect(bodies().join(" ")).not.toContain("do not forward");
  });
});
