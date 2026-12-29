import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcResult, Thread } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

type Scope = Parameters<Parameters<typeof withChat>[1]>[0];
function steps({ threadId, profileId, host }: Scope) {
  const get = async (threadId: string) =>
    (await host.rpcCall<{ thread: Thread }>("thread.get", { threadId })).thread;
  const invoke = async (mode: string, extras: Record<string, unknown> = {}) =>
    (
      await host.rpcCall<RpcResult<"agent.invoke">>("agent.invoke", {
        parentThreadId: threadId,
        provider: "api",
        profileId,
        mode,
        role: "Audit",
        policy: "turbo",
        prompt: "Check totals",
        ...extras,
      })
    ).delegation;
  const done = async (id: string) =>
    expect.poll(async () => (await get(id)).status).toBe("idle");
  const pending = async (threadId: string) =>
    (
      await host.rpcCall<RpcResult<"permission.list">>("permission.list", {
        threadId,
      })
    ).permissions;
  return { get, invoke, done, pending };
}

test("93 · parent policy cannot silently change while a delegated runtime still has the previous grant", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { threadId, host, api } = scope;
    const { invoke, done, get, pending } = steps(scope);
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((resolve) => {
      release = resolve;
    });
    api.enqueue({
      kind: "sse_text",
      chunks: ["Work in progress"],
      waitBeforeFinish,
    });
    const child = await invoke("delegate");
    try {
      await expect.poll(() => api.requests.length).toBe(1);
      expect((await get(child.threadId)).status).toBe("working");
      await expect(
        host.rpcCall("thread.setPolicy", {
          threadId,
          policy: "request_review",
        }),
      ).rejects.toThrow(/delegat|subagent|child/i);
      expect((await get(threadId)).policy).toBe("turbo");
      const policy = page.locator(".chat-canvas .policy-trigger");
      await policy.click();
      await page
        .locator(".policy-menu .model-row")
        .filter({ hasText: /^Request review/i })
        .click();
      await expect(
        page.getByText(
          "Finish or stop active delegated agents before changing access.",
          { exact: true },
        ),
      ).toBeVisible();
      await expect(policy).toHaveAttribute("data-policy", "turbo");
    } finally {
      release();
    }
    await done(child.threadId);
    await host.rpcCall("thread.setPolicy", {
      threadId,
      policy: "request_review",
    });
    await expect(
      host.rpcCall("thread.setPolicy", {
        threadId: child.threadId,
        policy: "turbo",
      }),
    ).rejects.toThrow();
    const status = await host.rpcCall<RpcResult<"agent.status">>(
      "agent.status",
      { threadId: child.threadId },
    );
    expect(status.delegation?.policy).toBe("request_review");
    api.enqueue(
      {
        kind: "sse_tool_call",
        name: "edit_file",
        args: { path: "README.md", content: "New content" },
      },
      { kind: "sse_text", chunks: ["Edit denied"] },
    );
    await host.rpcCall("agent.sendMessage", {
      threadId: child.threadId,
      text: "Another change",
    });
    await expect
      .poll(async () => (await pending(child.threadId)).length)
      .toBe(1);
    const [permission] = await pending(child.threadId);
    await host.rpcCall("permission.resolve", {
      permissionId: permission.id,
      decision: "deny",
    });
    await done(child.threadId);
  });
});

test("93 · a read-only consultation stays read-only after restart and a second attempt to edit", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, threadId, host, repoPath } = scope;
    const { invoke, get, pending } = steps(scope);
    const file = join(repoPath, "README.md");
    const original = await readFile(file, "utf8");
    let attempts = 0;
    const write = () => {
      let first = true;
      api.setHandler(() => {
        if (!first) return { kind: "sse_text", chunks: ["No change made"] };
        first = false;
        attempts++;
        return {
          kind: "sse_tool_call",
          name: "edit_file",
          args: { path: "README.md", content: "Unexpected edit" },
        };
      });
    };
    write();
    const child = await invoke("consult", { timeoutSec: 3 });
    expect(child.policy).toBe("request_review");
    expect(child.status).not.toBe("blocked");
    expect(await readFile(file, "utf8")).toBe(original);
    await expect(
      host.rpcCall("thread.setPolicy", {
        threadId: child.threadId,
        policy: "turbo",
      }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("thread.restart", { threadId: child.threadId }),
    ).rejects.toThrow();
    await host.restart();
    expect((await get(child.threadId)).parentThreadId).toBe(threadId);
    write();
    const { delegation } = await host.rpcCall<RpcResult<"agent.sendMessage">>(
      "agent.sendMessage",
      {
        threadId: child.threadId,
        text: "Try again",
        wait: true,
        timeoutSec: 3,
      },
    );
    expect(delegation.status).not.toBe("blocked");
    expect(await pending(child.threadId)).toHaveLength(0);
    expect(await readFile(file, "utf8")).toBe(original);
    expect(attempts).toBe(2);
  });
});

test("93 · stopping a delegation tree leaves its independent fork and promoted side chat working", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, threadId, host } = scope;
    const { invoke, done, get } = steps(scope);
    api.enqueue({ kind: "sse_text", chunks: ["Shared starting point"] });
    await host.rpcCall("thread.prompt", { threadId, text: "Base" });
    await done(threadId);
    const history = await host.rpcCall<{
      events: { id: string; kind: string }[];
    }>("thread.events", { threadId });
    const messageId = history.events.find(
      (e) => e.kind === "assistant_message",
    )!.id;
    const copy = async (sideChat: boolean) =>
      (
        await host.rpcCall<RpcResult<"thread.fork">>("thread.fork", {
          threadId,
          sideChat,
          messageId: sideChat ? undefined : messageId,
        })
      ).thread.id;
    const fork = await copy(false);
    const promoted = await copy(true);
    await host.rpcCall("thread.promote", { threadId: promoted });
    let release!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => {
      release = r;
    });
    api.setHandler(() => ({
      kind: "sse_text",
      chunks: ["In progress"],
      waitBeforeFinish,
    }));
    try {
      for (const id of [fork, promoted])
        await host.rpcCall("thread.prompt", {
          threadId: id,
          text: "Independent work",
        });
      const child = await invoke("delegate");
      await expect.poll(() => api.requests.length).toBe(4);
      const result = await host.rpcCall<RpcResult<"agent.cancel">>(
        "agent.cancel",
        { threadId },
      );
      expect(result.cancelledThreadIds).toEqual([child.threadId]);
      expect((await get(fork)).status).toBe("working");
      expect((await get(promoted)).status).toBe("working");
      await done(child.threadId);
      await host.rpcCall("thread.setPolicy", {
        threadId,
        policy: "request_review",
      });
      expect((await get(threadId)).policy).toBe("request_review");
    } finally {
      release();
    }
    await done(fork);
    await done(promoted);
  });
});

test("93 · a waiting grandchild protects its active ancestor chain until the last answer", async ({
  page,
}) => {
  await withChat(page, async (scope) => {
    const { api, threadId, host } = scope;
    const { invoke, done, pending, get } = steps(scope);
    api.enqueue({ kind: "sse_text", chunks: ["Pass to verifier"] });
    const child = await invoke("delegate");
    await done(child.threadId);
    api.enqueue(
      {
        kind: "sse_tool_call",
        name: "edit_file",
        args: { path: "README.md", content: "Blocked" },
      },
      { kind: "sse_text", chunks: ["No edit"] },
    );
    const leaf = await invoke("delegate", {
      parentThreadId: child.threadId,
      policy: "request_review",
      role: "Verify",
    });
    await expect
      .poll(async () => (await get(leaf.threadId)).status)
      .toBe("blocked");
    for (const id of [threadId, child.threadId]) {
      await expect(
        host.rpcCall("thread.setPolicy", { threadId: id, policy: "auto" }),
      ).rejects.toThrow(/delegat/i);
      expect((await get(id)).policy).toBe("turbo");
    }
    const [permission] = await pending(leaf.threadId);
    await host.rpcCall("permission.resolve", {
      permissionId: permission.id,
      decision: "deny",
    });
    await done(leaf.threadId);
    await host.rpcCall("thread.setPolicy", { threadId, policy: "auto" });
    expect((await get(threadId)).policy).toBe("auto");
  });
});
