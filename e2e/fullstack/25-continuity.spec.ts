import { test, expect } from "@playwright/test";
import type {
  ContinuationStatus as Status,
  ContinuationSnapshot as Snapshot,
} from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import {
  seedLiveConnection,
  attachBrowserErrorCollector,
} from "../fixtures/webServer";

test("25 · paired control needs explicit thread permission, revocation cuts off reads, conflicting edits survive", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, create }) => {
    const otherId = await create("Other thread");
    await expect(
      host.rpcCall("device.setAccess", { id: "unknown", access: "control" }),
    ).rejects.toThrow();
    await expect(
      host.rpcCall("pair.update", {
        id: "unknown",
        digest: "fake",
        access: "control",
      }),
    ).rejects.toThrow();
    const a = await pairDevice(host, "Tablet");
    const b = await pairDevice(host, "Kitchen");
    const v = await pairDevice(host, "Read only", "view");
    const { devices } = await host.rpcCall<{ devices: object[] }>("pair.list");
    expect(devices).toHaveLength(3);
    for (const d of devices)
      expect(Object.keys(d).sort()).toEqual(["access", "id", "name"]);
    const status = () =>
      host.rpcCall<Status>("continuity.status", { threadId });
    const grant = async (deviceId: string, enabled = true) =>
      host.rpcCall("continuity.share", {
        access: (await status()).access,
        deviceId,
        enabled,
      });
    await expect(a.call("continuity.status", { threadId })).rejects.toThrow();
    await expect(grant(v.id)).rejects.toThrow();
    await grant(a.id);
    const { access } = await a.call<Status>("continuity.status", { threadId });
    await expect(
      a.call("continuity.status", { threadId: otherId }),
    ).rejects.toThrow();
    await expect(
      a.call("continuity.share", { access, deviceId: b.id, enabled: true }),
    ).rejects.toThrow();
    const snapshot = {
      kind: "chat",
      parts: [{ kind: "text", value: "Paired draft" }],
      mode: "plan",
    } as const;
    const msg = { access, parent: 0, snapshot, operationId: "chat-1" };
    const save = await a.call<{ revision: number }>("continuity.publish", msg);
    expect(await a.call("continuity.publish", msg)).toMatchObject({
      replayed: true,
    });
    const { revision } = save;
    const newer = { ...msg, parent: revision, operationId: "chat-2" };
    await Promise.all([
      host.rpcCall("continuity.publish", newer),
      a.call("continuity.publish", {
        ...newer,
        snapshot: { ...snapshot, mode: "execute" },
      }),
    ]);
    expect((await status()).heads).toHaveLength(2);
    await expect(b.call("continuity.status", { threadId })).rejects.toThrow();
    await grant(b.id);
    const next = await b.call<Status>("continuity.status", { threadId });
    expect(next.heads).toEqual([]);
    await expect(
      b.call("continuity.fetch", {
        access: next.access,
        revision: (await status()).heads[0].revision,
      }),
    ).rejects.toThrow();
    await expect(a.call("continuity.publish", msg)).rejects.toThrow();
    const current = await a.call<Status>("continuity.status", { threadId });
    const view = {
      access: current.access,
      revision: current.heads[0].revision,
    };
    expect((await a.call<Snapshot>("continuity.fetch", view)).kind).toBe(
      "chat",
    );
    await host.rpcCall("device.setAccess", { id: a.id, access: "view" });
    await expect(a.call("continuity.fetch", view)).rejects.toThrow();
    await host.rpcCall("device.setAccess", { id: a.id, access: "control" });
    await expect(a.call("continuity.status", { threadId })).rejects.toThrow();
    await grant(b.id, false);
    expect((await status()).enabled).toBe(false);
  });
});

type Page = import("@playwright/test").Page;
async function openMenu(page: Page) {
  await page.getByRole("button", { name: "Add context and commands" }).click();
  await page
    .getByRole("button", { name: "Continue on another device" })
    .click();
  const menu = page.getByRole("region", { name: "Device continuity" });
  await expect(menu).toBeVisible();
  return menu;
}

test("25 · two windows share redacted drafts on demand, retain local work, stop on revocation", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const tablet = await pairDevice(host, "My tablet");
    const remote = await browser.newPage({
      viewport: { width: 1100, height: 830 },
    });
    const errors = attachBrowserErrorCollector(remote);
    const input = (p: Page) => p.locator(".prompt-box [role=textbox]").first();
    try {
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: tablet.token,
      });
      await remote.goto(new URL(page.url()).origin);
      await remote
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      await remote.setViewportSize({ width: 390, height: 760 });
      await expect(
        remote.getByRole("navigation", { name: "Mobile workspace tabs" }),
      ).toBeVisible();
      await input(remote).fill("Unsent notes on tablet");
      const peer = await openMenu(remote);
      await expect(peer.getByRole("alert")).toContainText("permission");
      const text = input(page);
      await text.fill("Prefix");
      await text.press("End");
      await page.locator(".prompt-box input[type=file]").setInputFiles([
        {
          name: "secret-label.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("private body"),
        },
      ]);
      await expect(text.locator("[data-rover-ref=external]")).toHaveCount(1);
      await text.press("End");
      await page.keyboard.insertText("Suffix");
      const menu = await openMenu(page);
      const grant = menu.getByRole("checkbox", { name: "My tablet" });
      await grant.click();
      await expect(menu.locator("summary").first()).toContainText("1");
      const publish = menu.getByRole("button", { name: /Share current draft/ });
      await expect(publish).toBeEnabled();
      await expect(peer.getByText("Available versions")).toBeVisible();
      await publish.click();
      await peer.getByRole("button", { name: /Chat draft · v1/ }).click();
      const preview = peer.locator("pre").first();
      await expect(preview).toHaveText(/Prefix\s*\[Reattach here\]\s*Suffix/);
      const data = JSON.stringify(
        await tablet.call("continuity.fetch", {
          access: (await tablet.call<Status>("continuity.status", { threadId }))
            .access,
          revision: 1,
        }),
      );
      expect(data).not.toMatch(/secret-label|private body|refId/);
      await expect(peer).toBeVisible();
      await expect
        .poll(() => peer.evaluate((el) => el.scrollWidth - el.clientWidth))
        .toBeLessThanOrEqual(1);
      if (process.env.PRISM_EVIDENCE)
        await remote.screenshot({
          path: process.env.PRISM_EVIDENCE + "/carry-peer.png",
        });
      await peer.getByRole("button", { name: "Use this draft" }).click();
      await expect(input(remote)).toContainText("Suffix");
      await remote.getByRole("button", { name: "Open prompt stash" }).click();
      await remote.getByRole("button", { name: /Unsent notes/ }).click();
      await expect(input(remote)).toContainText("Unsent notes on tablet");
      await openMenu(remote);
      await peer.getByRole("button", { name: /Chat draft · v1/ }).click();
      await expect(preview).toBeVisible();
      if (!(await grant.isVisible()))
        await menu.locator("summary").first().click();
      await grant.click();
      await expect(menu.locator("summary").first()).toContainText("0");
      await expect(peer.getByRole("alert")).toContainText("permission");
      await expect(peer).not.toContainText("Suffix");
      expect(api.requests).toHaveLength(0);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});

test("25 · opt-in sync ignores IME intermediate text, stops after a changed grant, preserves local drafts", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, api }) => {
    const tablet = await pairDevice(host, "Tablet");
    const status = () =>
      host.rpcCall<Status>("continuity.status", { threadId });
    const allow = async (enabled: boolean) =>
      host.rpcCall("continuity.share", {
        access: (await status()).access,
        deviceId: tablet.id,
        enabled,
      });
    await allow(true);
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("Pre-existing draft");
    const menu = await openMenu(page);
    await menu.getByLabel(/Sync future edits/).check();
    await page.keyboard.press("Escape");
    await expect(page.locator(".carry-active")).toBeVisible();
    await box.focus();
    await box.dispatchEvent("compositionstart");
    await box.fill("Temporary composition");
    await page.waitForTimeout(1300);
    expect((await status()).heads).toHaveLength(0);
    await box.fill("Committed composition");
    await box.dispatchEvent("compositionend");
    await expect.poll(async () => (await status()).heads.length).toBe(1);
    const fetchCurrent = async () => {
      const s = await status();
      return tablet.call("continuity.fetch", {
        access: s.access,
        revision: s.heads[0].revision,
      });
    };
    expect(await fetchCurrent()).toMatchObject({
      parts: [{ kind: "text", value: "Committed composition" }],
    });
    await box.fill("Second version");
    await expect.poll(async () => (await status()).heads[0].revision).toBe(2);
    expect((await status()).heads.length).toBe(1);
    await allow(false);
    await expect(page.locator(".carry-active")).toHaveCount(0);
    await allow(true);
    await box.fill("Local only");
    await page.waitForTimeout(1300);
    expect(
      (await tablet.call<Status>("continuity.status", { threadId })).heads,
    ).toEqual([]);
    await expect(box).toHaveText("Local only");
    expect(api.requests).toHaveLength(0);
  });
});

test("25 · reading tabs deduplicate, a changed original only opens as an editable copy", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId, repoPath }) => {
    const { writeFile, readFile } = await import("node:fs/promises");
    const tablet = await pairDevice(host, "Disk");
    const status = () =>
      host.rpcCall<Status>("continuity.status", { threadId });
    await host.rpcCall("continuity.share", {
      access: (await status()).access,
      deviceId: tablet.id,
      enabled: true,
    });
    const { access } = await status();
    const publish = async (operationId: string, snapshot: Snapshot) =>
      tablet.call("continuity.publish", {
        operationId,
        snapshot,
        parent: 0,
        access,
      });
    const path = "src/app.ts";
    await publish("tabs", {
      kind: "reading",
      tabs: [{ kind: "file", path }, { kind: "file", path }, { kind: "files" }],
    });
    await publish("doc", {
      kind: "document",
      path,
      baseRevision: "stale",
      text: "export const changed = true;",
    });
    const diskText = "export const working = 2;";
    await writeFile(repoPath + "/" + path, diskText);
    const menu = await openMenu(page);
    await menu
      .getByRole("button", { name: /Reading position and tabs/ })
      .click();
    await menu.getByRole("button", { name: "Restore selection" }).click();
    const original = page.getByRole("button", { name: "app.ts", exact: true });
    await expect(original).toHaveCount(1);
    await page.keyboard.press("Escape");
    await openMenu(page);
    await menu.getByRole("button", { name: /File draft/ }).click();
    await menu.getByRole("button", { name: "Open editable copy" }).click();
    await expect(page.getByText(/Continuation copy/)).toBeVisible();
    const copy = page
      .locator(".doc-body")
      .filter({ hasText: "Continuation copy" });
    await expect(
      copy.getByRole("button", { name: "Save", exact: true }),
    ).toBeDisabled();
    await expect(
      copy.getByRole("button", { name: "Save copy", exact: true }),
    ).toBeEnabled();
    await expect(copy).toContainText("Original changed");
    expect(await readFile(repoPath + "/" + path, "utf8")).toBe(diskText);
    await expect(original).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: /^app\.ts · v2/ }),
    ).toHaveCount(1);
  });
});

test("25 · only edited cells continue, recipient changes reset consent, newer workbooks remain untouched", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, threadId, repoPath, api }) => {
    const { writeFile, readFile } = await import("node:fs/promises");
    const path = "totals.csv";
    const source = "\uFEFFid,total\r\nsensitive,10\r\n";
    await writeFile(repoPath + "/" + path, source);
    const tablet = await pairDevice(host, "Laptop");
    const other = await pairDevice(host, "Second device");
    const status = () =>
      host.rpcCall<Status>("continuity.status", { threadId });
    const grant = async (deviceId: string) =>
      host.rpcCall("continuity.share", {
        access: (await status()).access,
        deviceId,
        enabled: true,
      });
    await grant(tablet.id);
    await tablet.call("continuity.publish", {
      access: (await status()).access,
      parent: 0,
      operationId: "open",
      snapshot: { kind: "reading", tabs: [{ kind: "file", path }] },
    });
    const menu = await openMenu(page);
    const named = (name: string | RegExp) => menu.getByRole("button", { name });
    await named(/Reading position/).click();
    await named("Restore selection").click();
    await page.keyboard.press("Escape");
    const addr = page.getByLabel("单元格地址");
    await addr.fill("B2");
    await addr.press("Enter");
    await page.keyboard.press("Enter");
    const cell = page.getByLabel("编辑 B2", { exact: true });
    await cell.fill("42");
    await cell.press("Enter");
    await openMenu(page);
    await named(/Share file draft/).click();
    await expect(menu.locator(".carry-cells")).toContainText("Sheet 1 · B2");
    await expect(menu.locator(".carry-cells")).toContainText("42");
    await expect(menu).not.toContainText("sensitive");
    await grant(other.id);
    await expect(menu.locator(".carry-cells")).toHaveCount(0);
    expect((await status()).heads).toHaveLength(1);
    await named(/Share file draft/).click();
    await menu
      .getByRole("button", { name: "Share file draft", exact: true })
      .click();
    await expect
      .poll(async () => (await status()).heads[0]?.kind)
      .toBe("sheet");
    const { access, heads } = await status();
    const shared = await tablet.call<Snapshot>("continuity.fetch", {
      access,
      revision: heads[0].revision,
    });
    expect(shared).toEqual({
      kind: "sheet",
      baseRevision: expect.any(String),
      path,
      cells: [["0:1:1", "42"]],
    });
    await page.keyboard.press("Escape");
    const remote = await browser.newPage({
      viewport: { width: 1366, height: 900 },
    });
    const errors = attachBrowserErrorCollector(remote);
    try {
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: tablet.token,
        locale: "en",
      });
      await remote.goto(new URL(page.url()).origin);
      await remote
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const peer = await openMenu(remote);
      await peer.getByRole("button", { name: /Spreadsheet draft/ }).click();
      await peer.getByRole("button", { name: "Open editable copy" }).click();
      const doc = remote
        .locator(".doc-body")
        .filter({ hasText: "Continuation copy" });
      await expect(doc.getByLabel("单元格地址")).toBeVisible();
      await expect(
        doc.getByRole("button", { name: "Save", exact: true }),
      ).toBeDisabled();
      await doc.getByRole("button", { name: "Save copy" }).click();
      await remote.getByLabel("File name").fill("continued.csv");
      await remote.getByRole("button", { name: "Create copy" }).click();
      await expect
        .poll(() =>
          readFile(repoPath + "/continued.csv", "utf8").catch(() => ""),
        )
        .toBe(source.replace(",10", ",42"));
      expect(await readFile(repoPath + "/" + path, "utf8")).toBe(source);
      await writeFile(repoPath + "/" + path, source.replace(",10", ",150"));
      await openMenu(page);
      await named(/Spreadsheet draft/).click();
      await named("Open editable copy").click();
      await expect(page.getByText(/workbook changed/)).toBeVisible();
      await expect(menu.locator(".carry-cells")).toContainText("42");
      await expect(page.getByText(/Continuation copy/)).toHaveCount(0);
      expect(await readFile(repoPath + "/" + path, "utf8")).toBe(
        source.replace(",10", ",150"),
      );
      expect(api.requests).toHaveLength(0);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});
