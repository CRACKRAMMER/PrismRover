import { expect, test, type Page } from "@playwright/test";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { writeFile, readFile } from "node:fs/promises";
import { withChat } from "../fixtures/chat";
import { load, pack } from "../../packages/extension-api/offline.mjs";
import type {
  PluginCatalog,
  PluginOpened,
  PluginAction,
  PluginPreview,
} from "../../packages/protocol/schema";
const sample = () =>
  load(join(process.cwd(), "packages/extension-api/examples/summary"));
const id = "fixture.summary";
const command = id + ".open";

test("28 · offline packages validate publisher, API, scope, upgrade and revocation before activation", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const key = generateKeyPairSync("ed25519").privateKey;
    const data = await sample();
    const file = pack(data, key);
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const scope = { worktreeId: wt.id, threadId };
    const list = () => host.rpcCall<PluginCatalog>("plugin.list", scope);
    const inspect = (text: string) =>
      host.rpcCall<PluginPreview>("plugin.inspect", { package: text });
    const preview = await inspect(file);
    let revision = preview.revision;
    let digest = preview.summary.digest;
    const manage = async (action: PluginAction, version = revision) => {
      const res = await host.rpcCall<{ revision: number }>("plugin.manage", {
        id,
        digest,
        revision: version,
        action,
      });
      revision = res.revision;
    };
    const open = (temporary = false) =>
      host.rpcCall<PluginOpened>("plugin.session", {
        kind: "open",
        command,
        id,
        digest,
        scope,
        temporary,
      });
    expect(preview.added).toEqual(["draft.insert", "workflow.template"]);
    expect(preview.knownPublisher).toBe(false);
    await expect(inspect(file.replace("weekly", "unknown"))).rejects.toThrow(
      /integrity/,
    );
    const invalid = structuredClone(data);
    for (const mutation of [
      { services: [{ id: "x" }] },
      { permissions: [{ id: "network", reason: "test" }] },
      { assets: ["../escape.json"] },
      { entry: "payload.js" },
      { manifestVersion: 2 },
      { engines: { rover: "^2.0.0" } },
      {
        contributes: {
          ...data.manifest.contributes,
          commands: [
            ...data.manifest.contributes.commands,
            ...data.manifest.contributes.commands,
          ],
        },
      },
    ]) {
      invalid.manifest = { ...data.manifest, ...mutation };
      const payload = JSON.stringify(invalid);
      const signature = sign(
        null,
        Buffer.from("PRISMROVER:PLUGIN:1\n" + payload),
        key,
      ).toString("hex");
      await expect(
        inspect(JSON.stringify({ ...JSON.parse(file), payload, signature })),
      ).rejects.toThrow();
    }
    expect((await list()).items).toEqual([]);
    const install = {
      kind: "install" as const,
      package: file,
      fingerprint: preview.summary.fingerprint,
    };
    await expect(
      manage({ ...install, fingerprint: "f".repeat(64) }),
    ).rejects.toThrow();
    await manage(install);
    await expect(manage({ kind: "global", enabled: true }, 0)).rejects.toThrow(
      /refresh/,
    );
    expect((await list()).items[0]).toMatchObject({
      enabled: false,
      active: 0,
    });
    await expect(open()).rejects.toThrow(/disabled/);
    const first = await open(true);
    expect(first.panel.title).toBe("Weekly summary");
    expect((await list()).items[0].active).toBe(1);
    data.manifest.version = "1.1.0";
    data.manifest.contributes.views[0].kind = "declarative";
    const upgrade = pack(data, key);
    const v2 = await inspect(upgrade);
    const update = { ...install, package: upgrade };
    const old = digest;
    digest = v2.summary.digest;
    await expect(manage(update)).rejects.toThrow(/active/);
    digest = old;
    await host.rpcCall("plugin.session", { kind: "close", lease: first.lease });
    await manage({ kind: "global", enabled: true });
    const active = await open();
    await manage({ kind: "project", worktreeId: wt.id, enabled: false });
    await expect(
      host.rpcCall("plugin.session", { kind: "renew", lease: active.lease }),
    ).rejects.toThrow();
    await expect(open(true)).rejects.toThrow(/disabled/);
    digest = v2.summary.digest;
    await manage(update);
    expect((await list()).items[0]).toMatchObject({
      previousVersion: "1.0.0",
      enabled: false,
      global: false,
      project: false,
    });
    await manage({ kind: "project", worktreeId: wt.id, enabled: true });
    const after = await open();
    expect(after.kind).toBe("declarative");
    await host.rpcCall("plugin.session", { kind: "close", lease: after.lease });
    await manage({ kind: "rollback" });
    expect((await list()).items[0].summary.digest).toBe(old);
    digest = old;
    await expect(inspect(file)).rejects.toThrow(/advance/);
    // Restore only the byte-identical previously trusted release, never a
    // newly signed replacement with an already seen version number.
    const replaced = await sample();
    replaced.manifest.version = "1.1.0";
    await expect(inspect(pack(replaced, key))).rejects.toThrow(/advance/);
    expect((await inspect(upgrade)).previousVersion).toBe("1.0.0");
    digest = v2.summary.digest;
    await manage(update);
    await expect(inspect(upgrade)).rejects.toThrow(/advance/);
    expect((await list()).items[0].enabled).toBe(false);
    await manage({ kind: "remove" });
    expect((await list()).items).toHaveLength(0);
    await expect(
      inspect(pack(data, generateKeyPairSync("ed25519").privateKey)),
    ).rejects.toThrow(/publisher/);
    expect((await inspect(upgrade)).knownPublisher).toBe(true);
  });
});

test("28 · a signed isolated form opens in a tab, inserts a draft and seeds a disabled workflow without executing", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const bundle = await sample();
    const signed = pack(bundle, generateKeyPairSync("ed25519").privateKey);
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-plugins").click();
    const panel = page.getByTestId("plugin-settings");
    const choose = async (payload: string) =>
      panel.locator("input[type=file]").setInputFiles({
        name: "summary.prplugin",
        mimeType: "application/json",
        buffer: Buffer.from(payload),
      });
    await choose(signed.replace("Weekly", "Altered"));
    await expect(panel.getByRole("alert")).toContainText("integrity");
    await choose(signed);
    await expect(panel).toContainText("Signing key fingerprint");
    await expect(panel).toContainText("Create workflow draft");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "plugin-install.png"),
      });
    await panel.getByRole("button", { name: "Install disabled" }).click();
    await expect(panel.getByText("Disabled", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: /Prepare a summary/ }).click();
    const form = page.getByRole("region", { name: "Weekly summary" });
    await expect(form).toBeVisible();
    await form.getByLabel("Audience").click();
    await page.getByRole("option", { name: "Sales" }).click();
    const message = "Pricing <img src=/never-loaded> {{audience}}";
    await form.getByLabel("Focus").fill(message);
    const viewer = form.locator("iframe");
    await expect(viewer).toHaveAttribute("sandbox", "allow-scripts");
    await expect(viewer).toHaveAttribute("data-ready", "true");
    await expect(viewer.contentFrame().locator("body")).toContainText(message);
    await expect(viewer.contentFrame().locator("img")).toHaveCount(0);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "plugin-open.png"),
      });
    await form.getByRole("button", { name: "Insert in draft" }).click();
    const editor = page.locator(".compose-wrap [contenteditable=true]").first();
    await expect(editor).toContainText("summary for Sales");
    await expect(editor).toContainText("{{audience}}");
    await form.getByRole("button", { name: "Design workflow" }).click();
    await expect(page.getByLabel("Workflow name")).toHaveValue(
      "Weekly summary",
    );
    await expect(page.getByLabel("Task prompt")).toHaveValue(
      "Prepare a weekly summary for Sales.\nFocus on " + message + ".",
    );
    expect(
      (await host.rpcCall<{ workflows: unknown[] }>("workflow.list"))
        .workflows ?? [],
    ).toEqual([]);
    expect(api.requests).toHaveLength(0);
  });
});

test("28 · a disabled command stays out of search, project scope revokes live tabs and keeps form data", async ({
  page,
}) => {
  let renew: "normal" | "hold" | "invalid" = "normal";
  let resume: (() => void) | undefined;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, (client) => {
    const server = client.connectToServer();
    client.onMessage((raw) => {
      const request = JSON.parse(raw.toString());
      if (
        request.method === "plugin.session" &&
        request.params.kind === "renew"
      ) {
        if (renew === "invalid") {
          client.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              result: { renewed: false },
            }),
          );
          return;
        }
        if (renew === "hold") {
          resume = () => server.send(raw);
          return;
        }
      }
      server.send(raw);
    });
  });
  await withChat(page, async ({ host, threadId, create, api }) => {
    const second = await create("Other context");
    const file = pack(
      await sample(),
      generateKeyPairSync("ed25519").privateKey,
    );
    const review = await host.rpcCall<PluginPreview>("plugin.inspect", {
      package: file,
    });
    const { digest, fingerprint } = review.summary;
    const {
      worktrees: [wt],
    } = await host.rpcCall<{ worktrees: { id: string }[] }>("worktree.list");
    const change = (action: PluginAction, revision: number) =>
      host.rpcCall("plugin.manage", { id, digest, revision, action });
    await change(
      { kind: "install", package: file, fingerprint },
      review.revision,
    );
    const search = async () => {
      await page.keyboard.press("Control+k");
      const palette = page.locator("dialog.cmdk-dialog[open]");
      await palette.getByRole("textbox").fill("Prepare a summary");
      return palette.locator(
        '[data-palette-id="package:fixture.summary.open"]',
      );
    };
    const liveCommand = await search();
    await expect(liveCommand).toHaveCount(0);
    await change(
      { kind: "project", worktreeId: wt.id, enabled: true },
      review.revision + 1,
    );
    // Another owner window changed the inventory while this palette was open.
    await expect(liveCommand).toHaveCount(1);
    await page.keyboard.press("Escape");
    await (await search()).click();
    const form = page.getByRole("region", { name: "Weekly summary" });
    await form.getByLabel("Focus").fill("Never auto-submit");
    await form.getByLabel("Audience").click();
    await page.getByRole("option", { name: "Sales" }).click();
    const insert = form.getByRole("button", { name: "Insert in draft" });
    const compose = page
      .locator(".compose-wrap [contenteditable=true]")
      .first();
    renew = "hold";
    await insert.click();
    await expect.poll(() => !!resume).toBe(true);
    await page
      .locator(".session-row")
      .getByText("Other context", { exact: true })
      .click();
    await expect(insert).toBeDisabled();
    renew = "normal";
    resume!();
    await expect(form.getByLabel("Focus")).toBeEnabled();
    await expect(compose).not.toContainText("Never auto-submit");
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-plugins").click();
    await page.getByRole("button", { name: "Disable everywhere" }).click();
    await expect(page.getByTestId("plugin-settings")).toContainText("Disabled");
    await page.keyboard.press("Escape");
    await expect(
      page.getByText("Plugin disabled. Your draft was kept."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Close Prepare a summary" }).click();
    await change(
      { kind: "project", worktreeId: wt.id, enabled: true },
      review.revision + 3,
    );
    await (await search()).click();
    await expect(form.getByLabel("Focus")).toHaveValue("Never auto-submit");
    await expect(compose).not.toContainText("Never auto-submit");
    renew = "invalid";
    await insert.click();
    await expect(insert).toBeEnabled();
    await expect(compose).not.toContainText("Never auto-submit");
    await expect(form.getByRole("alert")).toContainText("Could not verify");
    renew = "normal";
    await insert.click();
    await expect(compose).toContainText("Never auto-submit");
    expect(api.requests).toHaveLength(0);
    for (const chat of [threadId, second]) {
      const { events } = await host.rpcCall<{ events: { kind: string }[] }>(
        "thread.events",
        { threadId: chat },
      );
      expect(events.some((e) => e.kind === "user_message")).toBe(false);
    }
  });
});

test("28 · upgrading and rolling back keep both versions' unsent forms without transferring them", async ({
  page,
}) => {
  await withChat(page, async ({ api }) => {
    const bundle = await sample();
    const key = generateKeyPairSync("ed25519").privateKey;
    const first = pack(bundle, key);
    bundle.manifest.version = "1.1.0";
    const newer = pack(bundle, key);
    const settings = page.getByTestId("plugin-settings");
    const panel = page.getByRole("region", { name: "Weekly summary" });
    const open = async () => {
      await page.keyboard.press("Control+,");
      await page.getByTestId("settings-group-plugins").click();
      await expect(settings).toBeVisible();
    };
    const install = async (data: string, version: string) => {
      await settings.locator("input[type=file]").setInputFiles({
        name: "summary.prplugin",
        mimeType: "application/json",
        buffer: Buffer.from(data),
      });
      const review = settings.getByRole("article", { name: "Review package" });
      await expect(review).toBeVisible();
      await expect(settings.getByRole("button", { name: "Install package" })).toBeDisabled();
      await page.getByTestId("settings-group-host").click();
      await page.getByRole("button", { name: "Keep editing" }).click();
      await expect(review).toBeVisible();
      await settings.getByRole("button", { name: "Install disabled" }).click();
      await expect(settings.locator(".plug-card").first()).toContainText(
        version,
      );
    };
    const launch = async () =>
      settings.getByRole("button", { name: /Prepare a summary/ }).click();
    const close = async () =>
      page.getByRole("button", { name: "Close Prepare a summary" }).click();
    await open();
    await install(first, "v1.0.0");
    await launch();
    await panel.getByLabel("Focus").fill("First draft");
    await close();
    await open();
    await install(newer, "v1.1.0");
    await launch();
    await expect(panel.getByLabel("Focus")).toHaveValue("");
    await panel.getByLabel("Focus").fill("Second draft");
    await close();
    await open();
    await settings.getByRole("button", { name: /Roll back to/ }).click();
    await settings
      .getByRole("button", { name: "Confirm", exact: true })
      .click();
    await expect(settings.locator(".plug-card").first()).toContainText(
      "v1.0.0",
    );
    const formList = settings.locator(".plug-drafts");
    await formList.locator(":scope > summary").click();
    const historical = formList
      .locator("details")
      .filter({ hasText: "Other version" });
    await historical.locator("summary").click();
    await expect(historical.getByText("Second draft")).toBeVisible();
    await expect(historical.getByRole("textbox")).toHaveCount(0);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "plugin-recovery.png"),
      });
    await launch();
    await expect(panel.getByLabel("Focus")).toHaveValue("First draft");
    await expect(panel).not.toContainText("Second draft");
    await close();
    await open();
    await install(newer, "v1.1.0");
    await launch();
    await expect(panel.getByLabel("Focus")).toHaveValue("Second draft");
    expect(api.requests).toHaveLength(0);
  });
});

test("28 · the standard host explains missing BI without running or installing anything", async ({
  page,
}) => {
  await withChat(page, async ({ host, repoPath, threadId, api }) => {
    const file = join(repoPath, "sales.bihx");
    const original = Buffer.from("BINARY_UNOPENED_SAMPLE");
    await writeFile(file, original);
    expect(
      (await host.rpcCall<PluginCatalog>("plugin.list", {})).native,
    ).toEqual([]);
    await expect(
      host.rpcCall("thread.handoff", {
        threadId,
        toProvider: "api",
        toRoleId: "bi.analyst",
      }),
    ).rejects.toThrow(/BI roles/);
    await page
      .locator(".tool-links button")
      .filter({ hasText: /^Files$/ })
      .first()
      .click();
    await page
      .locator(".file-list")
      .getByText("sales.bihx", { exact: true })
      .click();
    const notice = page
      .getByRole("region", { name: "BI Harness" })
      .getByRole("alert");
    await expect(notice).toContainText(
      "BI Harness is not included on this host",
    );
    await expect(page.getByRole("button", { name: /Switch role/ })).toHaveCount(
      0,
    );
    await expect(page.locator(".document-stage")).not.toContainText(
      "BINARY_UNOPENED_SAMPLE",
    );
    expect(await readFile(file)).toEqual(original);
    expect(api.requests.length).toBe(0);
  });
});

for (const locks of [true, false]) {
  test(
    "28 · competing windows retain both plugin form drafts " +
      (locks ? "with writer locks" : "without locks or storage events"),
    async ({ page }) => {
      await withChat(page, async ({ host, api }) => {
        const signed = pack(
          await sample(),
          generateKeyPairSync("ed25519").privateKey,
        );
        const other = await page.context().newPage();
        const errors = attachBrowserErrorCollector(other);
        const settings = (tab: Page) => tab.getByTestId("plugin-settings");
        const prepare = async (tab: Page) => {
          if (!locks)
            await tab.addInitScript(() => {
              Object.defineProperty(navigator, "locks", {
                get: () => undefined,
              });
              window.addEventListener(
                "storage",
                (event) => {
                  if (event.key?.startsWith("prism.rover.v1.plugin-forms."))
                    event.stopImmediatePropagation();
                },
                true,
              );
            });
          await tab.goto(page.url());
          await tab
            .locator(".session-row")
            .getByText("Interaction tests", { exact: true })
            .click();
        };
        const show = async (tab: Page) => {
          await tab.keyboard.press("Control+,");
          await tab
            .getByTestId("settings-group-plugins")
            .click();
        };
        const open = async (tab: Page) => {
          await settings(tab)
            .getByRole("button", { name: /Prepare a summary/ })
            .click();
          const area = tab
            .getByRole("region", { name: "Weekly summary" })
            .getByLabel("Focus");
          await expect(area).toBeVisible();
          return area;
        };
        const close = async (tab: Page) => {
          await tab
            .getByRole("button", { name: "Close Prepare a summary" })
            .click();
          await expect(
            tab.getByRole("region", { name: "Weekly summary" }),
          ).toHaveCount(0);
        };
        try {
          await seedLiveConnection(other, {
            localHttpUrl: host.runtime.localHttpUrl,
            authToken: host.token,
            locale: "en",
          });
          if (!locks) await prepare(page);
          await show(page);
          await settings(page)
            .locator("input[type=file]")
            .setInputFiles({
              name: "weekly.prplugin",
              mimeType: "application/json",
              buffer: Buffer.from(signed),
            });
          await settings(page)
            .getByRole("button", { name: "Install disabled" })
            .click();
          const first = await open(page);
          await prepare(other);
          await show(other);
          const second = await open(other);
          await first.fill("Owner's unfinished numbers");
          await second.fill("Separate comparison");
          await close(page);
          await close(other);
          await show(page);
          await expect(await open(page)).toHaveValue(
            "Owner's unfinished numbers",
            { timeout: 1600 },
          );
          await show(other);
          await expect(await open(other)).toHaveValue("Separate comparison", {
            timeout: 1600,
          });
          await close(page);
          await show(page);
          const history = settings(page).locator(".plug-drafts");
          await history.locator(":scope > summary").click();
          const versions = history.locator(":scope > details");
          await expect(versions).toHaveCount(2, { timeout: 1600 });
          for (const version of await versions.all())
            await version.locator("summary").click();
          await expect(history).toContainText("Owner's unfinished numbers");
          await expect(history).toContainText("Separate comparison");
          const owner = await open(page);
          const shelf = page.locator(".plug-pane .plug-drafts");
          await shelf.locator("summary").click();
          const saved = shelf.getByRole("button", {
            name: "Separate comparison",
          });
          if (locks) {
            await saved.click();
            await expect(page.locator(".plug-pane [role=alert]")).toContainText(
              "in use",
            );
            await expect(owner).toHaveValue("Owner's unfinished numbers");
          }
          await close(other);
          await saved.click();
          await expect(owner).toHaveValue("Separate comparison");
          await shelf
            .getByRole("button", { name: "Owner's unfinished numbers" })
            .click();
          await expect(owner).toHaveValue("Owner's unfinished numbers");
          await close(page);
          const old = await page.evaluate(() => {
            const key = Object.keys(localStorage).find(
              (k) =>
                k.startsWith("prism.rover.v1.plugin-forms.") &&
                localStorage.getItem(k)?.includes("Owner's unfinished"),
            )!;
            const value = JSON.stringify({
              schema: 9,
              entries: [{ focus: "newer data" }],
            });
            localStorage.setItem(key, value);
            return { key, value };
          });
          await show(page);
          await settings(page)
            .getByRole("button", { name: /Prepare a summary/ })
            .click();
          await expect(page.getByText(/Unrecognized draft format/)).toBeVisible(
            { timeout: 1800 },
          );
          await expect(page.getByLabel("Focus", { exact: true })).toHaveCount(
            0,
          );
          expect(
            await page.evaluate((k) => localStorage.getItem(k), old.key),
          ).toEqual(old.value);
          errors.assertClean();
          expect(api.requests).toHaveLength(0);
        } finally {
          await other.close();
        }
      });
    },
  );
}
