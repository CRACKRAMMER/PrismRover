import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";

test("127 · switches among assistant editors guard unsaved work and cannot overwrite a newer registration", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    await page.keyboard.press("Control+,");
    await page.getByTestId("settings-group-agents").click();
    const section = page.locator("#settings-cli-agents");
    const button = (name: string) => section.getByRole("button", { name, exact: true });
    await button("Add agent").click();
    const agent = section.getByPlaceholder("my-agent", { exact: true });
    await agent.fill("demo_new");
    await button("Add instance").click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(agent).toHaveValue("demo_new");
    await button("Add instance").click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(agent).toHaveCount(0);
    await section.getByPlaceholder("e.g. Work, Personal").fill("Still typing");
    await section
      .locator("[data-provider=codex]")
      .getByRole("button", { name: "Path", exact: true })
      .click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(section.getByPlaceholder("e.g. Work, Personal")).toHaveValue("Still typing");
    await button("Cancel").click();

    const id = "offline_fixture";
    const data = { id, protocol: "acp", command: "offline-command" };
    await host.rpcCall("agent.saveProvider", { ...data, label: "Before" });
    await button("Rescan").click();
    const row = section.locator("[data-provider=offline_fixture]");
    await row.getByRole("button", { name: "Edit" }).click();
    const name = section.getByPlaceholder("My Agent", { exact: true });
    await name.fill("My version");
    await host.rpcCall("agent.saveProvider", { ...data, label: "Newer version" });
    await button("Save").click();
    await expect(section.getByRole("alert")).toContainText("changed");
    await expect(name).toHaveValue("My version");
    const stored = await host.rpcCall<{ providers: { id: string; label: string }[] }>(
      "agent.listProviders",
    );
    expect(stored.providers.find((p) => p.id === id)?.label).toBe("Newer version");
  });
});
