import { createServer } from "vite";
import { createRequire } from "node:module";
const launchBrowser = () =>
  createRequire(import.meta.url)(
    process.env.PLAYWRIGHT_PATH || "playwright",
  ).chromium.launch({ headless: true });
import assert from "node:assert/strict";
const server = await createServer({
  root: "apps/web",
  server: { port: 0, host: "127.0.0.1", hmr: false },
});
await server.listen();
const b = await launchBrowser();
try {
  const p = await b.newPage();
  p.on("pageerror", (e) => console.error(e));
  p.setDefaultTimeout(20000);
  await p.goto(server.resolvedUrls.local[0] + "test/host-check.html");
  await p.locator(".xterm-rows").filter({ hasText: "hello" }).waitFor();
  const input = p.locator(".xterm-helper-textarea");
  await input.focus();
  await p.keyboard.type("a");
  await p.waitForFunction(() => window.data.inputs.includes("a"));
  await p.evaluate(() => phase("closed"));
  await p.waitForFunction(
    () => document.querySelector(".xterm-helper-textarea").readOnly,
  );
  await p.keyboard.type("b");
  await p.evaluate(() => phase("open"));
  await p.waitForFunction(
    () => !document.querySelector(".xterm-helper-textarea").readOnly,
  );
  assert.deepEqual(await p.evaluate(() => window.data.attaches), [0, 5]);
  assert.deepEqual(await p.evaluate(() => window.data.inputs), ["a"]);
  await p.evaluate(() => stage());
  const field = p.getByLabel("Markdown 源码");
  await field.fill("offline draft");
  await p.getByText("Save", { exact: true }).click();
  await p.getByText(/Offline/).waitFor();
  assert.equal(await field.inputValue(), "offline draft");
  await p.evaluate(() => role("view"));
  await p.waitForFunction(() => document.querySelector("textarea").readOnly);
  await field.press("Control+s");
  assert.deepEqual(await p.evaluate(() => window.data.writes), [
    "fs.writeFile",
  ]);
  assert.equal(await p.evaluate(() => window.data.detached), 1);
  console.log(
    "PTY reconnect, read only, detach, offline save and access downgrade passed",
  );
  await p.evaluate(() => {
    role("control");
    window.data.online = true;
  });
  const save = p.getByText("Save", { exact: true });
  let previous = "test",
    revision = "one";
  for (const [i, lost] of [false, true, false, true].entries()) {
    const sent = "snapshot-" + i;
    await field.fill(sent);
    await save.click();
    await p.waitForFunction(() => !!window.data.confirm);
    assert.equal(
      await p.evaluate(() => window.data.sent.expectedRevision),
      revision,
    );
    assert.equal(await p.evaluate(() => window.data.sent.content), sent);
    const latest = i < 2 ? "new-" + i : previous;
    await field.fill(latest);
    await p.evaluate((l) => window.data.confirm(l), lost);
    revision += "X";
    await p.waitForFunction(
      (r) =>
        JSON.parse(localStorage.getItem("prism.rover.v1.files.one"))
          ?.revision === r,
      revision,
    );
    assert.equal(await field.inputValue(), latest);
    assert.ok(await save.isEnabled());
    previous = sent;
  }
  await save.click();
  await p.waitForFunction(() => !!window.data.confirm);
  await p.evaluate(() => window.data.confirm(true));
  await p.waitForFunction(
    () => !localStorage.getItem("prism.rover.v1.files.one"),
  );
  assert.equal(await save.isEnabled(), false);
  console.log(
    "In-flight edits, revert to base, lost acknowledgements, exact revisions and draft cleanup passed",
  );

  await field.fill("cancelled download");
  await p.getByRole("button", { name: "Download" }).click();
  await p.waitForFunction(() => window.data.cancelled);
  assert.equal(await field.inputValue(), "cancelled download");
  assert.ok(await save.isEnabled());
  assert.deepEqual(
    await p.evaluate(() => {
      const check = (content) =>
        window.preflight({
          path: "n",
          worktreeId: "temp",
          encoding: "utf-8",
          content,
        });
      return [
        check("a".repeat(10 * 1024 * 1024)),
        check("a".repeat(10 * 1024 * 1024 + 1)),
        check("\t".repeat(9 * 1024 * 1024)),
      ];
    }),
    [true, false, false],
  );
  console.log(
    "Cancelled native download retained draft. File and serialized message limits passed.",
  );
  for (const [id, name, encoding] of [
    ["markdown", "a.md", "utf-8"],
    ["rich-text", "a.html", "utf-8"],
    ["spreadsheet", "a.csv", "utf-8"],
    ["image-editor", "a.png", "base64"],
    ["pdf-viewer", "a.pdf", "base64"],
  ]) {
    await p.evaluate((args) => window.fallback(...args), [id, name, encoding]);
    await p.getByRole("button", { name: "Download" }).waitFor();
    if (encoding === "utf-8")
      await p.getByRole("button", { name: "Edit", exact: true }).waitFor();
    else if (id === "pdf-viewer")
      await p
        .getByText("Preview unavailable for this format", { exact: true })
        .waitFor();
    else await p.locator(".doc-image img").waitFor();
    assert.equal(
      await p
        .locator(
          "[data-pd-component=Markdown],[data-pd-component=ImageEditor],[data-pd-component=PDFViewer],[data-pd-component=Spreadsheet],.ProseMirror",
        )
        .count(),
      0,
    );
    console.log("fallback", id, "OK");
  }
} finally {
  await b.close();
  await server.close();
}
