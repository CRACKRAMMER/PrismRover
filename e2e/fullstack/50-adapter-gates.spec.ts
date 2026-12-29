import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { access, symlink, writeFile, unlink } from "node:fs/promises";
import { withChat } from "../fixtures/chat";

test("50 · legacy driver IDs cannot be re-enabled by a custom alias, override, instance or MCP", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, api }) => {
    const marker = join(host.home, "unexpected-start");
    const path = join(
      host.home,
      process.platform === "win32" ? "agy.cmd" : "agy",
    );
    await writeFile(
      path,
      process.platform === "win32"
        ? '@echo unexpected > "' + marker + '"\r\n'
        : '#!/bin/sh\n: > "' + marker + '"\n',
      { mode: 0o755 },
    );
    const list = async () =>
      host.rpcCall<{
        providers: { id: string; available: boolean }[];
        instances: { id: string }[];
      }>("agent.listProviders", { refresh: true });
    const ids = (await list()).providers.map((p) => p.id);
    expect(ids).toContain("api");
    for (const id of ["agy", "antigravity", "gemini", "gemini_cli"]) {
      expect(ids).not.toContain(id);
      await expect(
        create("Restricted " + id, { provider: id }),
      ).rejects.toThrow(/disabled/);
      await expect(
        host.rpcCall("agent.saveProvider", {
          id,
          label: "Reserved",
          protocol: "acp",
          command: process.execPath,
        }),
      ).rejects.toThrow(/disabled/);
    }
    await expect(
      host.rpcCall("agent.saveProvider", {
        id: "codeX",
        label: "Reserved",
        protocol: "acp",
        command: process.execPath,
      }),
    ).rejects.toThrow(/reserved/);
    for (const protocol of ["acp", "pi-rpc", "cli"]) {
      await expect(
        host.rpcCall("agent.saveProvider", {
          id: "alias",
          label: "Fake",
          protocol,
          command: path,
        }),
      ).rejects.toThrow(/adapter unavailable/);
      await expect(
        host.rpcCall("agent.saveProvider", {
          id: "alias",
          label: "Wrapped",
          protocol,
          command: process.execPath,
          args: [path, "acp"],
        }),
      ).rejects.toThrow(/adapter unavailable/);
    }
    await expect(
      host.rpcCall("agent.setCliOverride", { providerId: "codex", path }),
    ).rejects.toThrow(/adapter unavailable/);
    await expect(
      host.rpcCall("provider.upsertInstance", {
        instance: {
          name: "Switch",
          driver: "codex",
          binaryOverride: path,
          enabled: true,
        },
      }),
    ).rejects.toThrow(/adapter unavailable/);
    await expect(
      host.rpcCall("mcp.registryUpsert", {
        server: {
          id: "fixture",
          name: "Disabled",
          transport: "stdio",
          command: path,
          args: ["acp"],
          enabled: true,
        },
      }),
    ).rejects.toThrow(/adapter unavailable/);
    if (process.platform !== "win32") {
      const alias = join(host.home, "local-assistant");
      await writeFile(alias, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await host.rpcCall("agent.saveProvider", {
        id: "fixture",
        label: "Fixture",
        protocol: "acp",
        command: alias,
      });
      await host.rpcCall("agent.setCliOverride", {
        providerId: "pi",
        path: alias,
      });
      expect(
        (await list()).providers.find((p) => p.id === "fixture")?.available,
      ).toBe(true);
      await unlink(alias);
      await symlink(path, alias);
      const blocked = await list();
      for (const id of ["pi", "fixture"])
        expect(blocked.providers.find((p) => p.id === id)?.available).toBe(
          false,
        );
      await expect(create("Swapped", { provider: "fixture" })).rejects.toThrow(
        /adapter unavailable/,
      );
      await expect(
        host.rpcCall("agent.setCliOverride", { providerId: "pi" }),
      ).rejects.toThrow();
      await host.rpcCall("agent.setCliOverride", {
        providerId: "pi",
        path: "",
      });
      expect(
        (await list()).instances.some((i) => i.id === "inst_default_pi"),
      ).toBe(false);
      await host.rpcCall("agent.deleteProvider", { id: "fixture" });
    }
    await expect(access(marker)).rejects.toThrow();
    expect(api.requests).toHaveLength(0);
  });
});

test("50 · create an isolated instance in Settings, keep its variables, and require confirmation before removing it", async ({
  page,
}) => {
  await withChat(page, async ({ host, create }) => {
    await page.keyboard.press("Control+,");
    const dialog = page.locator("dialog[open]");
    await dialog
      .getByRole("button", { name: "Models & Engines", exact: true })
      .click();
    const panel = dialog.locator("#settings-cli-agents");
    const button = (name: string) =>
      panel.getByRole("button", { name, exact: true });
    const all = async () =>
      (
        await host.rpcCall<{
          instances: {
            name: string;
            id: string;
            configHome: string;
            env: Record<string, string>;
            enabled: boolean;
          }[];
        }>("provider.listInstances")
      ).instances;
    const one = async () => (await all()).find((i) => i.name === "Private");
    await button("Add instance").click();
    await panel.getByPlaceholder("e.g. Work, Personal").fill("Private");
    const home = join(host.home, "profile");
    await panel.getByPlaceholder("~/.codex-work").fill(home);
    await expect(panel.getByText(/before using this instance/)).toBeVisible();
    await button("Add variable").click();
    await panel.getByLabel("Variable value", { exact: true }).fill(" x=y ");
    await button("Save instance").click();
    await expect(panel.getByRole("alert")).toContainText("unique");
    await panel
      .getByLabel("Variable name", { exact: true })
      .fill("TEST_OPTION");
    await button("Save instance").click();
    await expect
      .poll(one)
      .toMatchObject({
        configHome: home,
        env: { TEST_OPTION: " x=y " },
        enabled: true,
      });
    const first = await one();
    expect(first?.id).toBeTruthy();
    await expect(
      create("Separate", {
        provider: "codex",
        instanceId: first!.id,
        profileId: "",
      }),
    ).rejects.toThrow(/separate config/);
    await button("Edit instance").click();
    await expect(
      panel.getByLabel("Variable value", { exact: true }),
    ).toHaveValue(" x=y ");
    await panel.getByLabel("Enable instance", { exact: true }).click();
    await button("Save instance").click();
    await expect.poll(one).toMatchObject({ id: first!.id, enabled: false });
    await button("Delete instance").click();
    expect(await one()).toBeTruthy();
    await button("Cancel").click();
    expect(await one()).toBeTruthy();
    await button("Delete instance").click();
    await button("Confirm deletion").click();
    await expect.poll(one).toBeUndefined();
  });
});
