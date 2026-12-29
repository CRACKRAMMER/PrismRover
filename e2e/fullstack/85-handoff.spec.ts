import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { prepareFakeBinary } from "../fixtures/webServer";

test("85 · only an unbound native session receives compact earlier context once, with restart honoring reset", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const cli = await prepareFakeBinary(host.home, "fakeCodexServer.mjs");
    await host.rpcCall("agent.setCliOverride", {
      providerId: "codex",
      path: cli,
    });
    const idle = () =>
      expect
        .poll(
          async () =>
            (
              await host.rpcCall<{ thread: { status: string } }>("thread.get", {
                threadId,
              })
            ).thread.status,
        )
        .toBe("idle");
    const output = page.locator(".thread-events");
    api.enqueue({ kind: "sse_text", chunks: ["Moss-816"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Orchard-532" });
    await expect(output).toContainText("Moss-816");
    await idle();
    await host.rpcCall("context.compact", { threadId });
    await host.rpcCall("thread.handoff", {
      threadId,
      toProvider: "codex",
      instructions: "Continue with the confirmed decision",
    });
    const ask = async (text: string, expected: string) => {
      const previous = (await output.innerText()).split(expected).length;
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "STEERING_TEST history " + text,
      });
      await expect
        .poll(async () => (await output.innerText()).split(expected).length)
        .toBe(previous + 1);
      await idle();
    };
    await expect(output).not.toContainText("## Compacted Session Context");
    await ask("Pink-235", "thread/start · 1 · 1 · 1");
    await ask("second", "thread/resume · 0 · 0 · 0");
    await host.rpcCall("thread.restart", { threadId, preserveSummary: true });
    await ask("after restart", "thread/start · 1 · 1 · 1");
    await host.rpcCall("thread.restart", { threadId, preserveSummary: false });
    await ask("clean", "thread/start · 0 · 0 · 0");
    await expect(output).not.toContainText("[Earlier session summary");
  });
});

test("85 · Claude receives a large unbound request over stdin without exposing it on the command line", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, threadId }) => {
    const cli = await prepareFakeBinary(host.home, "fakeClaudeStream.mjs");
    await host.rpcCall("agent.setCliOverride", {
      providerId: "claude_code",
      path: cli,
    });
    const output = page.locator(".thread-events");
    const ask = async (text: string, result: string) => {
      await host.rpcCall("thread.prompt", { threadId, text });
      await expect(output).toContainText(result);
      await expect
        .poll(
          async () =>
            (
              await host.rpcCall<{ thread: { status: string } }>("thread.get", {
                threadId,
              })
            ).thread.status,
        )
        .toBe("idle");
    };
    api.enqueue({ kind: "sse_text", chunks: ["Moss-816"] });
    await ask("Original decision", "Moss-816");
    await host.rpcCall("thread.handoff", {
      threadId,
      toProvider: "claude_code",
    });
    await ask(
      "CLAUDE_HISTORY " + "长文字 ".repeat(15000),
      "fresh with 1 earlier answers.",
    );
    await ask(
      "CLAUDE_HISTORY shorter request",
      "continued with 0 earlier answers.",
    );
  });
});
