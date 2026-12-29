// Run from the repo root after building apps/web. Set PROVERD and PLAYWRIGHT_PATH.
import { createRequire } from "node:module";
import { preview } from "vite";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";

const { chromium } = createRequire(import.meta.url)(
  process.env.PLAYWRIGHT_PATH || "playwright",
);
const home = await mkdtemp(join(tmpdir(), "rover-codex-chat-"));
const env = {
  HOME: home,
  TMPDIR: tmpdir(),
  PATH: process.env.PATH,
  PRISM_ROVER_CONFIG_DIR: join(home, "config"),
  PRISM_ROVER_DATA_DIR: join(home, "data"),
};
// Explicit opt-in uses the installed Codex login and incurs real model usage.
const live = process.env.PRISM_LIVE_CODEX === "1";
env.CODEX_HOME = live
  ? process.env.CODEX_HOME || join(process.env.HOME, ".codex")
  : home;
// Local Responses fixture for the installed Codex TUI. Use a temporary home,
// private working tree and synthetic data, with no model credentials.
const path = join(home, "repo");
let requested = false;
const api = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/responses") {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = "";
  for await (const data of req) body += data;
  const followup = body.includes("继续检查");
  if (!requested && body.includes("这是什么项目")) {
    requested = true;
    await writeFile(join(path, "README.md"), "test\n一行新的说明\n");
  }
  const text = followup
    ? "后续检查已完成。"
    : "这是一个演示项目，已更新说明文档。\n\n\x60\x60\x60prover-question\n" +
      JSON.stringify({
        prompt: "继续检查文档吗？",
        options: [{ id: "yes", label: "检查文档" }],
      }) +
      "\n\x60\x60\x60";
  res.setHeader("Content-Type", "text/event-stream");
  for (const data of [
    { type: "response.created", response: { id: "resp_chat" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_chat",
        usage: { input_tokens: 10, output_tokens: 8, total_tokens: 18 },
      },
    },
  ])
    res.write("data: " + JSON.stringify(data) + "\n\n");
  res.end();
});
if (!live) {
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  await writeFile(
    join(home, "config.toml"),
    `model_provider="fixture"
model="gpt-5"
check_for_update_on_startup=false
[model_providers.fixture]
name="Fixture"
base_url="http://127.0.0.1:${api.address().port}/v1"
wire_api="responses"
[projects.${JSON.stringify(path)}]
trust_level="trusted"
`,
  );
}
const daemon = spawn(
  resolve(process.env.PROVERD || "bin/proverd"),
  ["--direct-only", "--listen", "127.0.0.1:0"],
  { cwd: home, env, stdio: "ignore" },
);
let browser, server, ws;
try {
  let runtime;
  for (let i = 0; i < 100 && !runtime; i++) {
    try {
      runtime = JSON.parse(
        await readFile(join(home, "data", "daemon.json"), "utf8"),
      );
    } catch {
      await delay(100);
    }
  }
  assert(runtime?.authToken);
  const url = new URL(runtime.localWsUrl);
  url.searchParams.set("token", runtime.authToken);
  ws = new WebSocket(url);
  await once(ws, "open");
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((ok, fail) => {
      const req = ++id;
      const listener = ({ data }) => {
        const reply = JSON.parse(data);
        if (reply.id !== req) return;
        ws.removeEventListener("message", listener);
        if (reply.error) fail(Error(reply.error.message));
        else ok(reply.result);
      };
      ws.addEventListener("message", listener);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: req, method, params }));
    });
  execFileSync("git", ["init", "-q", "-b", "main", "repo"], { env, cwd: home });

  await writeFile(
    join(path, "README.md"),
    live
      ? "# RoverNotes\nA local notes application for developers.\n"
      : "test\n",
  );
  execFileSync("git", ["add", "README.md"], { env, cwd: path });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "test",
    ],
    { env, cwd: path },
  );
  await call("repo.add", { path });
  const { worktrees } = await call("worktree.list");
  const { thread } = await call("thread.create", {
    provider: "codex",
    title: "项目检查",
    worktreeId: worktrees[0].id,
    model: live ? "gpt-6-luna" : "gpt-5",
    policy: "auto",
  });
  server = await preview({
    root: resolve("apps/web"),
    preview: { host: "127.0.0.1", port: 0 },
    logLevel: "error",
  });
  browser = await chromium.launch({ headless: true });
  const errors = [];
  const page = await browser.newPage({
    viewport: { width: 1366, height: 850 },
    locale: "zh-CN",
  });
  page.setDefaultTimeout(live ? 90000 : 12500);
  await page.context().grantPermissions(["clipboard-write", "clipboard-read"]);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.addInitScript(({ localHttpUrl, authToken }) => {
    localStorage.setItem("prismrover.locale", "zh");
    localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
    localStorage.setItem("prismrover.secure.token.primary", JSON.stringify({ url: localHttpUrl, token: authToken }));
  }, runtime);
  try {
    await page.goto(
      server.resolvedUrls.local[0] +
        "?token=" +
        encodeURIComponent(runtime.authToken),
    );
    const box = page.locator(".prompt-box [role=textbox]");
    const shot = async (name) => {
      if (process.env.ROVER_SNAPSHOTS)
        await page.screenshot({
          path: resolve(process.env.ROVER_SNAPSHOTS, name + ".png"),
        });
    };
    await page.getByText("项目检查", { exact: true }).first().click();
    await box.pressSequentially("+ ");
    await box.locator("li").waitFor();
    await box.press("Backspace");
    assert.equal((await box.innerText()).trim(), "");
    assert.equal(await box.locator("li").count(), 0);
    await box.fill(
      live
        ? "这是什么项目？先读取 README.md 再用中文问一个设计问题。 "
        : "这是什么项目 ",
    );
    await box.press("End");
    await page.keyboard.type("/");
    await page.getByRole("listbox").waitFor();
    const rect = await page.getByRole("listbox").boundingBox();
    const input = await page.locator(".prompt-box").boundingBox();
    assert(rect.y >= 0 && rect.y + rect.height <= input.y - 5);
    await shot("codex-inline");
    await page.keyboard.type("grill-me");
    await page.getByRole("option", { name: "/grill-me" }).click();
    assert.equal(requested, false);
    await box.press("Enter");
    if (live)
      await page.getByRole("button", { name: /^跳过/ }).first().waitFor();
    else
      await page
        .getByText("继续检查文档吗？", { exact: true })
        .first()
        .waitFor();
    await shot("codex-question");
    await page.getByRole("button", { name: /^跳过/ }).click();
    await box.fill("先保留这份草稿");
    const prompt = page.locator(".sent-prompt").first();
    await prompt.getByLabel("复制").click();
    assert.match(
      await page.evaluate(() => navigator.clipboard.readText()),
      /这是什么项目.*grill-me/,
    );
    await prompt.getByLabel("重新编辑").click();
    await box.locator("[data-rover-ref]").waitFor();
    assert.match(await box.innerText(), /这是什么项目/);
    await shot("codex-edit");
    await page.getByRole("button", { name: "取消编辑" }).click();
    await page.waitForFunction(() =>
      document
        .querySelector(".prompt-box [role=textbox]")
        ?.innerText.includes("先保留这份草稿"),
    );
    if (live) {
      await page.locator(".process-summary").first().click();
      await page.locator(".chat-call button").first().click();
      await page.locator(".chat-call pre").first().waitFor();
      await shot("codex-process");
      await page.locator(".process-summary").first().click();
      await page.evaluate(() => {
        const observer = new MutationObserver(() => {
          const el = document.querySelector(".streaming-reply strong");
          if (el) {
            window.sawLiveMarkdown = true;
            observer.disconnect();
          }
        });
        observer.observe(document.querySelector(".thread-events"), {
          subtree: true,
          childList: true,
        });
      });
      await box.fill(
        "结束访谈。用 apply_patch 在 README.md 末尾添加一行 RoverReady，不加空行。只改这个文件。回复开头请用 Markdown 加粗「变更摘要」，随后用三个要点说明变更原因、改动和验证方式，每条一句话。",
      );
      await box.press("Enter");
    }
    await page.locator(".turn-review .turn-open").first().waitFor();
    await page.locator(".turn-review .turn-summary button").first().click();
    await page.locator(".turn-file").getByText("README.md").waitFor();
    await page
      .locator(".turn-count")
      .first()
      .getByText("+1", { exact: true })
      .waitFor();
    await page.waitForFunction(() => {
      const file = document.querySelector(".turn-file")?.getBoundingClientRect();
      const list = document.querySelector(".thread-events")?.getBoundingClientRect();
      return file && list && file.top >= list.top && file.bottom <= list.bottom;
    }, null, { timeout: 3000 });
    await shot("codex-files");
    await page.locator(".turn-open").first().click();
    // The answer may itself contain RoverReady before the diff RPC returns.
    const headers = page.getByText(/^@@ -[0-9].*@@/);
    for (const layout of ["合并", "并排"]) {
      const toggle = page.getByRole("button", { name: layout, exact: true });
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-pressed"), "true");
      await headers.first().waitFor();
      assert.equal(await headers.count(), 1);
      await headers.first().locator("..").getByText(
        live ? "RoverReady" : "一行新的说明", { exact: true },
      ).first().waitFor();
    }
    await page.getByRole("button", { name: "合并", exact: true }).click();
    await page.locator(".turn-review .turn-summary button").first().click();
    if (!live) {
      // File recovery belongs to the review, and preview must not apply it.
      await page.getByRole("button", { name: "恢复此轮文件…" }).click();
      const previewDialog = page.getByRole("dialog");
      await previewDialog.getByText("备份并恢复").waitFor();
      await previewDialog.getByText("取消", { exact: true }).click();
      assert.match(await readFile(join(path, "README.md"), "utf8"), /一行新的说明/);
      await box.fill("继续检查");
      await box.press("Enter");
      await page
        .getByText("后续检查已完成。", { exact: true })
        .first()
        .waitFor();
      assert.equal(requested, true);
    } else {
      assert(
        await page.evaluate(() => window.sawLiveMarkdown),
        "Expected bold before turn completion",
      );
      assert.match(
        await readFile(join(path, "README.md"), "utf8"),
        /RoverReady/,
      );
    }
    assert.equal(await page.locator(".turn-review").count(), 1);
    assert.equal(await page.locator(".turn-restore,.no-changes").count(), 0);
    const body = await page.locator(".thread-events").innerText();
    assert(
      !/200~|201~|Handoff Context|prover-question|Interview me about|Worked for/.test(
        body,
      ),
    );
    assert.equal(
      (await call("thread.get", { threadId: thread.id })).thread.turnCount,
      2,
    );
    await shot("codex-review");
    assert.deepEqual(errors, []);
    console.log(
      live ? "LIVE gpt-6-luna" : "FIXTURE",
      "PASS Codex CLI, inline command, structured question, skip, next turn, Git file review",
    );
  } catch (e) {
    if (process.env.ROVER_SNAPSHOTS)
      await page.screenshot({
        path: resolve(process.env.ROVER_SNAPSHOTS, "failure.png"),
      });
    console.error(errors, (await page.locator("body").innerText()).slice(-720));
    throw e;
  }
} finally {
  api.close();
  ws?.close();
  await browser?.close();
  await server?.close();
  if (daemon.exitCode === null) {
    const done = once(daemon, "exit");
    daemon.kill();
    await done;
  }
  await rm(home, { recursive: true });
}
