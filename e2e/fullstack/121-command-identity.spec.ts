import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

const brokenIds = [
  { commandId: null },
  { requestId: 7 },
  { requestId: "" },
  { commandId: "    " },
  { requestId: "a".repeat(129) },
  { commandId: "first", requestId: "second" },
  { commandId: "first", requestId: false },
  { commandId: [], requestId: "second" },
];

test("121 · a broken receipt identifier never silently creates an untracked session", async ({
  page,
}) => {
  await withChat(page, async ({ create, host, threadId }) => {
    for (const bad of brokenIds)
      await expect(create("Invalid identity", bad)).rejects.toThrow();
    const list = await host.rpcCall<RpcResult<"thread.list">>("thread.list");
    expect(list.threads.map((t) => t.id)).toEqual([threadId]);
    const id = await create("Legacy spelling", { requestId: "both" });
    expect(
      await create("Legacy spelling", { commandId: "both", requestId: "both" }),
    ).toBe(id);
  });
});

test("121 · a malformed send cannot lose its receipt or claim a host trigger", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const send = (patch: object) =>
      host.rpcCall("thread.prompt", {
        threadId,
        text: "Review the selected summary",
        ...patch,
      });
    for (const bad of [...brokenIds, { triggerProvenance: "Scheduled run" }])
      await expect(send(bad)).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
    const events = await host.rpcCall<RpcResult<"thread.events">>(
      "thread.events",
      { threadId },
    );
    expect(events.events.filter((e) => e.kind === "user_message")).toHaveLength(
      0,
    );

    api.enqueue({ kind: "sse_text", chunks: ["OK"] });
    const accepted = await send({ commandId: "send-81" });
    expect(accepted).toMatchObject({ turn: 1, accepted: true });
    expect(await send({ requestId: "send-81" })).toMatchObject({
      turn: 1,
      accepted: true,
    });
    await expect.poll(() => api.requests.length).toBe(1);
  });
});

test("121 · invalid plan modes stop at the boundary for direct and queued messages", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const prompt = { threadId, text: "Plan the changes", mode: "plan-only" };
    await expect(
      host.rpcCall("thread.prompt", { ...prompt, requestId: "invalid-plan" }),
    ).rejects.toThrow();
    for (const patch of [
      {},
      { mode: false },
      { mode: "execute", triggerProvenance: "Scheduled run" },
    ])
      await expect(
        host.rpcCall("desk.edit", {
          action: "queue",
          threadId,
          id: "item1",
          commandId: "queue-1",
          prompt: { ...prompt, ...patch },
        }),
      ).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
    for (const commandId of ["invalid-plan", "queue-1"])
      expect(await host.rpcCall("command.lookup", { commandId })).toMatchObject(
        { found: false },
      );
  });
});
