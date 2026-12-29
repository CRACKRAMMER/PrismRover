import { test, expect } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

const request = (id: string, prompt: string) => ({
  kind: "sse_tool_call" as const,
  id,
  name: "ask_user_question",
  args: {
    title: "Sales review",
    questions: [
      {
        id: "channel",
        prompt,
        multiSelect: true,
        allowCustom: true,
        options: [
          {
            id: "a",
            label: "Web",
            recommended: true,
            description: "Online channels",
          },
          { id: "b", label: "Stores" },
        ],
      },
    ],
  },
});
type Scope = Parameters<Parameters<typeof withChat>[1]>[0];
async function questions({ host }: Scope) {
  return (await host.rpcCall<RpcResult<"question.list">>("question.list"))
    .questions;
}
const lastTool = (scope: Scope, n: number) => {
  const chat = scope.api.requests[n].body.messages as {
    role: string;
    tool_call_id: string;
    content: string;
  }[];
  const msg = chat.at(-1)!;
  expect(msg.role).toBe("tool");
  return { id: msg.tool_call_id, ...JSON.parse(msg.content) };
};

test("102 · API question returns the exact answer to the waiting tool in the same plan turn", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, threadId, host } = scope;
    const dock = page.locator(".decision-card");
    const draft = page.locator(".compose-wrap [contenteditable=true]").first();
    await draft.fill("Unsent independent draft");
    api.enqueue(request("ask-plan", "Which channels?"), {
      kind: "sse_text",
      chunks: ["Review confirmed."],
    });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Ask for scope",
      mode: "plan",
    });
    await expect.poll(() => api.requests.length).toBe(1);
    const names = (
      api.requests[0].body.tools as { function: { name: string } }[]
    ).map((t) => t.function.name);
    expect(names).toContain("ask_user_question");
    expect(names).not.toContain("edit_file");
    await expect(dock).toContainText("Which channels?", { timeout: 2600 });
    const pending = await questions(scope);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ threadId, source: "api" });
    await dock.getByRole("button", { name: /Web/ }).click();
    await dock.getByRole("textbox").fill("Partners");
    expect(api.requests).toHaveLength(1);
    await dock.getByRole("button", { name: "Submit" }).click();
    await expect(page.locator(".thread-events")).toContainText(
      "Review confirmed.",
    );
    expect(api.requests).toHaveLength(2);
    expect(lastTool(scope, 1)).toEqual({
      id: "ask-plan",
      answers: { channel: ["Web", "Partners"] },
      skipped: false,
    });
    expect(JSON.stringify(api.requests[1].body)).not.toContain(
      "Unsent independent draft",
    );
    await expect(draft).toHaveText("Unsent independent draft");
    expect(
      (await host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId }))
        .thread.turnCount,
    ).toBe(1);
    expect(await questions(scope)).toEqual([]);
    await expect(
      host.rpcCall("question.answer", {
        questionId: pending[0].id,
        answers: { channel: ["Stores"] },
      }),
    ).rejects.toThrow();
  });
});

test("102 · a skipped API tool can continue, a stopped one never sends or strands a waiter", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { threadId, api, host } = scope;
    const dock = page.locator(".decision-card");
    api.enqueue(
      request("skip", "Proceed?"),
      { kind: "sse_text", chunks: ["Skipped this choice."] },
      request("halt", "More input?"),
    );
    const send = (text: string) =>
      host.rpcCall("thread.prompt", { threadId, text });
    await send("Ask once");
    await expect(dock).toContainText("Proceed?", { timeout: 2500 });
    await dock.getByRole("button", { name: "Skip" }).click();
    await expect(page.locator(".thread-events")).toContainText(
      "Skipped this choice.",
    );
    expect(lastTool(scope, 1)).toEqual({
      id: "skip",
      answers: {},
      skipped: true,
    });
    await send("Stop at next question");
    await expect(dock).toContainText("More input?");
    await dock.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => questions(scope)).toEqual([]);
    await expect(dock).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
              threadId,
            })
          ).thread.status,
      )
      .toBe("idle");
    expect(api.requests).toHaveLength(3);
    api.enqueue({ kind: "sse_text", chunks: ["Back to work."] });
    await send("New task");
    await expect(page.locator(".thread-events")).toContainText("Back to work.");
    expect(api.requests).toHaveLength(4);
  });
});

test("102 · a delegated API question is answered in the origin, returning only to its own worker", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, threadId, host, profileId } = scope;
    const dock = page.locator(".decision-card");
    api.enqueue(request("worker-choice", "Choose a chart series"), {
      kind: "sse_text",
      chunks: ["Worker done"],
    });
    const { delegation } = await host.rpcCall<RpcResult<"agent.invoke">>(
      "agent.invoke",
      {
        parentThreadId: threadId,
        mode: "delegate",
        role: "Check sales",
        provider: "api",
        profileId,
        prompt: "Confirm the series",
      },
    );
    await expect(dock).toContainText("Choose a chart series", {
      timeout: 3500,
    });
    expect((await questions(scope)).map((q) => q.threadId)).toEqual([
      delegation.threadId,
    ]);
    await expect(page.locator(".thread-head h2")).toHaveText(
      "Interaction tests",
    );
    await dock.getByRole("button", { name: "Stores", exact: false }).click();
    await dock.getByRole("button", { name: "Submit" }).click();
    await expect.poll(() => api.requests.length).toBe(2);
    expect(lastTool(scope, 1)).toEqual({
      id: "worker-choice",
      answers: { channel: ["Stores"] },
      skipped: false,
    });
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
              threadId: delegation.threadId,
            })
          ).thread.status,
      )
      .toBe("idle");
    expect(
      (await host.rpcCall<RpcResult<"thread.get">>("thread.get", { threadId }))
        .thread.turnCount,
    ).toBe(0);
    expect(await questions(scope)).toEqual([]);
  });
});

for (const protocol of ["anthropic", "gemini"] as const) {
  test(
    "102 · " +
      protocol +
      " returns custom answers to the matching tool in a phone-sized WebView layout",
    async ({ page }) => {
      await withChat(page, async (scope) => {
        const { host, api, create } = scope;
        const { profile } = await host.rpcCall<{ profile: { id: string } }>(
          "provider.upsertProfile",
          {
            name: "Review " + protocol,
            protocol,
            baseUrl:
              protocol === "gemini"
                ? new URL(api.baseUrl).origin + "/v1beta"
                : api.baseUrl,
            model: "fixture",
            apiKey: "test-only",
          },
        );
        const threadId = await create("Independent " + protocol, {
          profileId: profile.id,
          model: "fixture",
        });
        const { id, name, args } = request(
          "ask-scope",
          "Compare which channels?",
        );
        const [first, last] =
          protocol === "anthropic"
            ? [
                {
                  content: [{ type: "tool_use", id, name, input: args }],
                  stop_reason: "tool_use",
                },
                {
                  content: [{ type: "text", text: "Applied to comparison." }],
                  stop_reason: "end_turn",
                },
              ]
            : [
                {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [
                          {
                            functionCall: { id, name, args },
                            thoughtSignature: "opaque",
                          },
                        ],
                      },
                      finishReason: "STOP",
                    },
                  ],
                },
                {
                  candidates: [
                    {
                      content: {
                        role: "model",
                        parts: [{ text: "Applied to comparison." }],
                      },
                      finishReason: "STOP",
                    },
                  ],
                },
              ];
        api.enqueue(
          { kind: "json", body: first },
          { kind: "json", body: last },
        );
        await page.reload();
        await page
          .locator('[data-thread-id="' + threadId + '"] .side-thread')
          .click();
        await page.setViewportSize({ width: 390, height: 715 });
        const dock = page.locator(".decision-card");
        await host.rpcCall("thread.prompt", {
          threadId,
          text: "Ask about the comparison",
        });
        await expect(dock).toContainText("Compare which channels?");
        await dock.getByRole("textbox").fill("Wholesale only");
        await dock.getByRole("button", { name: "Submit" }).click();
        await expect(page.locator(".thread-events")).toContainText(
          "Applied to comparison.",
        );
        expect(api.requests).toHaveLength(2);
        const follow = api.requests[1].body;
        if (protocol === "anthropic") {
          expect((follow.messages as unknown[]).at(-1)).toMatchObject({
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: expect.stringContaining("Wholesale only"),
              },
            ],
          });
        } else {
          expect((follow.contents as unknown[]).at(-1)).toMatchObject({
            role: "user",
            parts: [
              {
                functionResponse: {
                  id,
                  name,
                  response: {
                    output: expect.stringContaining("Wholesale only"),
                  },
                },
              },
            ],
          });
        }
        expect(await questions(scope)).toHaveLength(0);
      });
    },
  );
}
