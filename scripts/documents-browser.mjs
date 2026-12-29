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
const home = await mkdtemp(join(tmpdir(), "rover-agents-"));
const env = {
  HOME: home,
  PATH: process.env.PATH,
  PRISM_ROVER_CONFIG_DIR: join(home, "config"),
  PRISM_ROVER_DATA_DIR: join(home, "data"),
};
const daemon = spawn(
  resolve(process.env.PROVERD || "bin/proverd"),
  ["--direct-only", "--listen", "127.0.0.1:0"],
  { cwd: home, env, stdio: "ignore" },
);
const api = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.end("<h1>Local page</h1>");
});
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
  const path = join(home, "repo");
  await writeFile(join(path, "README.md"), "test");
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
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2wMkAAAAASUVORK5CYII=",
    "base64",
  );
  await writeFile(join(path, "image.png"), png);
  await writeFile(join(path, "rows.csv"), "\uFEFFid,name\r\n001,小张\r\n");
  await writeFile(join(path, "book.xlsx"), Buffer.from([80, 75, 0, 0, 5]));
  server = await preview({
    root: resolve("apps/web"),
    preview: { host: "127.0.0.1", port: 4279 },
    logLevel: "error",
  });
  browser = await chromium.launch({ headless: true });
  const errors = [];
  for (const width of [1366, 390, 320]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 635 : 820 },
      colorScheme: width === 768 || width === 320 ? "dark" : "light",
    });
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ localHttpUrl, authToken }) => {
      if (window.top !== window) return;
      // Exercise the lightweight fallback independently of the full editor suite.
      for (const id of [
        "markdown",
        "image-editor",
        "spreadsheet",
        "code-editor",
      ])
        localStorage.setItem("prism.rover.disable." + id, "1");
      localStorage.setItem("prismrover.locale", "en");
      localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
      localStorage.setItem("prismrover.secure.token.primary", JSON.stringify({ url: localHttpUrl, token: authToken }));
    }, runtime);
    try {
      await page.goto(
        server.resolvedUrls.local[0] +
          "?token=" +
          encodeURIComponent(runtime.authToken),
      );
      await page.getByLabel("Choose agent").waitFor();

      const btn = (name) => page.getByRole("button", { name, exact: true });
      const file = async (name) => {
        if (!(await page.locator(".file-list").isVisible())) {
          if (await page.locator(".document-rail").isVisible())
            await page.locator('.document-rail button[title="Files"]').click();
          else
            await page
              .locator(".tool-links")
              .getByText("Files", { exact: true })
              .click();
        }
        await page
          .locator(".file-list")
          .getByText(name, { exact: true })
          .click();
      };
      if (width >= 1050) {
        const project = page.locator(".side-tree .side-more");
        await project.click();
        await btn("Archive project").click();
        await page.locator(".project-archive").waitFor();
        await page.goto(
          server.resolvedUrls.local[0] +
            "?token=" +
            encodeURIComponent(runtime.authToken),
        );
        await page.locator(".project-archive button").first().click();
        await page.getByTitle("Restore to projects").click();
        await project.click();
        await page.getByText("Remove from this device…").click();
        await btn("Remove from list").click();
        await project.waitFor({ state: "hidden" });
        await page.keyboard.press("Control+,");
        await btn("Restore project").click();
        await btn("Restore project").waitFor({ state: "hidden" });
        await page.keyboard.press("Escape");
        await page.getByLabel("Choose agent").waitFor();
      }
      await file("rows.csv");
      if (width >= 1050) {
        const separator = page.getByRole("separator", {
          name: "Resize project sidebar",
        });
        const right = page.getByRole("separator", {
          name: "Resize workspace panel",
        });
        const drag = async (handle, delta) => {
          const { x, y, width, height } = await handle.boundingBox();
          await page.mouse.move(x + width / 2, y + height / 2);
          await page.mouse.down();
          await page.mouse.move(x + width / 2 + delta, y + height / 2, {
            steps: 6,
          });
          await page.mouse.up();
          await page.waitForFunction(
            ([label, expected]) =>
              Math.abs(
                document
                  .querySelector('[aria-label="' + label + '"]')
                  .getBoundingClientRect().x - expected,
              ) < 2,
            [await handle.getAttribute("aria-label"), x + delta],
          );
        };
        await drag(separator, 58);
        await drag(right, -80);
        const x = (await right.boundingBox()).x;
        await right.press("ArrowRight");
        assert(Math.abs((await right.boundingBox()).x - x - 16) < 2);
        await page
          .locator(".document-rail")
          .getByTitle("Collapse panel")
          .click();
        await page.getByTitle("Open workspace panel").click();
        await page.locator(".doc-body").waitFor();
        assert(Math.abs((await right.boundingBox()).x - x - 16) < 2);
        await separator.dblclick();
        await right.dblclick();
      }
      await btn("Edit").click();
      const area = page.locator(".doc-edit");
      await area.fill("id,name\n001,中文" + width + "\n");
      await btn("Save").click();
      await page.getByText("Saved rows.csv", { exact: true }).waitFor();
      assert.equal(
        await readFile(join(path, "rows.csv"), "utf8"),
        "\uFEFFid,name\r\n001,中文" + width + "\r\n",
      );
      await file("image.png");
      await page.locator(".doc-image img").waitFor();
      await btn("Save copy").click();
      const copy = page.getByLabel("File name");
      const taken = await copy.inputValue();
      await writeFile(join(path, taken), "other device");
      await btn("Create copy").click();
      await page.getByText(/Target exists/).waitFor();
      assert.equal(await readFile(join(path, taken), "utf8"), "other device");
      const n = await copy.inputValue();
      assert.notEqual(n, taken);
      await btn("Create copy").click();
      await page.locator("dialog[open]").waitFor({ state: "hidden" });
      assert.deepEqual(await readFile(join(path, n)), png);
      const pending = page.waitForEvent("download");
      await btn("Download").click();
      assert.deepEqual(await readFile(await (await pending).path()), png);
      await file("book.xlsx");
      await page.getByText(/Spreadsheet preview/).waitFor();
      await file("README.md");
      await btn("Edit").click();
      await area.fill("draft " + width);
      if (width >= 1050) {
        await page.locator(".side-tree .side-more").click();
        await btn("Archive project").click();
        await page.getByText(/Finish work, close terminals/).waitFor();
        assert.equal(await area.inputValue(), "draft " + width);
      }
      await page.evaluate(() =>
        window.dispatchEvent(
          new Event("prismrover-back", { cancelable: true }),
        ),
      );
      await btn("Cancel").click();
      assert.equal(await area.inputValue(), "draft " + width);
      await btn("Close README.md").click();
      await btn("Keep draft").click();
      await file("README.md");
      await area.waitFor();
      assert.equal(await area.inputValue(), "draft " + width);
      await writeFile(join(path, "README.md"), "changed " + width);
      await btn("Save").click();
      await btn("Compare").waitFor();
      assert.equal(
        await readFile(join(path, "README.md"), "utf8"),
        "changed " + width,
      );
      if (process.env.OUT)
        await page.screenshot({
          path: join(process.env.OUT, "files" + width + ".png"),
        });
      await page
        .locator('.document-rail button[title="New browser tab"]')
        .click();
      const field = page.getByLabel("Browser address");
      await field.fill("http://127.0.0.1:" + api.address().port);
      await field.press("Enter");
      await page
        .frameLocator(".web-page iframe")
        .getByText("Local page")
        .waitFor();
      await field.fill("http://127.0.0.1:" + api.address().port + "/other");
      await field.press("Enter");
      await page.getByTitle("Previous address").click();
      assert(!(await field.inputValue()).endsWith("other"));
      await page.getByTitle("Next address").click();
      await page.locator('.web-page iframe[src$="/other"]').waitFor();
      if (width >= 768) {
        await page
          .locator(".web-page iframe")
          .evaluate((el) => (el.dataset.original = "yes"));
        await page.locator(".panel-tools").getByTitle("Files").click();
        await page.locator(".file-list").waitFor();
        await page
          .locator(".document-tabs button")
          .filter({ hasText: "127.0.0.1" })
          .click();
        assert.equal(
          await page.locator(".web-page iframe").getAttribute("data-original"),
          "yes",
        );
        await page.setViewportSize({ width: 768, height: 780 });
        await page.locator(".expand-projects").first().click();
        await page.locator("dialog[open] .side-tree").first().waitFor();
        await page.keyboard.press("Escape");
        await page.locator("dialog[open]").waitFor({ state: "hidden" });
        assert(
          (await page.locator(".workspace-start").boundingBox()).width >= 320,
        );
        assert(
          (await page.locator(".document-rail").boundingBox()).width >= 320,
        );
        await page.setViewportSize({ width, height: 820 });
      }
      await field.fill("javascript:alert(1)");
      await field.press("Enter");
      await page.getByText(/Enter an HTTPS/).waitFor();
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      console.log(width, "OK");
    } catch (err) {
      if (process.env.OUT)
        await page.screenshot({ path: join(process.env.OUT, "docfail.png") });
      console.error(
        errors,
        (await page.locator("body").innerText()).slice(-800),
      );
      throw err;
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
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
