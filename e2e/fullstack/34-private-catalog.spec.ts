import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import { pairDevice } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
} from "../fixtures/webServer";

async function profiles(page: Page) {
  await page.keyboard.press("Control+,");
  const dialog = page.locator(".settings-center");
  await dialog.getByTestId("settings-group-models").click();
  return dialog.locator("#settings-api-profiles");
}

test("34 · paired clients can pick a model but never see the host launch environment or edit its settings", async ({
  page,
  browser,
}) => {
  await withChat(page, async ({ host, api }) => {
    const peer = await pairDevice(host, "Second screen", "view");
    await host.rpcCall("provider.upsertInstance", {
      instance: {
        id: "fixture-instance",
        driver: "codex",
        name: "Public catalog",
        enabled: true,
        defaultModel: "public-model",
        configHome: join(host.home, "private-tests"),
        env: { TEST_FLAG: "private-argument" },
        binaryOverride: "private-executable",
      },
    });
    await host.rpcCall("agent.saveProvider", {
      id: "private-acp",
      label: "ACME",
      protocol: "acp",
      command: "private-executable",
      args: ["private-argument"],
      models: ["public-model"],
    });
    for (const access of ["view", "control"]) {
      if (access === "control")
        await host.rpcCall("device.setAccess", { id: peer.id, access });
      for (const method of [
        "agent.listProviders",
        "provider.listProfiles",
        "provider.listInstances",
      ]) {
        const body = JSON.stringify(await peer.call(method));
        expect(body).not.toContain("private-argument");
        expect(body).not.toContain("private-executable");
        expect(body).not.toContain("private-tests");
        expect(body).not.toContain(api.baseUrl);
        expect(body).toContain(
          method === "provider.listProfiles" ? "fixture" : "public-model",
        );
      }
      for (const method of [
        "agent.probeDoctor",
        "provider.upsertInstance",
        "provider.probeProfileModels",
        "provider.upsertProfile",
      ]) {
        await expect(peer.call(method, {})).rejects.toThrow(
          /permission|denied|forbidden|allowed/i,
        );
      }
    }
    const remote = await browser.newPage();
    const errors = attachBrowserErrorCollector(remote);
    try {
      await seedLiveConnection(remote, {
        localHttpUrl: host.runtime.localHttpUrl,
        authToken: peer.token,
        locale: "en",
      });
      await remote.goto(new URL(page.url()).origin);
      await remote
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const box = await profiles(remote);
      await expect(box.getByText("Primary", { exact: true })).toBeVisible();
      await expect(
        box.getByRole("button", { name: "New Profile" }),
      ).toHaveCount(0);
      await expect(box).toContainText("Manage endpoints and keys on the host");
      await expect(box).not.toContainText(api.baseUrl);
      await expect(
        remote.getByRole("button", { name: "Add agent", exact: true }),
      ).toHaveCount(0);
      errors.assertClean();
    } finally {
      await remote.close();
    }
  });
});

test("34 · a draft key is not probed while typing and settings never silently delete profiles", async ({
  page,
}) => {
  await withChat(page, async ({ host, api }) => {
    const box = await profiles(page);
    await box.getByRole("button", { name: "New Profile" }).click();
    await box.getByLabel("Profile Name").fill("Offline fixture");
    const url = box.getByLabel("Base URL");
    const key = box.getByLabel("API Key or Env Variable");
    await url.fill(new URL("/capture/", api.baseUrl).href);
    await key.fill("draft-marker");
    // Hold the same draft beyond the former automatic 600ms network request.
    await page.waitForTimeout(900);
    expect(api.requests.filter((r) => r.url.includes("capture"))).toHaveLength(
      0,
    );
    await url.fill(api.baseUrl);
    await expect(key).toHaveValue("");
    await key.fill("offline-marker");
    await box.getByRole("button", { name: "Detect Models" }).click();
    await box.getByText("fake-e2e-model", { exact: true }).first().click();
    await box.getByRole("button", { name: "Save Profile" }).click();
    await expect(
      box.getByText("Offline fixture", { exact: true }),
    ).toBeVisible();
    const metadata = await readFile(
      join(host.dataDir, "api_profiles.json"),
      "utf8",
    );
    expect(metadata).not.toContain("offline-marker");
    expect(metadata).toContain("secretSlot");
    await box.locator(".settings-entity").filter({hasText:"Offline fixture"}).getByRole("button",{name:"View profile"}).click();
    const remove = box.getByRole("button", { name: "Delete profile" });
    await remove.click();
    await box.getByRole("button", { name: "Keep profile", exact: true }).click();
    await expect(box.getByLabel("Profile Name")).toHaveValue("Offline fixture");
    await remove.click();
    await box.getByRole("button", { name: "Confirm deletion" }).click();
    await expect(box.getByText("Offline fixture", { exact: true })).toHaveCount(
      0,
    );
    await expect(box.getByText("Primary", { exact: true })).toBeVisible();
  });
});

test("34 · damaged profile metadata locks only API edits and preserves both copies across restart", async ({
  page,
}) => {
  await withChat(page, async ({ host, profileId }) => {
    const file = join(host.dataDir, "api_profiles.json");
    const valid = await readFile(file, "utf8");
    const broken = valid.slice(0, -1);
    await writeFile(file, broken);
    const ui = page.url();
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.restart();
    const profilesAfter = () =>
      host.rpcCall<{
        profiles: Array<{ id: string; hasApiKey: boolean }>;
        locked: boolean;
      }>("provider.listProfiles", {});
    expect((await profilesAfter()).locked).toBe(true);
    expect(await host.rpcCall("repo.list")).toBeTruthy();
    await expect(
      host.rpcCall("provider.upsertProfile", {
        name: "Other",
        protocol: "openai_compat",
        model: "x",
        apiKey: "dummy",
      }),
    ).rejects.toThrow(/locked/);
    await expect(
      host.rpcCall("provider.deleteProfile", { id: profileId }),
    ).rejects.toThrow(/locked/);
    await host.rpcCall("agent.listProviders", {});
    expect(
      JSON.stringify(await host.rpcCall("provider.listInstances", {})),
    ).toContain(profileId);
    expect(await readFile(file, "utf8")).toEqual(broken);
    await page.goto(ui);
    await expect(
      page
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true }),
    ).toBeVisible();
    const box = await profiles(page);
    await expect(box).toContainText("API settings are locked");
    await expect(box.getByRole("button", { name: "New Profile" })).toHaveCount(
      0,
    );
    await writeFile(file, valid);
    await page.goto("about:blank"); // API restart here. Live reconnect is exercised in 01.
    await host.restart();
    expect((await profilesAfter()).profiles).toContainEqual(
      expect.objectContaining({ id: profileId, hasApiKey: true }),
    );
  });
});
