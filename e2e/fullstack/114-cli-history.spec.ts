import { openExtra } from "../fixtures/navigation";
import { expect, test } from "@playwright/test";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";
import {
  seedLiveConnection,
  attachBrowserErrorCollector,
} from "../fixtures/webServer";
import { pairDevice, type IsolatedProverd } from "../fixtures/proverd";
import type {
  ExternalCliSessionSummary,
  RpcResult,
} from "../../packages/protocol/schema";

async function transcript(host: IsolatedProverd, cwd: string, id: string) {
  const dir = join(host.home, ".codex", "sessions");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "rollout-" + id + ".jsonl");
  const update = (sid: string, messages: string[], base = cwd) =>
    writeFile(
      file,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: sid, cwd: base, model: "fixture" },
        }),
        ...messages.flatMap((message, i) => {
          const role = i % 2 ? "assistant" : "user";
          return [
            JSON.stringify({
              type: "response_item",
              payload: { type: "message", role, content: [{ text: message }] },
            }),
            JSON.stringify({
              type: "event_msg",
              payload: {
                type: i % 2 ? "agent_message" : "user_message",
                message,
              },
            }),
          ];
        }),
      ].join("\n") + "\n",
    );
  await update(id, ["Check the status", "All ready"]);
  const list = async () =>
    (
      await host.rpcCall<RpcResult<"session.listExternal">>(
        "session.listExternal",
        { worktreePath: cwd, provider: "codex" },
      )
    ).sessions;
  return { file, update, list };
}
async function actions(host: IsolatedProverd, threadId: string) {
  const { thread } = await host.rpcCall<RpcResult<"thread.get">>("thread.get", {
    threadId,
  });
  const adopt = (item: ExternalCliSessionSummary, mode = "copy") =>
    host.rpcCall<RpcResult<"session.adoptExternal">>("session.adoptExternal", {
      worktreeId: thread.worktreeId,
      provider: item.provider,
      externalSessionId: item.externalSessionId,
      filePath: item.filePath,
      expectedRevision: item.revision,
      mode,
    });
  const history = async (id: string) => {
    const result: string[] = [];
    let cursor = 0;
    for (let n = 0; n < 30; n++) {
      const page = await host.rpcCall<RpcResult<"thread.events">>(
        "thread.events",
        { threadId: id, afterEventId: cursor, limit: 25 },
      );
      for (const e of page.events) {
        if (e.kind === "user_message" || e.kind === "assistant_message")
          result.push((e.payload as { text: string }).text);
      }
      if (!page.hasMore) return result;
      const next = page.events.at(-1)?.eventId ?? 0;
      expect(next).toBeGreaterThan(cursor);
      cursor = next;
    }
    throw new Error("local history did not terminate");
  };
  const total = async () =>
    (await host.rpcCall<RpcResult<"thread.list">>("thread.list")).threads
      .length;
  return { adopt, history, total };
}

test("114 · long local history imports its tail, collapses dual Codex records and does not invent a response", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, repoPath }) => {
    const id = "fixture_a";
    const { update, list } = await transcript(host, repoPath, id);
    const { adopt, history } = await actions(host, threadId);
    const messages = Array.from({ length: 241 }, (_, i) => "Sequence " + i);
    await update(id, messages);
    const [item] = await list();
    expect(item.truncated).toBe(true);
    expect(item.messageCount).toBeLessThanOrEqual(200);
    const result = await adopt(item);
    const saved = await history(result.thread.id);
    expect(saved.length).toBeGreaterThan(190);
    expect(saved).toEqual(messages.slice(-saved.length));
    expect(saved.length).toBe(result.importedMessages);
    expect(saved.at(-1)).toBe("Sequence 240");
    const large = Array.from(
      { length: 86 },
      (_, i) => i + " " + "大".repeat(3230),
    );
    await update(id, large);
    const [after] = await list();
    const copy = await adopt(after);
    expect(copy.importedMessages).toBeLessThan(large.length);
    expect((await history(copy.thread.id)).at(-1)).toBe(large.at(-1));
  });
});

test("114 · a file replacement, changed ID or a mismatched checkout cannot resume a different native session", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, repoPath }) => {
    const id = "fixture_b";
    const { update, list } = await transcript(host, repoPath, id);
    const { adopt, history, total } = await actions(host, threadId);
    const [initial] = await list();
    const before = await total();
    await update(id, ["Check the status", "All ready!"]);
    await expect(adopt(initial)).rejects.toThrow(/changed|refresh/i);
    const [second] = await list();
    await expect(
      adopt({ ...second, externalSessionId: "other" }),
    ).rejects.toThrow();
    await update(id, ["New user message", "Safe reply"], host.home);
    const [other] = await list();
    expect(other.matchedWorktree).toBe(false);
    expect(other.canResume).toBe(false);
    await expect(adopt(other, "resume")).rejects.toThrow();
    expect(await total()).toBe(before);
    const copy = await adopt(other);
    expect(await history(copy.thread.id)).toEqual([
      "New user message",
      "Safe reply",
    ]);
    expect(copy.resumed).toBe(false);
    await update(id, [], repoPath);
    await expect(adopt(other)).rejects.toThrow();
    expect(await total()).toBe(before + 1);
  });
});

test("114 · deleted or changed external logs cannot leave copyable excerpts after a refresh", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const { file, update } = await transcript(host, repoPath, "fixture_c");
    const index = () =>
      host.rpcCall<RpcResult<"vault.reindex">>("vault.reindex", {
        force: true,
      });
    const search = async (query: string) =>
      (
        await host.rpcCall<RpcResult<"vault.search">>("vault.search", {
          query,
          sourceKind: "external_session",
        })
      ).hits;
    await index();
    expect(await search("status")).toHaveLength(1);
    await update("fixture_c", ["Recent", "New reply"]);
    expect(await search("status")).toEqual([]);
    await index();
    expect(await search("Recent")).toHaveLength(1);
    await unlink(file);
    expect(await search("Recent")).toHaveLength(0);
    expect((await index()).stats.externalDocs).toBe(0);
  });
});

test("114 · import picker previews the destination, keeps a stale selection safe and opens a copy without an inference", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, repoPath }) => {
    const { update } = await transcript(host, repoPath, "picker");
    await openExtra(page,"import");
    const dialog = page.getByRole("dialog", {
      name: "Import local CLI history",
    });
    await expect(dialog).toContainText("sessions-sandbox");
    await dialog.getByRole("button", { name: "Continue original" }).click();
    await expect(dialog).toContainText("Future messages");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await update("picker", [
      "Review the weekly summary",
      "The latest data is ready.",
    ]);
    await dialog.getByRole("button", { name: "Import copy" }).click();
    await expect(dialog.getByRole("alert")).toContainText("source changed");
    await dialog.getByRole("button", { name: "Refresh" }).click();
    await expect(dialog).toContainText("Review the weekly summary");
    if (process.env.PRISM_EVIDENCE)
      await dialog.screenshot({
        path: process.env.PRISM_EVIDENCE + "/import-history.png",
      });
    await dialog.getByRole("button", { name: "Import copy" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".thread-events")).toContainText(
      "The latest data is ready.",
    );
    expect(api.requests).toHaveLength(0);
  });
});

test("114 · a second connected window receives exactly one resumed thread and no duplicate after retry", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId, api }) => {
    const { list } = await transcript(host, repoPath, "first_window");
    const [item] = await list();
    const { adopt, total } = await actions(host, threadId);
    const original = await total();
    expect(item.canResume).toBe(true);
    const resumed = await adopt(item, "resume");
    expect(resumed.resumed).toBe(true);
    await expect(adopt(item, "resume")).rejects.toThrow(/already open/i);
    expect(await total()).toBe(original + 1);
    const row = page.locator(
      '.side-thread-dnd[data-thread-id="' + resumed.thread.id + '"]',
    );
    await expect(row).toHaveCount(1, { timeout: 3500 });
    await row.getByText("Check the status", { exact: true }).click();
    await expect(page.locator(".thread-events")).toContainText("All ready");
    expect(api.requests).toHaveLength(0);
  });
});
test("114 · narrow import keeps both actions readable and distinguishes filter misses from an empty source", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await withChat(page, async ({ host, repoPath, api }) => {
    const { update } = await transcript(host, repoPath, "narrow");
    const name = "ProjectOverview" + "longTitle".repeat(12);
    await update("narrow", [name, "done"]);
    const open = page.getByTestId("nav-more");
    if (!(await open.isVisible()))
      await page
        .getByRole("button", { name: "Open nodes and worktrees drawer" })
        .click();
    await openExtra(page,"import");
    const dialog = page.getByRole("dialog", {
      name: "Import local CLI history",
    });
    await expect(dialog.getByText(/ProjectOverview/)).toBeVisible();
    const search = dialog.getByRole("searchbox");
    await search.fill("missing");
    await expect(dialog).toContainText("No history matches", { timeout: 3000 });
    await search.clear();
    await expect(dialog.getByRole("button", { name: "Refresh" })).toBeVisible();
    const action = dialog.getByRole("button", { name: "Continue original" });
    await action.click();
    await expect(dialog).toContainText("Future messages");
    for (const button of await dialog.getByRole("button").all()) {
      const rect = await button.boundingBox();
      expect(rect?.x).toBeGreaterThanOrEqual(0);
      expect((rect?.x ?? 360) + (rect?.width ?? 360)).toBeLessThanOrEqual(360);
      expect(
        rect?.height,
        (await button.getAttribute("aria-label")) ?? (await button.innerText()),
      ).toBeGreaterThanOrEqual(38);
    }
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    if (process.env.PRISM_EVIDENCE)
      await dialog.screenshot({
        path: process.env.PRISM_EVIDENCE + "/narrow-import.png",
      });
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.getByRole("button", { name: "Import copy" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator(".thread-events")).toContainText("done");
    expect(api.requests).toHaveLength(0);
  });
});

test("114 · imported messages reach search and other windows without a manual reindex or a fake turn", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const imported = await host.rpcCall<RpcResult<"thread.import">>(
      "thread.import",
      {
        worktreeId: thread.worktreeId,
        title: "A separate copy",
        messages: [
          { role: "user", text: "How is vintageTrail420?" },
          { role: "assistant", text: "Good." },
        ],
      },
    );
    const hits = async () =>
      (
        await host.rpcCall<RpcResult<"vault.search">>("vault.search", {
          sourceKind: "thread",
          query: "vintageTrail420",
        })
      ).hits.map((h) => h.threadId);
    await expect.poll(hits, { timeout: 2200 }).toEqual([imported.thread.id]);
    await expect(
      page.locator(".session-row").getByText("A separate copy"),
    ).toBeVisible({ timeout: 2500 });
    expect(api.requests).toHaveLength(0);
  });
});

test("114 · a bounded page can continue through excluded records without duplicates, and rejects a cursor from changed sources", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    const items = [];
    for (let i = 0; i < 6; i++) {
      const { file } = await transcript(host, repoPath, "catalog_" + i);
      items.push(file);
    }
    await writeFile(
      join(host.home, ".codex", "sessions", "empty.jsonl"),
      "{}\n",
    );
    const pageOf = (cursor?: string, provider = "codex") =>
      host.rpcCall<RpcResult<"session.listExternal">>("session.listExternal", {
        worktreePath: repoPath,
        limit: 2,
        provider,
        cursor,
      });
    const first = await pageOf();
    expect(first.sessions).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();
    await expect(pageOf(first.nextCursor, "claude_code")).rejects.toThrow();
    const second = await pageOf(first.nextCursor);
    expect(second.sessions).toHaveLength(2);
    expect(second.nextCursor).toBeTruthy();
    const third = await pageOf(second.nextCursor);
    expect(third.sessions).toHaveLength(2);
    expect(third.nextCursor).toBeFalsy();
    expect(
      [...first.sessions, ...second.sessions, ...third.sessions]
        .map((item) => item.filePath)
        .sort(),
    ).toEqual(items.sort());
    await unlink(first.sessions[0].filePath);
    await expect(pageOf(first.nextCursor)).rejects.toThrow(/refresh/i);
  });
});
test("114 · large histories have a resumable byte budget and a filtered match can be loaded on the next page", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath }) => {
    for (let i = 0; i < 10; i++) {
      const id = "volume_" + i;
      const { file } = await transcript(host, repoPath, id);
      await writeFile(
        file,
        [
          JSON.stringify({
            type: "session_meta",
            payload: { id, cwd: repoPath },
          }),
          JSON.stringify({ type: "tool", data: "~".repeat(4300000) }),
          JSON.stringify({
            type: "message",
            role: "user",
            content: "History entry " + i,
          }),
          JSON.stringify({
            type: "message",
            role: "assistant",
            content: "Done",
          }),
        ].join("\n"),
      );
    }
    const first = await host.rpcCall<RpcResult<"session.listExternal">>(
      "session.listExternal",
      { worktreePath: repoPath, limit: 50 },
    );
    expect(first.sessions.length).toBeGreaterThan(0);
    expect(first.sessions.length).toBeLessThan(10);
    expect(first.nextCursor).toBeTruthy();
    const missing = Array.from(
      { length: 10 },
      (_, i) => "History entry " + i,
    ).find((title) => !first.sessions.some((row) => row.title === title))!;
    await openExtra(page,"import");
    const dialog = page.getByRole("dialog", {
      name: "Import local CLI history",
    });
    const more = dialog.getByRole("button", { name: "Load older sessions" });
    await expect(more).toBeVisible();
    await dialog.getByRole("searchbox").fill(missing);
    await more.click();
    await expect(dialog.getByText(missing, { exact: true })).toBeVisible();
    expect(await dialog.locator(".cli-row").count()).toBe(1);
  });
});

test("114 · only the host can list, index and import native CLI history, both roles can find the imported copy", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, repoPath, threadId }) => {
    const { update, list } = await transcript(
      host,
      repoPath,
      "private_transcript",
    );
    const { adopt } = await actions(host, threadId);
    const marker = "HostUnpublishedDraft";
    await update("private_transcript", [marker, "Host's draft response"]);
    const [item] = await list();
    const { thread } = await host.rpcCall<RpcResult<"thread.get">>(
      "thread.get",
      { threadId },
    );
    const index = () =>
      host.rpcCall<RpcResult<"vault.reindex">>("vault.reindex", {
        force: true,
      });
    expect((await index()).stats.externalDocs).toBeGreaterThan(0);
    expect(
      (
        await host.rpcCall<RpcResult<"vault.search">>("vault.search", {
          query: marker,
        })
      ).hits[0]?.sourceKind,
    ).toBe("external_session");
    const devices = [
      await pairDevice(host, "Reader", "view"),
      await pairDevice(host, "Tablet", "control"),
    ];
    for (const device of devices) {
      for (const [method, params] of [
        ["session.listExternal", { worktreePath: repoPath }],
        [
          "session.adoptExternal",
          {
            worktreeId: thread.worktreeId,
            provider: item.provider,
            externalSessionId: item.externalSessionId,
            filePath: item.filePath,
            expectedRevision: item.revision,
            mode: "copy",
          },
        ],
        ["vault.reindex", { force: true }],
      ] as const)
        await expect(device.call(method, params)).rejects.toThrow(
          /permission/i,
        );
      const stats = await device.call<RpcResult<"vault.stats">>("vault.stats");
      expect(stats.externalDocs).toBe(0);
      expect(stats.totalDocs).toBe(stats.threadDocs + stats.memoryDocs);
      for (const extra of [
        {},
        { sourceKind: "external_session" },
        { includeExternal: true, local: true },
      ]) {
        const search = await device.call<RpcResult<"vault.search">>(
          "vault.search",
          { query: marker, ...extra },
        );
        expect(search.hits).toEqual([]);
      }
    }
    const imported = await adopt(item);
    await index();
    for (const device of devices) {
      const matches = await device.call<RpcResult<"vault.search">>(
        "vault.search",
        { query: marker, limit: 1 },
      );
      expect(matches.hits).toMatchObject([
        { threadId: imported.thread.id, sourceKind: "thread", filePath: "" },
      ]);
      const events = await device.call<RpcResult<"thread.events">>(
        "thread.events",
        { threadId: imported.thread.id, afterEventId: 0, limit: 25 },
      );
      expect(JSON.stringify(events)).toContain(marker);
    }
    const remote = await browser.newPage({
      viewport: { width: 1280, height: 850 },
    });
    const errors = attachBrowserErrorCollector(remote);
    try {
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: devices[1].token,
        locale: "en",
      });
      await remote.goto(page.url());
      await expect(
        remote
          .locator(".session-row")
          .getByText("Interaction tests", { exact: true }),
      ).toBeVisible();
      await remote.getByTestId("nav-more").click();
      await expect(remote.getByTestId("nav-import")).toHaveCount(0);
      await remote.keyboard.press("Escape");
      await remote.keyboard.press("Control+k");
      const history = remote
        .locator("dialog[open]")
        .getByText("AI Vault Full-Text Search");
      await expect(history).toBeVisible();
      await expect(remote.locator("dialog[open]")).not.toContainText(
        "Codex / Claude logs",
      );
      await history.click();
      const dialog = remote.getByRole("dialog", {
        name: "Search history and memory",
      });
      await expect(
        dialog.getByRole("button", { name: "Sessions" }),
      ).toBeVisible();
      await expect(
        dialog.getByRole("button", { name: /External|Reindex/ }),
      ).toHaveCount(0);
      await dialog.getByLabel("Search history", { exact: true }).fill(marker);
      await expect(
        dialog.locator(".history-hit").filter({ hasText: marker }),
      ).toHaveCount(1);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});
