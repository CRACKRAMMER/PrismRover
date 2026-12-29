import { openExtra } from "../fixtures/navigation";
import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("110 · opening Rover chat never indexes every project, context loads once on demand and retries without losing an edit", async ({
  page,
}) => {
  let requests = 0;
  let block = true;
  const pending: Array<() => void> = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "rover.contextHub") {
        requests++;
        if (block) {
          pending.push(() =>
            client.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: {
                  code: -32603,
                  message: "Temporary context service failure",
                },
              }),
            ),
          );
          return;
        }
      }
      server.send(raw);
    });
    server.onMessage((raw) => client.send(raw));
  });
  await withChat(page, async ({ host }) => {
    await openExtra(page,"rover");
    const tabs = page.getByRole("tablist", { name: "Rover views" });
    await expect(tabs.getByRole("tab", { name: "Chat" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator(".hub-counts")).toContainText("1 repo");
    expect(requests).toBe(0);
    const tab = tabs.getByRole("tab", { name: /Context Hub/ });
    await tab.click();
    await expect.poll(() => pending.length).toBe(1);
    await tab.click();
    await expect(
      page.getByText("Loading context…", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Global Memories", { exact: true }),
    ).toHaveCount(0);
    expect(requests).toBe(1);
    pending.shift()!();
    const error = page
      .getByRole("alert")
      .filter({ hasText: /Could not load context/ });
    await expect(error).toBeVisible();
    await expect(page.getByRole("button", { name: "New Memory" })).toHaveCount(
      0,
    );
    block = false;
    await error.getByRole("button", { name: "Retry" }).click();
    await expect(
      page.getByText("Global Memories", { exact: true }),
    ).toBeVisible();
    await expect(error).toHaveCount(0);
    expect(requests).toBe(2);
    await page.getByRole("button", { name: "New Memory" }).click();
    const title = page.getByPlaceholder("Memory title");
    await title.fill("Working copy 110");
    block = true;
    await page
      .getByTitle("Refresh overview & context", { exact: true })
      .click();
    await expect.poll(() => pending.length).toBe(1);
    pending.shift()!();
    const stale = page
      .getByRole("alert")
      .filter({ hasText: /Showing the last loaded context/ });
    await expect(stale).toBeVisible();
    await expect(title).toHaveValue("Working copy 110");
    block = false;
    await host.rpcCall("rover.memory.upsert", {
      title: "Remote change",
      content: "confirmed",
      category: "fact",
      pinned: false,
    });
    await stale.getByRole("button", { name: "Retry" }).click();
    await expect(
      page.getByText("Remote change", { exact: true }),
    ).toBeVisible();
    await expect(title).toHaveValue("Working copy 110");
    await expect(stale).toHaveCount(0);
    expect(requests).toBe(4);
  });
});

test("110 · repository memory goes directly to the context tab and keyboard navigation can return to a draft", async ({
  page,
}) => {
  await withChat(page, async () => {
    await page
      .getByRole("button", { name: "Workspace overview", exact: true })
      .click();
    await page
      .getByRole("menu", { name: "Workspace overview" })
      .getByRole("menuitem", { name: "Memory", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Rover Context", exact: true })
      .click();
    const tabs = page.getByRole("tablist", { name: "Rover views" });
    const context = tabs.getByRole("tab", { name: /Context Hub/ });
    const chat = tabs.getByRole("tab", { name: "Chat", exact: true });
    await expect(context).toHaveAttribute("aria-selected", "true", {
      timeout: 2000,
    });
    await context.focus();
    await context.press("ArrowLeft");
    await expect(chat).toBeFocused();
    await expect(chat).toHaveAttribute("aria-selected", "true");
    const editor = page.locator(".prompt-box [role=textbox]").first();
    await editor.fill("Draft before checking a rule");
    await chat.press("End");
    await expect(context).toBeFocused();
    await expect(context).toHaveAttribute("aria-selected", "true");
    await context.press("Home");
    await expect(editor).toHaveText("Draft before checking a rule");
  });
});

test("110 · recent work and Rover's cross-project tool exclude archived and trashed conversations before truncation", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, create, profileId }) => {
    const hidden = [];
    for (let i = 0; i < 13; i++) {
      const id = await create("Not recent " + i);
      const action = i % 2 ? "archive" : "trash";
      hidden.push(id);
      await host.rpcCall("desk.edit", {
        threadId: id,
        action,
        confirm: action === "trash",
        commandId: action + "-overview-" + i,
      });
    }
    const ov = await host.rpcCall<{ recentThreads: { id: string }[] }>(
      "rover.overview",
    );
    expect(ov.recentThreads.map((t) => t.id)).toEqual([threadId]);
    await host.rpcCall("rover.thread", {
      initial: { provider: "api", profileId, model: "fixture" },
    });
    const { output } = await host.rpcCall<{ output: string }>(
      "rover.metaTool",
      { threadId: "rover_main", tool: "rover_workbench_overview", args: {} },
    );
    expect(
      JSON.parse(output).recentThreads.map((t: { id: string }) => t.id),
    ).toEqual([threadId]);
    for (const id of hidden) expect(output).not.toContain(id);
  });
});
