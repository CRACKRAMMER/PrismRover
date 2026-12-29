import { expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RpcResult } from "../../packages/protocol/schema";
import { withChat } from "../fixtures/chat";

test("67 · large reviews keep a bounded list, load by selection and validate each queued file", async ({
  page,
}) => {
  test.setTimeout(55000);
  await withChat(page, async ({ host, repoPath, api }) => {
    const {
      worktrees: [wt],
    } = await host.rpcCall<RpcResult<"worktree.list">>("worktree.list");
    const folder = join(repoPath, "delta");
    await mkdir(folder);
    const name = (i: number) => "part " + String(i).padStart(3, "0") + ".txt";
    const count = 152;
    await Promise.all(
      Array.from({ length: count }, (_, i) =>
        writeFile(
          join(folder, name(i)),
          "value-of-" + String(i).padStart(3, "0") + "\n",
        ),
      ),
    );
    await writeFile(join(folder, "large.txt"), "huge-row\n".repeat(6001));
    const diff = await host.rpcCall<RpcResult<"git.diff">>("git.diff", {
      worktreeId: wt.id,
    });
    expect(diff.files).toHaveLength(count + 1);
    expect(
      diff.files.every(
        (f) =>
          f.preview === "deferred" &&
          !f.hunks.length &&
          !f.reviewRevision &&
          !f.rawPatch,
      ),
    ).toBe(true);
    expect(JSON.stringify(diff)).not.toContain("value-of-");
    await page.getByRole("button", { name: /^Diff/ }).first().click();
    const list = page.getByTestId("review-files");
    const field = list.getByRole("searchbox", { name: "Filter files" });
    const row = (i: number) =>
      list.getByText("delta/" + name(i), { exact: true });
    const select = async (i: number) => {
      await field.fill(name(i));
      await field.press("Enter");
    };
    const active = list.locator('[aria-current="true"]');
    const line = (s: string) =>
      page.getByRole("button").filter({ hasText: s }).first();
    await expect(field).toBeVisible();
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "exceeds the inline review limit" }),
    ).toBeVisible();
    await expect(list.locator(".review-select-file")).toHaveCount(80);
    await list.getByRole("button", { name: "Next page" }).click();
    await row(92).click();
    await expect(line("value-of-092")).toBeVisible();
    await active.press("ArrowDown");
    await expect(active).toContainText(name(93));
    await expect(line("value-of-093")).toBeVisible();
    await expect(line("value-of-092")).toHaveCount(0);
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "review-files.png"),
        animations: "disabled",
      });
    const pending = page.getByTestId("inline-queue");
    for (const n of [100, 143]) {
      await select(n);
      await expect(active).toContainText(name(n));
      await line("value-of-" + n).click();
      await page
        .getByPlaceholder(/Describe the fix for this line/)
        .fill("Please inspect " + n);
      await page
        .getByRole("button", { name: "Queue for Batch", exact: true })
        .click();
    }
    await expect(pending).toContainText("2 comments");
    api.enqueue({ kind: "sse_text", chunks: ["Accepted large review"] });
    await pending.getByRole("button", { name: "Send batch" }).click();
    await expect(
      page.getByText("Accepted large review", { exact: true }),
    ).toBeVisible();
    const messages = JSON.stringify(api.requests.at(-1)?.body.messages);
    for (const n of [100, 143])
      expect(messages).toContain("Please inspect " + n);
    expect(messages).not.toContain("huge-row");
    expect(messages).not.toContain("value-of-093");
  });
});

test("67 · selecting a file in a large past turn never reads the live checkout", async ({
  page,
}) => {
  await withChat(page, async ({ api, repoPath, host, threadId }) => {
    const box = page.locator(".prompt-box [role=textbox]");
    await writeFile(join(repoPath, "long.txt"), "long-line\n".repeat(7000));
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        writeFile(join(repoPath, "f" + i + ".md"), "item " + i),
      ),
    );
    api.enqueue(
      {
        kind: "sse_tool_call",
        id: "note",
        name: "edit_file",
        args: {
          path: "readme-review.txt",
          content: "Saved during checkpoint\n",
        },
      },
      { kind: "sse_text", chunks: ["Complete"] },
    );
    await box.fill("Write the release note");
    await box.press("Enter");
    const summary = page.locator(".turn-review .turn-summary");
    await expect(summary).toBeVisible();
    const {
      checkpoints: [cp],
    } = await host.rpcCall<RpcResult<"checkpoint.list">>("checkpoint.list", {
      threadId,
    });
    await writeFile(
      join(repoPath, "readme-review.txt"),
      "Local version after turn\n",
    );
    const snapshot = await host.rpcCall<RpcResult<"checkpoint.diff">>(
      "checkpoint.diff",
      { checkpointId: cp.id },
    );
    expect(snapshot.files).toHaveLength(102);
    expect(snapshot.files.every((file) => file.preview === "deferred")).toBe(
      true,
    );
    await summary.getByRole("button", { name: /files changed/ }).click();
    await expect(page.locator(".turn-details .turn-file")).toHaveCount(25);
    await page.getByRole("button", { name: "Review all 102 files" }).click();
    const files = page.getByTestId("review-files");
    const search = files.getByRole("searchbox");
    await search.fill("review.txt");
    await search.press("Enter");
    await expect(
      page.getByText("Saved during checkpoint", { exact: false }).first(),
    ).toBeVisible();
    await expect(
      page.getByText("Local version after turn", { exact: false }),
    ).toHaveCount(0);
    await expect(
      files.getByRole("button", { name: "Stage", exact: true }),
    ).toHaveCount(0);
    await search.fill("long.txt");
    await search.press("Enter");
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "exceeds the inline review limit" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Open working file" }),
    ).toHaveCount(0);
  });
});
