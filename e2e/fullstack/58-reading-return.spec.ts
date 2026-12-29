import { test, expect } from "@playwright/test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withChat } from "../fixtures/chat";

test("58 · returning to virtualized history keeps the old message, expansion and selection, with unread work below", async ({
  page,
}) => {
  await withChat(page, async ({ host, create, threadId, api }) => {
    await create("Another conversation");
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("BEGIN IMMEDIATE");
      const seq = db.prepare(
        "INSERT INTO events (stream,method,payload,created_at) VALUES(?,'thread.event','{}',?)",
      );
      const add = db.prepare(
        "INSERT INTO thread_events(id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES(?,?,?,?,?,?,?)",
      );
      let tick = 0;
      function event(turn: number, kind: string, payload: object) {
        const date = new Date(1760000000000 + ++tick * 1000).toISOString();
        const id = seq.run("thread:" + threadId, date).lastInsertRowid;
        add.run(
          "seed-" + tick,
          id,
          threadId,
          turn,
          kind,
          JSON.stringify(payload),
          date,
        );
      }
      for (let i = 1; i <= 55; i++) {
        event(i, "user_message", { text: "Question " + i });
        if (i === 8)
          for (const callId of ["first", "second"]) {
            const base = { callId, toolName: "read_file", source: "native" };
            event(i, "tool_call", { ...base, summary: "Inspect " + callId });
            event(i, "tool_result", {
              ...base,
              ok: true,
              output: "Viewed " + callId,
            });
          }
        event(i, "assistant_message", {
          text: "Chapter " + i + " — " + "Public report text. ".repeat(20),
          provider: "api",
          model: "fixture",
        });
      }
      db.prepare("UPDATE threads SET turn_count=55 WHERE id=?").run(threadId);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const to = (title: string) =>
      page.locator(".session-row").getByText(title, { exact: true }).click();
    await page.reload();
    await to("Interaction tests");
    const stream = page.locator(".thread-events");
    await expect(stream).toContainText("Chapter 55");
    const line = stream.locator('[data-turn-key="turn-8"]');
    await expect(line).toHaveCount(0);
    await stream.focus();
    await page.keyboard.press("Control+f");
    const search = page.getByPlaceholder("Find in thread…");
    await search.fill("Viewed second");
    await expect(line).toContainText("Viewed second");
    await search.press("Escape");
    await expect(line).toBeInViewport();
    const old = line.locator(".chat-call").last();
    await expect(
      old.getByRole("button", { name: /Inspect second/ }),
    ).toHaveAttribute("aria-expanded", "true");
    const offset = () =>
      old.evaluate(
        (el) =>
          el.getBoundingClientRect().top -
          el.closest(".thread-events")!.getBoundingClientRect().top,
      );
    const before = await offset();
    await to("Another conversation");
    await expect(stream).toHaveCount(0);
    api.enqueue({ kind: "sse_text", chunks: ["New message while away."] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Continue in background",
      mode: "execute",
    });
    await expect
      .poll(
        async () =>
          (
            await host.rpcCall<{ thread: { status: string } }>("thread.get", {
              threadId,
            })
          ).thread.status,
      )
      .toBe("idle");
    await to("Interaction tests");
    await expect(line).toBeInViewport();
    await expect(line).toContainText("Viewed second");
    await expect
      .poll(async () => Math.abs((await offset()) - before))
      .toBeLessThan(10);
    const jump = page.getByRole("button", { name: "Jump to bottom" });
    await expect(jump).toBeVisible();
    await jump.click();
    await expect(stream.getByText("New message while away.")).toBeInViewport();
    await to("Another conversation");
    await to("Interaction tests");
    await expect(stream.getByText("New message while away.")).toBeInViewport();
  });
});
