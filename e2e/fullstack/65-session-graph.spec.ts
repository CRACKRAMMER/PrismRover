import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

async function graph(page: Page) {
  await page
    .getByRole("button", { name: "Workspace overview", exact: true })
    .click();
  await page
    .getByRole("menu", { name: "Workspace overview" })
    .getByRole("menuitem", { name: "Session map" })
    .click();
  const pane = page.getByTestId("session-graph");
  await expect(pane).toBeVisible();
  return pane;
}

test("65 · follow forks, side chats and subagents without moving the parent draft, inspect the actual changed turn", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1460, height: 900 });
  await withChat(page, async ({ api, host, threadId, profileId }) => {
    const box = page.locator(".prompt-box [role=textbox]");
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "readme",
        name: "edit_file",
        args: { path: "README.md", content: "Line added in turn one.\n" },
      },
      { kind: "sse_text", chunks: ["Updated the readme."] },
    );
    await box.fill("Document the change");
    await box.press("Enter");
    await expect(page.locator(".turn-review .turn-open")).toBeVisible();
    const { events } = await host.rpcCall<{
      events: { id: string; payload: { text?: string } }[];
    }>("thread.events", { threadId });
    const messageId = events.find(
      (e) => e.payload.text === "Updated the readme.",
    )!.id;
    const forked = await host.rpcCall<RpcResult<"thread.fork">>("thread.fork", {
      threadId,
      messageId,
      title: "Alternate approach",
    });
    const side = await host.rpcCall<RpcResult<"thread.fork">>("thread.fork", {
      threadId,
      sideChat: true,
      title: "Check wording",
    });
    api.enqueue({
      kind: "sse_text",
      chunks: ["Only in the side conversation"],
    });
    await host.rpcCall("thread.prompt", {
      threadId: side.thread.id,
      text: "Check this phrase.",
    });
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
              threadId: side.thread.id,
            })
          ).thread.status,
      )
      .toBe("idle");
    api.enqueue({ kind: "sse_text", chunks: ["Reviewed by the worker."] });
    const { delegation } = await host.rpcCall<{
      delegation: { threadId: string };
    }>("agent.invoke", {
      parentThreadId: threadId,
      mode: "delegate",
      provider: "api",
      profileId,
      role: "Independent review",
      prompt: "Read the documentation.",
    });
    const { thread: parent } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const tree = await host.rpcCall<RpcResult<"dag.tree">>("dag.tree", {
      repoId: parent.repoId,
    });
    for (const [id, relation] of [
      [forked.thread.id, "fork"],
      [side.thread.id, "side_chat"],
      [delegation.threadId, "sub_worker"],
    ]) {
      expect(tree.edges).toContainEqual(
        expect.objectContaining({
          parentThreadId: threadId,
          childThreadId: id,
          relation,
        }),
      );
    }
    await expect(
      host.rpcCall("dag.tree", { repoId: "other", threadId }),
    ).rejects.toThrow(/outside requested project/);
    const family = await host.rpcCall<RpcResult<"dag.get">>("dag.get", {
      threadId: forked.thread.id,
    });
    expect(family.rootThreadId).toBe(threadId);
    expect(family.nodes).toHaveLength(4);
    await box.fill("Do not send this draft");
    const pane = await graph(page);
    await expect(pane.getByText("Check wording")).toBeVisible();
    await expect(pane.getByText("Subagent · api")).toBeVisible();
    await pane.getByText("Alternate approach").click();
    await expect(box).not.toContainText("Do not send this draft");
    await expect(page.locator(".thread-events")).toContainText(
      "Updated the readme.",
    );
    await pane.getByText("Check wording").click();
    await expect(page.getByTestId("sidechat")).toContainText(
      "Only in the side conversation",
    );
    await expect(box).toContainText("Do not send this draft");
    await graph(page);
    await pane.getByText("Subagent · api").click();
    await expect(page.getByTestId("delegation-document")).toContainText(
      "Reviewed by the worker.",
    );
    await expect(box).toContainText("Do not send this draft");
    await graph(page);
    await pane
      .getByRole("button", { name: /turns with changes/ })
      .first()
      .click();
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "session-map.png"),
        animations: "disabled",
      });
    await pane.getByRole("button", { name: /^Turn 1/ }).click();
    await expect(page.getByText(/Turn 1 changes/)).toBeVisible();
    await expect(
      page.getByText("Line added in turn one.", { exact: false }).first(),
    ).toBeVisible();
    await expect(box).toContainText("Do not send this draft");
  });
});
