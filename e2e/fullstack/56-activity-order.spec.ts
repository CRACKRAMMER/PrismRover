import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withChat } from "../fixtures/chat";

test("56 · history preserves interleaved approvals and distinct results across adapter call id reuse", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("BEGIN IMMEDIATE");
      // Replay an existing transcript. New proverd assigns random local ids,
      // so a fresh API turn would never exercise historical id collisions.
      const add = db.prepare(
        "INSERT INTO thread_events (id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?)",
      );
      let seq = 0;
      function seed(id: string, turn: number, kind: string, payload: object) {
        ++seq;
        add.run(
          id,
          seq + 1000,
          threadId,
          turn,
          kind,
          JSON.stringify(payload),
          new Date(1760000000000 + seq * 1000).toISOString(),
        );
      }
      const shared = {
        toolName: "read_file",
        source: "native",
        callId: "duplicate",
      };
      const second = { toolName: "shell", source: "native", callId: "other" };
      const first = (id: string, turn: number) =>
        seed(id, turn, "tool_call", {
          ...shared,
          summary: "inspect",
          filePath: "inventory.txt",
        });
      const cmd = (id: string, turn: number) =>
        seed(id, turn, "tool_call", {
          ...second,
          summary: "verify",
          command: "check stock",
        });
      const finish = (id: string, turn: number) =>
        seed(id, turn, "tool_result", {
          ...second,
          ok: true,
          output: "verified",
        });
      const explain = {
        phase: "agentMessage",
        summary: "Checking the delivery date.",
        content: "Checking the delivery date.",
        durationMs: 0,
      };
      seed("u1", 1, "user_message", {
        text: "Check the inventory and confirm the totals.",
      });
      first("inspect", 1);
      seed("explain", 1, "reasoning", explain);
      seed("permission", 1, "permission_requested", {
        permission: {
          id: "p",
          threadId,
          title: "Verify inventory",
          status: "resolved",
          decision: "allow_once",
        },
      });
      cmd("verify", 1);
      finish("checked", 1);
      seed("late", 1, "tool_result", {
        ...shared,
        ok: false,
        output: "inventory-fetch-rejected",
      });
      seed("a1", 1, "assistant_message", {
        text: "Inventory was unavailable.",
        provider: "api",
        model: "fixture",
      });
      seed("u2", 2, "user_message", { text: "Try the inventory again." });
      first("retry", 2);
      seed("updated", 2, "tool_result", {
        ...shared,
        ok: true,
        output: "inventory-fetch-success",
      });
      cmd("again", 2);
      finish("final", 2);
      seed("a2", 2, "assistant_message", {
        text: "Confirmed after retry.",
        provider: "api",
        model: "fixture",
      });
      db.prepare("UPDATE threads SET turn_count=2 WHERE id=?").run(threadId);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    await page.reload();
    await page
      .locator(".session-row")
      .getByText("Interaction tests", { exact: true })
      .click();
    const timeline = page.locator(".thread-events");
    await expect(timeline).toContainText("Confirmed after retry.");
    const first = timeline.locator('[data-event-id="inspect"]');
    const verify = timeline.locator('[data-event-id="verify"]');
    // The timeline keeps a safe receipt, even for a legacy event with
    // no actionKind. Do not recover the original free-form approval title.
    const approval = timeline.locator(".decision-history");
    await expect(approval).toHaveCount(1);
    await expect(approval).toContainText("Approval");
    await expect(approval).toContainText("Allowed once");
    await expect(timeline).not.toContainText("Verify inventory");
    const explain = timeline.getByText("Checking the delivery date.", {
      exact: true,
    });
    const order = [];
    for (const row of [first, explain, approval, verify]) {
      await expect(row).toBeVisible();
      order.push((await row.boundingBox())!.y);
    }
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const summary = timeline.locator(".process-summary");
    await expect(summary).toHaveCount(1);
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    await first.locator("button[aria-expanded]").first().click();
    await expect(first).toContainText("inventory-fetch-rejected");
    await expect(first).not.toContainText("inventory-fetch-success");
    await page.keyboard.press("Control+f");
    const search = page.getByPlaceholder("Find in thread…");
    await search.fill("inventory-fetch-success");
    const retry = timeline.locator('[data-event-id="retry"]');
    await expect(retry).toContainText("inventory-fetch-success");
    await expect(timeline.locator('[data-event-id="again"]')).toBeVisible();
    await expect(summary).toHaveAttribute("aria-expanded", "true");
    await search.press("Escape");
    await summary.click();
    await expect(summary).toHaveAttribute("aria-expanded", "false");
    if (process.env.PRISM_EVIDENCE)
      await page.screenshot({
        path: join(process.env.PRISM_EVIDENCE, "history.png"),
      });
  });
});
