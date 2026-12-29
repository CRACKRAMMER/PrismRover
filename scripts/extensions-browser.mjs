// Based on the PrismDesign 1.1.0 Rover consumer pilot. Run after building apps/web.
// Set PROVERD, PLAYWRIGHT_PATH and EXCELJS (path to a test-only ExcelJS installation).
import { createRequire } from "node:module";
import { preview } from "vite";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  rm,
  writeFile,
  copyFile,
  mkdir,
} from "node:fs/promises";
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

  const Excel = createRequire(import.meta.url)(
    process.env.EXCELJS || "exceljs",
  );
  const book = new Excel.Workbook();
  for (const name of ["A", "B", "C"])
    book.addWorksheet(name).addRow(["Original", 123]);
  await book.xlsx.writeFile(join(path, "book.xlsx"));
  await writeFile(join(path, "page.html"), "<p>Original</p>");
  await writeFile(join(path, "example.ts"), "export const a=1;");
  await writeFile(join(path, "notes.tsv"), "a\tb\n1\t2");
  // A short, valid PCM stream. Verify metadata and object URL playback in the real renderer.
  const wave = Buffer.alloc(16044);
  wave.write("RIFF");
  wave.writeUInt32LE(16036, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(16000, 40);
  await writeFile(join(path, "audio.wav"), wave);
  await writeFile(join(path, "rows.csv"), "\uFEFFid,name\r\n001,小张\r\n");

  server = await preview({
    root: resolve("apps/web"),
    preview: { host: "127.0.0.1", port: 4279 },
    logLevel: "error",
  });
  browser = await chromium.launch({ headless: true });
  const pdf = await browser.newPage();
  await pdf.setContent(
    "<style>h1{break-before:page}</style><h1>首页 Prism</h1><h1>第二页 Sample</h1>",
  );
  await pdf.pdf({ path: join(path, "demo.pdf") });
  const png = await pdf.screenshot({ clip: { x: 0, y: 0, width: 180, height: 100 } });
  await writeFile(join(path, "image.png"), png);
  await pdf.close();
  const errors = [];
  async function sample(stage, name, from = join(path, name)) {
    if (!process.env.OUT) return;
    const dir = join(process.env.OUT, stage);
    await mkdir(dir, { recursive: true });
    await copyFile(from, join(dir, name));
  }
  const samples = [
    "demo.pdf",
    "notes.tsv",
    "rows.csv",
    "book.xlsx",
    "image.png",
    "page.html",
    "README.md",
    "example.ts",
  ];
  for (const name of samples) await sample("input", name);
  for (const width of [1366, 390, 320]) {
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 635 : 820 },
      colorScheme: width === 768 || width === 320 ? "dark" : "light",
    });
    page.setDefaultTimeout(30000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(({ localHttpUrl, authToken }) => {
      if (window.top !== window) return;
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
      const edit = async (where, v, key = "Enter") => {
        const address = page.getByLabel("单元格地址");
        await address.fill(where);
        await address.press("Enter");
        await page.keyboard.press("Enter");
        const target = page.getByLabel("编辑 " + where, { exact: true });
        await target.fill(v);
        await target.press(key);
      };
      const saveCopy = async () => {
        await btn("Save copy").click();
        const dest = await page.getByLabel("File name").inputValue();
        await btn("Create copy").click();
        await page.locator("dialog[open]").waitFor({ state: "hidden" });
        return join(path, dest);
      };
      console.log("Document view",width);
      await file("audio.wav");
      await page.waitForFunction(
        () => document.querySelector("audio")?.duration === 1,
      );
      await file("demo.pdf");
      await page.locator(".textLayer").getByText(/Prism/).waitFor();
      await page.getByLabel("查找文字").fill("第二页");
      await page
        .locator(".textLayer")
        .getByText(/Sample/)
        .waitFor();
      console.log("PDF OK");
      await file("example.ts");
      await btn("Edit").click();
      const code = page.locator(".cm-content");
      await code.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.insertText("//" + width);
      await code.press("Control+s");
      await page.getByText("Saved example.ts", { exact: true }).waitFor();
      assert.ok(
        (await readFile(join(path, "example.ts"), "utf8")).includes(
          "//" + width,
        ),
      );
      await file("page.html");
      await page.locator(".ProseMirror:not(.prompt-box *)").fill("new " + width);
      const html = await saveCopy();
      assert.equal(await readFile(html, "utf8"), "<p>new " + width + "</p>");
      assert.equal(
        await readFile(join(path, "page.html"), "utf8"),
        "<p>Original</p>",
      );
      if (width === 1366) await sample("output", "page.html", html);
      console.log("HTML + CodeEditor OK");
      console.log("Spreadsheet shortcuts", width);
      await file("notes.tsv");
      await edit("B2", "tsv" + width, "Control+s");
      await page.getByText("Saved notes.tsv", { exact: true }).waitFor();
      assert.equal(
        await readFile(join(path, "notes.tsv"), "utf8"),
        "a\tb\n1\ttsv" + width,
      );
      await file("rows.csv");
      await edit("B2", "中文" + width);
      await btn("Save").click();
      await page.getByText("Saved rows.csv", { exact: true }).waitFor();
      assert.equal(
        await readFile(join(path, "rows.csv"), "utf8"),
        "\uFEFFid,name\r\n001,中文" + width + "\r\n",
      );
      console.log("CSV round trip OK",width);
      await btn("Source").click();
      await page
        .locator(".cm-content")
        .getByText("001,中文" + width)
        .waitFor();
      await btn("Table").click();
      await page.getByLabel("单元格地址").waitFor();
      console.log("CSV source switch OK",width);
      await file("image.png");
      await btn("旋转").click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-pd-component="ImageEditor"] canvas')
            ?.height === 180,
      );
      await file("book.xlsx");
      await btn("B").click();
      if (process.env.OUT)
        await page.screenshot({
          path: join(process.env.OUT, "grid" + width + ".png"),
        });
      await edit("A1", "new " + width);
      await file("image.png");
      await page.waitForFunction(
        () =>
          document.querySelector('[data-pd-component="ImageEditor"] canvas')
            ?.height === 180,
      );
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
      const output = await readFile(join(path, n));
      assert.equal(output.readUInt32BE(16), 100);
      assert.deepEqual(await readFile(join(path, "image.png")), png);
      const pending = page.waitForEvent("download");
      await btn("Download").click();
      assert.deepEqual(await readFile(await (await pending).path()), output);
      if (width < 600) {
        await btn("Open tabs").click();
        await page
          .locator(".tab-picker")
          .getByText("book.xlsx", { exact: true })
          .click();
      } else await file("book.xlsx");
      await btn("B").click();
      await page
        .locator('[data-row-id="0"] [data-col="0"]')
        .filter({ hasText: "new " + width })
        .waitFor();
      const saved = await saveCopy();
      const wb = new Excel.Workbook();
      await wb.xlsx.readFile(saved);
      assert.equal(wb.worksheets[1].getCell("A1").value, "new " + width);
      assert.equal(wb.worksheets.length, 3);
      assert.deepEqual(
        wb.worksheets.map((s) => s.name),
        ["A", "B", "C"],
      );
      assert.equal(wb.worksheets[0].getCell("A1").value, "Original");
      assert.equal(wb.worksheets[2].getCell("A1").value, "Original");
      if (width === 1366) {
        await sample("output", "book.xlsx", saved);
        await sample("output", "image.png", join(path, n));
        for (const filename of [
          "example.ts",
          "notes.tsv",
          "rows.csv",
          "demo.pdf",
        ])
          await sample("output", filename);
      }
      await btn("Overwrite").click();
      await btn("Cancel").click();
      await wb.xlsx.readFile(join(path, "book.xlsx"));
      assert.equal(wb.worksheets[1].getCell("A1").value, "Original");
      await btn("Overwrite").click();
      await btn("Confirm overwrite").click();
      await page.getByText("Saved book.xlsx", { exact: true }).waitFor();
      await wb.xlsx.readFile(join(path, "book.xlsx"));
      assert.equal(wb.worksheets[1].getCell("A1").value, "new " + width);
      await book.xlsx.writeFile(join(path, "book.xlsx"));
      console.log("CSV TSV XLSX image and copy conflict OK");
      await file("README.md");
      const area = page.getByLabel("Markdown 源码");
      if (width === 1366) {
        await area.fill("# First revision");
        await btn("Save").click();
        await page.getByText("Saved README.md", { exact: true }).waitFor();
        assert.equal(
          await readFile(join(path, "README.md"), "utf8"),
          "# First revision",
        );
        await sample("output", "README.md");
      }
      await area.fill("draft " + width);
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
        await page.screenshot({ path: join(process.env.OUT, "failure.png"), timeout:5000 }).catch(()=>{});
      console.error(
        errors,
        (await page.locator("body").innerText({timeout:5000}).catch(()=>"")).slice(-800),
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
