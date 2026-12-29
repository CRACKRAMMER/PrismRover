import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import type { Thread, ThreadEvent } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import type { IsolatedProverd } from "../fixtures/proverd";
import { prepareFakeBinary } from "../fixtures/webServer";

function session(host: IsolatedProverd, threadId: string) {
  return {
    send: (text: string, mode = "execute") =>
      host.rpcCall("thread.prompt", { threadId, text, mode }),
    read: () =>
      host.rpcCall<{ thread: Thread; events: ThreadEvent[] }>("thread.get", {
        threadId,
      }),
    wait: async (status = "idle") =>
      expect
        .poll(
          async () =>
            (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId }))
              .thread.status,
        )
        .toBe(status),
  };
}

test("51 · Pi receives real JSONL prompts and finalizes only the settled public response", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, api }) => {
    const path = await prepareFakeBinary(host.home, "fakePiRpc.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "pi", path });
    expect(
      await host.rpcCall("agent.listModels", { provider: "pi", refresh: true }),
    ).toMatchObject({
      source: "pi_cli",
      models: [
        {
          id: "fixture/small",
          reasoningEfforts: expect.arrayContaining(["medium"]),
        },
        { id: "fixture/large" },
      ],
    });
    const id = await create("Pi Session", {
      provider: "pi",
      profileId: "",
      model: "fixture/small",
      reasoningEffort: "medium",
    });
    await page
      .locator(".session-row")
      .getByText("Pi Session", { exact: true })
      .click();
    const run = session(host, id);
    await run.send("CHECK-PI");
    await run.wait();
    const { thread, events } = await run.read();
    expect(thread).toMatchObject({
      turnCount: 1,
      inputTokens: 60,
      outputTokens: 12,
      cachedInputTokens: 9,
    });
    expect(events.filter((e) => e.kind === "assistant_message")).toMatchObject([
      { payload: { text: "**Verified** · fixture/small · medium" } },
    ]);
    expect(
      events.some(
        (e) => e.kind === "tool_call" && e.payload.toolName === "read",
      ),
    ).toBeTruthy();
    expect(JSON.stringify(events)).not.toContain("NEVER_RENDER");
    await expect(
      page
        .locator(".chat-canvas strong")
        .getByText("Verified", { exact: true })
        .or(page.locator(".chat-canvas strong").filter({ hasText: "Verified" }))
        .first(),
    ).toBeVisible();
    await run.send("PLAN-PI", "plan");
    await run.wait();
    expect(
      (await run.read()).events
        .filter((e) => e.kind === "assistant_message")
        .at(-1)?.payload.text,
    ).toContain("Summarize");
    expect(api.requests).toHaveLength(0);
  });
});

test("51 · a Pi turn must receive explicit permission, delivers questions in chat and retains its own history", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakePiRpc.mjs");
    await host.rpcCall("agent.saveProvider", {
      id: "other-pi",
      label: "My Pi",
      protocol: "pi-rpc",
      command: path,
      args: ["--mode", "rpc", "--no-session"],
    });
    const id = await create("Custom Pi", {
      provider: "other-pi",
      profileId: "",
      policy: "auto",
    });
    await page
      .locator(".session-row")
      .getByText("Custom Pi", { exact: true })
      .click();
    const run = session(host, id);
    await run.send("START-PI");
    const approval = page.getByRole("region", { name: "Approval Required" });
    await expect(approval).toContainText("other-pi");
    await approval.getByRole("button", { name: /Allow Once/i }).click();
    const question = page.getByRole("region", { name: "Agent Question" });
    await expect(question).toContainText("Select a source");
    await question.getByRole("button", { name: "Calendar" }).click();
    await question.getByRole("button", { name: "Submit" }).click();
    await expect(approval).toContainText("Use calendar?");
    await approval.getByRole("button", { name: /Allow Once/i }).click();
    await run.wait();
    await expect(
      page.getByText("Calendar confirmed", { exact: true }).first(),
    ).toBeVisible();
    await run.send("FOLLOW-PI");
    await approval.getByRole("button", { name: /Allow Once/i }).click();
    await run.wait();
    await expect(
      page.getByText("history retained", { exact: true }).first(),
    ).toBeVisible();
    const isolated = session(
      host,
      await create("Other chat", { provider: "other-pi", profileId: "" }),
    );
    await isolated.send("FOLLOW-PI");
    await isolated.wait();
    expect(
      (await isolated.read()).events.find((e) => e.kind === "assistant_message")
        ?.payload.text,
    ).toBe("history lost");
  });
});

test("51 · keep a CLI prompt out of argv and treat terminal output or nonzero status as a failure", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    await host.rpcCall("agent.saveProvider", {
      id: "plain",
      label: "Plain",
      protocol: "cli",
      command: process.execPath,
      args: [resolve("e2e/fixtures/fakePiRpc.mjs"), "text"],
      modelFlag: "--select",
      models: ["red"],
    });
    const make = async (title: string) =>
      session(
        host,
        await create(title, { provider: "plain", profileId: "", model: "red" }),
      );
    const run = await make("Text");
    await expect(run.send("No implicit writes", "plan")).rejects.toThrow(
      /read-only/,
    );
    expect((await run.read()).thread.turnCount).toBe(0);
    await run.send("START-TEXT");
    await run.wait();
    await run.send("FOLLOW-TEXT");
    await run.wait();
    expect(
      (await run.read()).events
        .filter((e) => e.kind === "assistant_message")
        .map((e) => e.payload.text),
    ).toEqual([
      "Plain response · red\nfresh",
      "Plain response · red\nhistory retained",
    ]);
    for (const text of ["TERM-CONTROL", "FAIL-CLI"]) {
      const bad = await make(text);
      await bad.send(text);
      await bad.wait("error");
      const { events } = await bad.read();
      expect(events.filter((e) => e.kind === "assistant_message")).toHaveLength(
        0,
      );
      expect(JSON.stringify(events)).not.toMatch(
        /Interactive screen|fake stderr/,
      );
    }
  });
});

test("51 · disconnected and cancelled Pi turns never publish an incomplete assistant response", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    const path = await prepareFakeBinary(host.home, "fakePiRpc.mjs");
    await host.rpcCall("agent.setCliOverride", { providerId: "pi", path });
    const id = await create("Pi cancellation", {
      provider: "pi",
      profileId: "",
    });
    await page
      .locator(".session-row")
      .getByText("Pi cancellation", { exact: true })
      .click();
    const run = session(host, id);
    await run.send("DISCONNECT-PI");
    await run.wait("error");
    expect(
      (await run.read()).events.some((e) => e.kind === "assistant_message"),
    ).toBe(false);
    const otherId = await create("Stop Pi", { provider: "pi", profileId: "" });
    await page
      .locator(".session-row")
      .getByText("Stop Pi", { exact: true })
      .click();
    const active = session(host, otherId);
    await active.send("CANCEL-PI");
    await expect(
      page.getByText("Waiting here", { exact: true }).first(),
    ).toBeVisible();
    await host.rpcCall("thread.cancel", { threadId: otherId, expectedTurn: 1 });
    await active.wait();
    expect(
      (await active.read()).events.some((e) => e.kind === "assistant_message"),
    ).toBe(false);
  });
});
