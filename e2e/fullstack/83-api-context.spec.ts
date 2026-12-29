import { expect, test } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { withChat } from "../fixtures/chat";

test("83 · the actual provider request keeps the latest valid summary and newest whole turns after two long pages", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create }) => {
    const { profile } = await host.rpcCall<{ profile: { id: string } }>(
      "provider.upsertProfile",
      {
        protocol: "openai_compat",
        name: "Limited",
        apiKey: "dummy",
        baseUrl: api.baseUrl,
        model: "fixture",
        contextWindow: 16384,
        maxTokens: 1024,
      },
    );
    const threadId = await create("Long context", { profileId: profile.id });
    const db = new DatabaseSync(join(host.dataDir, "proverd.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000; BEGIN");
      db.prepare("UPDATE threads SET turn_count=315 WHERE id=?").run(threadId);
      const add = db.prepare(
        "INSERT INTO thread_events (id,event_id,thread_id,turn,kind,payload_json,created_at) VALUES (?,0,?,?,?,?,?)",
      );
      let i = 0;
      const append = (turn: number, kind: string, payload: object) =>
        add.run(
          "seed_" + ++i,
          threadId,
          turn,
          kind,
          JSON.stringify(payload),
          new Date().toISOString(),
        );
      append(1, "context_compacted", { summaryMarkdown: "Superseded" });
      append(2, "user_message", { text: "Do not repeat" });
      for (let n = 0; n < 220; n++) append(2, "tool_result", { text: "noise" });
      append(2, "context_rebuilt", {
        summaryMarkdown: "Latest decision 经营口径",
      });
      for (let turn = 3; turn <= 315; turn++) {
        append(turn, "user_message", {
          text: "user-" + turn + " " + "u".repeat(360),
        });
        append(turn, "assistant_message", {
          text: "answer-" + turn + " " + "a".repeat(240),
        });
      }
      append(315, "context_compacted", {
        provider: "codex",
        strategy: "native",
      });
      append(315, "context_rebuilt", {
        reason: "notice only",
        summaryMarkdown: " \t\n ",
      });
      append(315, "context_rebuilt", {
        summaryMarkdown: { text: "not a valid boundary" },
      });
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    await page
      .locator(".session-row")
      .getByText("Long context", { exact: true })
      .click();
    api.enqueue({ kind: "sse_text", chunks: ["Read context."] });
    const box = page.locator(".prompt-box [role=textbox]").first();
    await box.fill("One current request");
    await box.press("Enter");
    await expect.poll(() => api.requests.length).toBe(1);
    const messages = api.requests[0].body.messages as {
      role: string;
      content: string;
    }[];
    const text = messages.map((m) => m.content).join("\n");
    expect(text).toContain("Latest decision 经营口径");
    expect(text).not.toMatch(
      /Superseded|Do not repeat|noise|not a valid boundary/,
    );
    expect(text.match(/One current request/g)).toHaveLength(1);
    expect(messages.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("One current request"),
    });
    expect(messages.at(-2)?.content).toContain("answer-315 ");
    const turns = messages
      .map((m) => /^(user|answer)-(\d+) /.exec(m.content))
      .filter((m) => m != null);
    expect(turns.length).toBeLessThan(200);
    expect(turns.length).toBeGreaterThan(2);
    expect(turns.length % 2).toBe(0);
    for (let n = 0; n < turns.length; n += 2) {
      expect(turns[n]![1]).toBe("user");
      expect(turns[n + 1]![1]).toBe("answer");
      expect(turns[n + 1]![2]).toBe(turns[n]![2]);
    }
    await expect(page.locator(".thread-events")).toContainText(
      "Earlier turns omitted",
    );
    await expect(page.locator(".thread-events")).toContainText("Read context.");
  });
});

test("83 · a request that cannot fit never reaches the provider and a shorter prompt recovers", async ({
  page,
}) => {
  await withChat(page, async ({ api, host, create }) => {
    const { profile } = await host.rpcCall<{ profile: { id: string } }>(
      "provider.upsertProfile",
      {
        protocol: "openai_compat",
        name: "Small window",
        apiKey: "dummy",
        baseUrl: api.baseUrl,
        model: "fixture",
        contextWindow: 8192,
        maxTokens: 512,
      },
    );
    const threadId = await create("Window budget", { profileId: profile.id });
    await page
      .locator(".session-row")
      .getByText("Window budget", { exact: true })
      .click();
    api.enqueue({ kind: "sse_text", chunks: ["Only short request."] });
    const get = async () =>
      (
        await host.rpcCall<{ thread: { status: string } }>("thread.get", {
          threadId,
        })
      ).thread.status;
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Too many details. " + "量".repeat(18000),
    });
    await expect.poll(get).not.toBe("working");
    expect(api.requests).toHaveLength(0);
    await expect(page.locator(".thread-events")).toContainText(
      /context window/i,
    );
    await page
      .locator(".sent-prompt")
      .first()
      .getByLabel("Edit prompt")
      .click();
    const editor = page.locator(".prompt-box [role=textbox]");
    await expect(editor).toContainText("Too many details.");
    await editor.fill("Short prompt");
    await editor.press("Enter");
    await expect(page.locator(".thread-events")).toContainText(
      "Only short request.",
    );
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0].body.max_tokens).toBe(512);
    const body = JSON.stringify(api.requests[0].body.messages);
    expect(body).toContain("Short prompt");
    expect(body).not.toContain("Too many details.");
  });
});

test("83 · a summary survives a second compaction and a restart without duplicating wrappers", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId }) => {
    const idle = () =>
      expect
        .poll(
          async () =>
            (
              await host.rpcCall<{ thread: { status: string } }>("thread.get", {
                threadId,
              })
            ).thread.status,
        )
        .toBe("idle");
    const run = async (text: string, reply: string) => {
      api.enqueue({ kind: "sse_text", chunks: [reply] });
      await host.rpcCall("thread.prompt", { threadId, text });
      await expect(page.locator(".thread-events")).toContainText(reply);
      await idle();
    };
    const compact = async () =>
      (
        await host.rpcCall<{ record: { summaryMarkdown: string } }>(
          "context.compact",
          { threadId },
        )
      ).record.summaryMarkdown;
    await run("Keep decision A615", "Accepted A615.");
    expect(await compact()).toContain("Keep decision A615");
    await run("Add requirement B341", "Accepted B341.");
    expect(await compact()).toContain("Keep decision A615");
    await host.rpcCall("thread.restart", { threadId, preserveSummary: true });
    await run("Recall both", "Both retained.");
    const body = JSON.stringify(api.requests.at(-1)?.body.messages);
    for (const part of [
      "Keep decision A615",
      "Accepted A615.",
      "Add requirement B341",
      "Accepted B341.",
      "Recall both",
      "Compacted Session Context",
    ]) {
      expect(body.split(part)).toHaveLength(2);
    }
  });
});

test("83 · active prompts cannot be compacted and a late utility response cannot hide a newer turn", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, threadId, profileId }) => {
    const compact = () => host.rpcCall("context.compact", { threadId });
    let finish!: () => void;
    const waitBeforeFinish = new Promise<void>((r) => (finish = r));
    api.enqueue({
      kind: "sse_text",
      chunks: ["Waiting turn."],
      waitBeforeFinish,
    });
    await host.rpcCall("thread.prompt", { threadId, text: "Initial question" });
    try {
      await expect.poll(() => api.requests.length).toBe(1);
      await expect(compact()).rejects.toThrow(/finish|working|busy/i);
    } finally {
      finish();
    }
    const idle = () =>
      expect
        .poll(
          async () =>
            (
              await host.rpcCall<{ thread: { status: string } }>("thread.get", {
                threadId,
              })
            ).thread.status,
        )
        .toBe("idle");
    await idle();
    await host.rpcCall("usage.setBudget", { compactionProfileId: profileId });
    let release!: () => void;
    const waitBeforeReply = new Promise<void>((r) => (release = r));
    api.enqueue({
      kind: "json",
      body: { choices: [{ message: { content: "Stale summary A542" } }] },
      waitBeforeReply,
    });
    const result = compact().then(
      () => "",
      (e) => String(e),
    );
    try {
      await expect.poll(() => api.requests.length).toBe(2);
      api.enqueue({ kind: "sse_text", chunks: ["Fresh update C331."] });
      await host.rpcCall("thread.prompt", {
        threadId,
        text: "Important new turn",
      });
      await expect(page.locator(".thread-events")).toContainText(
        "Fresh update C331.",
      );
      await idle();
    } finally {
      release();
    }
    expect(await result).toMatch(/changed|stale/i);
    expect(await host.rpcCall("context.status", { threadId })).toMatchObject({
      compactionsCount: 0,
    });
    api.enqueue({ kind: "sse_text", chunks: ["Continuing."] });
    await host.rpcCall("thread.prompt", { threadId, text: "Confirm" });
    await expect(page.locator(".thread-events")).toContainText("Continuing.");
    const body = JSON.stringify(api.requests.at(-1)?.body.messages);
    expect(body).toContain("Fresh update C331.");
    expect(body).not.toContain("Stale summary A542");
  });
});

test("83 · starting over invalidates both cached suggestions and utility excerpts, including a request for a fresh title", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, profileId }) => {
    const threadId = await create("Old subject B551");
    const poll = () =>
      host
        .rpcCall<{ thread: { status: string } }>("thread.get", { threadId })
        .then((r) => r.thread.status);
    api.enqueue({ kind: "sse_text", chunks: ["Old response B550"] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Previous request B549",
    });
    await expect.poll(poll).toBe("idle");
    await host.rpcCall("usage.setBudget", {
      utilityModel: {
        mode: "api",
        profileId,
        provider: "api",
        model: "fake-e2e-model",
        promptPredictionEnabled: true,
        autoTitleEnabled: false,
      },
    });
    const predict = () =>
      host.rpcCall<{ suggestion: string; cached: boolean }>(
        "thread.predictPrompt",
        { threadId, useModel: true },
      );
    const title = () =>
      host.rpcCall<{ updated: boolean }>("thread.summarizeTitle", {
        threadId,
        force: true,
      });
    api.setHandler(() => ({
      kind: "sse_text",
      chunks: [
        JSON.stringify({
          suggestion: "Previous advice B552",
          title: "Stale B553",
        }),
      ],
    }));
    expect((await predict()).suggestion).toBe("Previous advice B552");
    expect((await predict()).cached).toBe(true);
    await host.rpcCall("thread.restart", { threadId, preserveSummary: false });
    const prior = api.requests.length;
    expect((await predict()).suggestion).toBe("");
    expect((await title()).updated).toBe(false);
    expect(api.requests).toHaveLength(prior);
    api.setHandler((req) =>
      JSON.stringify(req.body).includes("suggestion")
        ? {
            kind: "sse_text",
            chunks: [JSON.stringify({ suggestion: "New advice C631" })],
          }
        : { kind: "sse_text", chunks: ["New response C630"] },
    );
    await host.rpcCall("thread.prompt", { threadId, text: "New request C629" });
    await expect.poll(poll).toBe("idle");
    expect((await predict()).suggestion).toBe("New advice C631");
    const snippet = JSON.stringify(api.requests.at(-1)?.body.messages);
    expect(snippet).toContain("New request C629");
    expect(snippet).not.toMatch(/B549|B550|B551|B552/);
  });
});

test("83 · a delayed forced title cannot rename over a newer manual edit", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, profileId }) => {
    const threadId = await create("Title being edited");
    api.enqueue({ kind: "sse_text", chunks: ["February data."] });
    await host.rpcCall("thread.prompt", { threadId, text: "Report February." });
    const state = () =>
      host
        .rpcCall<{
          thread: { title: string; status: string };
        }>("thread.get", { threadId })
        .then((r) => r.thread);
    await expect.poll(async () => (await state()).status).toBe("idle");
    await host.rpcCall("thread.rename", {
      threadId,
      title: "First manual title",
    });
    await host.rpcCall("usage.setBudget", {
      utilityModel: {
        mode: "api",
        profileId,
        provider: "api",
        model: "fake-e2e-model",
        autoTitleEnabled: true,
      },
    });
    const prior = api.requests.length;
    let release!: () => void;
    const waitBeforeReply = new Promise<void>((r) => {
      release = r;
    });
    api.enqueue({
      kind: "json",
      body: {
        choices: [
          { message: { content: JSON.stringify({ title: "Too late" }) } },
        ],
      },
      waitBeforeReply,
    });
    const title = host.rpcCall<{ updated: boolean }>("thread.summarizeTitle", {
      threadId,
      force: true,
    });
    try {
      await expect.poll(() => api.requests.length).toBe(prior + 1);
      await host.rpcCall("thread.rename", {
        threadId,
        title: "Second manual title",
      });
    } finally {
      release();
    }
    expect((await title).updated).toBe(false);
    expect((await state()).title).toBe("Second manual title");
  });
});

test("83 · an unselected utility destination, spent budget or 429 cannot borrow the chat or compaction endpoint", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, profileId }) => {
    const threadId = await create("Auxiliary tasks");
    api.enqueue({ kind: "sse_text", chunks: ["July sales figures."] });
    await host.rpcCall("thread.prompt", { threadId, text: "Summarize July" });
    await expect
      .poll(() =>
        host
          .rpcCall<{ thread: { status: string } }>("thread.get", { threadId })
          .then((v) => v.thread.status),
      )
      .toBe("idle");
    const before = api.requests.length;
    const utility = {
      mode: "api",
      profileId,
      provider: "api",
      model: "fixture",
      autoTitleEnabled: false,
      promptPredictionEnabled: true,
    };
    const settings = (changes: object) =>
      host.rpcCall("usage.setBudget", changes);
    const predict = () =>
      host.rpcCall<{ source: string }>("thread.predictPrompt", {
        threadId,
        useModel: true,
      });
    const title = () =>
      host.rpcCall<{ source: string }>("thread.summarizeTitle", {
        threadId,
        force: true,
      });
    const compact = () =>
      host.rpcCall<{ record: { strategy: string } }>("context.compact", {
        threadId,
      });
    await settings({
      compactionProfileId: profileId,
      utilityModel: { ...utility, profileId: "" },
    });
    expect((await predict()).source).toBe("local");
    expect(api.requests).toHaveLength(before);
    await settings({
      utilityModel: utility,
      dailyBudgetUsd: 1e-10,
      pauseOnBudgetExceeded: true,
    });
    expect((await predict()).source).toBe("local");
    expect((await title()).source).toBe("local");
    expect((await compact()).record.strategy).toBe("l2_structured_fallback");
    expect(api.requests).toHaveLength(before);
    await settings({ dailyBudgetUsd: 10 });
    api.enqueue({ kind: "sse_text", chunks: ["August figures."] });
    await host.rpcCall("thread.prompt", { threadId, text: "Summarize August" });
    await expect
      .poll(() =>
        host
          .rpcCall<{ thread: { status: string } }>("thread.get", { threadId })
          .then((v) => v.thread.status),
      )
      .toBe("idle");
    api.enqueue({ kind: "rate_limit_429", retryAfterSec: 90 });
    expect((await predict()).source).toBe("local");
    expect(api.requests).toHaveLength(before + 2);
    expect((await title()).source).toBe("local");
    expect((await compact()).record.strategy).toBe("l2_structured_fallback");
    expect(api.requests).toHaveLength(before + 2);
  });
});

test("83 · changing utility targets invalidates an in-flight response and cached suggestion", async ({
  page,
}) => {
  await withChat(page, async ({ host, api, create, profileId }) => {
    const threadId = await create("Target changed");
    api.enqueue({ kind: "sse_text", chunks: ["Candidate options."] });
    await host.rpcCall("thread.prompt", {
      threadId,
      text: "Make a suggestion",
    });
    await expect
      .poll(() =>
        host
          .rpcCall<{ thread: { status: string } }>("thread.get", { threadId })
          .then((v) => v.thread.status),
      )
      .toBe("idle");
    await host.rpcCall("usage.setBudget", {
      utilityModel: {
        mode: "api",
        profileId,
        provider: "api",
        model: "fixture",
        autoTitleEnabled: false,
        promptPredictionEnabled: true,
      },
    });
    const predict = () =>
      host.rpcCall<{ suggestion: string; source: string }>(
        "thread.predictPrompt",
        { threadId, useModel: true },
      );
    const prior = api.requests.length;
    let release!: () => void;
    const waitBeforeReply = new Promise<void>((done) => {
      release = done;
    });
    api.enqueue({
      kind: "json",
      waitBeforeReply,
      body: {
        choices: [
          {
            message: {
              content: JSON.stringify({ suggestion: "Outdated result 124" }),
            },
          },
        ],
      },
    });
    const pending = predict();
    try {
      await expect.poll(() => api.requests.length).toBe(prior + 1);
      await host.rpcCall("usage.setBudget", {
        utilityModel: { mode: "local" },
      });
    } finally {
      release();
    }
    expect((await pending).suggestion).not.toContain("Outdated result 124");
    expect((await predict()).source).toBe("local");
    expect(api.requests).toHaveLength(prior + 1);
  });
});
