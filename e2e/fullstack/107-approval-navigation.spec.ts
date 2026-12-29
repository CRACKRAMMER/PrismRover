import { expect, test } from "@playwright/test";
import { withChat } from "../fixtures/chat";
import type { RpcResult } from "../../packages/protocol/schema";

for (const entry of ["mobile banner", "Home inspector"]) {
  test(
    "107 · the " +
      entry +
      " navigates to the exact pending request without a shortcut to grant access",
    async ({ page }) => {
      await withChat(page, async ({ host, create }) => {
        const mobile = entry === "mobile banner";
        await page.setViewportSize(
          mobile ? { width: 390, height: 760 } : { width: 1550, height: 940 },
        );
        if (!mobile) {
          const plus = page.getByRole("button", {
            name: "Open tab",
            exact: true,
          });
          if (!(await plus.isVisible()))
            await page
              .locator(".tool-links button")
              .filter({ hasText: /^Files$/ })
              .first()
              .click();
          await plus.click();
          await page.getByRole("menuitem", { name: /Home/ }).click();
        }
        const id = await create("Confirm file access");
        const editor = page.locator(".prompt-box [role=textbox]").first();
        await editor.fill("Keep this draft here");
        const pending = () =>
          host
            .rpcCall<
              RpcResult<"permission.list">
            >("permission.list", { threadId: id, status: "pending" })
            .then((r) => r.permissions);
        const ask = (label: string) =>
          host.rpcCall(
            "permission.request",
            { threadId: id, toolName: "Edit", input: { path: label + ".md" } },
            60000,
          );
        const one = ask("Receipts");
        await expect.poll(pending).toHaveLength(1);
        const two = ask("OverviewReport");
        try {
          await expect.poll(pending).toHaveLength(2);
          const surface = mobile
            ? page
            : page
                .locator("section")
                .filter({ has: page.getByText("Needs you", { exact: true }) })
                .last();
          const second = surface
            .getByRole("button", { name: /OverviewReport\.md/ })
            .first();
          if (mobile) {
            await page
              .getByRole("button", { name: "Next", exact: true })
              .click();
          }
          await expect(second).toBeVisible();
          await expect(
            page.getByRole("button", { name: /^(Allow|Allow once|Deny)$/i }),
          ).toHaveCount(0, { timeout: 2000 });
          if (mobile) await expect(second).toContainText("Review");
          await second.click();
          const card = page.locator(".decision-card");
          await expect(card).toContainText("OverviewReport.md", {
            timeout: 3200,
          });
          await expect(card).not.toContainText("Receipts.md");
          await expect(
            page.getByRole("button", { name: /^allow once$/i }),
          ).toHaveCount(1);
          expect(await pending()).toHaveLength(2);
          await card.getByRole("button", { name: /^allow once$/i }).click();
          await expect(two).resolves.toMatchObject({ allowed: true });
          await expect(card).toContainText("Receipts.md");
          expect(await pending()).toHaveLength(1);
          if (mobile)
            await page
              .getByRole("button", {
                name: "Return to conversation",
                exact: true,
              })
              .click();
          else await page.getByTitle("Return to Interaction tests").click();
          await expect(editor).toHaveText("Keep this draft here");
        } finally {
          for (const item of await pending())
            await host.rpcCall("permission.resolve", {
              permissionId: item.id,
              decision: "deny",
            });
          await Promise.all([one, two]);
        }
      });
    },
  );
}
