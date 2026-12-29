import { expect, test } from "@playwright/test";
import type {
  DelegationInvocationResult,
  Thread,
} from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { relayRoute } from "../../apps/web/src/components/canvas/delegationRoute.logic";
import { delegationSummary } from "../../apps/web/src/components/canvas/delegationCard.logic";

test("81 · a four-way status batch retains its order, pending approval, timeout and unavailable recipient", async ({
  page,
}) => {
  await withChat(page, async ({ threadId, profileId, host, api }) => {
    const spawn = async (role: string) => {
      const { delegation } = await host.rpcCall<{
        delegation: DelegationInvocationResult;
      }>("agent.invoke", {
        parentThreadId: threadId,
        provider: "api",
        profileId,
        policy: "request_review",
        mode: "delegate",
        role,
        prompt: "Run " + role,
      });
      return delegation.threadId;
    };
    const get = async (threadId: string) =>
      (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
        .thread;
    api.enqueue({ kind: "sse_text", chunks: ["Resolved"] });
    const done = await spawn("Ready");
    await expect.poll(async () => (await get(done)).status).toBe("idle");
    api.enqueue({
      kind: "sse_tool_call",
      name: "edit_file",
      args: { path: "README.md", content: "requires approval" },
    });
    const blocked = await spawn("Pending");
    await expect.poll(async () => (await get(blocked)).status).toBe("blocked");
    let finish!: () => void;
    const waitBeforeFinish = new Promise<void>((resolve) => (finish = resolve));
    api.enqueue({
      kind: "sse_text",
      chunks: ["A partial reply"],
      waitBeforeFinish,
    });
    const working = await spawn("Longer task");
    const ids = [done, blocked, working, "no-such-recipient"];
    const status = async (wait: boolean) =>
      (
        await host.rpcCall<{ delegations: DelegationInvocationResult[] }>(
          "agent.status",
          {
            threadIds: ids,
            wait,
            timeoutSec: 1,
          },
        )
      ).delegations;
    try {
      const current = await status(false);
      expect(current.map((r) => r.threadId)).toEqual(ids);
      expect(current[2].status).toBe("working");
      const result = await status(true);
      expect(result.map((r) => r.threadId)).toEqual(ids);
      expect(result.map((r) => r.status)).toEqual([
        "idle",
        "blocked",
        "timed_out",
        "unavailable",
      ]);
      expect(result[0].assistantText).toBe("Resolved");
      expect(result[2].assistantText).toBeFalsy();
      expect(result[3].assistantText).toBeFalsy();
      expect(delegationSummary(result)).toMatchObject({
        total: 4,
        done: 1,
        waiting: 1,
        timedOut: 1,
        unavailable: 1,
        running: 0,
      });
      await expect(
        host.rpcCall("agent.status", { threadIds: [done, null] }),
      ).rejects.toThrow();
      await expect(
        host.rpcCall("agent.status", { threadIds: Array(65).fill(done) }),
      ).rejects.toThrow();
    } finally {
      finish();
      await host.rpcCall("agent.cancel", { threadId: blocked });
    }
    await expect.poll(async () => (await status(false))[2].status).toBe("idle");
    expect((await status(false))[2].assistantText).toBe("A partial reply");
  });
});

test("81 · out-of-order child tabs stay read-only, never navigate the conversation and never reopen after close", async ({
  page,
}) => {
  let delay = "";
  const held: (() => void)[] = [];
  const paint = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const ids = new Set<number>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "thread.get" && delay && req.params.threadId === delay)
        ids.add(req.id);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (ids.delete(msg.id)) held.push(() => client.send(raw));
      else client.send(raw);
    });
  });
  await withChat(page, async ({ host, threadId, profileId, api }) => {
    api.enqueue({ kind: "sse_text", chunks: ["Original conversation"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Start research" });
    await expect(page.locator(".thread-events")).toContainText(
      "Original conversation",
    );
    const spawn = async (role: string) => {
      api.enqueue({ kind: "sse_text", chunks: [role + " complete"] });
      const { delegation } = await host.rpcCall<{
        delegation: DelegationInvocationResult;
      }>("agent.invoke", {
        parentThreadId: threadId,
        provider: "api",
        profileId,
        mode: "delegate",
        role,
        prompt: "Check " + role + " [[ref:input]]",
        attachments: [
          {
            type: "external",
            label: role + ".txt",
            snippet: "content for " + role,
            refId: "input",
          },
        ],
      });
      const id = delegation.threadId;
      const get = async () =>
        (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId: id }))
          .thread;
      await expect.poll(async () => (await get()).status).toBe("idle");
      return get();
    };
    const a = await spawn("Latency");
    const b = await spawn("Route");
    const box = page.locator(".prompt-box [role=textbox]");
    await box.fill("Keep the parent draft");
    const summary = page.getByTestId("delegation-summary");
    await expect(summary).toContainText("2 complete");
    if ((await summary.getAttribute("aria-expanded")) !== "true")
      await summary.click();
    const open = (thread: Thread) =>
      page
        .locator('[data-delegation-thread="' + thread.id + '"]')
        .getByTestId("delegation-open-child-btn")
        .click();
    const detail = page.getByTestId("delegation-document");
    delay = a.id;
    await open(a);
    await expect.poll(() => held.length).toBe(1);
    delay = "";
    await open(b);
    await expect(detail).toContainText("Route complete");
    await expect(detail).toContainText("Route.txt");
    await expect(detail).not.toContainText("[[ref:");
    await expect(detail.getByRole("textbox")).toHaveCount(0);
    held.shift()!();
    await paint();
    await expect(
      page.getByRole("button", { name: "Close Route", exact: true }),
    ).toBeVisible();
    await expect(detail).not.toContainText("Latency complete");
    delay = a.id;
    await open(a);
    await expect.poll(() => held.length).toBe(1);
    await page
      .getByRole("button", { name: "Close Latency", exact: true })
      .click();
    held.shift()!();
    await paint();
    await expect(
      page.getByRole("button", { name: "Close Latency", exact: true }),
    ).toHaveCount(0);
    await expect(detail).toContainText("Route complete");
    await expect(box).toContainText("Keep the parent draft");
    await expect(page.locator(".thread-events")).toContainText(
      "Original conversation",
    );
    await expect(
      host.rpcCall("desk.edit", {
        threadId: b.id,
        action: "queue",
        id: "changed-effort",
        commandId: "changed-effort",
        relay: { ...relayRoute(threadId, b), reasoningEffort: "wrong" },
        prompt: { threadId: b.id, text: "Do not deliver", mode: "execute" },
      }),
    ).rejects.toThrow();
  });
});
