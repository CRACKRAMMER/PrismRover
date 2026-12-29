import { test, expect, type Page } from "@playwright/test";
import {
  startIsolatedProverd,
  type IsolatedProverd,
} from "../fixtures/proverd";
import { createTempGitRepo } from "../fixtures/gitRepo";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
  startWebPreview,
} from "../fixtures/webServer";
import type { RpcResult } from "../../packages/protocol/schema";

async function seed(host: IsolatedProverd, name: string) {
  const repo = await createTempGitRepo(host.home, name);
  await host.rpcCall("repo.add", { path: repo.path });
  const wt = (await host.rpcCall<RpcResult<"worktree.list">>("worktree.list"))
    .worktrees[0];
  await host.rpcCall("thread.create", {
    worktreeId: wt.id,
    provider: "codex",
    title: name,
  });
}

async function withHosts(
  page: Page,
  run: (start: () => Promise<void>) => Promise<void>,
) {
  const primary = await startIsolatedProverd();
  const other = await startIsolatedProverd();
  const web = await startWebPreview();
  try {
    const errors = attachBrowserErrorCollector(page);
    await Promise.all([
      seed(primary, "Alpha workspace"),
      seed(other, "Beta workspace"),
    ]);
    await seedLiveConnection(page, {
      localHttpUrl: primary.runtime.localHttpUrl,
      authToken: primary.token,
      locale: "en",
    });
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
      { url: other.runtime.localHttpUrl, token: other.token },
    );
    await run(async () => {
      await page.goto(web.url);
    });
    errors.assertClean();
  } finally {
    await Promise.all([web.close(), other.cleanup(), primary.cleanup()]);
  }
}

async function gate(page: Page, hold: "primary" | "second") {
  const starts = new Set<string>();
  let deliver: (() => void) | undefined;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const req = JSON.parse(raw.toString());
      if (req.method === "sync.hello") starts.add(req.id);
      server.send(raw);
    });
    server.onMessage((raw) => {
      const result = JSON.parse(raw.toString());
      if (starts.delete(result.id) && result.id.startsWith(hold + "-")) {
        deliver = () => client.send(raw);
        return;
      }
      client.send(raw);
    });
  });
  return async () => {
    await expect.poll(() => !!deliver).toBe(true);
    deliver!();
  };
}
test("105 · cold start prefers the primary workspace even when the secondary completes its handshake first", async ({
  page,
}) => {
  await withHosts(page, async (start) => {
    const release = await gate(page, "primary");
    await start();
    await expect(
      page.locator(".session-row").getByText("Beta workspace", { exact: true }),
    ).toBeVisible({ timeout: 4000 });
    await release();
    await expect(
      page
        .locator(".session-row")
        .getByText("Alpha workspace", { exact: true }),
    ).toBeVisible({ timeout: 3500 });
    await expect(page.locator(".side-host-pill")).not.toHaveAccessibleName(
      /Connecting|Offline/i,
    );
  });
});
test("105 · returning primary never steals an explicitly opened remote session", async ({
  page,
}) => {
  await withHosts(page, async (start) => {
    const release = await gate(page, "primary");
    await start();
    const remote = page
      .locator(".session-row")
      .getByText("Beta workspace", { exact: true });
    await remote.click({ timeout: 4000 });
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await editor.fill("Working in Beta");
    await release();
    await page.locator(".side-host-pill").click();
    await expect(page.locator(".wb-brand button[aria-pressed]")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(remote).toBeVisible();
    await expect(editor).toHaveText("Working in Beta");
    await page.reload();
    await expect(remote).toBeVisible();
    await expect(editor).toHaveText("Working in Beta");
  });
});
