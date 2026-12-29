import { test, expect } from "@playwright/test";
import type { PolicyRules } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

test("122 · a declined settings transition and a concurrent policy update never lose a local budget edit", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const read = async () => (await host.rpcCall<{ rules: PolicyRules }>("policy.getRules")).rules;
    const initial = await read();
    await page.locator(".side-footer-settings").click();
    await page.getByTestId("settings-group-policy").click();
    const budget = page.getByRole("spinbutton", { name: "Daily budget (USD)" });
    await expect(budget).toBeEnabled();
    await budget.fill("-2");
    await expect(budget).toHaveAttribute("aria-invalid", "true");
    const save = page.getByRole("button", { name: "Save permissions and budget" });
    await expect(save).toBeDisabled();
    await budget.fill("4.5");
    await page.getByTestId("settings-group-appearance").click();
    await page.getByRole("button", { name: "Keep editing" }).click();
    await expect(budget).toHaveValue("4.5");
    await host.rpcCall("usage.setBudget", { dailyBudgetUsd: 5, revision: initial.revision });
    await save.click();
    await expect(page.getByText(/Host settings changed/)).toBeVisible();
    await expect(budget).toHaveValue("4.5");
    expect((await read()).dailyBudgetUsd).toBe(5);
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(budget).toHaveValue("5");
    await page.getByRole("switch", { name: "Pause at the limit" }).click();
    await budget.fill("3");
    await page.getByTestId("settings-group-shortcuts").click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.locator(".settings-center")).toHaveAttribute("data-page", "shortcuts");
    expect(await read()).toMatchObject({
      dailyBudgetUsd: 3,
      pauseOnBudgetExceeded: !initial.pauseOnBudgetExceeded,
      utilityModel: initial.utilityModel,
    });
  });
});

test("122 · host safety changes need a fresh acknowledgement and can be discarded without side effects", async ({
  page,
}) => {
  await withChat(page, async ({ host }) => {
    const read = async () => (await host.rpcCall<{ rules: PolicyRules }>("policy.getRules")).rules;
    const original = await read();
    await page.locator(".side-footer-settings").click();
    await page.getByTestId("settings-group-policy").click();
    const scan = page.getByRole("switch", { name: "Block secret writes" });
    await expect(scan).toHaveAttribute("aria-checked", "true");
    await scan.click();
    const save = page.getByRole("button", { name: "Save permissions and budget" });
    await expect(save).toBeDisabled();
    const ack = page.getByRole("checkbox", { name: /Apply on the host/ });
    await ack.check();
    await expect(save).toBeEnabled();
    await page.getByRole("switch", { name: "Allow desktop control requests" }).click();
    await expect(ack).not.toBeChecked();
    await expect(save).toBeDisabled();
    await page.getByTestId("open-total-usage-btn").click();
    await page.getByRole("button", { name: "Discard changes", exact: true }).last().click();
    await expect(page.getByTestId("usage-workspace")).toBeVisible();
    expect(await read()).toEqual(original);
  });
});
