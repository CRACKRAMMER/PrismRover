import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("43 · exact modifiers and context protect editing and IME while navigating", async ({
  page,
}) => {
  await withChat(page, async ({ create, api }) => {
    await create("Shortcut comparison");
    const box = page.locator(".prompt-box [contenteditable=true]");
    const overview = page.getByTestId("more-inspector-tools-btn");
    const header = page.locator("header.thread-head h2");
    const sidebar = page.locator(".desktop-layout aside.rover-side");
    const key = (combo: string) => page.keyboard.press("Control+" + combo);
    await header.click();
    await key("Shift+b");
    await expect(overview).toHaveAttribute("aria-expanded", "true", {
      timeout: 2000,
    });
    await expect(sidebar).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(overview).toHaveAttribute("aria-expanded", "false");
    await box.fill("Preserve this draft");
    await key("b");
    await page.keyboard.type(" in bold");
    await expect(box.locator("strong")).toHaveText(" in bold");
    await box.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    await box.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    await expect(box).toHaveText("Preserve this draft in bold");
    expect(api.requests).toHaveLength(0);
    await key("s");
    await expect(
      page.getByRole("button", { name: "Open prompt stash" }),
    ).toHaveText("1");
    await key("Tab");
    await expect(header).toHaveText("Shortcut comparison");
    await key("BracketLeft");
    await expect(header).toHaveText("Interaction tests");
    await key("BracketRight");
    await expect(header).toHaveText("Shortcut comparison");
    await key("Shift+Tab");
    await expect(header).toHaveText("Interaction tests");
    await header.click();
    await key("n");
    await expect(page.locator(".starter [role=textbox]")).toBeFocused();
    expect(api.requests).toHaveLength(0);
    await key("BracketLeft");
    await expect(header).toHaveText("Interaction tests");
  });
});
import { prepareFakeBinary } from "../fixtures/webServer";
import type { Desk, ThreadEvent } from "../../packages/protocol/schema";

for (const mode of ["alternate", "head", "delayed receipt"] as const) {
  test(
    "43 · " +
      mode +
      " steers the selected turn exactly once without consuming another draft",
    async ({ page }) => {
      // Publish the real committed rows while delaying their RPC replies.
      // Editing a visible queue item must not silently consume Enter while the
      // send which created it is still waiting for its receipt.
      const held: (() => void)[] = [];
      const updates: { id: string; expectedRevision: number }[] = [];
      if (mode === "delayed receipt") {
        await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
          const server = client.connectToServer();
          const wait = new Set<unknown>();
          client.onMessage((raw) => {
            const req = JSON.parse(raw.toString());
            if (req.method === "desk.edit") {
              if (req.params.action === "queue") wait.add(req.id);
              if (req.params.action === "update_queue") {
                updates.push(req.params);
                wait.add(req.id);
              }
            }
            server.send(raw);
          });
          server.onMessage((raw) => {
            const reply = JSON.parse(raw.toString());
            if (reply.result && wait.delete(reply.id)) {
              held.push(() => client.send(raw));
              return;
            }
            client.send(raw);
          });
        });
      }
      await withChat(page, async ({ host, create }) => {
        const path = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
        await host.rpcCall("agent.setCliOverride", {
          providerId: "codex",
          path,
        });
        const threadId = await create("Queue shortcuts", {
          provider: "codex",
          profileId: "",
          policy: "auto",
        });
        const state = async () =>
          (await host.rpcCall<{ desk: Desk }>("thread.list")).desk.sessions[
            threadId
          ];
        await page
          .locator(".session-row")
          .getByText("Queue shortcuts", { exact: true })
          .click();
        const box = page.locator(".prompt-box [contenteditable=true]");
        await box.fill("STEERING_TEST live");
        await box.press("Enter");
        await expect(
          page.getByText("Ready for a correction", { exact: true }),
        ).toBeVisible();
        if (mode !== "alternate") {
          await box.fill("Initial note");
          await box.press("Enter");
          await expect(page.locator(".queue-row")).toHaveText(/Initial note/);
          if (mode === "delayed receipt")
            await expect.poll(() => held.length).toBe(1);
          const before = await state();
          await box.fill("A separate draft");
          await box.press("Alt+ArrowUp");
          await expect(box).toHaveText("Initial note", { timeout: 1700 });
          await box.fill("STEERING_TEST follow");
          if (mode === "delayed receipt")
            await expect(
              page.getByRole("button", { name: "Save queued message" }),
            ).toBeEnabled();
          await box.press("Enter");
          await expect(page.locator(".queue-row")).toHaveText(
            /STEERING_TEST follow/,
          );
          if (mode === "delayed receipt") {
            await expect.poll(() => held.length).toBe(2);
            await expect(page.locator(".wb-send")).toBeDisabled();
            await page.keyboard.press("Enter");
            held[1]();
          }
          await expect(box).toHaveText("A separate draft");
          if (mode === "delayed receipt") {
            // The update has finished but a new send is still protected.
            await expect(page.locator(".wb-send")).toBeDisabled();
            expect(updates).toHaveLength(1);
            expect(updates[0]).toMatchObject({
              id: before.queue[0].id,
              expectedRevision: before.queue[0].revision,
            });
            held[0]();
            await expect(page.locator(".wb-send")).toBeEnabled();
          }
          const stale = await host.rpcCall<{ delivery: string }>("desk.edit", {
            action: "queue.steer",
            threadId,
            expectedTurn: 1,
            id: before.queue[0].id,
            expectedRevision: before.queue[0].revision,
            expectedVersion: before.version,
          });
          expect(stale.delivery).toBe("queued");
          expect((await state()).queue).toHaveLength(1);
          await box.press("Control+Shift+Enter");
        } else {
          await box.fill("STEERING_TEST follow");
          await box.press("Control+Enter");
        }
        await expect(
          page.getByText(/Live correction received/).first(),
        ).toBeVisible({ timeout: 3000 });
        expect((await state()).queue).toHaveLength(0);
        const { events } = await host.rpcCall<{ events: ThreadEvent[] }>(
          "thread.events",
          { threadId },
        );
        expect(
          events
            .filter((e) => e.kind === "user_message")
            .map((e) => [e.turn, e.payload.text]),
        ).toEqual([
          [1, "STEERING_TEST live"],
          [1, "STEERING_TEST follow"],
        ]);
        await expect(box).toHaveText(mode === "alternate" ? "" : "A separate draft");
      });
    },
  );
}
