import { test, expect } from "@playwright/test";
import { withChat } from "../fixtures/chat";

const fence = "\u0060".repeat(3);
const step = {
  id: "city",
  prompt: "Which city?",
  allowCustom: false,
  options: [
    { id: "a", label: "East" },
    { id: "b", label: "West" },
  ],
};

test("87 · a table and a code block render while a split question is private, then only its separate card remains", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    let finish!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => (finish = r));
    const stream = page.locator(".streaming-reply");
    const timeline = page.locator(".thread-events");
    const prefix =
      "**报价 📎**\n\n|站点|金额|\n|---|---|\n|北京|12|\n\n" +
      fence +
      "ts\nconst result = 42;\n" +
      fence +
      "\n\n";
    const block = fence + "grill-me-questions\n" + JSON.stringify([step]);
    api.enqueue({
      kind: "sse_text",
      chunks: [prefix + block.slice(0, -5), block.slice(-5), "\n" + fence],
      waitBeforeFinish,
    });
    try {
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "Review the table",
        grillMe: true,
        mode: "plan",
      });
      await expect(stream.locator("strong")).toHaveText("报价 📎");
      await expect(stream.locator("td").first()).toHaveText("北京");
      await expect(stream.locator("pre")).toContainText("const result");
      await expect(stream).not.toContainText(
        /Which city|grill-me-questions|allowCustom|�/,
      );
      await expect(page.locator(".decision-question")).toHaveCount(0);
    } finally {
      finish();
    }
    await expect(page.locator(".decision-question")).toContainText(
      "Which city?",
    );
    await expect(timeline).not.toContainText(
      /grill-me-questions|allowCustom|�/,
    );
    await expect(timeline.locator("table").first()).toContainText("北京");
    await page
      .locator(".decision-body")
      .getByRole("button", { name: "Skip" })
      .click();
    await expect(page.locator(".decision-question")).toHaveCount(0);
    await page.reload();
    await expect(timeline).toContainText("报价 📎");
    await expect(timeline).not.toContainText(
      /allowCustom|grill-me-questions|�/,
    );
    expect(api.requests).toHaveLength(1);
  });
});

test("87 · quoted examples are inert, broken control blocks never strand the session or become a plan", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const send = async (message: string, text: string, grillMe = false) => {
      api.enqueue({ kind: "sse_text", chunks: [message] });
      await host.rpcCall("thread.prompt", {
        threadId,
        text,
        grillMe,
        mode: grillMe ? "plan" : "execute",
      });
    };
    const timeline = page.locator(".thread-events");
    const block =
      fence + "prover-question\n" + JSON.stringify(step) + "\n" + fence;
    await send(
      "Example follows.\n" +
        fence +
        "\u0060md\n" +
        block +
        "\n" +
        fence +
        "\u0060",
      "Example",
    );
    await expect(timeline).toContainText("Example follows.");
    const idle = async () => {
      await expect
        .poll(
          () =>
            host
              .rpcCall<{
                thread: { status: string };
              }>("thread.get", { threadId })
              .then((x) => x.thread.status),
          { timeout: 3000 },
        )
        .toBe("idle");
      expect(await host.rpcCall("question.list")).toMatchObject({
        questions: [],
      });
    };
    await idle();
    await expect(timeline.locator("pre")).toContainText("Which city?");
    await send(
      "Short reply.\n\n" +
        fence +
        'prover-question\n{"prompt":"unfinished","options":[',
      "Unfinished",
      true,
    );
    await expect(timeline).toContainText("Short reply.");
    await idle();
    await expect(timeline).not.toContainText("unfinished");
    await expect(timeline).toContainText("No answer is pending.");
    const many =
      fence +
      "prover-questions\n" +
      JSON.stringify([step, step]) +
      "\n" +
      fence;
    await send(
      "Missing IDs.\n\n1. Wait\n2. Reply\n\n" + many,
      "Duplicated items",
      true,
    );
    await expect(timeline).toContainText("Missing IDs.");
    await idle();
    await expect(timeline.getByText(/No answer is pending\./)).toHaveCount(2);
    await expect(page.getByTestId("plan-document-view")).toHaveCount(0);
    await send("WORK_RESUMED", "Continue");
    await expect(timeline).toContainText("WORK_RESUMED");
  });
});

test("87 · impossible native questions are rejected before they create a waiter", async ({
  page,
}) => {
  await withChat(page, async ({ host, threadId }) => {
    for (const questions of [
      [],
      [step, step],
      [{ ...step, prompt: "  " }],
      [{ ...step, options: [step.options[0], step.options[0]] }],
    ]) {
      const result = host
        .rpcCall("question.ask", { threadId, title: "Check", questions })
        .then(
          () => "accepted",
          () => "rejected",
        );
      await expect
        .poll(
          async () =>
            Promise.race([
              result,
              host
                .rpcCall<{ questions: unknown[] }>("question.list")
                .then((r) => (r.questions.length ? "blocked" : "waiting")),
            ]),
          { timeout: 1800 },
        )
        .toBe("rejected");
      expect(await host.rpcCall("question.list")).toMatchObject({
        questions: [],
      });
    }
  });
});
