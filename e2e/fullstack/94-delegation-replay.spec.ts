import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  RpcResult,
  DelegationInvocationResult,
} from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

function olderActivity(dir: string, id: string) {
  const db = new DatabaseSync(join(dir, "proverd.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const seq = db.prepare(
      "INSERT INTO events(stream,method,payload,created_at) VALUES(?,'thread.event','{}',?)",
    );
    const row = db.prepare(
      "INSERT INTO thread_events(id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?)",
    );
    for (let index = 0; index < 205; index++) {
      const at = new Date().toISOString();
      const event = seq.run("thread:" + id, at).lastInsertRowid;
      row.run(
        "prior-" + index,
        event,
        id,
        1,
        "status_changed",
        JSON.stringify({ current: "idle" }),
        at,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}
test("94 · offline completion after a failed attempt and two pages of activity stays in the original parent turn", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, threadId, profileId }) => {
    const get = async (threadId: string) =>
      (await host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId }))
        .thread;
    const conversation = async () =>
      (
        await host.rpcCall<{
          events: {
            kind: string;
            turn: number;
            payload: { delegation?: DelegationInvocationResult };
          }[];
        }>("thread.events", { threadId })
      ).events;
    const send = async (text: string) => {
      api.enqueue({ kind: "sse_text", chunks: ["Noted " + text] });
      await host.rpcCall("thread.prompt", { threadId, text });
      await expect.poll(async () => (await get(threadId)).status).toBe("idle");
    };
    await send("first batch");
    api.enqueue({
      kind: "json",
      status: 400,
      body: { error: { message: "OLD_ATTEMPT" } },
    });
    const { delegation } = await host.rpcCall<RpcResult<"agent.invoke">>(
      "agent.invoke",
      {
        mode: "delegate",
        parentThreadId: threadId,
        profileId,
        provider: "api",
        role: "Historical QA",
        prompt: "Original review",
      },
    );
    const child = delegation.threadId;
    const status = async () =>
      (
        await host.rpcCall<RpcResult<"agent.status">>("agent.status", {
          threadId: child,
        })
      ).delegation;
    await expect
      .poll(async () => (await status())?.status)
      .toMatch(/^(failed|error)$/);
    await expect
      .poll(async () =>
        (await conversation()).some((e) =>
          ["failed", "error"].includes(e.payload.delegation?.status ?? ""),
        ),
      )
      .toBe(true);
    const url = page.url();
    await page.goto("about:blank");
    olderActivity(host.dataDir, child);
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.enqueue({
      kind: "sse_text",
      chunks: ["FINAL_RESULT_94"],
      waitBeforeFinish,
    });
    try {
      await host.rpcCall("agent.sendMessage", {
        threadId: child,
        text: "Retry in the same delegation",
        wait: false,
      });
      await expect.poll(() => api.requests.length).toBe(3);
      await send("second batch");
    } finally {
      release();
    }
    await expect
      .poll(status)
      .toMatchObject({
        childTurn: 2,
        status: "idle",
        assistantText: "FINAL_RESULT_94",
      });
    const reports = async () =>
      (await conversation()).filter(
        (e) =>
          e.kind === "delegation" && e.payload.delegation?.threadId === child,
      );
    await expect
      .poll(
        async () => (await reports()).at(-1)?.payload.delegation?.assistantText,
      )
      .toBe("FINAL_RESULT_94");
    expect((await reports()).every((e) => e.turn === 1)).toBe(true);
    await host.restart();
    expect((await reports()).at(-1)?.payload.delegation).toMatchObject({
      childTurn: 2,
      status: "idle",
      assistantText: "FINAL_RESULT_94",
    });
    await page.goto(url);
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    const row = page.getByTestId("delegation-open-child-btn");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Complete");
    await row.click();
    const detail = page.getByTestId("delegation-document");
    await expect(detail).toContainText("FINAL_RESULT_94");
    await expect(detail.getByRole("textbox")).toHaveCount(0);
    await expect(page.locator(".thread-events")).toContainText(
      "Noted second batch",
    );
  });
});
