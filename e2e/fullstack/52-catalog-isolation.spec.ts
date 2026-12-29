import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import type { ProviderInstance } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

type Catalog = {
  currentModel?: string;
  models: { id: string; profileId?: string; instanceId?: string }[];
};

test("52 · CLI discovery never borrows API credentials, disabled aliases stay disabled in the picker and on the host", async ({
  page,
}) => {
  let hits = 0;
  let badHeader = false;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/oversize/v1/models")
      return res.end(" ".repeat(2 * 1024 * 1024 + 10));
    if (req.url === "/invalid/v1/models") return res.end("{}");
    if (req.url === "/redirect/v1/models") {
      res.writeHead(302, { Location: "/v1/models" });
      return res.end();
    }
    hits++;
    if (req.headers["x-api-key"] !== "fixture") badHeader = true;
    setTimeout(
      () =>
        res.end(
          JSON.stringify({
            data: [
              { id: "other-registered" },
              { id: "other-registered" },
              { id: "\u001b[1munsafe" },
            ],
          }),
        ),
      125,
    );
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve()),
  );
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string")
      throw new Error("fixture did not bind");
    const baseUrl = "http://127.0.0.1:" + addr.port;
    await withChat(page, async ({ host, profileId, create }) => {
      const { profile } = await host.rpcCall<{ profile: { id: string } }>(
        "provider.upsertProfile",
        {
          name: "Other",
          protocol: "anthropic",
          baseUrl,
          apiKey: "fixture",
          model: "other-default",
        },
      );
      const remote = "inst_api_" + profile.id;
      const catalog = (provider: string, instanceId?: string, refresh = true) =>
        host.rpcCall<Catalog>("agent.listModels", {
          provider,
          instanceId,
          refresh,
        });
      await catalog("claude_code");
      const selected = await catalog("api", "inst_api_" + profileId);
      expect(
        selected.models.every((o) => o.profileId === profileId),
      ).toBeTruthy();
      expect(hits).toBe(0);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => catalog("api", remote, false)),
      );
      expect(hits).toBe(1);
      expect(badHeader).toBe(false);
      for (const result of results)
        expect(result.models.map((m) => m.id)).toEqual([
          "other-default",
          "other-registered",
        ]);
      const { instance: alias } = await host.rpcCall<{
        instance: ProviderInstance;
      }>("provider.upsertInstance", {
        driver: "api",
        name: "Alias",
        apiProfileId: profile.id,
      });
      const { instances } = await host.rpcCall<{
        instances: ProviderInstance[];
      }>("provider.listInstances", { driver: "api" });
      const real = instances.find((i) => i.id === remote);
      expect(real).toBeTruthy();
      await host.rpcCall("provider.upsertInstance", {
        ...real,
        enabled: false,
      });
      await expect(host.rpcCall("provider.upsertInstance", {...real,enabled:true})).rejects.toThrow(/instance changed/);
      await expect(catalog("api", remote)).rejects.toThrow(/disabled/);
      await expect(catalog("api", alias.id)).rejects.toThrow(/disabled/);
      await expect(
        create("Disabled", { profileId: profile.id }),
      ).rejects.toThrow(/disabled/);
      await expect(
        create("Disabled alias", { profileId: "", instanceId: alias.id }),
      ).rejects.toThrow(/disabled/);
      await expect(
        create("Disabled passthrough", {
          provider: "claude_code",
          profileId: profile.id,
        }),
      ).rejects.toThrow(/disabled/);
      expect(
        (await catalog("api")).models.every((o) => o.profileId === profileId),
      ).toBeTruthy();
      await page.reload();
      await page
        .locator(".session-row")
        .getByText("Interaction tests", { exact: true })
        .click();
      const composer = page.getByRole("textbox",{name:"Message",exact:true});
      await expect(page.locator("button.agent-choice")).toContainText("fixture");
      await composer.focus();
      await composer.press("Control+Shift+m");
      const choices = page.locator(".runtime-picker .catalog-items");
      await expect(choices.getByRole("button", { name:"fixture api/Primary",exact:true })).toBeVisible();
      await expect(choices).not.toContainText("other-default");
      for (const [path, message] of [
        ["oversize", "too large"],
        ["invalid", "Invalid"],
        ["redirect", "302"],
      ]) {
        const reply = await host.rpcCall<{ ok: boolean; message: string }>(
          "provider.probeProfileModels",
          {
            baseUrl: baseUrl + "/" + path,
            protocol: "anthropic",
            apiKey: "fixture",
          },
        );
        expect(reply.ok).toBe(false);
        expect(reply.message).toContain(message);
      }
      expect(hits).toBe(1);
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

test("52 · parallel instance catalogs use their exact homes, refresh on disk changes and respect deactivation", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const create = async (name: string) => {
      const configHome = join(host.home, "scope-" + name);
      await mkdir(configHome);
      await writeFile(
        join(configHome, "settings.json"),
        JSON.stringify({ model: name }),
      );
      return (
        await host.rpcCall<{ instance: ProviderInstance }>(
          "provider.upsertInstance",
          { driver: "claude_code", name, configHome },
        )
      ).instance;
    };
    const a = await create("amber");
    const b = await create("blue");
    const read = (instance: ProviderInstance) =>
      host.rpcCall<Catalog>("agent.listModels", {
        provider: "claude_code",
        instanceId: instance.id,
      });
    await expect(read(a)).rejects.toThrow(/separate config/);
    await host.rpcCall("rateLimit.setConfig", { managedEnvsEnabled: true });
    const [left, right] = await Promise.all([read(a), read(b)]);
    expect(left.currentModel).toBe("amber");
    expect(right.currentModel).toBe("blue");
    expect(left.models.some((m) => m.id === "blue")).toBe(false);
    expect(left.models.every((m) => m.instanceId === a.id)).toBe(true);
    await writeFile(
      join(a.configHome!, "settings.local.json"),
      JSON.stringify({ model: "amber-local" }),
    );
    expect((await read(a)).currentModel).toBe("amber-local");
    expect((await read(b)).currentModel).toBe("blue");
    await host.rpcCall("rateLimit.setConfig", { managedEnvsEnabled: false });
    await expect(read(a)).rejects.toThrow(/separate config/);
  });
});
