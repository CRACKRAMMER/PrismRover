import { openUsage, openExtra, backFromSettings } from "../fixtures/navigation";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import {
  startIsolatedProverd,
  type IsolatedProverd,
} from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";

async function attach(page: Page, second: IsolatedProverd) {
  await page.addInitScript(
    ({ url, token }) => {
      if (window.top !== window) return;
      localStorage.setItem(
        "prismrover.live.nodes",
        JSON.stringify([{ key: "second", name: "Secondary", url }]),
      );
      localStorage.setItem(
        "prismrover.secure.token.second",
        JSON.stringify({ url, token }),
      );
    },
    { url: second.runtime.localHttpUrl, token: second.token },
  );
  await page.reload();
}

async function choose(page: Page, index: 0 | 1) {
  if(await page.locator(".settings-center").isVisible())await backFromSettings(page);
  await page.locator(".side-host-pill").click();
  const hosts = page.getByTestId("host-choice");
  await expect(hosts).toHaveCount(2);
  await hosts.nth(index).click();
}

test("82 · a late quota response from A never replaces offline B's dated report", async ({
  page,
}) => {
  const held: (() => void)[] = [];
  let delay = false;
  let offlineHost = "";
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    // Once B has stopped, reject each retry on that socket deterministically.
    // Don't dial a released port, which could already belong to another test.
    if (new URL(client.url()).host === offlineHost) {
      void client.close({ code: 1013, reason: "Fixture offline" });
      return;
    }
    const socket = client.connectToServer();
    const ids = new Set<string>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (
        delay &&
        req.method === "rateLimit.status" &&
        String(req.id).startsWith("primary-")
      )
        ids.add(req.id);
      socket.send(raw);
    });
    socket.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (ids.delete(reply.id)) held.push(() => client.send(raw));
      else client.send(raw);
    });
  });
  await withChat(page, async ({ host, threadId, api }) => {
    const remote = await startIsolatedProverd();
    try {
      const repo = await createTempGitRepo(remote.home, "quota-fixture");
      await remote.rpcCall("repo.add", { path: repo.path });
      const {
        worktrees: [wt],
      } = await remote.rpcCall<{ worktrees: { id: string }[] }>(
        "worktree.list",
      );
      const { profile } = await remote.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Remote only",
          protocol: "openai_compat",
          model: "secondary-fixture",
          apiKey: "dummy",
          baseUrl: api.baseUrl,
        },
      );
      const { thread } = await remote.rpcCall<{ thread: { id: string } }>(
        "thread.create",
        {
          worktreeId: wt.id,
          title: "Other budget",
          provider: "api",
          profileId: profile.id,
        },
      );
      const report = async (
        conn: IsolatedProverd,
        id: string,
        remaining: number,
      ) => {
        api.enqueue({
          kind: "json",
          body: {
            choices: [
              {
                message: { role: "assistant", content: "Measured." },
                finish_reason: "stop",
              },
            ],
          },
          headers: {
            "x-ratelimit-remaining-requests": String(remaining),
            "x-ratelimit-limit-requests": "100",
            "x-ratelimit-reset-requests": "5m",
          },
        });
        await conn.rpcCall("thread.prompt", {
          threadId: id,
          text: "Check quota",
        });
        await expect
          .poll(
            async () =>
              (
                await conn.rpcCall<{ thread: { status: string } }>(
                  "thread.get",
                  { threadId: id },
                )
              ).thread.status,
          )
          .toBe("idle");
      };
      await report(host, threadId, 71);
      await report(remote, thread.id, 34);
      await attach(page, remote);
      const quota = page.getByTestId("usage-quota-card");
      await choose(page, 1);
      await page
        .locator(".session-row")
        .getByText("Other budget", { exact: true })
        .click();
      await openUsage(page);
      await quota.getByRole("button",{name:"Limits, cooldown & daily budget"}).click();
      await expect(quota).toContainText("34%");
      await choose(page, 0);
      await openUsage(page);
      await quota.getByRole("button",{name:"Limits, cooldown & daily budget"}).click();
      await expect(quota).toContainText("71%");
      offlineHost = new URL(remote.runtime.localHttpUrl).host;
      await remote.stop();
      delay = true;
      await page
        .getByRole("button", { name: "Refresh usage analytics" })
        .click();
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await choose(page, 1);
      await openUsage(page);
      await quota.getByRole("button",{name:"Limits, cooldown & daily budget"}).click();
      delay = false;
      for (const release of held.splice(0)) release();
      await expect(quota).toContainText("Host offline");
      await expect(quota).toContainText("34%");
      await expect(quota.getByTestId("quota-cache-time")).toHaveAttribute(
        "datetime",
        /T/,
      );
      await expect(quota).not.toContainText("71%");
      await expect(quota).not.toContainText("Primary");
      await expect(
        quota.getByRole("button", { name: "Clear cooldown" }),
      ).toHaveCount(0);
      await choose(page, 0);
      await openUsage(page);
      await quota.getByRole("button",{name:"Limits, cooldown & daily budget"}).click();
      await expect(quota).toContainText("71%");
      await expect(quota).not.toContainText("34%");
    } finally {
      await remote.cleanup();
    }
  });
});

for (const action of ["archive", "trash"]) {
  test(
    "82 · returning after " +
      action +
      " locates the exact draft without retargeting it to a neighbor",
    async ({ page }) => {
      await withChat(page, async ({ host, api, threadId, create }) => {
        const target = await create("New review");
        const neighbor = await create("Unrelated");
        const row = (id: string) =>
          page.locator(
            '.side-thread-dnd[data-thread-id="' + id + '"] .side-thread',
          );
        const editor = page.locator(".prompt-box [role=textbox]").first();
        await row(threadId).click();
        await editor.fill("Draft only in original");
        const pending = host
          .rpcCall("question.ask", {
            threadId: target,
            title: "Review request",
            questions: [
              {
                id: "q",
                prompt: "Check channels?",
                allowCustom: true,
                options: [
                  { id: "a", label: "Yes" },
                  { id: "b", label: "No" },
                ],
              },
            ],
          })
          .catch(() => null);
        await page
          .locator(".rover-side")
          .getByText("Check channels?", { exact: true })
          .click();
        const dock = page.locator(".decision-card");
        await expect(dock).toContainText("Check channels?");
        await dock.getByRole("textbox").fill("OK");
        await dock.getByRole("button", { name: "Submit" }).click();
        expect(await pending).toEqual({ answers: { q: ["OK"] } });
        await editor.fill("Keep my second draft");
        await host.rpcCall("desk.edit", {
          threadId,
          action,
          confirm: action === "trash",
          commandId: action + "-elsewhere",
        });
        await expect(row(threadId)).toHaveCount(0);
        await page.locator(".decision-return").click();
        const archive = page.locator("#settings-archive");
        const origin = archive.getByTestId("return-origin");
        await expect(origin).toContainText("Interaction tests", {
          timeout: 3500,
        });
        await expect(origin).toContainText("Draft only in original");
        await expect(
          archive.getByRole("button", {
            name: action === "trash" ? "Trash" : "Archived",
            exact: true,
          }),
        ).toHaveAttribute("aria-pressed", "true");
        await expect(row(neighbor)).toHaveAttribute("aria-current", "false");
        await expect(editor).toContainText("Keep my second draft");
        await origin
          .getByRole("button", { name: "Restore and return" })
          .click();
        await expect(archive).toBeHidden();
        await expect(row(threadId)).toHaveAttribute("aria-current", "true");
        await expect(editor).toContainText("Draft only in original");
        await expect(page.locator(".decision-return")).toHaveCount(0);
        await row(target).click();
        await expect(editor).toContainText("Keep my second draft");
        await row(neighbor).click();
        await expect(editor).not.toContainText(/Draft only|Keep my second/);
        expect(api.requests).toHaveLength(0);
      });
    },
  );
}

async function selectSessions(page: Page, ids: string[]) {
  await page.getByRole("button", { name: "Select multiple" }).click();
  for (const id of ids)
    await page
      .locator('.side-thread-dnd[data-thread-id="' + id + '"] .side-thread')
      .click();
  const bar = page.getByRole("region", { name: "Batch actions" });
  await expect(bar).toContainText(ids.length + " selected");
  return bar;
}

test("82 · mixed batch distinguishes an unconfirmed receipt from rejection and retries only the remaining original recipients", async ({
  page,
}) => {
  let offline = "";
  const commands: { id: string; session: string; version: number }[] = [];
  const lookedUp: string[] = [];
  let delayStatus = false;
  let delayed = 0;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    server.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      // A response can reach the user before the independent status stream.
      if (
        delayStatus &&
        msg.method === "thread.event" &&
        msg.params.event.kind === "status_changed" &&
        msg.params.event.payload.current === "idle"
      ) {
        delayed++;
        return;
      }
      client.send(raw);
    });
    client.onMessage((raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.method === "command.lookup") lookedUp.push(msg.params.commandId);
      if (msg.method === "desk.edit" && msg.params.action === "archive") {
        commands.push({
          id: msg.params.commandId,
          session: msg.params.threadId,
          version: msg.params.expectedVersion,
        });
        if (offline === msg.params.threadId) {
          client.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32603, message: "connection closed" },
            }),
          );
          return;
        }
      }
      server.send(raw);
    });
  });
  await withChat(page, async ({ host, threadId, create }) => {
    const confirmed = await create("Finished");
    offline = await create("Offline");
    const ids = [confirmed, threadId, offline];
    const held = host
      .rpcCall("question.ask", {
        threadId,
        title: "Need input",
        questions: [
          {
            id: "gate",
            prompt: "May I continue?",
            options: [
              { id: "a", label: "Yes" },
              { id: "b", label: "No" },
            ],
          },
        ],
      })
      .catch(() => null);
    const dock = page.locator(".decision-card");
    await expect(dock).toContainText("May I continue?");
    const bar = await selectSessions(page, ids);
    await bar.getByRole("button", { name: "Archive" }).click();
    const summary = bar.getByTestId("batch-receipts");
    await expect(summary).toContainText("1 accepted", { timeout: 3500 });
    await expect(summary).toContainText("1 blocked");
    await expect(summary).toContainText("1 unconfirmed");
    await expect(summary).toContainText("Offline");
    await expect(summary).toContainText("Interaction tests");
    await expect(bar).toContainText("2 selected");
    expect(commands.every((c) => Number.isSafeInteger(c.version))).toBe(true);
    delayStatus = true;
    await dock.getByRole("button", { name: "Yes" }).click();
    await dock.getByRole("button", { name: "Submit" }).click();
    await held;
    await expect.poll(() => delayed).toBeGreaterThan(0);
    offline = "";
    await bar.getByRole("button", { name: "Retry unfinished" }).click();
    await expect(bar).toBeHidden();
    const resumed = commands.filter((c) => c.session === threadId);
    expect(resumed).toHaveLength(2);
    expect(resumed[1].version).toBe(resumed[0].version + 1);
    expect(commands.filter((c) => c.session === confirmed)).toHaveLength(1);
    const uncertain = commands.filter((c) => c.session === ids[2]);
    expect(uncertain).toHaveLength(2);
    expect(uncertain[0]).toEqual(uncertain[1]);
    expect(lookedUp).toContain(uncertain[0].id);
    const { desk } = await host.rpcCall<{
      desk: import("../../packages/protocol/schema").Desk;
    }>("thread.list");
    expect(ids.map((id) => desk.sessions[id]?.state)).toEqual([
      "archived",
      "archived",
      "archived",
    ]);
  });
});

test("82 · a lost receipt after commit is reconciled without repeating a successful write", async ({
  page,
}) => {
  const writes: string[] = [];
  const lookups: string[] = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const ids = new Set<string>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "desk.edit" && req.params.action === "archive") {
        ids.add(req.id);
        writes.push(req.params.commandId);
      }
      if (req.method === "command.lookup") lookups.push(req.params.commandId);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (ids.delete(reply.id) && reply.result?.ok)
        client.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reply.id,
            error: { code: -32603, message: "transport timed out" },
          }),
        );
      else client.send(raw);
    });
  });
  await withChat(page, async ({ threadId }) => {
    const bar = await selectSessions(page, [threadId]);
    await bar.getByRole("button", { name: "Archive" }).click();
    await expect(bar).toBeHidden({ timeout: 3500 });
    expect(writes).toHaveLength(1);
    expect(lookups).toContain(writes[0]);
  });
});

test("82 · identical session IDs on two hosts cannot move a batch, even during admission", async ({
  page,
}) => {
  const writes: { primary: boolean; id: string }[] = [];
  const held: (() => void)[] = [];
  let hold = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const ids = new Set<string>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (
        req.method === "desk.edit" &&
        ["archive", "trash"].includes(req.params.action)
      ) {
        writes.push({
          primary: req.id.startsWith("primary-"),
          id: req.params.threadId,
        });
        if (hold) ids.add(req.id);
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (ids.delete(reply.id)) held.push(() => client.send(raw));
      else client.send(raw);
    });
  });
  await withChat(page, async ({ host, threadId, create }) => {
    const other = await create("Still here");
    const second = await startIsolatedProverd();
    try {
      const repo = await createTempGitRepo(second.home, "duplicate");
      await second.rpcCall("repo.add", { path: repo.path });
      const {
        worktrees: [wt],
      } = await second.rpcCall<{ worktrees: { id: string; repoId: string }[] }>(
        "worktree.list",
      );
      const db = new DatabaseSync(join(second.dataDir, "proverd.db"));
      try {
        const insert = db.prepare(
          "INSERT INTO threads(id,worktree_id,repo_id,title,provider,created_at,updated_at) VALUES(?,?,?,?, 'codex', ?,?)",
        );
        const time = new Date().toISOString();
        for (const [i, id] of [threadId, other].entries())
          insert.run(id, wt.id, wt.repoId, "Other host " + i, time, time);
      } finally {
        db.close();
      }
      await attach(page, second);
      await choose(page, 0);
      const row = (id: string) =>
        page.locator('.side-thread-dnd[data-thread-id="' + id + '"]');
      await expect(row(threadId)).toContainText("Interaction tests");
      const bar = await selectSessions(page, [threadId, other]);
      await choose(page, 1);
      await expect(row(threadId)).toContainText("Other host 0");
      await expect(bar).toHaveCount(0);
      expect(writes).toEqual([]);
      await choose(page, 0);
      await expect(row(other)).toContainText("Still here");
      await selectSessions(page, [threadId, other]);
      hold = true;
      await bar.getByRole("button", { name: "Archive" }).click();
      await expect.poll(() => held.length).toBe(1);
      await choose(page, 1);
      await expect(row(other)).toContainText("Other host 1");
      hold = false;
      held.shift()!();
      await expect(bar).toHaveCount(0);
      await choose(page, 0);
      await expect(row(threadId)).toHaveCount(0);
      await expect(row(other)).toContainText("Still here");
      await expect(bar).toHaveCount(0);
      expect(writes).toEqual([{ primary: true, id: threadId }]);
      await selectSessions(page, [other]);
      await bar.getByRole("button", { name: "Archive" }).click();
      await expect(bar).toHaveCount(0);
      expect(writes).toEqual([
        { primary: true, id: threadId },
        { primary: true, id: other },
      ]);
      const list = async (h: IsolatedProverd) =>
        (
          await h.rpcCall<{
            desk: import("../../packages/protocol/schema").Desk;
          }>("thread.list")
        ).desk.sessions;
      for (const id of [threadId, other]) {
        expect((await list(second))[id]?.state).toBeFalsy();
        expect((await list(host))[id]?.state).toBe("archived");
      }
    } finally {
      await second.cleanup();
    }
  });
});

test("82 · trash confirmation is pinned to the displayed session revision", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const bar = await selectSessions(page, [threadId]);
    await bar.getByRole("button", { name: "Trash", exact: true }).click();
    const dialog = page.getByRole("dialog", {
      name: "Move Selected Threads to Trash",
    });
    await expect(dialog).toBeVisible();
    await host.rpcCall("desk.edit", {
      threadId,
      action: "rename",
      text: "Changed on another device",
    });
    await expect(page.locator(".side-thread-dnd")).toContainText(
      "Changed on another device",
    );
    await dialog.getByRole("button", { name: "Confirm Trash" }).click();
    await expect(bar.getByTestId("batch-receipts")).toContainText("1 blocked");
    await expect(page.locator(".side-thread-dnd")).toContainText(
      "Changed on another device",
    );
    await bar.getByRole("button", { name: "Retry unfinished" }).click();
    await dialog.getByRole("button", { name: "Confirm Trash" }).click();
    await expect(bar).toHaveCount(0);
    const { desk } = await host.rpcCall<{
      desk: import("../../packages/protocol/schema").Desk;
    }>("thread.list");
    expect(desk.sessions[threadId].state).toBe("trash");
  });
});

test("82 · changing hosts isolates the live skill list and ignores old Context Hub replies", async ({
  page,
}) => {
  let delay = false;
  const held: (() => void)[] = [];
  const calls: string[] = [];
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    const ids = new Set<string>();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "rover.contextHub") {
        calls.push(req.id);
        if (delay && String(req.id).startsWith("primary-")) ids.add(req.id);
      }
      server.send(raw);
    });
    server.onMessage((raw) => {
      const reply = JSON.parse(raw.toString());
      if (ids.delete(reply.id)) held.push(() => client.send(raw));
      else client.send(raw);
    });
  });
  await withChat(page, async ({ host }) => {
    const remote = await startIsolatedProverd();
    try {
      const repo = await createTempGitRepo(remote.home, "skills-fixture");
      await remote.rpcCall("repo.add", { path: repo.path });
      const install = (where: IsolatedProverd, id: string) =>
        where.rpcCall("skill.install", {
          scope: "global",
          sourceKind: "inline",
          id,
          name: id,
          content: "Prepare the summary.",
        });
      await install(host, "only-primary");
      await install(remote, "only-secondary");
      await attach(page, remote);
      const open = async () => {
        await openExtra(page,"rover");
        await page.getByRole("tab", { name: /Context Hub/ }).click();
        await page
          .getByRole("button", { name: "Browse skills and tools" })
          .click();
        await panel
          .getByRole("button", { name: "Skills", exact: true })
          .click();
      };
      const panel = page.getByRole("region", { name: "Skills & tool catalog" });
      await choose(page, 0);
      await open();
      await expect(panel).toContainText("only-primary");
      delay = true;
      await install(host, "late-primary");
      await expect.poll(() => held.length).toBeGreaterThan(0);
      await choose(page, 1);
      await open();
      await expect(panel).toContainText("only-secondary");
      delay = false;
      held.splice(0).forEach((release) => release());
      const before = calls.length;
      await install(remote, "new-secondary");
      await expect(panel).toContainText("new-secondary");
      await expect(panel).not.toContainText("primary");
      expect(calls.slice(before).every((id) => id.startsWith("second-"))).toBe(
        true,
      );
      await expect(panel.getByRole("listitem")).toHaveCount(2);
    } finally {
      await remote.cleanup();
    }
  });
});
